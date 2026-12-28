"""Append-only swarm board on SQLite (WAL) with versioned migrations.

The database lives in the plugin's ``services.data_dir`` and survives restarts.
Every handoff is a public post with a monotonic ``#seq`` number.
"""

from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
import uuid
from pathlib import Path

from . import states

SCHEMA_VERSION = 2


def _read_proc_start(pid: int) -> str:
    """Process start-time token from /proc/<pid>/stat (field 22), '' if unknown."""
    try:
        raw = Path(f"/proc/{int(pid)}/stat").read_text(encoding="utf-8")
    except Exception:
        return ""
    # comm (field 2) can contain spaces and parentheses; split after the last ')'.
    try:
        tail = raw.rsplit(")", 1)[1].split()
        return tail[19] if len(tail) > 19 else ""
    except Exception:
        return ""


def current_process_identity() -> tuple[int, str]:
    """(pid, start-time token) identifying this host process across PID reuse."""
    pid = os.getpid()
    return pid, _read_proc_start(pid)


def process_is_alive(pid: int, start_token: str = "") -> bool:
    """Whether *pid* (optionally matched by /proc start token) still exists."""
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return False
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        pass  # exists but owned by another user
    except Exception:
        return False
    if start_token:
        actual = _read_proc_start(pid)
        if actual and actual != start_token:
            return False  # PID was reused by a different process
    return True

# Ordered migrations; index 0 creates schema version 1. Each entry is a list of
# SQL statements executed in one transaction, then meta.schema_version is bumped.
MIGRATIONS: list[list[str]] = [
    [
        """CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)""",
        """CREATE TABLE IF NOT EXISTS swarms (
            id TEXT PRIMARY KEY,
            conv_key TEXT NOT NULL DEFAULT '',
            session_id TEXT NOT NULL DEFAULT '',
            session_key TEXT NOT NULL DEFAULT '',
            task TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'running',
            cwd TEXT NOT NULL DEFAULT '',
            created_at REAL NOT NULL,
            updated_at REAL NOT NULL
        )""",
        """CREATE TABLE IF NOT EXISTS members (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            swarm_id TEXT NOT NULL REFERENCES swarms(id),
            name TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'worker',
            grp TEXT NOT NULL DEFAULT '',
            state TEXT NOT NULL DEFAULT 'active',
            brief TEXT NOT NULL DEFAULT '',
            owns TEXT NOT NULL DEFAULT '',
            avoid TEXT NOT NULL DEFAULT '',
            done_when TEXT NOT NULL DEFAULT '',
            model_pin TEXT NOT NULL DEFAULT '',
            worktree_mode TEXT NOT NULL DEFAULT 'share',
            worktree_path TEXT NOT NULL DEFAULT '',
            branch TEXT NOT NULL DEFAULT '',
            base_branch TEXT NOT NULL DEFAULT '',
            subagent_id TEXT NOT NULL DEFAULT '',
            child_session_id TEXT NOT NULL DEFAULT '',
            child_conv_key TEXT NOT NULL DEFAULT '',
            hop_depth INTEGER NOT NULL DEFAULT 0,
            created_at REAL NOT NULL,
            updated_at REAL NOT NULL,
            UNIQUE (swarm_id, name)
        )""",
        """CREATE TABLE IF NOT EXISTS posts (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            swarm_id TEXT NOT NULL REFERENCES swarms(id),
            author TEXT NOT NULL,
            text TEXT NOT NULL,
            mentions TEXT NOT NULL DEFAULT '[]',
            hop_depth INTEGER NOT NULL DEFAULT 0,
            created_at REAL NOT NULL
        )""",
        """CREATE TABLE IF NOT EXISTS deliveries (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            swarm_id TEXT NOT NULL REFERENCES swarms(id),
            target TEXT NOT NULL,
            kind TEXT NOT NULL,
            payload TEXT NOT NULL DEFAULT '',
            hop_depth INTEGER NOT NULL DEFAULT 0,
            post_seq INTEGER,
            created_at REAL NOT NULL
        )""",
        """CREATE TABLE IF NOT EXISTS events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            swarm_id TEXT NOT NULL,
            member TEXT NOT NULL DEFAULT '',
            kind TEXT NOT NULL,
            detail TEXT NOT NULL DEFAULT '',
            created_at REAL NOT NULL
        )""",
        "CREATE INDEX IF NOT EXISTS idx_posts_swarm ON posts (swarm_id, seq)",
        "CREATE INDEX IF NOT EXISTS idx_members_swarm ON members (swarm_id)",
        "CREATE INDEX IF NOT EXISTS idx_members_child ON members (child_session_id)",
        "CREATE INDEX IF NOT EXISTS idx_members_child_conv ON members (child_conv_key)",
        "CREATE INDEX IF NOT EXISTS idx_swarms_conv ON swarms (conv_key)",
        "CREATE INDEX IF NOT EXISTS idx_deliveries_swarm ON deliveries (swarm_id, id)",
    ],
    [
        # v2: optional kanban card binding (swarm ⇄ kanban bridge, 0.2.0).
        # Both columns default to '' so existing rows survive the upgrade.
        "ALTER TABLE swarms ADD COLUMN card_id TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE swarms ADD COLUMN board_slug TEXT NOT NULL DEFAULT ''",
    ],
]


