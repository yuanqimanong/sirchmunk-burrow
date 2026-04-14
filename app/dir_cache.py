"""目录缓存 — 为每个目录维护 .dirmap.json 避免每次 scandir + stat。

每个目录内部各自存放一个 .dirmap.json，只记录该目录的**直接子条目**
（不递归子目录），与兄弟/祖先目录的缓存互不影响：

    public/
      articles/
        .dirmap.json   ← 只含 articles/ 下的文件列表
        1.txt
        2.txt
      news/
        .dirmap.json   ← 只含 news/ 下的文件列表
        a.txt

格式:
{
  "version": 3,
  "built_at": 1719999999.123,
  "dir_rel": "articles",
  "entries": [
    {"name": "1.txt", "rel_path": "articles/1.txt", "is_dir": false, "size": 1234, "mtime": 1719999999.0},
    ...
  ]
}

缓存写入时机:
  ① 首次浏览（cache miss）→ 全量 scandir 并写入
  ② 上传文件     → 增量: 只追加/更新该 1 条
  ③ 删除文件     → 增量: 只移除该 1 条
  ④ 新建子目录   → 增量: 追加 1 条 is_dir=true
  ⑤ 删除子目录   → 增量: 移除该 1 条
  ⑥ 数据库批量导入 → 导入结束后全量重建 1 次
"""

import json
import logging
import os
import time
from pathlib import Path

logger = logging.getLogger(__name__)

CACHE_FILENAME = ".dirmap.json"
CACHE_VERSION = 3


def _cache_path(directory: Path) -> Path:
    return directory / CACHE_FILENAME


def _dir_rel(directory: Path, user_root: Path) -> str:
    """计算目录相对于 user_root 的路径前缀，如 'articles' 。"""
    try:
        return str(directory.relative_to(user_root)).replace("\\", "/")
    except ValueError:
        return ""


# =========================================================================
#  全量构建（首次 miss / 批量导入后）
# =========================================================================

def build_cache(directory: Path, user_root: Path) -> list[dict]:
    """全量扫描 directory，写入 .dirmap.json，返回 entries 列表。"""
    dir_prefix = _dir_rel(directory, user_root)
    entries: list[dict] = []

    try:
        with os.scandir(directory) as it:
            for entry in it:
                if entry.name == CACHE_FILENAME:
                    continue
                try:
                    stat = entry.stat(follow_symlinks=False)
                    is_dir = entry.is_dir(follow_symlinks=False)
                    rel = (dir_prefix + "/" + entry.name).lstrip("/")
                    entries.append({
                        "name": entry.name,
                        "rel_path": rel,
                        "is_dir": is_dir,
                        "size": stat.st_size if not is_dir else 0,
                        "mtime": stat.st_mtime,
                    })
                except OSError:
                    continue
    except OSError as exc:
        logger.warning("build_cache scandir failed for %s: %s", directory, exc)
        return entries

    _write_cache(directory, dir_prefix, entries)
    return entries


def _write_cache(directory: Path, dir_rel: str, entries: list[dict]) -> None:
    """将 entries 序列化写入 .dirmap.json 。"""
    cache_data = {
        "version": CACHE_VERSION,
        "built_at": time.time(),
        "dir_rel": dir_rel,
        "entries": entries,
    }
    cp = _cache_path(directory)
    try:
        cp.write_text(
            json.dumps(cache_data, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )
    except OSError as exc:
        logger.warning("write_cache failed for %s: %s", directory, exc)


# =========================================================================
#  读取
# =========================================================================

def read_cache(directory: Path) -> list[dict] | None:
    """读取缓存，成功返回 entries 列表，否则返回 None。"""
    cp = _cache_path(directory)
    if not cp.is_file():
        return None
    try:
        raw = cp.read_text(encoding="utf-8")
        data = json.loads(raw)
        if data.get("version") != CACHE_VERSION:
            return None
        entries = data.get("entries")
        if not isinstance(entries, list):
            return None
        return entries
    except (OSError, json.JSONDecodeError, KeyError) as exc:
        logger.debug("read_cache failed for %s: %s", directory, exc)
        return None


def get_entries(directory: Path, user_root: Path) -> list[dict]:
    """优先读缓存，miss 则全量构建（同时写入缓存供下次用）。"""
    entries = read_cache(directory)
    if entries is not None:
        return entries
    return build_cache(directory, user_root)


# =========================================================================
#  增量更新（单条追加 / 更新 / 移除，避免全量重建）
# =========================================================================

def _ensure_entries(directory: Path, user_root: Path) -> tuple[list[dict], str]:
    """确保拿到当前 entries 和 dir_rel，如果没缓存则先建。"""
    entries = read_cache(directory)
    dir_rel = _dir_rel(directory, user_root)
    if entries is None:
        entries = build_cache(directory, user_root)
    return entries, dir_rel


def add_entry(directory: Path, user_root: Path, name: str, is_dir: bool,
              size: int = 0, mtime: float = 0.0) -> None:
    """增量：向缓存追加或更新一条记录（上传文件 / 新建子目录后调用）。"""
    entries, dir_rel = _ensure_entries(directory, user_root)
    rel_path = (dir_rel + "/" + name).lstrip("/")

    # 如果同名已存在，替换之
    entries = [e for e in entries if e["name"] != name]
    entries.append({
        "name": name,
        "rel_path": rel_path,
        "is_dir": is_dir,
        "size": size,
        "mtime": mtime,
    })
    _write_cache(directory, dir_rel, entries)


def remove_entry(directory: Path, user_root: Path, name: str) -> None:
    """增量：从缓存移除一条记录（删除文件 / 删除子目录后调用）。"""
    entries, dir_rel = _ensure_entries(directory, user_root)
    entries = [e for e in entries if e["name"] != name]
    _write_cache(directory, dir_rel, entries)


# =========================================================================
#  全量失效（数据库批量导入后调用）
# =========================================================================

def invalidate(directory: Path, user_root: Path) -> None:
    """全量重建指定目录的缓存。仅在批量导入等大量文件变更后使用。"""
    build_cache(directory, user_root)
