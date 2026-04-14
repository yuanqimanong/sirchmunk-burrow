"""数据库导入 API - 仅 public 用户可用.

从指定数据库表读取记录, 每条记录生成一个 {id}.txt 文件,
内容格式:
    field_a: xxx
    field_b: xxx
"""

import asyncio
import json
import logging
import os
import re

import aiomysql
from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from app.config import settings
from app.dir_cache import invalidate as invalidate_dir_cache

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/db-import", tags=["db-import"])


# ---------------------------------------------------------------------------
# 请求模型
# ---------------------------------------------------------------------------


class DbConnectRequest(BaseModel):
    host: str = ""
    port: int = 0
    user: str = ""
    password: str = ""
    db_name: str = ""


class DbTablesRequest(DbConnectRequest):
    pass


class DbFieldsRequest(DbConnectRequest):
    table: str


class DbPreviewRequest(DbConnectRequest):
    table: str
    id_field: str
    fields: list[str]
    limit: int = 5
    where_clause: str = ""


class DbImportRequest(DbConnectRequest):
    table: str
    id_field: str
    fields: list[str]
    target_dir: str = ""
    where_clause: str = ""


# ---------------------------------------------------------------------------
# 数据库连接
# ---------------------------------------------------------------------------


def _conn_kwargs(body: DbConnectRequest) -> dict:
    """合并前端传入值与 .env 默认值, 返回 aiomysql.connect 参数."""
    return {
        "host": body.host or settings.DB_HOST,
        "port": body.port or settings.DB_PORT,
        "user": body.user or settings.DB_USER,
        "password": body.password or settings.DB_PASSWORD,
        "db": body.db_name or settings.DB_NAME,
        "charset": "utf8mb4",
    }


async def _get_conn(body: DbConnectRequest) -> aiomysql.Connection:
    """创建一个异步 MySQL 连接, 失败时抛 HTTPException."""
    kw = _conn_kwargs(body)
    try:
        return await aiomysql.connect(**kw)
    except Exception as exc:
        logger.error("DB connect failed: %s", exc)
        raise HTTPException(status_code=502, detail=f"数据库连接失败: {exc}") from exc


# ---------------------------------------------------------------------------
# WHERE 子句解析
# ---------------------------------------------------------------------------


_DANGEROUS_KEYWORDS = re.compile(
    r"\b(DROP|ALTER|TRUNCATE|DELETE|UPDATE|INSERT|REPLACE|CREATE|GRANT|REVOKE|EXEC|EXECUTE|CALL)\b",
    re.IGNORECASE,
)


def _parse_where_clause(raw: str) -> tuple[str, str]:
    """Parse user-provided WHERE clause and optional LIMIT/ORDER BY.

    Returns:
        (where_sql, limit_clause)
        where_sql starts with " WHERE ..." or is empty string.
        limit_clause is e.g. "LIMIT 100" or empty string.

    Raises HTTPException on dangerous input.
    """
    clause = raw.strip().rstrip(";")
    if not clause:
        return "", ""

    # 拒绝危险 SQL 关键字
    if _DANGEROUS_KEYWORDS.search(clause):
        raise HTTPException(status_code=400, detail="WHERE 条件包含不允许的 SQL 关键字")

    # 提取 LIMIT 和 ORDER BY 部分
    limit_clause = ""
    limit_match = re.search(r"\b(LIMIT\s+\d+(?:\s*,\s*\d+)?)\s*$", clause, re.IGNORECASE)
    if limit_match:
        limit_clause = limit_match.group(1).strip()
        clause = clause[: limit_match.start()].strip()

    order_match = re.search(r"\b(ORDER\s+BY\s+.+?)\s*$", clause, re.IGNORECASE)
    order_clause = ""
    if order_match:
        order_clause = order_match.group(1).strip()
        clause = clause[: order_match.start()].strip()

    # 组装 where_sql
    where_sql = ""
    if clause:
        # 移除用户可能输入的前缀 WHERE
        if clause.upper().startswith("WHERE "):
            clause = clause[6:].strip()
        where_sql = f" WHERE {clause}"

    # ORDER BY 附加到 where_sql 后面
    if order_clause:
        where_sql += f" {order_clause}"

    return where_sql, limit_clause


# ---------------------------------------------------------------------------
# API
# ---------------------------------------------------------------------------


@router.post("/tables")
async def list_tables(body: DbTablesRequest):
    """获取数据库中所有表名."""
    conn = await _get_conn(body)
    try:
        async with conn.cursor() as cur:
            await cur.execute("SHOW TABLES")
            rows = await cur.fetchall()
        tables = [r[0] for r in rows]
        kw = _conn_kwargs(body)
        return {"tables": tables, "db": kw["db"]}
    finally:
        conn.close()


@router.post("/fields")
async def list_fields(body: DbFieldsRequest):
    """获取指定表的字段列表."""
    conn = await _get_conn(body)
    try:
        async with conn.cursor() as cur:
            safe_table = body.table.replace("`", "")
            await cur.execute(f"SHOW COLUMNS FROM `{safe_table}`")
            rows = await cur.fetchall()
        fields = [r[0] for r in rows]
        return {"table": body.table, "fields": fields}
    finally:
        conn.close()


