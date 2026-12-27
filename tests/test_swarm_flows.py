"""Unit tests: TestHost flows (commands, dispatch, hooks, relay, guards, C1/C2/C3/C4)."""

from __future__ import annotations

import json
import tempfile
import time
import unittest
from pathlib import Path

from hermes_sdk import ToolCall, ToolError
from hermes_sdk.testing import FakeServices, FakeSession, TestHost

from support import PLUGIN, PKG, FakeHostSettings, FakeSessions, FakeTools, services, worker_call

tools = PKG.tools
states = PKG.states
dispatch = PKG.dispatch
monitor = PKG.monitor
modelpin = PKG.modelpin
runtime_mod = PKG.runtime


class FlowBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cwd = Path(self.tmp.name)
        self.host = None
        self.open_host()

    def tearDown(self):
        self.tmp.cleanup()

    def open_host(self, **kwargs):
        if getattr(self, "host", None) is not None:
            self.host.dispose()
        kwargs.setdefault("cwd", str(self.cwd))
        kwargs.setdefault("profile_home", str(self.cwd))
        self.fs, self.fake = services(**kwargs)
        self.host = TestHost(PLUGIN, services=self.fs, plugin_id="hermes-swarm")
        self.host.__enter__()
        self.addCleanup(self.host.dispose)
        self.handle = runtime_mod.try_runtime()
        self.assertIsNotNone(self.handle)
        return self.host

    def start_swarm(self, task="build the widget"):
        return self.host.run_command("swarm", task)

    def swarm(self):
        swarms = self.handle.board.running_swarms()
        self.assertTrue(swarms, "expected a running swarm")
        return swarms[-1]

    def dispatch_two(self):
        self.fake.delegate_plan = [
            {"status": "dispatched", "mode": "background", "count": 2, "subagent_ids": ["sa-1", "sa-2"]}
        ]
        result = self.host.call_tool("swarm_dispatch", {"tasks": [
            {"name": "parser", "brief": "parse it", "owns": "parser.py", "done_when": "tests pass"},
            {"name": "verifier", "brief": "verify it", "role": "verifier"},
        ]})
        self.assertIsInstance(result, dict, result)
        goals = [t["goal"] for t in self.fake.delegate_calls()[0]["tasks"]]
        return result, goals

    def bind_child(self, goal: str, child_session: str, subagent_id: str):
        self.host.fire_hook("subagent_start", {
            "child_goal": goal, "child_session_id": child_session,
            "child_subagent_id": subagent_id, "parent_session_id": "coord-session",
            "parent_turn_id": "", "child_role": "leaf",
        })

    def finish_child(self, child_session: str, summary="done", status="completed"):
        self.host.fire_hook("subagent_stop", {
            "parent_session_id": "coord-session", "child_session_id": child_session,
            "child_summary": summary, "child_status": status,
            "tool_call_history": [], "duration_ms": 10,
        })


