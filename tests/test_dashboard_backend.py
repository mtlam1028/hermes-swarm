"""Tests: dashboard /board backend upgrades (BACKEND-1/2/3/4, eval SPEC 2026-12-29).

Covers: events exposure (present/ordered/limited/cursorable, empty + missing DB),
null-safe roster brief fields, mention target_kind classification (member /
unborn / broadcast / token incl. prose shields), pending delivery targets, and
the read-only / additive-shape guarantees.
"""

from __future__ import annotations

import hashlib
import importlib
import importlib.util
import os
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import support

PKG = support.PKG
Board = PKG.board.Board


def _load_dashboard_api():
    """Load dashboard/plugin_api.py by path (same module name as test_dashboard_path)."""
    name = "hermes_swarm_dashboard_plugin_api_under_test"
    if name in sys.modules:
        return sys.modules[name]
    path = support.ROOT / "dashboard" / "plugin_api.py"
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


DASH = _load_dashboard_api()


class _FakeServices:
    def __init__(self, *, data_dir: Path, profile_home: Path):
        self._data_dir = data_dir
        self._profile_home = profile_home

    @property
    def data_dir(self) -> Path:
        return self._data_dir

    @property
    def profile_home(self) -> Path:
        return self._profile_home


class _FakeDashboard:
    def __init__(self, services):
        self._services = services

    @property
    def services(self):
        if isinstance(self._services, Exception):
            raise self._services
        return self._services


def _endpoint(root: Path):
    services = _FakeServices(data_dir=root / "plugin-data" / "hermes-swarm", profile_home=root)
    router = DASH.dashboard_backend.build_router(_FakeDashboard(services))
    route = next(r for r in router.routes if getattr(r, "path", "") == "/board")
    return route.endpoint


