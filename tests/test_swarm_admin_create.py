"""Tests for swarm_admin action=create (P1a headless create surface).

Covers the create happy path (active swarm row bound to the calling
session/conversation, board posts, coordinator turn, optional kanban card
bind), its refusal paths (missing task, existing swarm, delegated child,
bind failure), the declared tool schema, and regression coverage for the
existing swarm_admin actions (status/kill/stop/land/model/sync) plus the
``/swarm`` command path.
"""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from hermes_sdk import ToolCall, ToolError
from hermes_sdk.testing import FakeSession, TestHost
from hermes_sdk.tools import ArgumentError

from support import PLUGIN, PKG, FakeTools, services

tools = PKG.tools
states = PKG.states


class AdminTools(FakeTools):
    """FakeTools that also answers kanban_comment with a scripted plan."""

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


class AdminBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cwd = Path(self.tmp.name)
        self.fs, self.fake = services(
            tools=AdminTools(), cwd=str(self.cwd), profile_home=str(self.cwd)
        )
        self.host = TestHost(PLUGIN, services=self.fs, plugin_id="hermes-swarm")
        self.host.__enter__()
        self.handle = PKG.runtime.try_runtime()
        self.board = self.handle.board

    def tearDown(self):
        self.host.dispose()
        self.tmp.cleanup()

    def create(self, **args):
        payload = {"action": "create", **args}
        return self.host.call_tool("swarm_admin", payload, conversation_id="conv-1")

    def kinds(self, swarm_id):
        return [e["kind"] for e in self.board.events(swarm_id)]