@router.post("/preview")
async def preview_import(body: DbPreviewRequest):
    """预览生成效果: 读取前 N 条, 展示将要生成的文件内容."""
    table = body.table.replace("`", "")
    id_col = body.id_field.replace("`", "")
    cols = [c.replace("`", "") for c in body.fields]
    select_cols = [f"`{id_col}`"] + [f"`{c}`" for c in cols if c != id_col]

    where_sql, limit_clause = _parse_where_clause(body.where_clause)

    conn = await _get_conn(body)
    try:
        async with conn.cursor(aiomysql.DictCursor) as cur:
            # 预览时优先使用用户指定的 LIMIT，否则用 body.limit
            if limit_clause:
                sql = f"SELECT {', '.join(select_cols)} FROM `{table}`{where_sql} {limit_clause}"
            else:
                sql = f"SELECT {', '.join(select_cols)} FROM `{table}`{where_sql} LIMIT %s"
            if limit_clause:
                await cur.execute(sql)
            else:
                await cur.execute(sql, (body.limit,))
            rows = await cur.fetchall()

        # 统计总行数
        async with conn.cursor() as cur2:
            await cur2.execute(f"SELECT COUNT(*) FROM `{table}`{where_sql}")
            (total,) = await cur2.fetchone()

        previews = []
        for row in rows:
            file_id = row.get(id_col, "unknown")
            lines = [f"{field}: {row.get(field, '')}" for field in cols]
            previews.append({"filename": f"{file_id}.txt", "content": "\n".join(lines)})

        return {"previews": previews, "total_rows": total}
    finally:
        conn.close()


class CheckDirRequest(BaseModel):
    target_dir: str = ""


@router.post("/check-dir")
async def check_dir(body: CheckDirRequest):
    """检查目标目录是否已存在以及其中的文件数量."""
    public_dir = settings.user_dir("public")
    target = (public_dir / body.target_dir).resolve()
    if not str(target).startswith(str(public_dir.resolve())):
        raise HTTPException(status_code=403, detail="目标目录不合法")
    if not target.exists() or not target.is_dir():
        return {"exists": False, "file_count": 0}
    count = sum(1 for e in os.scandir(target) if e.is_file())
    return {"exists": True, "file_count": count}


@router.post("/execute")
async def execute_import(body: DbImportRequest):
    """执行导入: 读取表数据, 每条记录写一个 txt, 通过 SSE 流式推送进度."""
    public_dir = settings.user_dir("public")
    target = (public_dir / body.target_dir).resolve()
    if not str(target).startswith(str(public_dir.resolve())):
        raise HTTPException(status_code=403, detail="目标目录不合法")
    target.mkdir(parents=True, exist_ok=True)

    table = body.table.replace("`", "")
    id_col = body.id_field.replace("`", "")
    cols = [c.replace("`", "") for c in body.fields]
    select_cols = [f"`{id_col}`"] + [f"`{c}`" for c in cols if c != id_col]

    where_sql, limit_clause = _parse_where_clause(body.where_clause)

    # 先查询数据放内存, 然后流式写文件推送进度
    conn = await _get_conn(body)
    try:
        async with conn.cursor(aiomysql.DictCursor) as cur:
            sql = f"SELECT {', '.join(select_cols)} FROM `{table}`{where_sql}"
            if limit_clause:
                sql += f" {limit_clause}"
            await cur.execute(sql)
            rows = await cur.fetchall()
    finally:
        conn.close()

    total = len(rows)
    batch_size = max(1, total // 100) if total > 50 else 1  # 每批推送一次

    async def _event_stream():
        """SSE 事件流: 每写完一批推送 progress, 最后推送 done."""
        created = 0
        for i, row in enumerate(rows):
            file_id = row.get(id_col, "unknown")
            lines = [f"{field}: {row.get(field, '')}" for field in cols]
            content = "\n".join(lines)
            file_path = target / f"{file_id}.txt"
            file_path.write_text(content, encoding="utf-8")
            created += 1

            # 每 batch_size 条或最后一条时推送进度
            if created % batch_size == 0 or created == total:
                payload = json.dumps(
                    {"type": "progress", "created": created, "total": total},
                    ensure_ascii=False,
                )
                yield f"data: {payload}\n\n"
                # 让出事件循环以便实际发送
                await asyncio.sleep(0)

        # 导入完成，重建目标目录的缓存
        public_root = settings.user_dir("public").resolve()
        invalidate_dir_cache(target, public_root)
        logger.info(
            "Imported %d rows from %s.%s to %s (cache rebuilt)",
            created, _conn_kwargs(body)["db"], table, target,
        )

        # 完成事件
        done_payload = json.dumps(
            {"type": "done", "created": created, "total": total, "target": str(target)},
            ensure_ascii=False,
        )
        yield f"data: {done_payload}\n\n"

    return StreamingResponse(
        _event_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
