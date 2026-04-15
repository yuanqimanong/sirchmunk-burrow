import logging
from pathlib import Path

from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles

# 在子进程加载模块时就配好日志，确保 reload 模式也生效
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(name)s %(levelname)s %(message)s",
    force=True,  # 覆盖已有配置
)

from app.routers import db_import, files, monitor, pages, search

BASE_DIR = Path(__file__).resolve().parent

app = FastAPI(title="Sirchmunk Burrow")

# 静态文件
app.mount("/static", StaticFiles(directory=BASE_DIR / "static"), name="static")

# API 路由（先注册 API，避免被 /{username} 通配吃掉）
app.include_router(files.router)
app.include_router(search.router)
app.include_router(monitor.router)
app.include_router(db_import.router)

# 页面路由（放最后，包含 /{username} 通配）
app.include_router(pages.router)
