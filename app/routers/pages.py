"""页面路由 — 所有 Jinja2 模板渲染。"""

from pathlib import Path

from fastapi import APIRouter, Request
from fastapi.responses import Response
from fastapi.templating import Jinja2Templates

from app.config import settings

router = APIRouter()
templates = Jinja2Templates(directory=Path(__file__).resolve().parent.parent / "templates")


@router.get("/favicon.ico")
async def favicon():
    """Prevent favicon.ico from being treated as username."""
    return Response(status_code=204)


@router.get("/")
async def index(request: Request):
    """首页：输入用户名跳转。"""
    return templates.TemplateResponse(request, "index.html")


@router.get("/{username}")
async def workspace(request: Request, username: str):
    """用户工作台主页面。"""
    # 确保用户目录存在
    user_dir = settings.user_dir(username)
    user_dir.mkdir(parents=True, exist_ok=True)

    is_public = username == "public"
    return templates.TemplateResponse(
        request,
        "workspace.html",
        {"username": username, "is_public": is_public, "docs_root": settings.DOCS_ROOT},
    )


@router.get("/{username}/monitor")
async def monitor(request: Request, username: str):
    """监控面板页面。"""
    return templates.TemplateResponse(
        request,
        "monitor.html",
        {"username": username},
    )
