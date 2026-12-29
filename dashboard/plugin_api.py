"""Read-only desktop backend for hermes-swarm (/api/plugins/hermes-swarm).

Mounted by the dashboard plugin loader from ``dashboard/manifest.json``. It only
reads the plugin's own SQLite board in read-only mode; it writes nothing and
imports no Hermes core module.

The board database is resolved for the ACTIVE PROFILE through the public
dashboard services surface (``DashboardServices.services.data_dir``, which
already points at ``<active profile>/plugin-data/hermes-swarm``). Only when no
active profile is resolvable — for example a standalone import of this module
for route inspection — does it fall back to
``$HERMES_HOME/plugin-data/hermes-swarm/swarm.db`` (or ``~/.hermes/...``).

Response surface (all additive; pre-existing keys/shapes are unchanged):
- ``events``           newest-first lifecycle events (id/member/kind/detail/
                       created_at), default 100, ``events_limit`` query param
                       clamped to 1..500. Ids are monotonic so the pane can
                       cursor them across polls (independent of ``since``,
                       which cursors post seqs).
- ``pending``          queued delivery targets [{target, kind, queued_at}]
                       alongside the unchanged ``pending_deliveries`` count.
- ``reserved_names``   sorted routing reserved names (all/coordinator/monitor/
                       user).
- ``mention_targets``  {token: "member"|"unborn"|"broadcast"|"token"} computed
                       read-time against the roster + routing rules so the
                       pane can drop prose false-positives authoritatively.
- roster rows carry ``brief``/``owns``/``avoid``/``done_when`` ("" when null).

Disclosure (rule 13): reads the plugin's own data file; no network calls, no
credentials, no writes.
"""

from __future__ import annotations

import importlib.util
import json
import os
import re
import sqlite3
import sys
from pathlib import Path
from typing import Any

from fastapi import APIRouter

PLUGIN_ID = "hermes-swarm"
DB_FILENAME = "swarm.db"


def _load_plugin_helper(filename: str, alias: str) -> Any:
    """Load a pure helper module from the plugin's own package BY PATH.

    The dashboard loader imports this file standalone, so ``hermes_swarm`` may
    not be on ``sys.path``. ``routing.py`` and ``dispatch.py`` are stdlib-only
    (re/json/dataclasses) — no Hermes core, no side effects. Returns None when
    the file is missing/unreadable; callers fall back to mirrored constants.
    """
    path = Path(__file__).resolve().parent.parent / "hermes_swarm" / filename
    try:
        spec = importlib.util.spec_from_file_location(alias, path)
        if spec is None or spec.loader is None:
            return None
        module = importlib.util.module_from_spec(spec)
        # Register before exec: dataclasses (routing.Route) resolves
        # cls.__module__ through sys.modules on Python 3.14+.
        sys.modules[alias] = module
        try:
            spec.loader.exec_module(module)
        except Exception:
            sys.modules.pop(alias, None)
            return None
        return module
    except Exception:
        return None


_ROUTING = _load_plugin_helper("routing.py", "_hermes_swarm_dashboard_routing")
_DISPATCH = _load_plugin_helper("dispatch.py", "_hermes_swarm_dashboard_dispatch")

if _ROUTING is not None:
    RESERVED_NAMES = frozenset(_ROUTING.RESERVED_NAMES)
    _MENTION_RE = _ROUTING.MENTION_RE
    _resolve_groups = _ROUTING.resolve_groups
    _addressable_text = getattr(_ROUTING, "_addressable_text", None) or (lambda text: text or "")
else:  # mirrors of hermes_swarm/routing.py (keep in sync)
    RESERVED_NAMES = frozenset({"coordinator", "all", "user", "monitor"})
    _MENTION_RE = re.compile(r"(?<![\w.-])@([a-zA-Z0-9_-]+)")

    def _resolve_groups(token: str, members: list[dict]) -> list[str]:
        names = [m["name"] for m in members if m.get("grp") == token]
        if names:
            return names
        return [
            m["name"] for m in members
            if m["name"].startswith(token + "-") and m["name"][len(token) + 1:].isdigit()
        ]

    def _addressable_text(text: str) -> str:
        return text or ""

if _DISPATCH is not None:
    _MARKER_RE = _DISPATCH.MARKER_RE
    _NAME_RE = _DISPATCH.NAME_RE
else:  # mirrors of hermes_swarm/dispatch.py (keep in sync)
    _MARKER_RE = re.compile(r"\[swarm:([a-f0-9]{6,32})\s+@([a-zA-Z0-9_-]+)\]")
    _NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}\Z")

_RESERVED_LIST = sorted(RESERVED_NAMES)

