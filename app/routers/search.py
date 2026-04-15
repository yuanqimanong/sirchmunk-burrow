"""检索代理 API — 转发到 sirchmunk Docker，隐藏后端地址。

提供两种检索方式：
1. HTTP REST (POST /api/search, /api/search/stream) — 保留兼容
2. WebSocket  (WS /api/search/ws) — 主力接口，代理 sirchmunk 的 ws://host/api/v1/chat
"""

import asyncio
import json
import logging
import re

import websockets
from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from app import sirchmunk_client as sc
from app.config import settings

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/search", tags=["search"])


class SearchRequest(BaseModel):
    query: str
    paths: list[str]
    mode: str = "FAST"  # FAST / DEEP / FILENAME_ONLY


# ===================================================================
# HTTP 端点（保留兼容）
# ===================================================================


@router.post("")
async def search(body: SearchRequest):
    """同步搜索（一次性返回结果）。"""
    payload = {"query": body.query, "paths": body.paths, "mode": body.mode}
    resp = await sc.search(payload)
    return resp.json()


@router.post("/stream")
async def search_stream(body: SearchRequest):
    """流式搜索 — SSE 代理转发。"""
    payload = {"query": body.query, "paths": body.paths, "mode": body.mode}
    return StreamingResponse(
        sc.search_stream_raw(payload),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.get("/status")
async def search_status():
    """检查 sirchmunk 服务状态。"""
    return await sc.get_search_status()


# ===================================================================
# WebSocket 代理端点 — 核心：前端 ↔ burrow ↔ sirchmunk Docker
# ===================================================================


@router.websocket("/ws")
async def search_ws_proxy(ws_client: WebSocket):
    """WebSocket 代理：前端连这里，burrow 再连 sirchmunk Docker 的 /api/v1/chat。

    职责：
    1. 接收前端消息，做路径转换（本机路径 → Docker 路径）后转发给 sirchmunk
    2. 将 sirchmunk 推回的所有消息原样转发给前端
    """
    await ws_client.accept()
    upstream_url = settings.sirchmunk_ws_url()
    logger.info("WS proxy: 前端已连接, 准备连接上游 %s", upstream_url)

    ws_upstream: websockets.ClientConnection | None = None
    try:
        ws_upstream = await websockets.connect(
            upstream_url,
            max_size=10 * 1024 * 1024,  # 10 MB
            open_timeout=15,
            close_timeout=5,
        )
        logger.info("WS proxy: 已连接 sirchmunk Docker")

        # 从 search_log 中提取出处文件名
        source_files: list[str] = []
        # 本次连接的搜索基础路径（从 Parsed search paths 日志提取）
        search_base_paths: list[str] = []

        # 两个并发协程：前端→上游, 上游→前端
        async def forward_client_to_upstream():
            """前端 → sirchmunk: 做路径转换后转发。"""
            try:
                while True:
                    raw = await ws_client.receive_text()
                    msg = _rewrite_paths_to_docker(raw)
                    await ws_upstream.send(msg)
            except WebSocketDisconnect:
                logger.info("WS proxy: 前端断开")
            except Exception as e:
                logger.debug("WS proxy: client→upstream 异常: %s", e)

        async def forward_upstream_to_client():
            """sirchmunk → 前端: 转发消息，并从 search_log 中提取出处文件信息。"""
            try:
                async for message in ws_upstream:
                    if isinstance(message, bytes):
                        await ws_client.send_bytes(message)
                        continue

                    # 尝试解析 JSON，提取出处文件
                    try:
                        msg = json.loads(message)
                    except json.JSONDecodeError:
                        msg = None

                    if msg and msg.get("type") == "search_log":
                        _extract_source_files(msg.get("message", ""), source_files, search_base_paths)

                    # 在推送最终结果之前，先发送提取到的出处文件
                    if msg and msg.get("type") == "result" and source_files:
                        sf_msg = json.dumps(
                            {"type": "source_files", "files": _build_source_payload(source_files, search_base_paths)},
                            ensure_ascii=False,
                        )
                        await ws_client.send_text(sf_msg)

                    await ws_client.send_text(message)
            except websockets.ConnectionClosed:
                logger.info("WS proxy: sirchmunk 上游关闭")
            except Exception as e:
                logger.debug("WS proxy: upstream→client 异常: %s", e)

        # 同时运行，任何一方断开即结束
        done, pending = await asyncio.wait(
            [asyncio.create_task(forward_client_to_upstream()),
             asyncio.create_task(forward_upstream_to_client())],
            return_when=asyncio.FIRST_COMPLETED,
        )
        for t in pending:
            t.cancel()

    except Exception as e:
        logger.error("WS proxy: 连接上游失败 %s: %s", upstream_url, e)
        # 尝试通知前端
        try:
            await ws_client.send_text(json.dumps({
                "type": "error",
                "level": "error",
                "message": f"无法连接 sirchmunk 服务: {e}",
            }))
        except Exception:
            pass
    finally:
        if ws_upstream:
            await ws_upstream.close()
        try:
            await ws_client.close()
        except Exception:
            pass
        logger.info("WS proxy: 连接已清理")


def _rewrite_paths_to_docker(raw_json: str) -> str:
    """解析前端发来的 JSON，将 kb_name / paths 中的本机路径转为 Docker 路径。"""
    try:
        msg = json.loads(raw_json)
    except json.JSONDecodeError:
        return raw_json

    logger.info("WS proxy: 前端原始消息: %s", raw_json[:500])

    # sirchmunk chat WS 用 kb_name（逗号分隔的路径）
    if "kb_name" in msg and msg["kb_name"]:
        parts = [p.strip() for p in msg["kb_name"].split(",") if p.strip()]
        converted = [settings.to_docker_path(p) for p in parts]
        msg["kb_name"] = ",".join(converted)

    # 兼容 paths 数组形式
    if "paths" in msg and isinstance(msg["paths"], list):
        msg["paths"] = [settings.to_docker_path(p) for p in msg["paths"]]

    result = json.dumps(msg, ensure_ascii=False)
    logger.info("WS proxy: 转换后消息: %s", result[:500])
    return result


# ===================================================================
# 出处文件提取 —— 从 search_log 中解析具体文件名
# ===================================================================

# 匹配日志中常见的文件引用模式：
#   [FAST:Step2] Best file (primary): 48947.txt (2 hits)
#   [FAST:Step3] Evidence: 180 chars from 48947.txt
#   [DEEP:Step...] ... filename.ext ...
_RE_BEST_FILE = re.compile(
    r"Best file[^:]*:\s*(?P<name>\S+\.\w+)", re.IGNORECASE
)
_RE_EVIDENCE_FROM = re.compile(
    r"Evidence.*?from\s+(?P<name>\S+\.\w+)", re.IGNORECASE
)
# 兼容更多日志格式：匹配 Parsed search paths 中的完整路径
_RE_SEARCH_PATHS = re.compile(
    r"Parsed search paths:\s*\[([^\]]+)\]"
)


def _extract_source_files(log_message: str, collector: list[str], base_paths: list[str]) -> None:
    """从 search_log 的 message 中提取文件名，去重后追加到 collector。"""
    # 记录搜索基础路径
    m = _RE_SEARCH_PATHS.search(log_message)
    if m:
        paths = [p.strip().strip("'\"") for p in m.group(1).split(",")]
        base_paths.clear()
        base_paths.extend(paths)

    seen = {f for f in collector}
    for pattern in (_RE_BEST_FILE, _RE_EVIDENCE_FROM):
        for match in pattern.finditer(log_message):
            fname = match.group("name").strip()
            if fname and fname not in seen:
                collector.append(fname)
                seen.add(fname)


def _build_source_payload(filenames: list[str], base_paths: list[str]) -> list[dict]:
    """将提取到的文件名构建为前端可用的结构，包含本机路径信息。"""
    results = []
    for fname in filenames:
        # 尝试拼接完整 Docker 路径
        docker_path = ""
        if base_paths:
            docker_path = base_paths[0].rstrip("/") + "/" + fname

        # Docker 路径 → 本机路径（用于前端预览）
        local_path = _docker_path_to_local(docker_path) if docker_path else ""

        results.append({
            "filename": fname,
            "docker_path": docker_path,
            "local_path": local_path,
        })
    return results


def _docker_path_to_local(docker_path: str) -> str:
    """将 Docker 容器内路径转换为本机路径。

    例如 /mnt/docs/public/xxx/48947.txt → public/xxx/48947.txt
    前端预览时用 owner + rel_path 调用 /api/files/{owner}/preview
    """
    docker_root = settings.DOCKER_DOCS_ROOT.rstrip("/")
    if docker_path.startswith(docker_root):
        # 去掉 docker_root 前缀，得到如 /public/xxx/48947.txt
        relative = docker_path[len(docker_root):].lstrip("/")
        return relative
    return docker_path
