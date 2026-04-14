"""封装所有与 sirchmunk Docker 的 HTTP 通信，前端永远不直连。"""

from typing import Any

import httpx

from app.config import settings

_TIMEOUT = httpx.Timeout(connect=10, read=600, write=10, pool=10)


def _base() -> str:
    return settings.SIRCHMUNK_BASE_URL.rstrip("/")


async def search(payload: dict[str, Any]) -> httpx.Response:
    """POST /api/v1/search — 同步搜索。"""
    async with httpx.AsyncClient(timeout=_TIMEOUT) as c:
        return await c.post(f"{_base()}/api/v1/search", json=payload)


async def search_stream_raw(payload: dict[str, Any]):
    """POST /api/v1/search/stream — 返回原始 SSE 流（async generator of bytes）。"""
    async with httpx.AsyncClient(timeout=_TIMEOUT) as c:
        async with c.stream("POST", f"{_base()}/api/v1/search/stream", json=payload) as resp:
            async for chunk in resp.aiter_bytes():
                yield chunk


async def get_monitor_llm() -> dict:
    async with httpx.AsyncClient(timeout=_TIMEOUT) as c:
        r = await c.get(f"{_base()}/api/v1/monitor/llm")
        return r.json()


async def get_monitor_overview() -> dict:
    async with httpx.AsyncClient(timeout=_TIMEOUT) as c:
        r = await c.get(f"{_base()}/api/v1/monitor/overview")
        return r.json()


async def get_monitor_knowledge() -> dict:
    async with httpx.AsyncClient(timeout=_TIMEOUT) as c:
        r = await c.get(f"{_base()}/api/v1/monitor/knowledge")
        return r.json()


async def get_history_stats() -> dict:
    async with httpx.AsyncClient(timeout=_TIMEOUT) as c:
        r = await c.get(f"{_base()}/api/v1/history/stats")
        return r.json()


async def get_chat_sessions(limit: int = 20, offset: int = 0) -> dict:
    async with httpx.AsyncClient(timeout=_TIMEOUT) as c:
        r = await c.get(f"{_base()}/api/v1/chat/sessions", params={"limit": limit, "offset": offset})
        return r.json()


async def get_monitor_system() -> dict:
    async with httpx.AsyncClient(timeout=_TIMEOUT) as c:
        r = await c.get(f"{_base()}/api/v1/monitor/system")
        return r.json()


async def get_monitor_status() -> dict:
    async with httpx.AsyncClient(timeout=_TIMEOUT) as c:
        r = await c.get(f"{_base()}/api/v1/monitor/status")
        return r.json()


async def get_search_status() -> dict:
    async with httpx.AsyncClient(timeout=_TIMEOUT) as c:
        r = await c.get(f"{_base()}/api/v1/search/status")
        return r.json()