class CommandTests(FlowBase):
    def test_start_swarm_creates_row_and_injects_coordinator_turn(self):
        out = self.start_swarm("ship the parser")
        self.assertIn("started", out)
        swarm = self.swarm()
        self.assertEqual(swarm["task"], "ship the parser")
        self.assertEqual(self.fs.session.injected[0].count("COORDINATOR"), 1)
        self.assertIn("swarm_dispatch", self.fs.session.injected[0])
        self.assertEqual(self.handle.board.posts(swarm["id"])[0]["author"], "user")

    def test_second_start_refused_while_active(self):
        self.start_swarm("one")
        out = self.start_swarm("two")
        self.assertIn("already active", out)
        self.assertEqual(len(self.handle.board.running_swarms()), 1)

    def test_add_queues_spawn_and_injects(self):
        self.start_swarm("task")
        out = self.host.run_command("swarm", "add fix-1 --model cheap-m --worktree share fix the bug")
        self.assertIn("Queued @fix-1", out)
        pending = self.handle.board.pending_deliveries(self.swarm()["id"])
        self.assertEqual(len(pending), 1)
        self.assertEqual(pending[0]["kind"], "spawn")
        spec = json.loads(pending[0]["payload"])
        self.assertEqual(spec["name"], "fix-1")
        self.assertEqual(spec["model"], "cheap-m")
        self.assertEqual(spec["group"], "fix")
        self.assertIn("swarm_relay", self.fs.session.injected[-1])

    def test_add_refuses_tombstone_name(self):
        self.start_swarm("task")
        swarm = self.swarm()
        self.handle.board.add_member(swarm["id"], "ghost")
        self.handle.board.set_member_state(swarm["id"], "ghost", states.KILLED, "test")
        out = self.host.run_command("swarm", "add ghost nope")
        self.assertIn("tombstone", out)

    def test_say_routes_and_queues(self):
        self.start_swarm("task")
        self.dispatch_two()
        out = self.host.run_command("swarm", "say @parser please hurry")
        self.assertIn("Posted #", out)
        kinds = {d["kind"] for d in self.handle.board.pending_deliveries(self.swarm()["id"])}
        self.assertIn("steer", kinds)  # parser is ACTIVE -> steer, never continue

    def test_board_and_status_render(self):
        self.start_swarm("task")
        self.assertIn("members:", self.host.run_command("swarm", "status"))
        self.assertIn("user:", self.host.run_command("swarm", "board"))
        self.open_host()
        self.assertIn("Usage", self.host.run_command("swarm", ""))

    def test_stop_retires_live_members(self):
        self.start_swarm("task")
        swarm_id = self.swarm()["id"]
        result, goals = self.dispatch_two()
        self.bind_child(goals[0], "child-1", "sa-1")
        out = self.host.run_command("swarm", "stop")
        self.assertIn("stopped", out)
        swarm = self.handle.board.swarm(swarm_id)
        self.assertEqual(swarm["status"], "stopped")
        self.assertEqual(self.handle.board.member(swarm_id, "parser")["state"], states.STOPPED)
        pending = self.handle.board.pending_deliveries(swarm_id)
        self.assertTrue(any(d["kind"] == "stop" for d in pending))

    def test_kill_and_land_queue_deliveries(self):
        self.start_swarm("task")
        swarm_id = self.swarm()["id"]
        out = self.host.run_command("swarm", "kill nobody")
        self.assertIn("No member", out)
        self.handle.board.add_member(swarm_id, "fix-1", worktree_mode="branch")
        self.handle.board.set_worktree(swarm_id, "fix-1", path="/tmp/x", branch="swarm/x/fix-1",
                                       mode="branch", base_branch="main")
        out = self.host.run_command("swarm", "land fix-1")
        self.assertIn("Queued land", out)
        self.assertIn("swarm_relay", self.fs.session.injected[-1])


