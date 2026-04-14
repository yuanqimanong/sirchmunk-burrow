"""文件管理 API — 上传、列表、预览、下载、删除、新建目录。"""

import mimetypes
import os
import shutil
from pathlib import Path

import aiofiles
from fastapi import APIRouter, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel

from app.config import settings
from app.dir_cache import get_entries, invalidate, add_entry, remove_entry, CACHE_FILENAME

router = APIRouter(prefix="/api/files", tags=["files"])

# ---------------------------------------------------------------------------
# 工具函数
# ---------------------------------------------------------------------------


def _safe_resolve(username: str, rel_path: str = "") -> Path:
    """拼接并校验路径，防止穿越。"""
    user_root = settings.user_dir(username)
    target = (user_root / rel_path).resolve()
    if not str(target).startswith(str(user_root.resolve())):
        raise HTTPException(status_code=403, detail="路径不合法")
    return target


def _norm_rel(path: Path, root: Path) -> str:
    """返回相对路径，并统一使用 / 分隔符（避免 Windows 反斜杠混入）。"""
    return str(path.relative_to(root)).replace("\\", "/")


def _file_info(p: Path, user_root: Path) -> dict:
    """单个文件/目录的元信息。"""
    stat = p.stat()
    return {
        "name": p.name,
        "rel_path": _norm_rel(p, user_root),
        "is_dir": p.is_dir(),
        "size": stat.st_size if p.is_file() else 0,
        "mtime": stat.st_mtime,
    }


# ---------------------------------------------------------------------------
# 文件列表 — 支持分页（前端虚拟滚动 / 懒加载用）
# ---------------------------------------------------------------------------


@router.get("/{username}/list")
async def list_files(
    username: str,
    path: str = "",
    page: int = Query(1, ge=1),
    page_size: int = Query(100, ge=1, le=500),
    sort_key: str = Query("name", pattern="^(name|size|mtime)$"),
    sort_asc: bool = Query(True),
    search: str = Query(""),
):
    """列出目录内容，支持服务端排序、搜索和分页。

    优先从 .dirmap.json 缓存读取（毫秒级），缓存不存在时 fallback
    到 scandir 并自动建缓存。缓存由写入操作（上传/删除/导入/新建）触发更新。
    """
    target = _safe_resolve(username, path)
    if not target.exists() or not target.is_dir():
        raise HTTPException(status_code=404, detail="目录不存在")

    user_root = settings.user_dir(username).resolve()
    search_lower = search.strip().lower()

    # ---- 从缓存读取 entries（miss 时自动 scandir + 建缓存）----
    all_entries = get_entries(target, user_root)

    # 过滤：搜索 + 排除缓存文件自身
    entries = [
        e for e in all_entries
        if e["name"] != CACHE_FILENAME
        and (not search_lower or search_lower in e["name"].lower())
    ]

    # ---- 排序：目录始终在前，再按指定字段排序 ----
    entries = _sort_entries(entries, sort_key, sort_asc)

    total = len(entries)
    start = (page - 1) * page_size
    end = start + page_size
    return {
        "items": entries[start:end],
        "total": total,
        "page": page,
        "page_size": page_size,
    }


def _sort_entries(entries: list[dict], sort_key: str, sort_asc: bool) -> list[dict]:
    """对 entries 排序：目录始终在前，再按指定字段排序。"""
    if sort_key == "size":
        entries.sort(key=lambda x: (not x["is_dir"], x["size"] if sort_asc else -x["size"]))
    elif sort_key == "mtime":
        entries.sort(key=lambda x: (not x["is_dir"], x["mtime"] if sort_asc else -x["mtime"]))
    else:
        # name
        dirs = [e for e in entries if e["is_dir"]]
        files = [e for e in entries if not e["is_dir"]]
        dirs.sort(key=lambda x: x["name"].lower(), reverse=not sort_asc)
        files.sort(key=lambda x: x["name"].lower(), reverse=not sort_asc)
        entries = dirs + files
    return entries


# ---------------------------------------------------------------------------
# 目录树 — 只返回目录结构（public 大量文件时只展开目录骨架）
# ---------------------------------------------------------------------------


@router.get("/{username}/tree")
async def dir_tree(username: str, max_depth: int = Query(3, ge=1, le=10)):
    """返回目录树（仅目录），用于左侧栏渲染。"""
    user_root = settings.user_dir(username).resolve()
    user_root.mkdir(parents=True, exist_ok=True)

    def _walk(p: Path, depth: int) -> dict:
        node = {"name": p.name, "rel_path": _norm_rel(p, user_root) if p != user_root else "", "children": []}
        if depth >= max_depth:
            return node
        try:
            with os.scandir(p) as it:
                for entry in sorted(it, key=lambda e: e.name.lower()):
                    if entry.is_dir(follow_symlinks=False):
                        node["children"].append(_walk(Path(entry.path), depth + 1))
        except PermissionError:
            pass
        return node

    tree = _walk(user_root, 0)
    tree["name"] = username  # 根节点显示用户名
    return tree


