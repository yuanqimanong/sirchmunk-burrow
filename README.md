# Sirchmunk Burrow

> FastAPI 前端代理 for Sirchmunk — 文件管理、检索与监控一体化工作台

Sirchmunk Burrow 是一个基于 FastAPI 的 Web 应用，作为 [Sirchmunk](https://github.com/???) 的前端代理，提供用户文档管理、知识检索、系统监控以及数据库导入等功能。

## ✨ 功能特性

- **多用户工作区**：每个用户拥有独立的文档目录（如 `public`、`alice`、`bob`）
- **文件管理**：上传、下载、预览、删除、新建目录，支持服务端排序、分页与搜索
- **目录缓存**：`.dirmap.json` 缓存机制，避免重复 `scandir`，提升列表性能
- **知识检索**：
  - 支持 HTTP REST (`/api/search`) 与流式 SSE (`/api/search/stream`)
  - **WebSocket 代理** (`/api/search/ws`)：前端直连 Burrow，Burrow 转发至 Sirchmunk Docker，自动转换路径（本机 → Docker）
  - 检索模式：`FAST`（快速）、`DEEP`（深度）、`FILENAME_ONLY`（仅文件名）
- **系统监控**：实时查看 Sirchmunk 服务的 LLM 用量、CPU/内存、知识库统计、检索历史等
- **数据库导入**（仅 `public` 用户）：从 MySQL 表导入数据，每条记录生成一个 `{id}.txt` 文件，支持 WHERE 条件与进度流式推送
- **响应式前端**：基于 Jinja2 模板 + 静态 JS/CSS，左侧目录树、右侧文件列表、上方操作栏

## 🏗️ 技术栈

- **后端**：FastAPI + Uvicorn
- **异步 HTTP 客户端**：httpx
- **数据库**：MySQL（aiomysql，仅用于导入功能）
- **模板引擎**：Jinja2
- **静态文件服务**：FastAPI StaticFiles
- **WebSocket 代理**：websockets
- **开发工具**：pytest（测试）、ruff（代码检查）、uv（依赖管理）
- **Python**：3.11+

## 🚀 快速开始

### 1. 克隆仓库
```bash
git clone <repository-url>
cd sirchmunk-burrow
```

### 2. 安装依赖（推荐使用 uv）
```bash
# 安装 uv（如果尚未安装）
curl -LsSf https://astral.sh/uv/install.sh | sh

# 创建虚拟环境并安装依赖
uv venv
source .venv/bin/activate  # Windows: .venv\Scripts\activate
uv pip install -e .
```

### 3. 环境配置
复制 `.env.example` 为 `.env` 并填写必要的配置：
```bash
cp .env.example .env
```

`.env` 示例：
```env
# 本机文档根目录（SMB 映射路径或本地目录）
DOCS_ROOT=Z:/docs
# Docker 容器内的文档挂载路径（与 Sirchmunk Docker 挂载一致）
DOCKER_DOCS_ROOT=/mnt/docs
# Sirchmunk Docker 服务的 HTTP 地址
SIRCHMUNK_BASE_URL=http://localhost:8584
# 数据库导入配置（仅 public 用户使用）
DB_HOST=localhost
DB_PORT=3306
DB_USER=root
DB_PASSWORD=yourpassword
DB_NAME=yourdb
```

**说明**：
- `DOCS_ROOT` 是 Burrow 运行主机上的路径，用于存放用户文档。
- `DOCKER_DOCS_ROOT` 是 Sirchmunk Docker 容器内对应的挂载路径，Burrow 在转发检索请求时会自动将本机路径转换为容器路径。
- `SIRCHMUNK_BASE_URL` 是 Sirchmunk 服务的 HTTP 地址，Burrow 会代理其搜索与监控 API。

### 4. 运行服务
```bash
python main.py
```

服务将在 `http://127.0.0.1:8000` 启动。

### 5. 访问应用
- 首页：`http://localhost:8000/` （输入用户名进入工作台）
- 用户工作台：`http://localhost:8000/{username}` （如 `public`、`alice`）
- 监控面板：`http://localhost:8000/{username}/monitor`

## ⚙️ 配置详解

### 用户目录
- 每个用户名对应 `DOCS_ROOT` 下的一个子目录（例如 `DOCS_ROOT/public`）。
- 首次访问用户工作台时会自动创建目录。
- `public` 用户为特殊共享目录，支持数据库导入功能。

### 路径转换（本机 ↔ Docker）
Burrow 在转发检索请求时，会将前端传入的本机路径（如 `Z:/docs/public/articles`）转换为 Docker 容器内路径（如 `/mnt/docs/public/articles`），确保 Sirchmunk 能正确访问文档。

转换逻辑见 `app/config.py` → `Settings.to_docker_path()`。

### 目录缓存
为提高文件列表性能，每个目录下会维护一个 `.dirmap.json` 缓存文件，记录该目录的直接子条目（不递归）。缓存会在以下操作后自动更新：
- 首次浏览目录（缓存未命中） → 全量构建
- 上传文件 / 新建目录 → 增量追加
- 删除文件 / 目录 → 增量移除
- 数据库批量导入 → 全量重建

缓存格式见 `app/dir_cache.py`。

## 📡 API 参考

### 文件管理 (`/api/files`)
- `GET /api/files/{username}/list` – 列出目录内容（分页、排序、搜索）
- `GET /api/files/{username}/tree` – 获取目录树（仅目录，用于左侧栏）
- `POST /api/files/{username}/upload` – 上传文件
- `POST /api/files/{username}/mkdir` – 新建目录
- `GET /api/files/{username}/preview` – 预览文件（文本类返回内容，二进制返回元信息）
- `GET /api/files/{username}/download` – 下载文件
- `DELETE /api/files/{username}/delete` – 删除文件/目录

### 检索代理 (`/api/search`)
- `POST /api/search` – 同步搜索（一次性返回结果）
- `POST /api/search/stream` – 流式搜索（SSE）
- `GET /api/search/status` – 检查 Sirchmunk 服务状态
- `WS /api/search/ws` – **WebSocket 代理**（主力接口，前端直连 Burrow，Burrow 转发至 Sirchmunk）

### 监控代理 (`/api/monitor`)
- `GET /api/monitor/llm` – LLM Token 用量统计
- `GET /api/monitor/overview` – 系统总览（CPU/内存/磁盘/健康）
- `GET /api/monitor/knowledge` – 知识库统计
- `GET /api/monitor/system` – 系统指标（CPU/内存/磁盘/网络/运行时间）
- `GET /api/monitor/status` – 快速健康状态概要
- `GET /api/monitor/history` – 检索历史统计
- `GET /api/monitor/sessions` – 历史会话列表

### 数据库导入 (`/api/db-import`，仅 `public` 用户可用)
- `POST /api/db-import/tables` – 获取数据库表列表
- `POST /api/db-import/fields` – 获取表的字段列表
- `POST /api/db-import/preview` – 预览导入效果（前 N 条）
- `POST /api/db-import/check-dir` – 检查目标目录是否存在及文件数量
- `POST /api/db-import/execute` – 执行导入（SSE 流式推送进度）

## 🗂️ 项目结构
```
sirchmunk-burrow/
├── app/
│   ├── routers/           # 路由模块
│   │   ├── files.py       # 文件管理
│   │   ├── pages.py       # 页面渲染
│   │   ├── search.py      # 检索代理
│   │   ├── monitor.py     # 监控代理
│   │   └── db_import.py   # 数据库导入
│   ├── static/            # 静态资源（JS/CSS）
│   ├── templates/         # Jinja2 模板
│   ├── config.py          # 配置读取
│   ├── dir_cache.py       # 目录缓存
│   ├── sirchmunk_client.py # Sirchmunk HTTP 客户端
│   └── application.py     # FastAPI 应用初始化
├── tests/                 # 测试用例
├── main.py               # 服务入口
├── pyproject.toml        # 项目配置与依赖
├── uv.lock               # 依赖锁文件
├── .env.example          # 环境变量示例
└── README.md             # 本文档
```

## 🧪 开发指南

### 运行测试
```bash
pytest
```

### 代码检查与格式化
```bash
ruff check .          # 检查
ruff format .         # 格式化
```

### 添加依赖
```bash
uv add <package>      # 生产依赖
uv add --group dev <package>  # 开发依赖
```

## 🔒 安全说明

- 路径穿越防护：所有用户输入路径均经过 `Path.resolve()` 与 `startswith` 校验，防止访问 `DOCS_ROOT` 之外的目录。
- SQL 注入防护：数据库导入功能对用户提供的 WHERE 子句进行关键字黑名单过滤（`DROP`、`ALTER`、`DELETE` 等），并仅允许 `SELECT` 查询。
- 环境隔离：敏感配置（数据库密码、服务地址）通过 `.env` 文件管理，不进入版本控制。

## 📄 许可证

本项目采用 [MIT License](LICENSE)。

---

**Sirchmunk Burrow** – 让文档管理、检索与监控更简单。