class DispatchAndHookTests(FlowBase):
    def test_dispatch_spawns_with_markers_and_binds_via_hooks(self):
        self.start_swarm("build the widget")
        result, goals = self.dispatch_two()
        self.assertEqual(result["mode"], "background")
        call = self.fake.delegate_calls()[0]
        self.assertEqual(len(call["tasks"]), 2)
        self.assertTrue(goals[0].startswith("[swarm:"))
        self.assertIn("@parser]", goals[0])
        self.assertIn("Role: verifier", goals[1])
        self.assertIn("swarm_post", goals[0])
        swarm_id = self.swarm()["id"]
        self.assertEqual(self.handle.board.member(swarm_id, "parser")["subagent_id"], "sa-1")
        self.assertEqual(self.handle.board.member(swarm_id, "verifier")["subagent_id"], "sa-2")

    def test_hook_start_binds_child_and_stop_posts_report(self):
        self.start_swarm("task")
        _, goals = self.dispatch_two()
        swarm_id = self.swarm()["id"]
        self.bind_child(goals[0], "child-1", "sa-1")
        member = self.handle.board.member(swarm_id, "parser")
        self.assertEqual(member["child_session_id"], "child-1")
        self.assertEqual(member["state"], states.ACTIVE)
        self.finish_child("child-1", summary="parser done: 12 tests pass")
        member = self.handle.board.member(swarm_id, "parser")
        self.assertEqual(member["state"], states.WAITING)
        posts = self.handle.board.posts(swarm_id)
        self.assertEqual(posts[-1]["author"], "parser")
        self.assertIn("12 tests pass", posts[-1]["text"])
        self.assertIn("coordinator", posts[-1]["mentions"])
        kinds = [d["kind"] for d in self.handle.board.pending_deliveries(swarm_id)]
        self.assertIn("notify", kinds)

    def test_inline_spawn_reports_inline_mode(self):
        self.start_swarm("task")
        self.fake.delegate_plan = [{
            "results": [{"task_index": 0, "status": "completed", "summary": "joined"}],
            "note": "no_async: ran SYNCHRONOUSLY",
        }]
        result = self.host.call_tool("swarm_dispatch", {"tasks": [{"name": "parser", "brief": "b"}]})
        self.assertEqual(result["mode"], "inline")
        self.assertEqual(result["delegate"]["results"][0]["summary"], "joined")

    def test_dispatch_rejects_bad_names_and_tombstones(self):
        self.start_swarm("task")
        swarm_id = self.swarm()["id"]
        bad = self.host.call_tool("swarm_dispatch", {"tasks": [{"name": "Bad Name", "brief": "x"}]})
        self.assertIsInstance(bad, ToolError)
        self.assertEqual(bad.details["reason"], "invalid_name")
        self.handle.board.add_member(swarm_id, "ghost")
        self.handle.board.set_member_state(swarm_id, "ghost", states.KILLED, "test")
        dead = self.host.call_tool("swarm_dispatch", {"tasks": [{"name": "ghost", "brief": "x"}]})
        self.assertIsInstance(dead, ToolError)
        self.assertEqual(dead.details["reason"], "tombstone")

    def test_dispatch_live_cap(self):
        self.open_host(settings={"max_live_members": 1})
        self.start_swarm("task")
        result = self.host.call_tool("swarm_dispatch", {"tasks": [
            {"name": "a", "brief": "x"}, {"name": "b", "brief": "y"},
        ]})
        self.assertIsInstance(result, ToolError)
        self.assertEqual(result.details["reason"], "live_cap")

    def test_swarm_post_from_worker_and_coordinator(self):
        self.start_swarm("task")
        _, goals = self.dispatch_two()
        swarm_id = self.swarm()["id"]
        self.bind_child(goals[0], "child-1", "sa-1")
        worker = worker_call(self.fs, "child-1")
        result = tools.swarm_post(worker, "@verifier check parser.py @coordinator fyi")
        self.assertIsInstance(result, dict, result)
        self.assertEqual(result["author"], "parser")
        routes = {r["target"]: r for r in result["routes"]}
        self.assertEqual(routes["verifier"]["kind"], "steer")   # active -> steer
        self.assertEqual(routes["coordinator"]["kind"], "notify")
        read = tools.swarm_read(worker)
        self.assertEqual(read["roster"][0]["name"], "parser")
        self.assertEqual(read["last_seq"], result["seq"])

    def test_stranger_session_cannot_post_or_read(self):
        self.start_swarm("task")
        outsider = worker_call(self.fs, "not-in-swarm")
        self.assertIsInstance(tools.swarm_post(outsider, "hello"), ToolError)
        self.assertIsInstance(tools.swarm_read(outsider), ToolError)


