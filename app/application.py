from pathlib import Path

from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles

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