class _BackendTest(unittest.TestCase):
    """Fixture base: a real swarm.db under a temp profile home."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        data_dir = self.root / "plugin-data" / "hermes-swarm"
        data_dir.mkdir(parents=True)
        self.db_path = data_dir / "swarm.db"
        self.board = Board(self.db_path)
        self.addCleanup(self.board.close)
        self.swarm_id = "swarm-t"
        self.board.create_swarm(
            conv_key="conv-t", session_id="session-t", session_key="",
            task="t task", cwd="/tmp", swarm_id=self.swarm_id,
        )
        self.endpoint = _endpoint(self.root)

    def _add_worker(self, name: str, **kwargs):
        self.board.add_member(self.swarm_id, name, **kwargs)

    def _post(self, author: str, text: str, mentions: list[str]):
        return self.board.post(self.swarm_id, author, text, mentions=mentions)

    def _event(self, kind: str, member: str = "", detail: str = ""):
        self.board.record_event(self.swarm_id, kind, member=member, detail=detail)


class EventsTests(_BackendTest):
    """BACKEND-1: events in /board."""

    def test_events_present_keys_values_newest_first(self):
        self._event("swarm:started", detail="conv-t")
        self._event("added", member="w", detail="worker")
        self._event("child:started", member="w", detail="sa-1")
        answer = self.endpoint()
        events = answer["events"]
        self.assertEqual(len(events), 3)
        for event in events:
            self.assertEqual(set(event.keys()), {"id", "member", "kind", "detail", "created_at"})
        ids = [e["id"] for e in events]
        self.assertEqual(ids, sorted(ids, reverse=True))
        self.assertEqual([e["kind"] for e in events], ["child:started", "added", "swarm:started"])
        self.assertEqual(events[0]["member"], "w")
        self.assertEqual(events[0]["detail"], "sa-1")
        self.assertIsInstance(events[0]["created_at"], float)

    def test_events_scoped_to_chosen_swarm(self):
        self.board.create_swarm(
            conv_key="conv-o", session_id="session-o", session_key="",
            task="other task", cwd="/tmp", swarm_id="swarm-o",
        )
        self._event("added", member="mine")
        self.board.record_event("swarm-o", "added", member="theirs")
        answer = self.endpoint(swarm="swarm-o")
        self.assertEqual([e["member"] for e in answer["events"]], ["theirs"])
        answer = self.endpoint()  # newest swarm by created_at wins by default
        self.assertIn(answer["swarm"]["id"], ("swarm-t", "swarm-o"))
        for event in answer["events"]:
            self.assertNotEqual(event["member"], "theirs" if answer["swarm"]["id"] == "swarm-t" else "mine")

    def test_events_default_limit_100(self):
        for i in range(150):
            self._event("state:active->waiting", member="w", detail=str(i))
        events = self.endpoint()["events"]
        self.assertEqual(len(events), 100)
        self.assertEqual(events[0]["detail"], "149")
        self.assertEqual(events[-1]["detail"], "50")

    def test_events_limit_param(self):
        for i in range(20):
            self._event("added", member="w", detail=str(i))
        events = self.endpoint(events_limit=7)["events"]
        self.assertEqual(len(events), 7)
        self.assertEqual(events[0]["detail"], "19")

    def test_events_limit_capped_at_500(self):
        for i in range(520):
            self._event("added", member="w", detail=str(i))
        events = self.endpoint(events_limit=9999)["events"]
        self.assertEqual(len(events), 500)
        self.assertEqual(events[0]["detail"], "519")

    def test_events_limit_floor_at_1(self):
        self._event("added", member="a")
        self._event("added", member="b")
        for bad in (0, -5):
            events = self.endpoint(events_limit=bad)["events"]
            self.assertEqual(len(events), 1)
            self.assertEqual(events[0]["member"], "b")

    def test_events_empty_swarm(self):
        answer = self.endpoint()
        self.assertEqual(answer["events"], [])
        self.assertEqual(answer["pending"], [])
        self.assertEqual(answer["mention_targets"], {})

    def test_events_missing_db(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            endpoint = _endpoint(root)
            with mock.patch.dict(os.environ, {"HERMES_HOME": str(root / "also-empty")}):
                answer = endpoint()
        self.assertFalse(answer["available"])
        self.assertEqual(answer["events"], [])
        self.assertEqual(answer["pending"], [])
        self.assertEqual(answer["mention_targets"], {})
        self.assertEqual(answer["reserved_names"], ["all", "coordinator", "monitor", "user"])

    def test_events_db_without_swarms(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            data_dir = root / "plugin-data" / "hermes-swarm"
            data_dir.mkdir(parents=True)
            board = Board(data_dir / "swarm.db")
            board.close()
            answer = _endpoint(root)()
        self.assertTrue(answer["available"])
        self.assertEqual(answer["events"], [])
        self.assertEqual(answer["roster"], [])

    def test_event_ids_monotonic_cursoring(self):
        self._event("added", member="w")
        first = self.endpoint()["events"]
        cursor = first[0]["id"]
        self._event("relay:wake", member="w", detail="post #1")
        second = self.endpoint()["events"]
        self.assertGreater(second[0]["id"], cursor)
        fresh = [e for e in second if e["id"] > cursor]
        self.assertEqual(len(fresh), 1)
        self.assertEqual(fresh[0]["kind"], "relay:wake")

    def test_since_cursors_posts_not_events(self):
        seq1 = self._post("coordinator", "first", [])
        self._event("added", member="w")
        self._post("coordinator", "second @w", ["w"])
        answer = self.endpoint(since=seq1)
        self.assertEqual([p["text"] for p in answer["posts"]], ["second @w"])
        self.assertEqual(len(answer["events"]), 1)  # events unaffected by post cursor

    def test_readonly_connection_rejects_writes(self):
        self._event("added", member="w")
        self.board.close()
        hashes = {}
        for suffix in ("", "-wal", "-shm"):
            path = Path(str(self.db_path) + suffix)
            if path.exists():
                hashes[suffix] = hashlib.sha256(path.read_bytes()).hexdigest()
        con = DASH._connect(self.db_path)
        self.assertIsNotNone(con)
        try:
            with self.assertRaises(sqlite3.OperationalError):
                con.execute(
                    "INSERT INTO events (swarm_id, member, kind, detail, created_at)"
                    " VALUES ('x', '', 'k', '', 0)"
                )
        finally:
            con.close()
        self.endpoint()
        for suffix, digest in hashes.items():
            path = Path(str(self.db_path) + suffix)
            self.assertEqual(hashlib.sha256(path.read_bytes()).hexdigest(), digest)

    def test_existing_response_shape_unchanged(self):
        self._add_worker("w", brief="do things", owns="tests/", avoid="desktop/", done_when="green")
        self._post("coordinator", "hi @w", ["w"])
        self.board.queue_delivery(self.swarm_id, "w", "wake", post_seq=1)
        answer = self.endpoint()
        self.assertEqual(
            set(answer.keys()),
            {"available", "swarms", "swarm", "posts", "roster", "pending_deliveries", "mentions",
             "events", "pending", "reserved_names", "mention_targets"},
        )
        self.assertTrue(answer["available"])
        self.assertEqual(answer["swarm"]["id"], self.swarm_id)
        self.assertEqual(answer["swarm"]["task"], "t task")
        self.assertEqual(
            set(answer["swarm"].keys()),
            {"id", "task", "status", "conv_key", "session_id", "created_at", "updated_at"},
        )
        self.assertEqual(len(answer["posts"]), 1)
        post = answer["posts"][0]
        self.assertEqual(set(post.keys()), {"seq", "author", "text", "mentions", "hop_depth", "created_at"})
        self.assertEqual(post["mentions"], ["w"])
        self.assertEqual(answer["pending_deliveries"], 1)
        self.assertEqual(answer["mentions"], [{"edge": "coordinator -> @w", "count": 1}])
        row = answer["roster"][0]
        self.assertEqual(
            list(row.keys())[:8],
            ["name", "role", "state", "grp", "model_pin", "worktree_mode", "branch", "hop_depth"],
        )
        self.assertEqual(row["name"], "w")
        self.assertEqual(row["role"], "worker")
        self.assertEqual(row["state"], "active")


class RosterBriefTests(_BackendTest):
    """BACKEND-3: brief/owns/avoid/done_when on roster rows."""

    def test_brief_fields_roundtrip(self):
        self._add_worker(
            "w", brief="audit the pane", owns="desktop/plugin.js",
            avoid="dashboard/", done_when="tests green", grp="fix",
        )
        row = self.endpoint()["roster"][0]
        self.assertEqual(row["brief"], "audit the pane")
        self.assertEqual(row["owns"], "desktop/plugin.js")
        self.assertEqual(row["avoid"], "dashboard/")
        self.assertEqual(row["done_when"], "tests green")
        self.assertEqual(row["grp"], "fix")

    def test_brief_fields_default_empty(self):
        self._add_worker("w")
        row = self.endpoint()["roster"][0]
        for field in ("brief", "owns", "avoid", "done_when"):
            self.assertEqual(row[field], "")

    def test_brief_fields_null_safe(self):
        # The live schema declares these columns NOT NULL DEFAULT ''; COALESCE
        # is defensive against legacy/hand-built DBs where they can be NULL.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            data_dir = root / "plugin-data" / "hermes-swarm"
            data_dir.mkdir(parents=True)
            con = sqlite3.connect(data_dir / "swarm.db")
            try:
                con.executescript(
                    "CREATE TABLE swarms (id TEXT PRIMARY KEY, conv_key TEXT DEFAULT '',"
                    " session_id TEXT DEFAULT '', session_key TEXT DEFAULT '', task TEXT,"
                    " status TEXT DEFAULT 'running', cwd TEXT DEFAULT '',"
                    " created_at REAL, updated_at REAL);"
                    "CREATE TABLE members (id INTEGER PRIMARY KEY AUTOINCREMENT, swarm_id TEXT,"
                    " name TEXT, role TEXT DEFAULT 'worker', grp TEXT DEFAULT '',"
                    " state TEXT DEFAULT 'active', brief TEXT, owns TEXT, avoid TEXT,"
                    " done_when TEXT, model_pin TEXT DEFAULT '', worktree_mode TEXT DEFAULT 'share',"
                    " branch TEXT DEFAULT '', hop_depth INTEGER DEFAULT 0);"
                    "CREATE TABLE posts (seq INTEGER PRIMARY KEY AUTOINCREMENT, swarm_id TEXT,"
                    " author TEXT, text TEXT, mentions TEXT DEFAULT '[]', hop_depth INTEGER DEFAULT 0,"
                    " created_at REAL);"
                    "CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, swarm_id TEXT,"
                    " member TEXT DEFAULT '', kind TEXT, detail TEXT DEFAULT '', created_at REAL);"
                    "CREATE TABLE deliveries (id INTEGER PRIMARY KEY AUTOINCREMENT, swarm_id TEXT,"
                    " target TEXT, kind TEXT, payload TEXT DEFAULT '', hop_depth INTEGER DEFAULT 0,"
                    " post_seq INTEGER, created_at REAL);"
                    "INSERT INTO swarms (id, task, created_at, updated_at) VALUES ('s', 't', 0, 0);"
                    "INSERT INTO members (swarm_id, name, brief, owns, avoid, done_when)"
                    " VALUES ('s', 'w', NULL, NULL, NULL, NULL);"
                )
                con.commit()
            finally:
                con.close()
            row = _endpoint(root)()["roster"][0]
        for field in ("brief", "owns", "avoid", "done_when"):
            self.assertEqual(row[field], "")


class RosterIdSeamTests(_BackendTest):
    """S1: child_session_id / subagent_id / worktree_path exposed additively."""

    _ID_FIELDS = ("child_session_id", "subagent_id", "worktree_path")

    def _handbuilt_db(self, root: Path, *, with_columns: bool) -> None:
        data_dir = root / "plugin-data" / "hermes-swarm"
        data_dir.mkdir(parents=True)
        con = sqlite3.connect(data_dir / "swarm.db")
        try:
            extra_defs = (
                ", child_session_id TEXT, subagent_id TEXT, worktree_path TEXT"
                if with_columns else ""
            )
            con.executescript(
                "CREATE TABLE swarms (id TEXT PRIMARY KEY, conv_key TEXT DEFAULT '',"
                " session_id TEXT DEFAULT '', session_key TEXT DEFAULT '', task TEXT,"
                " status TEXT DEFAULT 'running', cwd TEXT DEFAULT '',"
                " created_at REAL, updated_at REAL);"
                "CREATE TABLE members (id INTEGER PRIMARY KEY AUTOINCREMENT, swarm_id TEXT,"
                " name TEXT, role TEXT DEFAULT 'worker', grp TEXT DEFAULT '',"
                " state TEXT DEFAULT 'active', brief TEXT, owns TEXT, avoid TEXT,"
                " done_when TEXT, model_pin TEXT DEFAULT '', worktree_mode TEXT DEFAULT 'share',"
                " branch TEXT DEFAULT '', hop_depth INTEGER DEFAULT 0" + extra_defs + ");"
                "CREATE TABLE posts (seq INTEGER PRIMARY KEY AUTOINCREMENT, swarm_id TEXT,"
                " author TEXT, text TEXT, mentions TEXT DEFAULT '[]', hop_depth INTEGER DEFAULT 0,"
                " created_at REAL);"
                "CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, swarm_id TEXT,"
                " member TEXT DEFAULT '', kind TEXT, detail TEXT DEFAULT '', created_at REAL);"
                "CREATE TABLE deliveries (id INTEGER PRIMARY KEY AUTOINCREMENT, swarm_id TEXT,"
                " target TEXT, kind TEXT, payload TEXT DEFAULT '', hop_depth INTEGER DEFAULT 0,"
                " post_seq INTEGER, created_at REAL);"
                "INSERT INTO swarms (id, task, created_at, updated_at) VALUES ('s', 't', 0, 0);"
                "INSERT INTO members (swarm_id, name) VALUES ('s', 'w');"
            )
            con.commit()
        finally:
            con.close()

    def test_id_fields_present_and_null_when_unset(self):
        # Missing columns (legacy DB) and present-but-NULL columns both project
        # as None, mirroring the null-safe roster-brief test style.
        for with_columns in (False, True):
            with self.subTest(with_columns=with_columns), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                self._handbuilt_db(root, with_columns=with_columns)
                row = _endpoint(root)()["roster"][0]
                self.assertEqual(
                    list(row.keys()),
                    ["name", "role", "state", "grp", "model_pin", "worktree_mode", "branch",
                     "hop_depth", "brief", "owns", "avoid", "done_when",
                     "child_session_id", "subagent_id", "worktree_path"],
                )
                for field in self._ID_FIELDS:
                    self.assertIsNone(row[field])

    def test_id_fields_roundtrip(self):
        self._add_worker("w")
        self.board.bind_child(self.swarm_id, "w", subagent_id="sa-1",
                              child_session_id="child-sess-1")
        self.board.set_worktree(self.swarm_id, "w", path="/tmp/wt/w", branch="b1",
                                mode="branch")
        row = self.endpoint()["roster"][0]
        self.assertEqual(row["child_session_id"], "child-sess-1")
        self.assertEqual(row["subagent_id"], "sa-1")
        self.assertEqual(row["worktree_path"], "/tmp/wt/w")
        # Unset rows in the live schema keep the empty-string defaults.
        self._add_worker("w2")
        row2 = self.endpoint()["roster"][1]
        for field in self._ID_FIELDS:
            self.assertIn(field, row2)
            self.assertIsInstance(row2[field], str)

    def test_id_fields_absent_in_empty_board_shape(self):
        self.assertEqual(self.endpoint()["roster"], [])


class MentionTargetTests(_BackendTest):
    """BACKEND-2: reserved_names + per-mention target_kind classification."""

    def test_reserved_names_list(self):
        self.assertEqual(
            self.endpoint()["reserved_names"], ["all", "coordinator", "monitor", "user"]
        )

    def test_authoritative_routing_helpers_loaded(self):
        # Guard against silent fallback: the plugin's own routing/dispatch
        # helpers must load by path (dataclasses need sys.modules registration).
        self.assertIsNotNone(DASH._ROUTING)
        self.assertIsNotNone(DASH._DISPATCH)
        self.assertEqual(DASH.RESERVED_NAMES, PKG.routing.RESERVED_NAMES)
        self.assertEqual(DASH._MARKER_RE.pattern, PKG.dispatch.MARKER_RE.pattern)

    def test_roster_members_and_coordinator_are_member(self):
        self._add_worker("w")
        self._post("w", "done @coordinator", ["coordinator"])
        kinds = self.endpoint()["mention_targets"]
        self.assertEqual(kinds["w"], "member")
        self.assertEqual(kinds["coordinator"], "member")

    def test_all_is_broadcast(self):
        self._add_worker("w")
        self._post("coordinator", "stop @all", ["all"])
        self.assertEqual(self.endpoint()["mention_targets"]["all"], "broadcast")

    def test_reserved_participants_are_member(self):
        self._post("user", "@coordinator @monitor @user", ["coordinator", "monitor", "user"])
        kinds = self.endpoint()["mention_targets"]
        for token in ("coordinator", "monitor", "user"):
            self.assertEqual(kinds[token], "member")

    def test_coordinator_plan_announces_unborn(self):
        self._add_worker("eval")
        self._post(
            "coordinator",
            "Coordinator plan: Wave 1 = @eval. Wave 2 = @pane and @api, plus @verifier.",
            ["eval", "pane", "api", "verifier"],
        )
        kinds = self.endpoint()["mention_targets"]
        self.assertEqual(kinds["eval"], "member")
        for token in ("pane", "api", "verifier"):
            self.assertEqual(kinds[token], "unborn")

    def test_handoff_post_announces_unborn(self):
        self._post("coordinator", "handoff: call delegate_task for 1 worker(s): @handy", ["handy"])
        self.assertEqual(self.endpoint()["mention_targets"]["handy"], "unborn")

    def test_dispatch_marker_announces_unborn(self):
        self._add_worker("w")
        self._post("w", "goal marker [swarm:abc123def456 @marked] binds me", [])
        self.assertEqual(self.endpoint()["mention_targets"]["marked"], "unborn")

    def test_event_records_announce_unborn(self):
        self._event("added", member="ghost-a", detail="worker")
        self._event("dispatch:ok", detail="mode=auto names=ghost-b,ghost-c")
        self._event("child:started", member="ghost-d", detail="sa-1")
        self._event("relay:wake", member="ghost-e", detail="post #1")
        self._event("state:active->waiting", member="lurker")  # not an announcement
        kinds = self.endpoint()["mention_targets"]
        for token in ("ghost-a", "ghost-b", "ghost-c", "ghost-d", "ghost-e"):
            self.assertEqual(kinds[token], "unborn")
        self.assertNotIn("lurker", kinds)

    def test_prose_tokens_are_token(self):
        self._add_worker("mem")
        # worker prose: curl file argument
        self._post("mem", "curl --data-binary @file（含 fallback）", ["file"])
        # coordinator prose: mechanism noun, template marker, CLI argument
        self._post("coordinator", "posts -> @mention routing -> swarm_relay", ["mention"])
        self._post("coordinator", "negotiated by public @mention, never privately", ["mention"])
        self._post("coordinator", "goal marker [swarm:id @name] binds the member row", ["name"])
        self._post("coordinator", "upload with curl --data-binary @file please", ["file"])
        kinds = self.endpoint()["mention_targets"]
        self.assertEqual(kinds["file"], "token")
        self.assertEqual(kinds["mention"], "token")
        self.assertEqual(kinds["name"], "token")
        self.assertEqual(kinds["mem"], "member")

    def test_group_tokens_are_member(self):
        self._add_worker("fix-1", grp="fix")
        self._add_worker("fix-2", grp="fix")
        self._add_worker("calc-1")
        self._add_worker("calc-2")
        self._post("coordinator", "@fix and @calc go", ["fix", "calc"])
        kinds = self.endpoint()["mention_targets"]
        self.assertEqual(kinds["fix"], "member")   # grp match
        self.assertEqual(kinds["calc"], "member")  # numeric-prefix pool match

    def test_born_member_beats_announcement(self):
        self._post("coordinator", "plan: @late runs wave 2", ["late"])
        self.assertEqual(self.endpoint()["mention_targets"]["late"], "unborn")
        self._add_worker("late")
        self.assertEqual(self.endpoint()["mention_targets"]["late"], "member")

    def test_stopword_named_real_member_is_member(self):
        self._add_worker("mention")
        self._post("coordinator", "public @mention, never privately", ["mention"])
        self.assertEqual(self.endpoint()["mention_targets"]["mention"], "member")

    def test_unknown_worker_token_is_token(self):
        self._add_worker("w")
        self._post("w", "ping @stranger about this", ["stranger"])
        self.assertEqual(self.endpoint()["mention_targets"]["stranger"], "token")

    def test_fallback_mirrors_when_helpers_unloadable(self):
        # Re-exec the module body in place (importlib.reload cannot re-find a
        # path-loaded module by name) with the helper loaders forced to fail.
        real_spec = importlib.util.spec_from_file_location
        source = compile(
            (support.ROOT / "dashboard" / "plugin_api.py").read_text(),
            str(support.ROOT / "dashboard" / "plugin_api.py"), "exec",
        )

        def fake_spec(name, path, *args, **kwargs):
            if name in ("_hermes_swarm_dashboard_routing", "_hermes_swarm_dashboard_dispatch"):
                return None  # helper files unloadable -> mirrored constants
            return real_spec(name, path, *args, **kwargs)

        with mock.patch.object(importlib.util, "spec_from_file_location", side_effect=fake_spec):
            exec(source, DASH.__dict__)
        try:
            self.assertIsNone(DASH._ROUTING)
            self.assertIsNone(DASH._DISPATCH)
            self.assertEqual(DASH._RESERVED_LIST, ["all", "coordinator", "monitor", "user"])
            self._add_worker("w")
            self._post("coordinator", "plan: @w and @ghost; prose @mention here", ["w", "ghost", "mention"])
            self._post("coordinator", "marker [swarm:abc123def456 @marked]", [])
            kinds = self.endpoint()["mention_targets"]
            self.assertEqual(kinds["w"], "member")
            self.assertEqual(kinds["ghost"], "unborn")
            self.assertEqual(kinds["marked"], "unborn")
            self.assertEqual(kinds["mention"], "token")
        finally:
            exec(source, DASH.__dict__)
        self.assertIsNotNone(DASH._ROUTING)


class PendingTargetsTests(_BackendTest):
    """BACKEND-4: pending delivery targets alongside the unchanged count."""

    def test_pending_targets_match_deliveries(self):
        self.board.queue_delivery(self.swarm_id, "w", "wake", post_seq=1)
        self.board.queue_delivery(self.swarm_id, "coordinator", "notify", post_seq=2)
        answer = self.endpoint()
        self.assertEqual(answer["pending_deliveries"], 2)
        rows = self.board.pending_deliveries(self.swarm_id)
        self.assertEqual(
            answer["pending"],
            [{"target": r["target"], "kind": r["kind"], "queued_at": r["created_at"]} for r in rows],
        )
        for item in answer["pending"]:
            self.assertEqual(set(item.keys()), {"target", "kind", "queued_at"})

    def test_pending_empty(self):
        answer = self.endpoint()
        self.assertEqual(answer["pending"], [])
        self.assertEqual(answer["pending_deliveries"], 0)

    def test_pending_scoped_to_chosen_swarm(self):
        self.board.create_swarm(
            conv_key="conv-o", session_id="session-o", session_key="",
            task="other", cwd="/tmp", swarm_id="swarm-o",
        )
        self.board.queue_delivery(self.swarm_id, "w", "wake")
        self.board.queue_delivery("swarm-o", "other-w", "steer")
        answer = self.endpoint(swarm="swarm-o")
        self.assertEqual(answer["pending_deliveries"], 1)
        self.assertEqual([p["target"] for p in answer["pending"]], ["other-w"])


if __name__ == "__main__":
    unittest.main()