class RelayAndGuardTests(FlowBase):
    def test_c2_continue_on_active_is_guarded_noop(self):
        self.start_swarm("task")
        _, goals = self.dispatch_two()
        swarm_id = self.swarm()["id"]
        self.bind_child(goals[0], "child-1", "sa-1")
        self.handle.board.queue_delivery(swarm_id, "parser", "wake", payload="hello", post_seq=1)
        before = len(self.fake.delegate_calls())
        result = self.host.call_tool("swarm_relay", {})
        self.assertIsInstance(result, dict, result)
        entry = result["relayed"][0]
        self.assertEqual(entry["outcome"], "guarded_noop")
        self.assertEqual(entry["guard"], "guard:continue_on_active")
        self.assertEqual(len(self.fake.delegate_calls()), before)
        events = [e["kind"] for e in self.handle.board.events(swarm_id)]
        self.assertIn("guard:continue_on_active", events)
        self.assertEqual(self.handle.board.member(swarm_id, "parser")["state"], states.ACTIVE)

    def test_c2_steer_on_waiting_is_guarded_noop(self):
        self.start_swarm("task")
        _, goals = self.dispatch_two()
        swarm_id = self.swarm()["id"]
        self.bind_child(goals[0], "child-1", "sa-1")
        self.finish_child("child-1")
        self.assertEqual(self.handle.board.member(swarm_id, "parser")["state"], states.WAITING)
        self.handle.board.queue_delivery(swarm_id, "parser", "steer", payload="hello", post_seq=1)
        before = len(self.fake.delegate_calls())
        result = self.host.call_tool("swarm_relay", {})
        entry = [e for e in result["relayed"] if e["kind"] == "steer"][0]
        self.assertEqual(entry["outcome"], "guarded_noop")
        self.assertEqual(entry["guard"], "guard:steer_on_waiting")
        self.assertEqual(len(self.fake.delegate_calls()), before)
        self.assertEqual(self.handle.board.member(swarm_id, "parser")["state"], states.WAITING)

    def test_wake_waiting_uses_continue_and_moves_to_active(self):
        self.start_swarm("task")
        _, goals = self.dispatch_two()
        swarm_id = self.swarm()["id"]
        self.bind_child(goals[0], "child-1", "sa-1")
        self.finish_child("child-1")
        post = self.host.call_tool("swarm_post", {"text": "@parser next step please"})
        self.assertIn("routes", post)
        kinds = [d["kind"] for d in self.handle.board.pending_deliveries(swarm_id)]
        self.assertIn("wake", kinds)
        self.fake.delegate_plan = [{"status": "dispatched", "count": 1, "subagent_ids": ["sa-1"]}]
        result = self.host.call_tool("swarm_relay", {})
        entry = [e for e in result["relayed"] if e["kind"] == "wake"][0]
        self.assertEqual(entry["outcome"], "woken")
        call = self.fake.delegate_calls()[-1]
        self.assertEqual(call["action"], "continue")
        self.assertEqual(call["subagent_id"], "sa-1")
        self.assertIn("next step please", call["message"])
        member = self.handle.board.member(swarm_id, "parser")
        self.assertEqual(member["state"], states.ACTIVE)
        # The continued child re-fires subagent_start with the retained goal marker.
        self.bind_child(goals[0], "child-1", "sa-1")
        self.assertEqual(self.handle.board.member(swarm_id, "parser")["state"], states.ACTIVE)
        rebound = [e for e in self.handle.board.events(swarm_id) if e["kind"] == "session_rebound"]
        self.assertEqual(rebound, [])
        self.assertEqual(result["remaining"], 0)

    def test_steer_active_and_stop_deliveries(self):
        self.start_swarm("task")
        _, goals = self.dispatch_two()
        swarm_id = self.swarm()["id"]
        self.bind_child(goals[0], "child-1", "sa-1")
        self.handle.board.queue_delivery(swarm_id, "parser", "steer", payload="redirect", post_seq=2)
        self.host.call_tool("swarm_relay", {})
        call = self.fake.delegate_calls()[-1]
        self.assertEqual(call["action"], "steer")
        self.assertEqual(call["message"], "redirect")
        self.handle.board.queue_delivery(swarm_id, "parser", "stop", payload="stop")
        self.host.call_tool("swarm_relay", {})
        call = self.fake.delegate_calls()[-1]
        self.assertEqual(call["action"], "stop")
        self.assertEqual(self.handle.board.member(swarm_id, "parser")["state"], states.STOPPED)

    def test_relay_spawn_from_swarm_add(self):
        self.start_swarm("task")
        self.host.run_command("swarm", "add helper do the thing")
        self.fake.delegate_plan = [{"status": "dispatched", "count": 1, "subagent_ids": ["sa-h"]}]
        result = self.host.call_tool("swarm_relay", {})
        entries = [e for e in result["relayed"] if e["kind"] == "spawn"]
        self.assertEqual(entries[0]["outcome"], "spawned")
        member = self.handle.board.member(self.swarm()["id"], "helper")
        self.assertEqual(member["state"], states.ACTIVE)
        self.assertEqual(member["subagent_id"], "sa-h")

    def test_kill_tombstone_and_never_revived(self):
        self.start_swarm("task")
        _, goals = self.dispatch_two()
        swarm_id = self.swarm()["id"]
        self.bind_child(goals[0], "child-1", "sa-1")
        result = self.host.call_tool("swarm_admin", {"action": "kill", "name": "parser"})
        self.assertEqual(result["outcome"], "killed")
        member = self.handle.board.member(swarm_id, "parser")
        self.assertEqual(member["state"], states.KILLED)
        # A stop delivery is queued for the live child; drain it.
        self.host.call_tool("swarm_relay", {})
        self.assertEqual(self.handle.board.member(swarm_id, "parser")["state"], states.KILLED)
        self.finish_child("child-1")
        self.assertEqual(self.handle.board.member(swarm_id, "parser")["state"], states.KILLED)
        again = self.host.call_tool("swarm_admin", {"action": "kill", "name": "parser"})
        self.assertEqual(again["outcome"], "guarded_noop")
        # A later start hook cannot revive the tombstone either.
        self.bind_child(goals[0], "child-1", "sa-1")
        self.assertEqual(self.handle.board.member(swarm_id, "parser")["state"], states.KILLED)
        events = [e["kind"] for e in self.handle.board.events(swarm_id)]
        self.assertIn("guard:start_on_killed", events)

    def test_model_admin_updates_pin(self):
        self.start_swarm("task")
        _, goals = self.dispatch_two()
        swarm_id = self.swarm()["id"]
        self.bind_child(goals[0], "child-1", "sa-1")
        result = self.host.call_tool("swarm_admin", {"action": "model", "name": "parser", "model": "strong-m"})
        self.assertEqual(result["outcome"], "model_updated")
        self.assertEqual(self.handle.pins["child-1"], "strong-m")
        self.assertEqual(self.handle.board.member(swarm_id, "parser")["model_pin"], "strong-m")


