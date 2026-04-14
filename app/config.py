import os
from pathlib import Path

from dotenv import load_dotenv

load_dotenv(encoding="utf-8-sig", override=True)


class Settings:
    """集中读取 .env 配置，只读一次缓存到类属性。"""

    # 本项目（本机 SMB 映射路径，如 Z:/）
    DOCS_ROOT: str = os.getenv("DOCS_ROOT", "/mnt/docs")

    # Docker 容器内的文档挂载路径
    DOCKER_DOCS_ROOT: str = os.getenv("DOCKER_DOCS_ROOT", "/mnt/docs")

    # Sirchmunk Docker（HTTP）
    SIRCHMUNK_BASE_URL: str = os.getenv("SIRCHMUNK_BASE_URL", "http://localhost:8584")

    # Sirchmunk Docker（WebSocket） — 自动从 HTTP URL 推导
    @classmethod
    def sirchmunk_ws_url(cls) -> str:
        """将 http(s) base URL 转为 ws(s) 地址。"""
        base = cls.SIRCHMUNK_BASE_URL.rstrip("/")
        ws = base.replace("https://", "wss://").replace("http://", "ws://")
        return f"{ws}/api/v1/chat"

    # 数据库导入（public 专用）
    DB_HOST: str = os.getenv("DB_HOST", "localhost")
    DB_PORT: int = int(os.getenv("DB_PORT", "3306"))
    DB_USER: str = os.getenv("DB_USER", "root")
    DB_PASSWORD: str = os.getenv("DB_PASSWORD", "")
    DB_NAME: str = os.getenv("DB_NAME", "")

    @classmethod
    def docs_root_path(cls) -> Path:
        return Path(cls.DOCS_ROOT)

    @classmethod
    def user_dir(cls, username: str) -> Path:
        """返回用户目录的绝对路径，并确保不会路径穿越。"""
        safe_name = Path(username).name  # 只取最后一段，防止 ../
        return cls.docs_root_path() / safe_name

    @classmethod
    def to_docker_path(cls, local_path: str) -> str:
        """将本机路径（如 Z:/user/xxx）转换为 Docker 容器内路径（如 /mnt/docs/user/xxx）。"""
        normalized = local_path.replace("\\", "/")
        docs_root = cls.DOCS_ROOT.replace("\\", "/").rstrip("/")
        docker_root = cls.DOCKER_DOCS_ROOT.rstrip("/")
        if normalized.startswith(docs_root):
            relative = normalized[len(docs_root):]
            return docker_root + relative
        # 如果已经是 Docker 路径，直接返回
        return local_path


settings = Settings()
