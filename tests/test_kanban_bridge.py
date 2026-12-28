"""Tests for the swarm ⇄ kanban card bridge (SPEC-v2 PART B1 / ruling M3–M5).

Covers migration v1→v2 (rows preserved, no downgrade), /swarm --card/--board
parsing, swarm_dispatch card binding, swarm_admin action=sync (bounded summary,
no_card error), and best-effort bind/stop comments with their failure modes
(kanban absent, delegated-child refusal, worker-scope refusal).
"""

from __future__ import annotations

import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

from hermes_sdk import ToolCall, ToolError
from hermes_sdk.testing import FakeSession, TestHost

from support import PLUGIN, PKG, FakeTools, services

board_mod = PKG.board
kanban = PKG.kanban
tools = PKG.tools
states = PKG.states
Board = board_mod.Board


class KanbanTools(FakeTools):
    """FakeTools that answers kanban_comment; queued answers may be dicts,
    plain refusal strings, or Exception instances (to simulate an absent tool)."""

    def __init__(self):
        super().__init__()
        self.kanban_plan: list[object] = []
        self.kanban_calls: list[dict] = []

    def call(self, name, args):
        if name == "kanban_comment":
            self.kanban_calls.append(dict(args))
            answer = self.kanban_plan.pop(0) if self.kanban_plan else {"ok": True}
            if isinstance(answer, Exception):
                raise answer
            return answer if isinstance(answer, str) else json.dumps(answer)
        return super().call(name, args)


class KanbanBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cwd = Path(self.tmp.name)
        self.fs, self.fake = services(
            tools=KanbanTools(), cwd=str(self.cwd), profile_home=str(self.cwd))
        self.host = TestHost(PLUGIN, services=self.fs, plugin_id="hermes-swarm")
        self.host.__enter__()
        self.handle = PKG.runtime.try_runtime()
        self.board = self.handle.board

    def tearDown(self):
        self.host.dispose()
        self.tmp.cleanup()

    def start(self, args="bridge task"):
        self.host.run_command("swarm", args)
        return self.board.running_swarms()[-1]

    def kinds(self, swarm_id):
        return [e["kind"] for e in self.board.events(swarm_id)]