class ModelPinTests(FlowBase):
    def test_full_request_rewrite_and_noop_outside_children(self):
        from hermes_sdk.middleware import ModelRequest

        self.open_host()
        self.start_swarm("task")
        _, goals = self.dispatch_two()
        self.bind_child(goals[0], "child-1", "sa-1")
        member = self.handle.board.member(self.swarm()["id"], "parser")
        self.assertEqual(member["model_pin"], "")
        self.host.call_tool("swarm_admin", {"action": "model", "name": "parser", "model": "pinned-m"})
        request = {"model": "old-m", "messages": [{"role": "user", "content": "hi"}], "temperature": 0.3}
        event = ModelRequest(
            request=request, original_request=request, session_id="child-1", model="old-m",
        )
        edit = modelpin.llm_request_handler(None, event)
        self.assertIsNotNone(edit)
        self.assertEqual(edit.request["model"], "pinned-m")
        self.assertEqual(edit.request["messages"], request["messages"])
        self.assertEqual(edit.request["temperature"], 0.3)  # full request, not a patch
        # Outside a bound child session: no-op.
        other = ModelRequest(
            request=request, original_request=request, session_id="coord-session", model="old-m",
        )
        self.assertIsNone(modelpin.llm_request_handler(None, other))
        anonymous = ModelRequest(request=request, original_request=request, session_id=None, model="old-m")
        self.assertIsNone(modelpin.llm_request_handler(None, anonymous))
        # Same model already: no-op (no pointless replacement).
        current = ModelRequest(
            request={**request, "model": "pinned-m"}, original_request=request,
            session_id="child-1", model="pinned-m",
        )
        self.assertIsNone(modelpin.llm_request_handler(None, current))


