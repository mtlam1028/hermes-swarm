"""State-persistence tests: queued stops across a second swarm start and hop
counts across the delegate_task handoff mode."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from hermes_sdk.testing import TestHost

from support import PLUGIN, PKG, services, worker_call

states = PKG.states
tools = PKG.tools
board_mod = PKG.board


class _PersistenceBase(unittest.TestCase):
    REFUSAL = {"error": "delegate_task must be handled by the agent loop",
               "error_type": "tool_error"}

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.cwd = Path(self.tmp.name)
        self.open_host()

    def open_host(self, **kwargs):
        if getattr(self, "host", None) is not None:
            self.host.dispose()
            try:
                self.fs.dispose()
            except Exception:
                pass
        kwargs.setdefault("cwd", str(self.cwd))
        kwargs.setdefault("profile_home", str(self.cwd))
        self.fs, self.fake = services(**kwargs)
        self.host = TestHost(PLUGIN, services=self.fs, plugin_id="hermes-swarm")
        self.host.__enter__()
        self.addCleanup(self.host.dispose)
        self.handle = PKG.runtime.try_runtime()
        self.assertIsNotNone(self.handle)

    def start_swarm(self, task="build the widget"):
        return self.host.run_command("swarm", task)

    def swarm(self):
        swarms = self.handle.board.running_swarms()
        self.assertTrue(swarms, "expected a running swarm")
        return swarms[-1]

    def dispatch_two(self):
        self.fake.delegate_plan = [
            {"status": "dispatched", "mode": "background", "count": 2,
             "subagent_ids": ["sa-1", "sa-2"]}
        ]
        result = self.host.call_tool("swarm_dispatch", {"tasks": [
            {"name": "parser", "brief": "parse it"},
            {"name": "verifier", "brief": "verify it", "role": "verifier"},
        ]})
        self.assertIsInstance(result, dict, result)
        goals = [t["goal"] for t in self.fake.delegate_calls()[0]["tasks"]]
        return result, goals

    def bind_child(self, goal, child_session, subagent_id):
        self.host.fire_hook("subagent_start", {
            "child_goal": goal, "child_session_id": child_session,
            "child_subagent_id": subagent_id, "parent_session_id": "coord-session",
            "parent_turn_id": "", "child_role": "leaf",
        })

    def finish_child(self, child_session, summary="done", status="completed"):
        self.host.fire_hook("subagent_stop", {
            "parent_session_id": "coord-session", "child_session_id": child_session,
            "child_summary": summary, "child_status": status,
            "tool_call_history": [], "duration_ms": 10,
        })


class QueuedStopPersistenceTests(_PersistenceBase):
    def test_queued_stop_survives_second_swarm_start_and_is_drained(self):
        self.start_swarm("first")
        swarm_a = self.swarm()["id"]
        _, goals = self.dispatch_two()
        self.bind_child(goals[0], "child-1", "sa-1")

        out = self.host.run_command("swarm", "stop")
        self.assertIn("stopped", out)
        stops = [d for d in self.handle.board.pending_deliveries(swarm_a)
                 if d["kind"] == "stop" and d["target"] == "parser"]
        self.assertEqual(len(stops), 1, stops)

        # Starting a second swarm in the same conversation must keep the old
        # queued stop delivery instead of stranding it behind the new row.
        second = self.start_swarm("second")
        self.assertIn("started", second)
        running = self.handle.board.running_swarms()
        self.assertEqual(len(running), 1)
        swarm_b = running[0]["id"]
        self.assertNotEqual(swarm_b, swarm_a)
        stops = [d for d in self.handle.board.pending_deliveries(swarm_a)
                 if d["kind"] == "stop" and d["target"] == "parser"]
        self.assertEqual(len(stops), 1)

        # The next relay still drains the old stop (safety) before serving B.
        before = len(self.fake.delegate_calls())
        result = self.host.call_tool("swarm_relay", {})
        self.assertIsInstance(result, dict, result)
        self.assertEqual(result["swarm_id"], swarm_a)
        new_calls = self.fake.delegate_calls()[before:]
        stop_calls = [c for c in new_calls if c.get("action") == "stop"]
        self.assertEqual(len(stop_calls), 2)
        self.assertIn("sa-1", [c["subagent_id"] for c in stop_calls])
        self.assertEqual(self.handle.board.pending_deliveries(swarm_a), [])

        # Once drained, the new swarm is selected normally.
        self.assertEqual(
            self.handle.board.swarm_by_conv("coord-session", include_stopped=True)["id"],
            swarm_b,
        )

    def test_board_layer_keeps_stop_delivery_when_creating_second_swarm(self):
        with tempfile.TemporaryDirectory() as tmp:
            board = board_mod.Board(Path(tmp) / "swarm.db")
            try:
                first = board.create_swarm(conv_key="cv", session_id="s",
                                           session_key="", task="one", cwd=tmp)
                board.add_member(first["id"], "w", state=states.ACTIVE)
                board.queue_delivery(first["id"], "w", "stop", payload="swarm stop")
                board.set_swarm_status(first["id"], "stopped")
                second = board.create_swarm(conv_key="cv", session_id="s",
                                            session_key="", task="two", cwd=tmp)
                pending = board.pending_deliveries(first["id"])
                self.assertTrue(any(d["kind"] == "stop" and d["target"] == "w"
                                    for d in pending), pending)
                self.assertEqual(board.swarm_by_conv("cv", include_stopped=True)["id"],
                                 first["id"])
                for d in pending:
                    board.delete_delivery(d["id"])
                self.assertEqual(board.swarm_by_conv("cv", include_stopped=True)["id"],
                                 second["id"])
            finally:
                board.close()


class HandoffHopPersistenceTests(_PersistenceBase):
    def test_hop_depth_persists_through_handoff_and_hop_cap_still_binds(self):
        self.open_host(settings={"loop_hop_cap": 2})
        self.start_swarm("task")
        swarm_id = self.swarm()["id"]
        _, goals = self.dispatch_two()
        self.bind_child(goals[0], "child-1", "sa-1")
        self.bind_child(goals[1], "child-2", "sa-2")
        self.finish_child("child-1")  # parser is WAITING (wakeable)
        self.assertEqual(self.handle.board.member(swarm_id, "parser")["state"],
                         states.WAITING)

        # verifier (depth 0) posts @parser -> wake delivery carries depth 1.
        post1 = tools.swarm_post(worker_call(self.fs, "child-2"), "@parser next step")
        self.assertIsInstance(post1, dict, post1)
        wake = [d for d in self.handle.board.pending_deliveries(swarm_id)
                if d["kind"] == "wake"]
        self.assertEqual(len(wake), 1)
        self.assertEqual(wake[0]["hop_depth"], 1)
        self.assertEqual(self.handle.board.post_by_seq(post1["seq"])["hop_depth"], 0)

        # Nested delegate_task is refused -> handoff mode. The delivery is consumed
        # even though the coordinator executes delegate_task manually.
        self.fake.delegate_plan = [self.REFUSAL]
        relay1 = self.host.call_tool("swarm_relay", {})
        entry = [e for e in relay1["relayed"] if e["kind"] == "wake"][0]
        self.assertEqual(entry["outcome"], "action_issued")
        parser = self.handle.board.member(swarm_id, "parser")
        self.assertEqual(parser["state"], states.WAITING)
        self.assertEqual(parser["hop_depth"], 1)

        # Hook fires when the coordinator's manual continue really starts the child.
        self.bind_child(goals[0], "child-1", "sa-1")
        self.assertEqual(self.handle.board.member(swarm_id, "parser")["state"],
                         states.ACTIVE)
        self.assertEqual(self.handle.board.member(swarm_id, "parser")["hop_depth"], 1)

        # parser (depth 1) posts @verifier -> steer delivery carries depth 2 (at cap).
        post2 = tools.swarm_post(worker_call(self.fs, "child-1"), "@verifier check it")
        self.assertIsInstance(post2, dict, post2)
        self.assertEqual(self.handle.board.post_by_seq(post2["seq"])["hop_depth"], 1)
        steer = [d for d in self.handle.board.pending_deliveries(swarm_id)
                 if d["kind"] == "steer"]
        self.assertEqual(len(steer), 1)
        self.assertEqual(steer[0]["hop_depth"], 2)
        self.assertFalse(post2["escalated_to_coordinator"])

        # Consume that steer in handoff mode too: depth must persist on verifier.
        self.fake.delegate_plan = [self.REFUSAL]
        relay2 = self.host.call_tool("swarm_relay", {})
        steer_entry = [e for e in relay2["relayed"] if e["kind"] == "steer"][0]
        self.assertEqual(steer_entry["outcome"], "action_issued")
        self.assertEqual(self.handle.board.member(swarm_id, "verifier")["hop_depth"], 2)

        # verifier (depth 2) mentions parser -> depth 3 exceeds cap 2 -> escalated.
        post3 = tools.swarm_post(worker_call(self.fs, "child-2"), "@parser are you done")
        self.assertIsInstance(post3, dict, post3)
        self.assertTrue(post3["escalated_to_coordinator"])
        self.assertEqual(self.handle.board.post_by_seq(post3["seq"])["hop_depth"], 2)
        targets = {r["target"] for r in post3["routes"]}
        self.assertNotIn("parser", targets)
        self.assertIn("coordinator", targets)
        pending = self.handle.board.pending_deliveries(swarm_id)
        self.assertFalse(any(d["target"] == "parser" and d["kind"] in ("wake", "steer")
                             for d in pending), pending)


if __name__ == "__main__":
    unittest.main()
