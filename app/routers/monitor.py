"""监控统计 API — 代理转发 sirchmunk 监控端点。"""

from fastapi import APIRouter

from app import sirchmunk_client as sc

router = APIRouter(prefix="/api/monitor", tags=["monitor"])


@router.get("/llm")
async def llm_usage():
    """Token 用量统计。"""
    return await sc.get_monitor_llm()


@router.get("/overview")
async def overview():
    """系统总览（CPU / 内存 / 磁盘 / 健康）。"""
    return await sc.get_monitor_overview()


@router.get("/knowledge")
async def knowledge():
    """知识库统计。"""
    return await sc.get_monitor_knowledge()


@router.get("/system")
async def system_metrics():
    """系统指标（CPU / 内存 / 磁盘 / 网络 / 运行时间）。"""
    return await sc.get_monitor_system()


@router.get("/status")
async def simple_status():
    """快速健康状态概要。"""
    return await sc.get_monitor_status()


@router.get("/history")
async def history_stats():
    """检索历史统计。"""
    return await sc.get_history_stats()


@router.get("/sessions")
async def chat_sessions(limit: int = 20, offset: int = 0):
    """历史会话列表。"""
    return await sc.get_chat_sessions(limit, offset)