class C1WorktreeTests(FlowBase):
    def test_non_local_backend_branch_fails_loud(self):
        self.open_host(host_settings=FakeHostSettings("docker"))
        self.start_swarm("task")
        result = self.host.call_tool("swarm_dispatch", {"tasks": [
            {"name": "parser", "brief": "x", "worktree": "branch"},
        ]})
        self.assertIsInstance(result, ToolError)
        self.assertEqual(result.details["reason"], "worktree_backend")
        self.assertIn("persistent local checkout", result.message)
        self.assertEqual(self.fake.delegate_calls(), [])
        self.assertEqual(self.handle.board.members(self.swarm()["id"]), [])

    def test_command_add_branch_on_docker_refused(self):
        self.open_host(host_settings=FakeHostSettings("ssh"))
        self.start_swarm("task")
        out = self.host.run_command("swarm", "add w1 --worktree branch do it")
        self.assertIn("persistent local checkout", out)
        self.assertEqual(self.handle.board.pending_deliveries(self.swarm()["id"]), [])

    def test_core_worktree_isolation_downgrades_branch_to_share(self):
        (self.cwd / "config.yaml").write_text("delegation:\n  worktree_isolation: true\n", encoding="utf-8")
        self.open_host()
        self.start_swarm("task")
        self.fake.delegate_plan = [{"status": "dispatched", "count": 1, "subagent_ids": ["sa-1"]}]
        result = self.host.call_tool("swarm_dispatch", {"tasks": [
            {"name": "parser", "brief": "x", "worktree": "branch"},
        ]})
        self.assertIsInstance(result, dict, result)
        self.assertTrue(any("worktree_isolation" in w for w in result["warnings"]))
        member = self.handle.board.member(self.swarm()["id"], "parser")
        self.assertEqual(member["worktree_mode"], "share")
        self.assertEqual(self.fake.terminal_calls(), [])  # no nested worktree layer
        events = [e["kind"] for e in self.handle.board.events(self.swarm()["id"])]
        self.assertIn("warn:worktree", events)

    def test_branch_dispatch_creates_worktree_and_land_conflict_aborts(self):
        self.open_host()
        self.start_swarm("task")
        self.fake.terminal_plan = [
            {"output": "main\n", "exit_code": 0},          # base branch
            {"output": "true\n", "exit_code": 0},          # inside work tree
            {"output": "prepared\n", "exit_code": 0},      # worktree add
        ]
        self.fake.delegate_plan = [{"status": "dispatched", "count": 1, "subagent_ids": ["sa-1"]}]
        result = self.host.call_tool("swarm_dispatch", {"tasks": [
            {"name": "fix-1", "brief": "x", "worktree": "branch"},
        ]})
        self.assertIsInstance(result, dict, result)
        swarm_id = self.swarm()["id"]
        member = self.handle.board.member(swarm_id, "fix-1")
        self.assertEqual(member["worktree_mode"], "branch")
        self.assertEqual(member["branch"], f"swarm/{swarm_id}/fix-1")
        self.assertEqual(member["base_branch"], "main")
        goals = [t["goal"] for t in self.fake.delegate_calls()[0]["tasks"]]
        self.assertIn("Work only inside this worktree", goals[0])
        self.bind_child(goals[0], "child-1", "sa-1")
        # Land conflict: merge prints LAND_CONFLICT after merge --abort.
        self.fake.terminal_plan = [
            {"output": "", "exit_code": 0},                     # commit step
            {"output": "", "exit_code": 0},                     # rev-parse base
            {"output": "", "exit_code": 0},                     # checkout base
            {"output": "CONFLICT\nLAND_CONFLICT\n", "exit_code": 0},
        ]
        land = self.host.call_tool("swarm_admin", {"action": "land", "name": "fix-1"})
        self.assertEqual(land["outcome"], "conflict_aborted")
        self.assertIn("LAND_CONFLICT", land["output"])
        # Removing (killing) a branch worker aborts when the land conflicts.
        self.fake.terminal_plan = [
            {"output": "", "exit_code": 0},
            {"output": "", "exit_code": 0},
            {"output": "", "exit_code": 0},
            {"output": "CONFLICT\nLAND_CONFLICT\n", "exit_code": 0},
        ]
        killed = self.host.call_tool("swarm_admin", {"action": "kill", "name": "fix-1"})
        self.assertEqual(killed["outcome"], "conflict_aborted")
        self.assertEqual(self.handle.board.member(swarm_id, "fix-1")["state"], states.ACTIVE)
        events = [e["kind"] for e in self.handle.board.events(swarm_id)]
        self.assertIn("land:conflict_aborted", events)
        # A clean merge lands and the kill then tombstones.
        self.fake.terminal_plan = [
            {"output": "", "exit_code": 0},
            {"output": "", "exit_code": 0},
            {"output": "", "exit_code": 0},
            {"output": "LAND_OK\n", "exit_code": 0},
            {"output": "", "exit_code": 0},
            {"output": "", "exit_code": 0},
        ]
        killed = self.host.call_tool("swarm_admin", {"action": "kill", "name": "fix-1"})
        self.assertEqual(killed["outcome"], "killed")
        self.assertEqual(killed["landed"], "landed")
        self.assertEqual(self.handle.board.member(swarm_id, "fix-1")["state"], states.KILLED)