class CreateActionTests(AdminBase):
    def test_create_returns_active_swarm_bound_to_session(self):
        result = self.create(
            task="build the widget", context="repo is clean", card="T1", board="ops"
        )
        self.assertIsInstance(result, dict, result)
        self.assertEqual(result["outcome"], "created")
        self.assertEqual(result["status"], "running")
        self.assertTrue(result["swarm_id"])
        self.assertEqual(result["swarm"]["id"], result["swarm_id"])
        self.assertEqual(result["swarm"]["task"], "build the widget")
        self.assertEqual(result["card_id"], "T1")
        self.assertEqual(result["board"], "ops")
        self.assertTrue(result["coordinator_turn_queued"])

        running = self.board.running_swarms()
        self.assertEqual(len(running), 1)
        swarm = running[0]
        self.assertEqual(swarm["id"], result["swarm_id"])
        self.assertEqual(swarm["status"], "running")
        self.assertEqual(swarm["task"], "build the widget")
        self.assertEqual(swarm["conv_key"], "conv-1")
        self.assertEqual(swarm["session_id"], "coord-session")
        self.assertEqual((swarm["card_id"], swarm["board_slug"]), ("T1", "ops"))
        self.assertEqual(swarm["cwd"], str(self.cwd))

        posts = self.board.posts(swarm["id"])
        self.assertEqual(posts[0]["author"], "user")
        self.assertEqual(posts[0]["text"], "build the widget")
        self.assertTrue(any(p["text"] == "Context: repo is clean" for p in posts))
        kinds = self.kinds(swarm["id"])
        self.assertIn("swarm:started", kinds)
        self.assertIn("kanban:bind", kinds)

        self.assertEqual(len(self.fake.kanban_calls), 1)
        call = self.fake.kanban_calls[0]
        self.assertEqual(call["task_id"], "T1")
        self.assertEqual(call["board"], "ops")

        self.assertEqual(len(self.fs.session.injected), 1)
        turn = self.fs.session.injected[0]
        self.assertIn(result["swarm_id"], turn)
        self.assertIn("build the widget", turn)
        self.assertIn("Context: repo is clean", turn)

    def test_create_minimal_without_context_or_card(self):
        result = self.create(task="plain headless task")
        self.assertIsInstance(result, dict, result)
        self.assertEqual(result["outcome"], "created")
        self.assertEqual(result["status"], "running")
        self.assertEqual(self.fake.kanban_calls, [])
        swarm = self.board.running_swarms()[0]
        self.assertEqual(swarm["card_id"], "")
        self.assertEqual(swarm["board_slug"], "")
        turn = self.fs.session.injected[0]
        self.assertIn("plain headless task", turn)
        self.assertNotIn("Context:", turn)

    def test_create_requires_non_empty_task(self):
        missing = self.create()
        self.assertIsInstance(missing, ToolError)
        self.assertEqual(missing.details["reason"], "missing_task")
        blank = self.create(task="   ")
        self.assertIsInstance(blank, ToolError)
        self.assertEqual(blank.details["reason"], "missing_task")
        self.assertEqual(self.board.running_swarms(), [])
        self.assertEqual(self.fs.session.injected, [])

    def test_create_refuses_second_active_swarm(self):
        first = self.create(task="first task")
        second = self.create(task="second task")
        self.assertIsInstance(second, ToolError)
        self.assertEqual(second.details["reason"], "swarm_exists")
        self.assertEqual(second.details["swarm_id"], first["swarm_id"])
        self.assertIn("already active", second.message)
        self.assertEqual(len(self.board.running_swarms()), 1)

    def test_create_refuses_delegated_child(self):
        child_session = FakeSession("child-session", delegated_child=True).to_session_service()
        call = ToolCall(
            "child-session", conversation_id="conv-1",
            _services=self.fs.to_services(), _session=child_session,
        )
        result = tools.swarm_admin(call, action="create", task="child task")
        self.assertIsInstance(result, ToolError)
        self.assertEqual(result.details["reason"], "delegated_child")
        self.assertEqual(self.board.running_swarms(), [])

    def test_create_after_stop_starts_a_new_swarm(self):
        first = self.create(task="first")
        stopped = self.host.call_tool(
            "swarm_admin", {"action": "stop"}, conversation_id="conv-1"
        )
        self.assertIsInstance(stopped, dict, stopped)
        self.assertEqual(stopped["outcome"], "stopped")
        self.assertEqual(self.board.running_swarms(), [])
        second = self.create(task="second")
        self.assertIsInstance(second, dict, second)
        self.assertNotEqual(second["swarm_id"], first["swarm_id"])
        self.assertEqual(len(self.board.running_swarms()), 1)
        self.assertEqual(self.board.swarm(first["swarm_id"])["status"], "stopped")

    def test_create_bind_failure_warns_but_binding_is_durable(self):
        self.fake.kanban_plan = [{"error": "kanban down"}]
        result = self.create(task="bind failure task", card="T7")
        self.assertIsInstance(result, dict, result)
        self.assertTrue(any("kanban bind comment failed" in w for w in result["warnings"]))
        swarm = self.board.running_swarms()[0]
        self.assertEqual(swarm["card_id"], "T7")
        self.assertEqual(swarm["status"], "running")
        self.assertIn("kanban:bind_failed", self.kinds(swarm["id"]))

    def test_create_conflicts_with_command_started_swarm(self):
        reply = self.host.run_command("swarm", "command task")
        self.assertIn("started", reply)
        result = self.create(task="admin task")
        self.assertIsInstance(result, ToolError)
        self.assertEqual(result.details["reason"], "swarm_exists")
        self.assertEqual(len(self.board.running_swarms()), 1)

    def test_create_is_visible_to_admin_status(self):
        created = self.create(task="visible task")
        status = self.host.call_tool(
            "swarm_admin", {"action": "status"}, conversation_id="conv-1"
        )
        self.assertIsInstance(status, dict, status)
        self.assertEqual(status["swarm"]["id"], created["swarm_id"])
        self.assertEqual(status["swarm"]["status"], "running")
        self.assertEqual(status["roster"], [])
        self.assertEqual(status["pending_deliveries"], 0)


class SchemaTests(unittest.TestCase):
    def test_schema_lists_create_and_parses_create_args(self):
        tool = next(t for t in PLUGIN.tools if t.name == "swarm_admin")
        schema = tool.schema
        action = schema["parameters"]["properties"]["action"]
        for name in ("create", "status", "kill", "stop", "land", "model", "sync"):
            self.assertIn(name, action["enum"])
        props = schema["parameters"]["properties"]
        for name in ("task", "context", "card", "board", "name", "model"):
            self.assertIn(name, props)
        parsed = tool.parse({
            "action": "create", "task": "t", "context": "c", "card": "T1", "board": "ops",
        })
        self.assertEqual(parsed.action, "create")
        self.assertEqual((parsed.task, parsed.context, parsed.card, parsed.board), ("t", "c", "T1", "ops"))
        with self.assertRaises(ArgumentError):
            tool.parse({"action": "bogus"})