# Prose shield for *free-form coordinator text* only (never for roster members
# or authoritative dispatch records): placeholders from BOARD_PROTOCOL
# ("use @name, @group, ...") and the mechanism noun "@mention" observed in
# coordinator prose ("@mention routing", "public @mention").
_PROSE_STOPWORDS = frozenset({"name", "group", "mention"})
# "[swarm:id @name]"-style template spans are prose, not dispatch markers;
# real markers (hex swarm id) are kept and count as announcements.
_PSEUDO_MARKER_RE = re.compile(r"\[swarm:[^\]\n]*\]")
# CLI file arguments ("curl --data-binary @file") are not addresses.
_CLI_ARG_RE = re.compile(r"--[A-Za-z0-9][\w-]*\s+$")


def _fallback_profile_home() -> Path:
    home = os.environ.get("HERMES_HOME", "").strip()
    return Path(home) if home else Path.home() / ".hermes"


def _db_path(services: Any = None) -> Path:
    """Board DB path for the active profile, with a HERMES_HOME fallback.

    ``services`` is the public SDK ``Services`` object for the profile the
    dashboard request acts for. Its ``data_dir`` is the plugin's own data
    directory under that profile. If no services are available (or the data
    directory cannot be resolved), use ``$HERMES_HOME`` only.
    """
    data_dir: Path | None = None
    if services is not None:
        try:
            data_dir = Path(services.data_dir)
        except Exception:
            data_dir = None
        if data_dir is None:
            try:
                data_dir = Path(services.profile_home) / "plugin-data" / PLUGIN_ID
            except Exception:
                data_dir = None
    if data_dir is None:
        data_dir = _fallback_profile_home() / "plugin-data" / PLUGIN_ID
    return data_dir / DB_FILENAME


def _services_for(dashboard: Any) -> Any:
    """The request's public SDK services, or None when no profile is bound.

    ``DashboardServices.services`` is a property that raises ``RuntimeError``
    when the route is exercised without a mounted host (standalone route
    inspection); a loosely-wired host with a ``services()`` method also works.
    """
    try:
        servable = getattr(dashboard, "services", None)
        if servable is None:
            return None
        if callable(servable):
            servable = servable()
        return servable
    except Exception:
        return None


def _connect(path: Path) -> sqlite3.Connection | None:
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


_ROSTER_OPTIONAL_COLUMNS = ("child_session_id", "subagent_id", "worktree_path")


def _roster_sql(con: sqlite3.Connection) -> str:
    """Roster SELECT with the optional id columns selected additively.

    ``child_session_id``/``subagent_id``/``worktree_path`` exist in the live
    schema (board.py:93-97) but not in legacy/hand-built DBs; missing columns
    are projected as ``NULL`` (null-safe, no schema migration or write), while
    present columns are returned as-is (SQLite NULL -> None).
    """
    present = {row.get("name") for row in _rows(con, "PRAGMA table_info(members)")}
    extra = "".join(
        f", {col}" if col in present else f", NULL AS {col}"
        for col in _ROSTER_OPTIONAL_COLUMNS
    )
    return (
        "SELECT name, role, state, grp, model_pin, worktree_mode, branch, hop_depth,"
        " COALESCE(brief, '') AS brief, COALESCE(owns, '') AS owns,"
        " COALESCE(avoid, '') AS avoid, COALESCE(done_when, '') AS done_when"
        + extra
        + " FROM members WHERE swarm_id=? ORDER BY id"
    )


def _announced_from_events(con: sqlite3.Connection, swarm_id: str) -> set[str]:
    """Names the plugin itself dispatched/woke (authoritative announcements).

    Covers member rows named by ``added``/``dispatch:*``/``child:*``/``relay:*``
    events plus the ``names=a,b`` detail list of multi-worker ``dispatch:ok``.
    """
    announced: set[str] = set()
    rows = _rows(
        con,
        "SELECT member, kind, detail FROM events WHERE swarm_id=?"
        " AND (kind='added' OR kind LIKE 'dispatch:%' OR kind LIKE 'child:%'"
        " OR kind LIKE 'relay:%')",
        (swarm_id,),
    )
    for row in rows:
        name = (row.get("member") or "").strip()
        if name and _NAME_RE.match(name):
            announced.add(name)
        detail = row.get("detail") or ""
        if row.get("kind") == "dispatch:ok" and "names=" in detail:
            for part in detail.split("names=", 1)[1].split(","):
                part = part.strip()
                if part and _NAME_RE.match(part):
                    announced.add(part)
    return announced


def _tokens_from_posts(post_rows: list[dict]) -> tuple[set[str], set[str]]:
    """(all mention tokens, announcement tokens) observed on the board.

    Announcements come from real dispatch markers in any post, plus tokens in
    coordinator posts (plan/handoff text) after the prose shield: quoted/code
    spans (routing's own masking), template markers, protocol placeholders and
    CLI file arguments never announce a worker.
    """
    all_tokens: set[str] = set()
    announced: set[str] = set()
    for row in post_rows:
        try:
            targets = json.loads(row.get("mentions") or "[]")
        except ValueError:
            targets = []
        targets = [t for t in targets if isinstance(t, str)]
        all_tokens.update(targets)
        text = row.get("text") or ""
        for match in _MARKER_RE.finditer(text):
            announced.add(match.group(2))
        if row.get("author") != "coordinator" or not targets:
            continue
        masked = _PSEUDO_MARKER_RE.sub(
            lambda m: m.group(0) if _MARKER_RE.fullmatch(m.group(0)) else " " * len(m.group(0)),
            _addressable_text(text),
        )
        wanted = set(targets)
        for match in _MENTION_RE.finditer(masked):
            token = match.group(1)
            if token not in wanted or token in _PROSE_STOPWORDS:
                continue
            if _CLI_ARG_RE.search(masked[max(0, match.start() - 48):match.start()]):
                continue
            announced.add(token)
    return all_tokens, announced