class MigrationTests(unittest.TestCase):
    def _v1_fixture(self, path):
        conn = sqlite3.connect(str(path))
        for stmt in board_mod.MIGRATIONS[0]:
            conn.execute(stmt)
        conn.execute("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '1')")
        conn.execute(
            "INSERT INTO swarms (id, conv_key, session_id, session_key, task, status, cwd,"
            " created_at, updated_at) VALUES ('sw1','cv','s','','keep','running','/tmp',1,1)")
        conn.execute(
            "INSERT INTO members (swarm_id, name, role, state, created_at, updated_at)"
            " VALUES ('sw1','parser','worker','active',1,1)")
        conn.execute(
            "INSERT INTO posts (swarm_id, author, text, created_at)"
            " VALUES ('sw1','coordinator','hello',1)")
        conn.commit()
        conn.close()

    def test_v1_to_v2_upgrade_preserves_rows(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "swarm.db"
            self._v1_fixture(path)
            board = Board(path)
            try:
                self.assertEqual(board.schema_version, 2)
                swarm = board.swarm("sw1")
                self.assertEqual(swarm["task"], "keep")
                self.assertEqual(swarm["card_id"], "")
                self.assertEqual(swarm["board_slug"], "")
                self.assertEqual(board.member("sw1", "parser")["state"], "active")
                self.assertEqual(board.posts("sw1")[0]["text"], "hello")
            finally:
                board.close()

    def test_upgrade_is_idempotent_on_reopen(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "swarm.db"
            self._v1_fixture(path)
            first = Board(path)
            first.close()
            second = Board(path)
            try:
                self.assertEqual(second.schema_version, 2)
                self.assertEqual(second.swarm("sw1")["task"], "keep")
            finally:
                second.close()

    def test_newer_schema_refuses_to_open(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "swarm.db"
            conn = sqlite3.connect(str(path))
            conn.execute("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
            conn.execute("INSERT INTO meta (key, value) VALUES ('schema_version', '3')")
            conn.commit()
            conn.close()
            with self.assertRaises(RuntimeError):
                Board(path)

    def test_create_swarm_stores_card_and_setter_updates(self):
        with tempfile.TemporaryDirectory() as tmp:
            board = Board(Path(tmp) / "swarm.db")
            try:
                swarm = board.create_swarm(
                    conv_key="cv", session_id="s", session_key="", task="t", cwd="/tmp",
                    card_id="T1", board_slug="ops")
                self.assertEqual(swarm["card_id"], "T1")
                self.assertEqual(swarm["board_slug"], "ops")
                board.set_swarm_card(swarm["id"], "T2", "board2")
                updated = board.swarm(swarm["id"])
                self.assertEqual((updated["card_id"], updated["board_slug"]), ("T2", "board2"))
                board.set_swarm_card(swarm["id"], "", "")
                cleared = board.swarm(swarm["id"])
                self.assertEqual((cleared["card_id"], cleared["board_slug"]), ("", ""))
            finally:
                board.close()


class CommandParsingTests(KanbanBase):
    def test_start_with_card_and_board_binds_and_comments(self):
        swarm = self.start("ship it --card T1 --board ops")
        self.assertEqual(swarm["card_id"], "T1")
        self.assertEqual(swarm["board_slug"], "ops")
        self.assertEqual(len(self.fake.kanban_calls), 1)
        call = self.fake.kanban_calls[0]
        self.assertEqual(call["task_id"], "T1")
        self.assertEqual(call["board"], "ops")
        self.assertIn("hermes-swarm", call["body"])
        self.assertIn("kanban:bind", self.kinds(swarm["id"]))

    def test_flags_anywhere_keep_task_text(self):
        swarm = self.start("do --card T1 the --board ops thing")
        self.assertEqual(swarm["task"], "do the thing")
        self.assertEqual((swarm["card_id"], swarm["board_slug"]), ("T1", "ops"))

    def test_missing_card_value_errors_without_creating_swarm(self):
        reply = self.host.run_command("swarm", "task --card")
        self.assertIn("Missing value for --card", reply)
        self.assertEqual(self.board.running_swarms(), [])
        self.assertEqual(self.fake.kanban_calls, [])

    def test_start_without_card_makes_no_kanban_call(self):
        swarm = self.start("plain task")
        self.assertEqual(swarm["card_id"], "")
        self.assertEqual(self.fake.kanban_calls, [])

    def test_bind_comment_failure_warns_but_binds(self):
        self.fake.kanban_plan = [{"error": "kanban down"}]
        reply = self.host.run_command("swarm", "task --card T1")
        self.assertIn("WARNING: kanban bind comment failed", reply)
        swarm = self.board.running_swarms()[-1]
        self.assertEqual(swarm["card_id"], "T1")
        self.assertEqual(swarm["status"], "running")
        self.assertIn("kanban:bind_failed", self.kinds(swarm["id"]))


class DispatchBindingTests(KanbanBase):
    def test_dispatch_card_binds_unbound_swarm(self):
        swarm = self.start("plain task")
        result = self.host.call_tool("swarm_dispatch", {
            "tasks": [{"name": "parser", "brief": "work"}], "card": "T9", "board": "b9"})
        self.assertIsInstance(result, dict, result)
        stored = self.board.swarm(swarm["id"])
        self.assertEqual((stored["card_id"], stored["board_slug"]), ("T9", "b9"))
        self.assertTrue(any(c["task_id"] == "T9" for c in self.fake.kanban_calls))

    def test_dispatch_card_does_not_rebind_already_bound(self):
        swarm = self.start("task --card T1")
        self.host.call_tool("swarm_dispatch", {
            "tasks": [{"name": "parser", "brief": "work"}], "card": "T2"})
        self.assertEqual(self.board.swarm(swarm["id"])["card_id"], "T1")

    def test_dispatch_bind_failure_warns_but_binding_durable(self):
        swarm = self.start("plain task")
        self.fake.kanban_plan = [{"error": "kanban down"}]
        result = self.host.call_tool("swarm_dispatch", {
            "tasks": [{"name": "parser", "brief": "work"}], "card": "T9"})
        self.assertIsInstance(result, dict, result)
        self.assertTrue(any("kanban bind comment failed" in w for w in result["warnings"]))
        self.assertEqual(self.board.swarm(swarm["id"])["card_id"], "T9")
        self.assertIn("kanban:bind_failed", self.kinds(swarm["id"]))


class SyncTests(KanbanBase):
    def _bound_with_worker(self):
        swarm = self.start("task --card T1 --board ops")
        self.host.call_tool("swarm_dispatch", {"tasks": [{"name": "parser", "brief": "work"}]})
        return swarm

    def test_sync_posts_bounded_summary_with_correct_args(self):
        swarm = self._bound_with_worker()
        result = self.host.call_tool("swarm_admin", {"action": "sync"})
        self.assertIsInstance(result, dict, result)
        self.assertEqual(result["outcome"], "synced")
        self.assertEqual(result["card_id"], "T1")
        self.assertEqual(result["board"], "ops")
        call = self.fake.kanban_calls[-1]
        self.assertEqual(call["task_id"], "T1")
        self.assertEqual(call["board"], "ops")
        self.assertIn("hermes-swarm", call["body"])
        self.assertIn("@parser", call["body"])
        self.assertEqual(result["chars"], len(call["body"]))
        self.assertIn("kanban:sync", self.kinds(swarm["id"]))

    def test_sync_without_card_errors_no_card(self):
        self.start("plain task")
        result = self.host.call_tool("swarm_admin", {"action": "sync"})
        self.assertIsInstance(result, ToolError)
        self.assertEqual(result.details["reason"], "no_card")

    def test_sync_summary_is_bounded(self):
        swarm = self._bound_with_worker()
        for i in range(60):
            self.board.post(swarm["id"], "coordinator", f"post {i} " + "x" * 500)
        result = self.host.call_tool("swarm_admin", {"action": "sync"})
        self.assertIsInstance(result, dict, result)
        body = self.fake.kanban_calls[-1]["body"]
        self.assertLessEqual(len(body), kanban.SYNC_MAX_CHARS)
        self.assertLessEqual(body.count("\n  #"), kanban.SYNC_MAX_POSTS)

    def test_sync_kanban_absent_errors_and_swarm_intact(self):
        swarm = self._bound_with_worker()
        self.fake.kanban_plan = [RuntimeError("unknown tool: kanban_comment")]
        result = self.host.call_tool("swarm_admin", {"action": "sync"})
        self.assertIsInstance(result, ToolError)
        self.assertEqual(result.details["reason"], "kanban_failed")
        stored = self.board.swarm(swarm["id"])
        self.assertEqual(stored["status"], "running")
        self.assertEqual(stored["card_id"], "T1")
        self.assertIn("kanban:sync_failed", self.kinds(swarm["id"]))

    def test_sync_worker_scope_refusal_surfaced(self):
        swarm = self._bound_with_worker()
        self.fake.kanban_plan = [
            "kanban_comment refused: this worker is scoped to task OTHER; cannot comment on T1"]
        result = self.host.call_tool("swarm_admin", {"action": "sync"})
        self.assertIsInstance(result, ToolError)
        self.assertEqual(result.details["reason"], "kanban_failed")
        self.assertIn("refused", result.message)
        self.assertEqual(self.board.swarm(swarm["id"])["status"], "running")

    def test_sync_refused_for_delegated_child(self):
        self._bound_with_worker()
        session = FakeSession("child-session", delegated_child=True).to_session_service()
        call = ToolCall("child-session", conversation_id="coord-session",
                        _services=self.fs.to_services(), _session=session)
        result = tools.swarm_admin(call, action="sync")
        self.assertIsInstance(result, ToolError)
        self.assertEqual(result.details["reason"], "no_swarm")


class StopCommentTests(KanbanBase):
    def test_admin_stop_posts_summary(self):
        swarm = self.start("task --card T1")
        self.host.call_tool("swarm_dispatch", {"tasks": [{"name": "parser", "brief": "work"}]})
        result = self.host.call_tool("swarm_admin", {"action": "stop"})
        self.assertIsInstance(result, dict, result)
        self.assertEqual(result["outcome"], "stopped")
        self.assertNotIn("warnings", result)
        self.assertIn("[stopped]", self.fake.kanban_calls[-1]["body"])
        self.assertIn("kanban:stop_sync", self.kinds(swarm["id"]))

    def test_admin_stop_comment_failure_warns(self):
        swarm = self.start("task --card T1")
        self.fake.kanban_plan = [{"error": "kanban down"}]
        result = self.host.call_tool("swarm_admin", {"action": "stop"})
        self.assertIsInstance(result, dict, result)
        self.assertEqual(result["outcome"], "stopped")
        self.assertTrue(any("kanban stop summary failed" in w for w in result["warnings"]))
        self.assertEqual(self.board.swarm(swarm["id"])["status"], "stopped")
        self.assertIn("kanban:stop_failed", self.kinds(swarm["id"]))

    def test_command_stop_posts_summary(self):
        swarm = self.start("task --card T1")
        reply = self.host.run_command("swarm", "stop")
        self.assertIn("stopped", reply)
        self.assertNotIn("WARNING", reply)
        self.assertIn("kanban:stop_sync", self.kinds(swarm["id"]))

    def test_command_stop_comment_failure_warns(self):
        swarm = self.start("task --card T1")
        self.fake.kanban_plan = [{"error": "kanban down"}]
        reply = self.host.run_command("swarm", "stop")
        self.assertIn("WARNING: kanban stop summary failed", reply)
        self.assertEqual(self.board.swarm(swarm["id"])["status"], "stopped")


if __name__ == "__main__":
    unittest.main()