class SwarmExists(ValueError):
    """Raised when a conversation already has a non-stopped swarm."""

    def __init__(self, swarm_id: str):
        super().__init__(f"swarm {swarm_id} is already active in this conversation")
        self.swarm_id = swarm_id


def _now() -> float:
    return time.time()


def new_swarm_id() -> str:
    return uuid.uuid4().hex[:12]


class Board:
    """Thread-safe SQLite board. One connection, WAL, guarded by an RLock."""

    def __init__(self, path: Path):
        self._path = Path(path)
        self._path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._owner = current_process_identity()
        self._db = sqlite3.connect(str(self._path), check_same_thread=False)
        self._db.row_factory = sqlite3.Row
        self._db.execute("PRAGMA busy_timeout=5000")
        self._db.execute("PRAGMA journal_mode=WAL")
        self._db.execute("PRAGMA foreign_keys=ON")
        try:
            self._migrate()
        except Exception:
            self._db.close()
            raise

    # -- schema -----------------------------------------------------------

    def _migrate(self) -> None:
        with self._lock:
            has_meta = self._db.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='meta'"
            ).fetchone()
            current = 0
            if has_meta:
                row = self._db.execute(
                    "SELECT value FROM meta WHERE key='schema_version'"
                ).fetchone()
                current = int(row["value"]) if row else 0
            if current > SCHEMA_VERSION:
                raise RuntimeError(
                    f"swarm.db schema {current} is newer than this plugin ({SCHEMA_VERSION})"
                )
            for version in range(current, SCHEMA_VERSION):
                with self._db:
                    for statement in MIGRATIONS[version]:
                        try:
                            self._db.execute(statement)
                        except sqlite3.OperationalError as exc:
                            # SQLite ADD COLUMN has no IF NOT EXISTS. Tolerate a
                            # column a prior partial run already added so a lost
                            # meta version still recovers cleanly (idempotent).
                            if "duplicate column name" not in str(exc):
                                raise
                    self._db.execute(
                        "INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)",
                        (str(version + 1),),
                    )
            # Owner leases live in a side table created with IF NOT EXISTS, so
            # it is safe on every schema version (it predates the v2 bump).
            with self._db:
                self._db.execute(
                    """CREATE TABLE IF NOT EXISTS member_owners (
                        swarm_id TEXT NOT NULL,
                        name TEXT NOT NULL,
                        pid INTEGER NOT NULL DEFAULT 0,
                        proc_start TEXT NOT NULL DEFAULT '',
                        updated_at REAL NOT NULL DEFAULT 0,
                        PRIMARY KEY (swarm_id, name)
                    )"""
                )

    @property
    def schema_version(self) -> int:
        with self._lock:
            row = self._db.execute(
                "SELECT value FROM meta WHERE key='schema_version'"
            ).fetchone()
            return int(row["value"]) if row else 0

    def close(self) -> None:
        with self._lock:
            self._db.close()

    # -- swarms -----------------------------------------------------------

    def create_swarm(
        self, *, conv_key: str, session_id: str, session_key: str, task: str, cwd: str,
        swarm_id: str | None = None, card_id: str = "", board_slug: str = "",
    ) -> dict:
        swarm_id = swarm_id or new_swarm_id()
        now = _now()
        with self._lock:
            # Check-and-insert under the board lock: two concurrent /swarm starts in
            # one conversation must never produce two running swarms.
            if conv_key:
                existing = self._db.execute(
                    "SELECT id FROM swarms WHERE conv_key=? AND status != 'stopped' LIMIT 1",
                    (conv_key,),
                ).fetchone()
                if existing is not None:
                    raise SwarmExists(str(existing["id"]))
            with self._db:
                self._db.execute(
                    "INSERT INTO swarms (id, conv_key, session_id, session_key, task, status, cwd,"
                    " card_id, board_slug, created_at, updated_at)"
                    " VALUES (?,?,?,?,?, 'running', ?,?,?,?,?)",
                    (swarm_id, conv_key, session_id, session_key, task, cwd,
                     card_id, board_slug, now, now),
                )
        created = self.swarm(swarm_id)
        assert created is not None
        return created

    def swarm(self, swarm_id: str) -> dict | None:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM swarms WHERE id=?", (swarm_id,)
            ).fetchone()
            return dict(row) if row else None

    def swarm_by_conv(self, conv_key: str, *, include_stopped: bool = False) -> dict | None:
        """Newest swarm whose coordinator conversation is *conv_key*.

        Only a running swarm by default; ``include_stopped`` is for the relay, which
        still has to drain stop/land deliveries queued by /swarm stop.
        """
        if not conv_key:
            return None
        with self._lock:
            if include_stopped:
                rows = self._db.execute(
                    "SELECT * FROM swarms WHERE conv_key=? ORDER BY created_at DESC",
                    (conv_key,),
                ).fetchall()
                return self._pick_with_pending([dict(r) for r in rows])
            row = self._db.execute(
                "SELECT * FROM swarms WHERE conv_key=? AND status != 'stopped'"
                " ORDER BY created_at DESC LIMIT 1",
                (conv_key,),
            ).fetchone()
            return dict(row) if row else None

    def _pick_with_pending(self, rows: list[dict]) -> dict | None:
        """Choose the newest swarm, but keep a stopped swarm with pending deliveries first.

        A second swarm may be started in the same conversation right after
        ``/swarm stop`` queued stop deliveries for the first one. Those queued
        stops are still undelivered work for the old swarm, so relay must keep
        selecting it until its queue is drained instead of stranding them behind
        the new swarm row.
        """
        if not rows:
            return None
        for candidate in rows:
            if candidate["status"] != "stopped":
                continue
            has_pending = self._db.execute(
                "SELECT 1 FROM deliveries WHERE swarm_id=? LIMIT 1",
                (candidate["id"],),
            ).fetchone()
            if has_pending is not None:
                return candidate
        return rows[0]

    def swarm_by_coordinator_session(
        self, session_id: str, *, include_stopped: bool = False
    ) -> dict | None:
        if not session_id:
            return None
        with self._lock:
            if include_stopped:
                rows = self._db.execute(
                    "SELECT * FROM swarms WHERE session_id=? ORDER BY created_at DESC",
                    (session_id,),
                ).fetchall()
                return self._pick_with_pending([dict(r) for r in rows])
            row = self._db.execute(
                "SELECT * FROM swarms WHERE session_id=? AND status != 'stopped'"
                " ORDER BY created_at DESC LIMIT 1",
                (session_id,),
            ).fetchone()
            return dict(row) if row else None

    def swarm_by_member_session(self, session_id: str, conv_key: str = "") -> dict | None:
        if not session_id and not conv_key:
            return None
        with self._lock:
            row = self._db.execute(
                "SELECT s.* FROM swarms s JOIN members m ON m.swarm_id = s.id"
                " WHERE (m.child_session_id=? AND m.child_session_id != '')"
                "    OR (m.child_conv_key=? AND m.child_conv_key != '')"
                " ORDER BY m.created_at DESC LIMIT 1",
                (session_id, conv_key),
            ).fetchone()
            return dict(row) if row else None

    def update_swarm_session(self, swarm_id: str, session_id: str) -> None:
        with self._lock, self._db:
            self._db.execute(
                "UPDATE swarms SET session_id=?, updated_at=? WHERE id=?",
                (session_id, _now(), swarm_id),
            )

    def running_swarms(self) -> list[dict]:
        with self._lock:
            rows = self._db.execute(
                "SELECT * FROM swarms WHERE status='running' ORDER BY created_at"
            ).fetchall()
            return [dict(row) for row in rows]

    def set_swarm_status(self, swarm_id: str, status: str) -> None:
        with self._lock, self._db:
            self._db.execute(
                "UPDATE swarms SET status=?, updated_at=? WHERE id=?",
                (status, _now(), swarm_id),
            )

    def set_swarm_card(self, swarm_id: str, card_id: str, board_slug: str = "") -> None:
        """Bind (or clear) the kanban card this swarm reports to."""
        with self._lock, self._db:
            self._db.execute(
                "UPDATE swarms SET card_id=?, board_slug=?, updated_at=? WHERE id=?",
                (card_id, board_slug, _now(), swarm_id),
            )

    # -- members ----------------------------------------------------------

    def add_member(
        self, swarm_id: str, name: str, *, role: str = "worker", grp: str = "",
        brief: str = "", owns: str = "", avoid: str = "", done_when: str = "",
        model_pin: str = "", worktree_mode: str = "share", state: str = states.ACTIVE,
    ) -> dict:
        now = _now()
        with self._lock, self._db:
            self._db.execute(
                "INSERT INTO members (swarm_id, name, role, grp, state, brief, owns,"
                " avoid, done_when, model_pin, worktree_mode, created_at, updated_at)"
                " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (swarm_id, name, role, grp, state, brief, owns, avoid, done_when,
                 model_pin, worktree_mode, now, now),
            )
            self._db.execute(
                "INSERT INTO events (swarm_id, member, kind, detail, created_at)"
                " VALUES (?,?,?,?,?)",
                (swarm_id, name, "added", role, now),
            )
        if state == states.ACTIVE:
            self._stamp_owner(swarm_id, name)
        created = self.member(swarm_id, name)
        assert created is not None
        return created

    # -- owner leases ----------------------------------------------------

    def _stamp_owner(self, swarm_id: str, name: str) -> None:
        pid, start = self._owner
        with self._lock, self._db:
            self._db.execute(
                "INSERT OR REPLACE INTO member_owners"
                " (swarm_id, name, pid, proc_start, updated_at) VALUES (?,?,?,?,?)",
                (swarm_id, name, int(pid), start, _now()),
            )

    def _clear_owner(self, swarm_id: str, name: str) -> None:
        with self._lock, self._db:
            self._db.execute(
                "DELETE FROM member_owners WHERE swarm_id=? AND name=?",
                (swarm_id, name),
            )

    def member_owner(self, swarm_id: str, name: str) -> tuple[int, str] | None:
        """(pid, proc_start) of the host process that owns an ACTIVE member."""
        with self._lock:
            row = self._db.execute(
                "SELECT pid, proc_start FROM member_owners WHERE swarm_id=? AND name=?",
                (swarm_id, name),
            ).fetchone()
            if row is None:
                return None
            return int(row["pid"]), str(row["proc_start"] or "")

    def member(self, swarm_id: str, name: str) -> dict | None:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM members WHERE swarm_id=? AND name=?", (swarm_id, name)
            ).fetchone()
            return dict(row) if row else None

    def member_by_child_session(self, session_id: str, conv_key: str = "") -> dict | None:
        if not session_id and not conv_key:
            return None
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM members WHERE (child_session_id=? AND child_session_id != '')"
                " OR (child_conv_key=? AND child_conv_key != '')"
                " ORDER BY created_at DESC LIMIT 1",
                (session_id, conv_key),
            ).fetchone()
            return dict(row) if row else None

    def members(self, swarm_id: str) -> list[dict]:
        with self._lock:
            rows = self._db.execute(
                "SELECT * FROM members WHERE swarm_id=? ORDER BY id", (swarm_id,)
            ).fetchall()
            return [dict(row) for row in rows]

    def live_members(self, swarm_id: str) -> list[dict]:
        return [m for m in self.members(swarm_id) if states.is_live(m["state"])]

    def set_member_state(self, swarm_id: str, name: str, state: str, reason: str = "",
                         *, _event: bool = True) -> dict:
        # The read-check-update must be one critical section: a concurrent kill and
        # child-finish hook otherwise can overwrite a tombstone with WAITING.
        with self._lock:
            member = self.member(swarm_id, name)
            if member is None:
                raise KeyError(f"no member @{name} in swarm {swarm_id}")
            if member["state"] != state:
                states.check_transition(member["state"], state)
            with self._db:
                self._db.execute(
                    "UPDATE members SET state=?, updated_at=? WHERE swarm_id=? AND name=?",
                    (state, _now(), swarm_id, name),
                )
                if _event and member["state"] != state:
                    self._db.execute(
                        "INSERT INTO events (swarm_id, member, kind, detail, created_at)"
                        " VALUES (?,?,?,?,?)",
                        (swarm_id, name, f"state:{member['state']}->{state}", reason, _now()),
                    )
            if state == states.ACTIVE:
                self._stamp_owner(swarm_id, name)
            elif states.is_terminal(state):
                self._clear_owner(swarm_id, name)
            updated = self.member(swarm_id, name)
        assert updated is not None
        return updated

    def bind_child(self, swarm_id: str, name: str, *, subagent_id: str = "",
                   child_session_id: str = "", child_conv_key: str = "") -> None:
        with self._lock, self._db:
            self._db.execute(
                "UPDATE members SET subagent_id=CASE WHEN ?!='' THEN ? ELSE subagent_id END,"
                " child_session_id=?, child_conv_key=?, updated_at=?"
                " WHERE swarm_id=? AND name=?",
                (subagent_id, subagent_id, child_session_id, child_conv_key, _now(), swarm_id, name),
            )
        self._stamp_owner(swarm_id, name)

    def set_worktree(self, swarm_id: str, name: str, *, path: str, branch: str, mode: str,
                     base_branch: str = "") -> None:
        with self._lock, self._db:
            self._db.execute(
                "UPDATE members SET worktree_path=?, branch=?, worktree_mode=?, base_branch=?,"
                " updated_at=? WHERE swarm_id=? AND name=?",
                (path, branch, mode, base_branch, _now(), swarm_id, name),
            )

    def set_model_pin(self, swarm_id: str, name: str, model: str) -> None:
        with self._lock, self._db:
            self._db.execute(
                "UPDATE members SET model_pin=?, updated_at=? WHERE swarm_id=? AND name=?",
                (model, _now(), swarm_id, name),
            )

    def set_hop_depth(self, swarm_id: str, name: str, depth: int) -> None:
        with self._lock, self._db:
            self._db.execute(
                "UPDATE members SET hop_depth=?, updated_at=? WHERE swarm_id=? AND name=?",
                (depth, _now(), swarm_id, name),
            )

    # -- posts ------------------------------------------------------------

    def post(
        self, swarm_id: str, author: str, text: str, *,
        mentions: list[str] | None = None, hop_depth: int = 0,
    ) -> int:
        with self._lock, self._db:
            cursor = self._db.execute(
                "INSERT INTO posts (swarm_id, author, text, mentions, hop_depth, created_at)"
                " VALUES (?,?,?,?,?,?)",
                (swarm_id, author, text, json.dumps(mentions or []), hop_depth, _now()),
            )
            self._db.execute(
                "UPDATE swarms SET updated_at=? WHERE id=?", (_now(), swarm_id)
            )
            return int(cursor.lastrowid or 0)

    def posts(self, swarm_id: str, *, since: int | None = None, limit: int = 50) -> list[dict]:
        with self._lock:
            if since is not None:
                rows = self._db.execute(
                    "SELECT * FROM posts WHERE swarm_id=? AND seq>? ORDER BY seq LIMIT ?",
                    (swarm_id, since, limit),
                ).fetchall()
            else:
                rows = self._db.execute(
                    "SELECT * FROM (SELECT * FROM posts WHERE swarm_id=? ORDER BY seq DESC"
                    " LIMIT ?) ORDER BY seq",
                    (swarm_id, limit),
                ).fetchall()
            result = []
            for row in rows:
                item = dict(row)
                item["mentions"] = json.loads(item["mentions"])
                result.append(item)
            return result

    def post_by_seq(self, seq: int) -> dict | None:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM posts WHERE seq=?", (seq,)
            ).fetchone()
            if row is None:
                return None
            item = dict(row)
            item["mentions"] = json.loads(item["mentions"])
            return item

    def last_post_at(self, swarm_id: str) -> float | None:
        with self._lock:
            row = self._db.execute(
                "SELECT MAX(created_at) AS t FROM posts WHERE swarm_id=?", (swarm_id,)
            ).fetchone()
            return float(row["t"]) if row and row["t"] is not None else None

    # -- deliveries (queued spawn/wake/steer/stop/notify/land for the relay) ---

    def queue_delivery(
        self, swarm_id: str, target: str, kind: str, *,
        payload: str = "", hop_depth: int = 0, post_seq: int | None = None,
    ) -> int:
        with self._lock, self._db:
            cursor = self._db.execute(
                "INSERT INTO deliveries (swarm_id, target, kind, payload, hop_depth,"
                " post_seq, created_at) VALUES (?,?,?,?,?,?,?)",
                (swarm_id, target, kind, payload, hop_depth, post_seq, _now()),
            )
            return int(cursor.lastrowid or 0)

    def pending_deliveries(self, swarm_id: str) -> list[dict]:
        with self._lock:
            rows = self._db.execute(
                "SELECT * FROM deliveries WHERE swarm_id=? ORDER BY id", (swarm_id,)
            ).fetchall()
            return [dict(row) for row in rows]

    def delete_delivery(self, delivery_id: int) -> None:
        with self._lock:
            with self._db:
                row = self._db.execute(
                    "SELECT * FROM deliveries WHERE id=?", (delivery_id,)
                ).fetchone()
                self._db.execute("DELETE FROM deliveries WHERE id=?", (delivery_id,))
            if row is None:
                return
            # Consuming a wake/steer delivery persists its relay depth on the
            # target member. In nested-call auto mode tools.py does this after a
            # successful delegate_task; in handoff mode the delivery is deleted
            # before the coordinator calls delegate_task natively, so the depth
            # must be recorded here or the hop cap stops binding.
            kind = row["kind"]
            if kind not in ("wake", "steer"):
                return
            swarm_id, target = row["swarm_id"], row["target"]
            member = self.member(swarm_id, target)
            if member is None or not member.get("subagent_id"):
                return
            if kind == "wake":
                # A successful auto wake already moved WAITING->ACTIVE and set
                # the depth; only an undelivered handoff/failed wake is WAITING.
                if member["state"] != states.WAITING:
                    return
            else:
                # steer is admitted only while ACTIVE (guards discard others).
                if member["state"] != states.ACTIVE:
                    return
            self.set_hop_depth(swarm_id, target, int(row["hop_depth"] or 0))

    # -- events -----------------------------------------------------------

    def record_event(self, swarm_id: str, kind: str, *, member: str = "", detail: str = "") -> None:
        with self._lock, self._db:
            self._db.execute(
                "INSERT INTO events (swarm_id, member, kind, detail, created_at)"
                " VALUES (?,?,?,?,?)",
                (swarm_id, member, kind, detail, _now()),
            )

    def events(self, swarm_id: str, limit: int = 100) -> list[dict]:
        with self._lock:
            rows = self._db.execute(
                "SELECT * FROM events WHERE swarm_id=? ORDER BY id DESC LIMIT ?",
                (swarm_id, limit),
            ).fetchall()
            return [dict(row) for row in rows]
