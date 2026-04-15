# Sirchmunk Burrow

> **内网部署 无复杂权限严重 须知！！**

> **FastAPI 前端代理** —— 为 [Sirchmunk](https://github.com/modelscope/sirchmunk) 提供**文件管理、知识检索与系统监控**
> 的一体化工作台。

Sirchmunk Burrow 是一个高性能 Web 应用，基于 FastAPI 构建。它作为 Sirchmunk 服务的代理层，实现了多用户文档管理、智能检索代理、实时系统监控以及
MySQL 数据批量导入等核心功能。特别优化了路径转换（本地 ↔ Docker）、目录缓存机制及 WebSocket 透明代理，确保前端体验流畅且性能高效。

---

## ✨ 核心特性

- **多用户隔离工作区**：每个用户（如 `public`、`alice`、`bob`）拥有独立文档目录，支持自动创建。
- **高效文件管理**：
    - 上传、下载、预览、删除、新建目录。
    - 服务端分页、排序（名称/大小/时间）、模糊搜索。
    - 智能目录缓存（`.dirmap.json`），大幅提升列表性能（避免重复 `scandir`）。
- **智能知识检索**：
    - 支持 `FAST`（快速）、`DEEP`（深度）、`FILENAME_ONLY`（仅文件名）三种模式。
    - HTTP REST（`/api/search`、`/api/search/stream`）与 **WebSocket 代理**（`/api/search/ws`）双模式。
    - 自动转换路径（本地 SMB 路径 → Docker 容器路径），前端无需关心后端挂载。
    - 从检索日志智能提取出处文件，并提供点击预览。
- **实时系统监控**：LLM Token 用量、CPU/内存/磁盘、知识库统计、检索历史、会话列表等，采用赛博朋克风格仪表盘。
- **数据库导入**（仅 `public` 用户）：
    - 从 MySQL 表批量生成 `{id}.txt` 文件，支持 WHERE/ORDER/LIMIT 条件。
    - 流式进度推送 + 预览功能 + 智能字段顺序记录。
- **响应式前端**：Jinja2 模板 + 原生 JS/CSS，左侧树状目录、右侧检索面板、虚拟滚动列表。
- **安全防护**：路径穿越防御、SQL 注入黑名单过滤、权限隔离（非 public 用户无法修改公共库）。

---

## 🏗️ 技术栈

- **后端**：FastAPI + Uvicorn（ASGI）
- **异步客户端**：httpx + websockets
- **数据库**：aiomysql（仅导入功能）
- **模板/静态**：Jinja2 + StaticFiles
- **缓存与工具**：aiofiles、python-dotenv、python-multipart
- **质量保障**：pytest（含 asyncio）、ruff（lint + format）、uv（依赖管理）
- **Python 版本**：>= 3.11

---

## 🚀 快速开始

### 1. 克隆与安装

```bash
git clone <repository-url>
cd sirchmunk-burrow

# 使用 uv（推荐）创建环境
curl -LsSf https://astral.sh/uv/install.sh | sh
uv venv
source .venv/bin/activate    # Windows: .venv\Scripts\activate
uv pip install -e .
```

### 2. 配置环境变量

```bash
cp .env.example .env
```

编辑 `.env`（关键参数）：

```env
# 本机文档根目录（推荐使用 SMB 映射或本地路径）
DOCS_ROOT=Z:/docs

# Sirchmunk Docker 容器内挂载路径（用于路径转换）
DOCKER_DOCS_ROOT=/mnt/docs

# Sirchmunk 服务地址
SIRCHMUNK_BASE_URL=http://localhost:8584

# 数据库导入配置（仅 public 用户）
DB_HOST=localhost
DB_PORT=3306
DB_USER=root
DB_PASSWORD=yourpassword
DB_NAME=yourdb
```

> **路径转换说明**：Burrow 会自动将本地路径（如 `Z:/docs/public/xxx`）转换为 Docker 路径（如 `/mnt/docs/public/xxx`），详见
`app/config.py:to_docker_path()`。

### 3. 启动服务

```bash
python main.py
```

服务默认运行于 **http://127.0.0.1:8000**。

### 4. 访问入口

- **首页**：`http://localhost:8000/` —— 输入用户名进入工作台
- **用户工作台**：`http://localhost:8000/{username}`（示例：`/public`、`/alice`）
- **监控面板**：`http://localhost:8000/{username}/monitor`

---

## ⚙️ 配置与核心机制

### 用户目录结构

- `DOCS_ROOT/{username}/` 为每个用户的根目录。
- `public` 为共享知识库，支持数据库导入。
- 首次访问自动创建目录 + 缓存。

### 目录缓存机制（`.dirmap.json`）

- 每个目录独立维护缓存，记录直接子条目（不递归）。
- **更新策略**：
    - 首次访问 / 缓存失效 → 全量 `scandir` 构建。
    - 上传/新建/删除 → **增量更新**（仅修改一条记录）。
    - 数据库批量导入 → 导入后全量重建。
- 极大提升高文件量目录的列表速度。

详见 `app/dir_cache.py`。

### WebSocket 检索代理

前端直连 Burrow 的 `/api/search/ws`，Burrow 负责：

- 路径转换（本地 → Docker）。
- 转发到 Sirchmunk 的 `ws://.../api/v1/chat`。
- 从 `search_log` 中解析出处文件（正则匹配文件名），并推送给前端实现点击预览。

详见 `app/routers/search.py`。

### 安全机制

- **路径防护**：所有路径经 `Path.resolve()` + `startswith` 严格校验。
- **SQL 防护**：WHERE 子句黑名单过滤（DROP/DELETE/UPDATE 等），仅允许 SELECT。
- **权限控制**：非 public 用户无法上传/删除公共库内容。

---

## 📡 API 概览

### 文件管理 (`/api/files/{username}`)

- `GET /list` —— 分页列表（支持排序、搜索、缓存优先）
- `GET /tree` —— 目录树（用于左侧栏）
- `POST /upload`、`POST /mkdir`、`GET /preview`、`GET /download`、`DELETE /delete`

### 检索代理 (`/api/search`)

- `POST /`、`POST /stream` —— 同步/流式搜索
- `GET /status` —— 服务健康
- `WS /ws` —— **推荐的主力接口**（路径自动转换 + 出处文件提取）

### 监控代理 (`/api/monitor`)

- `/llm`、`/overview`、`/knowledge`、`/system`、`/status`、`/history`、`/sessions`

### 数据库导入 (`/api/db-import` — 仅 public)

- `/tables`、`/fields`、`/preview`、`/check-dir`、`/execute`（SSE 进度流）

---

## 🗂️ 项目结构

```
sirchmunk-burrow/
├── app/
│   ├── routers/
│   │   ├── files.py       # 文件管理 + 缓存联动
│   │   ├── search.py      # 检索 + WS 代理 + 出处提取
│   │   ├── monitor.py     # 监控 API 转发
│   │   ├── db_import.py   # MySQL 导入 + 进度流 + SQL 过滤
│   │   └── pages.py       # Jinja2 页面渲染
│   ├── static/
│   │   ├── css/style.css
│   │   └── js/app.js      # 前端主逻辑（树、列表、WS 检索、DB 导入）
│   ├── templates/         # HTML 模板（workspace、monitor、index）
│   ├── config.py          # Settings + 路径转换
│   ├── dir_cache.py       # 目录缓存核心逻辑
│   ├── sirchmunk_client.py # httpx 封装（HTTP/监控）
│   └── application.py     # FastAPI 应用实例
├── tests/                 # 单元测试
├── main.py                # 入口（uvicorn + logging）
├── pyproject.toml         # 项目元数据、依赖、ruff/pytest 配置
├── .env.example
├── LICENSE
└── README.md
```

---

## 🧪 开发与测试

```bash
# 测试
pytest

# 代码检查与格式化
ruff check .
ruff format .

# 添加依赖
uv add <package>              # 生产依赖
uv add --group dev <package>  # 开发依赖
```

**推荐开发流程**：

1. 修改后运行 `ruff format . && ruff check .`
2. 确保缓存更新逻辑与路径转换测试通过。
3. 前端修改主要集中在 `app/static/js/app.js` 和模板文件。

---

## 🔒 安全与生产注意事项

- **生产部署**：建议使用 `uvicorn` + supervisor / Docker，启用 HTTPS。
- **目录权限**：确保 Burrow 进程有 `DOCS_ROOT` 的读写权限。
- **性能**：高并发场景下可调整 `uvicorn` worker 数；监控磁盘 I/O（缓存机制已大幅缓解）。
- **日志**：所有关键操作（导入、检索、缓存重建）均有结构化日志输出。

---

## 📄 许可证

本项目采用 [MIT License](LICENSE)。

---

**Sirchmunk Burrow** —— 让**文档管理、智能检索、系统监控**融为一体，助力知识工作高效化。

如需贡献、报告问题或获取更多 Sirchmunk 相关信息，请参考项目仓库。