"""Read-only desktop backend for hermes-swarm (/api/plugins/hermes-swarm).

Mounted by the dashboard plugin loader from ``dashboard/manifest.json``. It only
reads the plugin's own SQLite board (``$HERMES_HOME/plugin-data/hermes-swarm/swarm.db``)
in read-only mode; it writes nothing and imports no Hermes core module.

Disclosure (rule 13): reads the plugin's own data file; no network calls, no
credentials, no writes.
"""

from __future__ import annotations

import json
import os
import sqlite3
from pathlib import Path
from typing import Any

from fastapi import APIRouter

router = APIRouter()


def _db_path() -> Path:
    home = os.environ.get("HERMES_HOME", "").strip()
    base = Path(home) if home else Path.home() / ".hermes"
    return base / "plugin-data" / "hermes-swarm" / "swarm.db"


def _connect() -> sqlite3.Connection | None:
    path = _db_path()
    if not path.is_file():
        return None
    try:
        con = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=2.0)
        con.row_factory = sqlite3.Row
        return con
    except sqlite3.Error:
        return None


def _rows(con: sqlite3.Connection, sql: str, params: tuple[Any, ...] = ()) -> list[dict]:
    try:
        return [dict(row) for row in con.execute(sql, params).fetchall()]
    except sqlite3.Error:
        return []


@router.get("/board")
def board(swarm: str = "", since: int = 0, limit: int = 50) -> dict:
    """Board tail, roster, mention summary and the swarm list (read-only)."""
    con = _connect()
    if con is None:
        return {"available": False, "swarms": [], "swarm": None, "posts": [], "roster": []}
    try:
        swarms = _rows(
            con,
            "SELECT id, task, status, conv_key, session_id, created_at, updated_at"
            " FROM swarms ORDER BY created_at DESC LIMIT 20",
        )
        if not swarms:
            return {"available": True, "swarms": [], "swarm": None, "posts": [], "roster": []}
        chosen = swarm or swarms[0]["id"]
        info = next((s for s in swarms if s["id"] == chosen), None)
        if info is None:
            info = _rows(con, "SELECT id, task, status, conv_key, session_id, created_at, updated_at"
                              " FROM swarms WHERE id=?", (chosen,))
            info = info[0] if info else None
        page = max(1, min(int(limit or 50), 200))
        if since and since > 0:
            posts = _rows(
                con,
                "SELECT seq, author, text, mentions, hop_depth, created_at FROM posts"
                " WHERE swarm_id=? AND seq>? ORDER BY seq LIMIT ?",
                (chosen, int(since), page),
            )
        else:
            posts = list(reversed(_rows(
                con,
                "SELECT seq, author, text, mentions, hop_depth, created_at FROM ("
                " SELECT * FROM posts WHERE swarm_id=? ORDER BY seq DESC LIMIT ?) ORDER BY seq DESC",
                (chosen, page),
            )))
        for post in posts:
            try:
                post["mentions"] = json.loads(post.get("mentions") or "[]")
            except ValueError:
                post["mentions"] = []
        roster = _rows(
            con,
            "SELECT name, role, state, grp, model_pin, worktree_mode, branch, hop_depth"
            " FROM members WHERE swarm_id=? ORDER BY id",
            (chosen,),
        )
        pending = _rows(con, "SELECT COUNT(*) AS n FROM deliveries WHERE swarm_id=?", (chosen,))
        # Mention edges: author -> mention target pairs observed on the board.
        edges: dict[str, int] = {}
        for post in _rows(con, "SELECT author, mentions FROM posts WHERE swarm_id=?", (chosen,)):
            try:
                targets = json.loads(post["mentions"] or "[]")
            except ValueError:
                targets = []
            for target in targets:
                key = f"{post['author']} -> @{target}"
                edges[key] = edges.get(key, 0) + 1
        return {
            "available": True,
            "swarms": swarms,
            "swarm": info,
            "posts": posts,
            "roster": roster,
            "pending_deliveries": pending[0]["n"] if pending else 0,
            "mentions": [{"edge": k, "count": v} for k, v in sorted(edges.items(), key=lambda kv: -kv[1])],
        }
    finally:
        con.close()