class C4IdentityFlowTests(FlowBase):
    def test_swarm_found_by_conversation_identity_after_session_move(self):
        self.open_host(
            session_id="s-1",
            sessions=FakeSessions({"s-1": ["cv-root", "s-1"], "s-2": ["cv-root", "s-2"]}),
        )
        self.start_swarm("task")
        swarm = self.swarm()
        self.assertEqual(swarm["conv_key"], "cv-root")  # lineage root, not raw session id
        # A call from the post-compression session id resolves the same swarm.
        moved = ToolCall("s-2", _services=self.fs.to_services(),
                         _session=FakeSession("s-2").to_session_service())
        read = tools.swarm_read(moved)
        self.assertIsInstance(read, dict, read)
        self.assertEqual(read["swarm"]["id"], swarm["id"])
        # An explicit ToolCall.conversation_id also resolves it.
        read2 = self.host.call_tool("swarm_read", {}, conversation_id="cv-root")
        self.assertEqual(read2["swarm"]["id"], swarm["id"])

    def test_child_session_id_stability_and_rebind_evidence(self):
        self.start_swarm("task")
        _, goals = self.dispatch_two()
        swarm_id = self.swarm()["id"]
        self.bind_child(goals[0], "child-1", "sa-1")
        self.finish_child("child-1")
        self.host.call_tool("swarm_post", {"text": "@parser wake"})
        self.fake.delegate_plan = [{"status": "dispatched", "count": 1, "subagent_ids": ["sa-1"]}]
        self.host.call_tool("swarm_relay", {})
        # continue keeps the same child session id; start hook re-fires with same id
        self.bind_child(goals[0], "child-1", "sa-1")
        member = self.handle.board.member(swarm_id, "parser")
        self.assertEqual(member["child_session_id"], "child-1")
        self.assertEqual(member["state"], states.ACTIVE)
        self.assertFalse([e for e in self.handle.board.events(swarm_id) if e["kind"] == "session_rebound"])
        # If core ever moves the child's session id, the hook re-binds and records it.
        self.finish_child("child-1")
        self.bind_child(goals[0], "child-1b", "sa-1")
        member = self.handle.board.member(swarm_id, "parser")
        self.assertEqual(member["child_session_id"], "child-1b")
        rebound = [e for e in self.handle.board.events(swarm_id) if e["kind"] == "session_rebound"]
        self.assertEqual(len(rebound), 1)
        self.assertIn("child-1->child-1b", rebound[0]["detail"])

    def test_session_compacted_hook_tracks_moves(self):
        self.start_swarm("task")
        _, goals = self.dispatch_two()
        swarm_id = self.swarm()["id"]
        self.bind_child(goals[0], "child-1", "sa-1")
        self.host.fire_hook("post_compaction", {
            "session_id": "coord-new", "old_session_id": "coord-session",
        })
        self.assertEqual(self.handle.board.swarm(swarm_id)["session_id"], "coord-new")
        self.host.fire_hook("post_compaction", {
            "session_id": "child-1b", "old_session_id": "child-1",
        })
        self.assertEqual(self.handle.board.member(swarm_id, "parser")["child_session_id"], "child-1b")