# ---------------------------------------------------------------------------
# 上传文件
# ---------------------------------------------------------------------------


@router.post("/{username}/upload")
async def upload_file(username: str, file: UploadFile, path: str = ""):
    """上传文件到指定目录。"""
    target_dir = _safe_resolve(username, path)
    target_dir.mkdir(parents=True, exist_ok=True)

    dest = target_dir / file.filename
    async with aiofiles.open(dest, "wb") as f:
        while chunk := await file.read(1024 * 256):
            await f.write(chunk)

    # 增量更新缓存：只添加这 1 个文件，不重新扫全目录
    st = dest.stat()
    user_root = settings.user_dir(username).resolve()
    add_entry(target_dir, user_root, file.filename,
             is_dir=False, size=st.st_size, mtime=st.st_mtime)

    return {"ok": True, "name": file.filename, "size": st.st_size}


# ---------------------------------------------------------------------------
# 新建目录
# ---------------------------------------------------------------------------


class MkdirRequest(BaseModel):
    name: str


@router.post("/{username}/mkdir")
async def make_dir(username: str, body: MkdirRequest, path: str = ""):
    """在指定路径下新建子目录。"""
    parent_dir = _safe_resolve(username, path)
    target = parent_dir / body.name
    if target.exists():
        raise HTTPException(status_code=409, detail="目录已存在")
    target.mkdir(parents=True, exist_ok=True)

    # 增量更新父目录缓存：只添加这 1 个子目录
    st = target.stat()
    user_root = settings.user_dir(username).resolve()
    add_entry(parent_dir, user_root, body.name,
             is_dir=True, size=0, mtime=st.st_mtime)

    return {"ok": True, "name": body.name}


# ---------------------------------------------------------------------------
# 文件预览
# ---------------------------------------------------------------------------

_TEXT_SUFFIXES = {
    ".txt",
    ".md",
    ".py",
    ".js",
    ".ts",
    ".html",
    ".css",
    ".json",
    ".xml",
    ".yml",
    ".yaml",
    ".toml",
    ".ini",
    ".cfg",
    ".conf",
    ".sh",
    ".bat",
    ".csv",
    ".log",
    ".sql",
    ".java",
    ".c",
    ".cpp",
    ".h",
    ".go",
    ".rs",
    ".rb",
    ".php",
    ".vue",
    ".jsx",
    ".tsx",
    ".env",
    ".gitignore",
    ".dockerfile",
}


@router.get("/{username}/preview")
async def preview_file(username: str, path: str):
    """预览文件内容（文本类返回文本，其他返回基础 meta）。"""
    target = _safe_resolve(username, path)
    if not target.is_file():
        raise HTTPException(status_code=404, detail="文件不存在")

    suffix = target.suffix.lower()
    size = target.stat().st_size

    if suffix in _TEXT_SUFFIXES or size < 512 * 1024:
        # 尝试按文本读取
        try:
            async with aiofiles.open(target, encoding="utf-8", errors="replace") as f:
                # 预览最多读 200KB
                content = await f.read(200 * 1024)
            return {"type": "text", "content": content, "name": target.name, "size": size}
        except Exception:
            pass

    mime, _ = mimetypes.guess_type(target.name)
    return {"type": "binary", "mime": mime or "application/octet-stream", "name": target.name, "size": size}


# ---------------------------------------------------------------------------
# 下载文件
# ---------------------------------------------------------------------------


@router.get("/{username}/download")
async def download_file(username: str, path: str):
    """下载文件。"""
    target = _safe_resolve(username, path)
    if not target.is_file():
        raise HTTPException(status_code=404, detail="文件不存在")
    return FileResponse(target, filename=target.name)


# ---------------------------------------------------------------------------
# 删除文件/目录
# ---------------------------------------------------------------------------


@router.delete("/{username}/delete")
async def delete_file(username: str, path: str):
    """删除文件或目录（目录会递归删除）。"""
    if not path:
        raise HTTPException(status_code=400, detail="不能删除根目录")
    target = _safe_resolve(username, path)
    if not target.exists():
        raise HTTPException(status_code=404, detail="文件不存在")

    parent_dir = target.parent
    del_name = target.name

    if target.is_dir():
        shutil.rmtree(target)
    else:
        target.unlink()

    # 增量更新父目录缓存：只移除这 1 条
    user_root = settings.user_dir(username).resolve()
    remove_entry(parent_dir, user_root, del_name)

    return {"ok": True, "deleted": path}