class ExistingActionsRegressionTests(AdminBase):
    def _with_worker(self, **create_args):
        created = self.create(task="regression task", **create_args)
        dispatched = self.host.call_tool(
            "swarm_dispatch",
            {"tasks": [{"name": "parser", "brief": "work"}]},
            conversation_id="conv-1",
        )
        self.assertIsInstance(dispatched, dict, dispatched)
        return created

    def test_status_no_swarm_errors_no_swarm(self):
        result = self.host.call_tool(
            "swarm_admin", {"action": "status"}, conversation_id="conv-1"
        )
        self.assertIsInstance(result, ToolError)
        self.assertEqual(result.details["reason"], "no_swarm")

    def test_status_returns_roster_and_counts(self):
        created = self._with_worker()
        status = self.host.call_tool(
            "swarm_admin", {"action": "status"}, conversation_id="conv-1"
        )
        self.assertIsInstance(status, dict, status)
        self.assertEqual(status["swarm"]["id"], created["swarm_id"])
        self.assertEqual([m["name"] for m in status["roster"]], ["parser"])
        self.assertEqual(status["roster"][0]["state"], "active")
        self.assertEqual(status["pending_deliveries"], 0)

    def test_model_updates_pin_and_rejects_missing_name(self):
        created = self._with_worker()
        missing = self.host.call_tool(
            "swarm_admin", {"action": "model"}, conversation_id="conv-1"
        )
        self.assertIsInstance(missing, ToolError)
        self.assertEqual(missing.details["reason"], "missing_name")
        result = self.host.call_tool(
            "swarm_admin", {"action": "model", "name": "parser", "model": "strong-m"},
            conversation_id="conv-1",
        )
        self.assertIsInstance(result, dict, result)
        self.assertEqual(result["outcome"], "model_updated")
        self.assertEqual(self.board.member(created["swarm_id"], "parser")["model_pin"], "strong-m")

    def test_kill_creates_tombstone_and_repeats_guarded(self):
        created = self._with_worker()
        killed = self.host.call_tool(
            "swarm_admin", {"action": "kill", "name": "parser"}, conversation_id="conv-1"
        )
        self.assertIsInstance(killed, dict, killed)
        self.assertEqual(killed["outcome"], "killed")
        self.assertEqual(self.board.member(created["swarm_id"], "parser")["state"], states.KILLED)
        again = self.host.call_tool(
            "swarm_admin", {"action": "kill", "name": "parser"}, conversation_id="conv-1"
        )
        self.assertIsInstance(again, dict, again)
        self.assertEqual(again["outcome"], "guarded_noop")

    def test_land_validates_name_and_member(self):
        self.create(task="land task")
        missing = self.host.call_tool(
            "swarm_admin", {"action": "land"}, conversation_id="conv-1"
        )
        self.assertIsInstance(missing, ToolError)
        self.assertEqual(missing.details["reason"], "missing_name")
        unknown = self.host.call_tool(
            "swarm_admin", {"action": "land", "name": "nobody"}, conversation_id="conv-1"
        )
        self.assertIsInstance(unknown, ToolError)
        self.assertEqual(unknown.details["reason"], "unknown_member")

    def test_stop_all_retires_members_and_swarm(self):
        created = self._with_worker()
        stopped = self.host.call_tool(
            "swarm_admin", {"action": "stop"}, conversation_id="conv-1"
        )
        self.assertIsInstance(stopped, dict, stopped)
        self.assertEqual(stopped["outcome"], "stopped")
        self.assertEqual(stopped["retired"], ["parser"])
        self.assertEqual(self.board.swarm(created["swarm_id"])["status"], "stopped")
        self.assertEqual(
            self.board.member(created["swarm_id"], "parser")["state"], states.STOPPED
        )

    def test_sync_errors_no_card_without_binding(self):
        self.create(task="unbound task")
        result = self.host.call_tool(
            "swarm_admin", {"action": "sync"}, conversation_id="conv-1"
        )
        self.assertIsInstance(result, ToolError)
        self.assertEqual(result.details["reason"], "no_card")

    def test_sync_posts_bounded_summary_when_bound(self):
        self._with_worker(card="T1", board="ops")
        result = self.host.call_tool(
            "swarm_admin", {"action": "sync"}, conversation_id="conv-1"
        )
        self.assertIsInstance(result, dict, result)
        self.assertEqual(result["outcome"], "synced")
        self.assertEqual(result["card_id"], "T1")
        self.assertEqual(result["board"], "ops")
        self.assertGreater(result["chars"], 0)
        self.assertEqual(self.fake.kanban_calls[-1]["task_id"], "T1")

    def test_command_start_still_works(self):
        reply = self.host.run_command("swarm", "command path task")
        self.assertIn("started", reply)
        self.assertIn("Coordinator turn queued", reply)
        running = self.board.running_swarms()
        self.assertEqual(len(running), 1)
        self.assertEqual(running[0]["task"], "command path task")
        self.assertEqual(len(self.fs.session.injected), 1)
        self.assertIn("command path task", self.fs.session.injected[0])
        again = self.host.run_command("swarm", "another task")
        self.assertIn("already active", again)


if __name__ == "__main__":
    unittest.main()