class SeamHandoffTests(FlowBase):
    """C9: nested delegate_task is agent-loop-only (issue #177386); we hand off."""

    REFUSAL = {"error": "delegate_task must be handled by the agent loop", "error_type": "tool_error"}

    def test_dispatch_handoff_returns_delegate_args_and_keeps_members_live(self):
        self.start_swarm("task")
        self.fake.delegate_plan = [self.REFUSAL]
        result = self.host.call_tool("swarm_dispatch", {"tasks": [
            {"name": "alpha", "brief": "write a", "owns": "a.txt"},
            {"name": "beta", "brief": "write b", "owns": "b.txt"},
        ]})
        self.assertIsInstance(result, dict, result)
        self.assertEqual(result["mode"], "handoff")
        self.assertIn("177386", result["seam_issue"])
        call = result["delegate_task_call"]
        self.assertEqual(len(call["tasks"]), 2)
        goals = [t["goal"] for t in call["tasks"]]
        self.assertTrue(goals[0].startswith("[swarm:"))
        self.assertIn("@alpha]", goals[0])
        self.assertIn("delegate_task", result["instruction"])
        swarm_id = self.swarm()["id"]
        for name in ("alpha", "beta"):
            self.assertEqual(self.handle.board.member(swarm_id, name)["state"], states.ACTIVE)
        events = [e["kind"] for e in self.handle.board.events(swarm_id)]
        self.assertIn("seam:delegate_nested_unavailable", events)
        self.assertTrue(any("handoff" in p["text"] for p in self.handle.board.posts(swarm_id)))
        # The coordinator now calls delegate_task natively; the started hook binds the child.
        self.bind_child(goals[0], "child-alpha", "sa-a")
        member = self.handle.board.member(swarm_id, "alpha")
        self.assertEqual(member["child_session_id"], "child-alpha")
        self.assertEqual(member["state"], states.ACTIVE)

    def test_relay_wake_handoff_issues_continue_action(self):
        self.start_swarm("task")
        _, goals = self.dispatch_two()
        swarm_id = self.swarm()["id"]
        self.bind_child(goals[0], "child-1", "sa-1")
        self.finish_child("child-1")
        self.host.call_tool("swarm_post", {"text": "@parser continue please"})
        self.fake.delegate_plan = [self.REFUSAL]
        result = self.host.call_tool("swarm_relay", {})
        entry = [e for e in result["relayed"] if e["kind"] == "wake"][0]
        self.assertEqual(entry["outcome"], "action_issued")
        self.assertEqual(result["actions"][0]["args"]["action"], "continue")
        self.assertEqual(result["actions"][0]["args"]["subagent_id"], "sa-1")
        self.assertEqual(self.handle.board.member(swarm_id, "parser")["state"], states.WAITING)
        # The hook moves it to ACTIVE only when the continued child really starts.
        self.bind_child(goals[0], "child-1", "sa-1")
        self.assertEqual(self.handle.board.member(swarm_id, "parser")["state"], states.ACTIVE)

    def test_relay_spawn_handoff_from_add(self):
        self.start_swarm("task")
        self.host.run_command("swarm", "add helper do the thing")
        self.fake.delegate_plan = [self.REFUSAL]
        result = self.host.call_tool("swarm_relay", {})
        entry = [e for e in result["relayed"] if e["kind"] == "spawn"][0]
        self.assertEqual(entry["outcome"], "action_issued")
        self.assertEqual(result["actions"][0]["tool"], "delegate_task")
        goal = result["actions"][0]["args"]["tasks"][0]["goal"]
        self.assertIn("@helper]", goal)
        self.assertEqual(self.handle.board.member(self.swarm()["id"], "helper")["state"], states.ACTIVE)


class MonitorFlowTests(FlowBase):
    def test_stall_nudge_posted_once_with_cooldown(self):
        self.open_host(settings={"stall_minutes": 5})
        self.start_swarm("task")
        _, goals = self.dispatch_two()
        swarm_id = self.swarm()["id"]
        self.bind_child(goals[0], "child-1", "sa-1")
        self.finish_child("child-1")
        self.bind_child(goals[1], "child-2", "sa-2")
        self.finish_child("child-2")
        self.assertEqual(self.handle.board.live_members(swarm_id)[0]["state"], states.WAITING)
        future = time.time() + 3600
        self.assertEqual(monitor.check_swarms(self.handle, now=future), 1)
        self.assertEqual(monitor.check_swarms(self.handle, now=future + 1), 0)  # cooldown
        posts = self.handle.board.posts(swarm_id)
        nudge = [p for p in posts if p["author"] == "monitor"]
        self.assertEqual(len(nudge), 1)
        self.assertIn("@coordinator", nudge[0]["text"])
        kinds = [d["kind"] for d in self.handle.board.pending_deliveries(swarm_id)]
        self.assertIn("notify", kinds)

    def test_no_nudge_while_a_member_is_active(self):
        self.open_host(settings={"stall_minutes": 5})
        self.start_swarm("task")
        _, goals = self.dispatch_two()
        swarm_id = self.swarm()["id"]
        self.bind_child(goals[0], "child-1", "sa-1")
        self.finish_child("child-1")  # parser waiting, verifier still ACTIVE
        future = time.time() + 3600
        self.assertEqual(monitor.check_swarms(self.handle, now=future), 0)


if __name__ == "__main__":
    unittest.main()