def _classify_targets(roster: list[dict], all_tokens: set[str], announced: set[str]) -> dict[str, str]:
    """Classify every observed mention token for the pane (additive read-time map).

    member    — roster member, reserved participant (coordinator/user/monitor)
                or a pool/group token resolving to live members.
    broadcast — ``all``.
    unborn    — announced (dispatch record or shielded coordinator text) but
                not in the roster yet.
    token     — anything else: prose false-positive, safe to drop.
    """
    names = {m["name"] for m in roster}
    kinds: dict[str, str] = {}
    for token in sorted(all_tokens | announced):
        if token == "all":
            kinds[token] = "broadcast"
        elif token in names or token in RESERVED_NAMES:
            kinds[token] = "member"
        elif _resolve_groups(token, roster):
            kinds[token] = "member"
        elif token in announced:
            kinds[token] = "unborn"
        else:
            kinds[token] = "token"
    return kinds


def _empty_board(available: bool) -> dict:
    """Unavailable / no-swarm response with the full additive key set."""
    return {
        "available": available, "swarms": [], "swarm": None, "posts": [], "roster": [],
        "events": [], "pending": [], "reserved_names": list(_RESERVED_LIST), "mention_targets": {},
    }


def _board_impl(services: Any, swarm: str = "", since: int = 0, limit: int = 50,
                events_limit: int = 100) -> dict:
    """Board tail, roster, mention summary, events and the swarm list (read-only)."""
    con = _connect(_db_path(services))
    if con is None:
        return _empty_board(False)
    try:
        swarms = _rows(
            con,
            "SELECT id, task, status, conv_key, session_id, created_at, updated_at"
            " FROM swarms ORDER BY created_at DESC LIMIT 20",
        )
        if not swarms:
            return _empty_board(True)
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
        roster = _rows(con, _roster_sql(con), (chosen,))
        pending = _rows(con, "SELECT COUNT(*) AS n FROM deliveries WHERE swarm_id=?", (chosen,))
        # Lifecycle events (mirrors Board.events(), board.py:648-654): newest
        # first, bounded; monotonic ids let the pane cursor across polls.
        ev_page = max(1, min(int(events_limit), 500))
        events = _rows(
            con,
            "SELECT id, member, kind, detail, created_at FROM events"
            " WHERE swarm_id=? ORDER BY id DESC LIMIT ?",
            (chosen, ev_page),
        )
        # Queued delivery targets alongside the unchanged count (BACKEND-4).
        pending_targets = _rows(
            con,
            "SELECT target, kind, created_at AS queued_at FROM deliveries"
            " WHERE swarm_id=? ORDER BY id",
            (chosen,),
        )
        # Mention edges: author -> mention target pairs observed on the board.
        all_post_rows = _rows(con, "SELECT author, mentions, text FROM posts WHERE swarm_id=?", (chosen,))
        edges: dict[str, int] = {}
        for post in all_post_rows:
            try:
                targets = json.loads(post["mentions"] or "[]")
            except ValueError:
                targets = []
            for target in targets:
                key = f"{post['author']} -> @{target}"
                edges[key] = edges.get(key, 0) + 1
        all_tokens, announced = _tokens_from_posts(all_post_rows)
        announced |= _announced_from_events(con, chosen)
        mention_targets = _classify_targets(roster, all_tokens, announced)
        return {
            "available": True,
            "swarms": swarms,
            "swarm": info,
            "posts": posts,
            "roster": roster,
            "pending_deliveries": pending[0]["n"] if pending else 0,
            "mentions": [{"edge": k, "count": v} for k, v in sorted(edges.items(), key=lambda kv: -kv[1])],
            "events": events,
            "pending": pending_targets,
            "reserved_names": list(_RESERVED_LIST),
            "mention_targets": mention_targets,
        }
    finally:
        con.close()


class _SwarmDashboardBackend:
    """Dashboard backend bound to the requesting profile's SDK services."""

    def build_router(self, dashboard: Any) -> APIRouter:
        routes = APIRouter()

        @routes.get("/board")
        def board(swarm: str = "", since: int = 0, limit: int = 50, events_limit: int = 100) -> dict:
            """Board tail, roster, mention summary, events and the swarm list (read-only)."""
            return _board_impl(_services_for(dashboard), swarm=swarm, since=since, limit=limit,
                               events_limit=events_limit)

        return routes


dashboard_backend = _SwarmDashboardBackend()