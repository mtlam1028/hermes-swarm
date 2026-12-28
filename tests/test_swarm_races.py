"""Concurrency and race adversarial tests for hermes-swarm.

These tests deliberately interleave board writes, command handlers, hooks, monitor
passes and stop/dispatch flows to hunt lost updates, seq gaps/dupes, double starts
and phantom ACTIVE rows.
"""

from __future__ import annotations

import json
import tempfile
import threading
import time
import unittest
from pathlib import Path

from hermes_sdk.testing import TestHost

from support import PLUGIN, PKG, FakeTools, services

runtime_mod = PKG.runtime
tools = PKG.tools
states = PKG.states
monitor = PKG.monitor
Board = PKG.board.Board
SwarmExists = PKG.board.SwarmExists


class RaceBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cwd = Path(self.tmp.name)
        self.host = None
        self.handle = None
        self.open_host()

    def tearDown(self):
        if self.host is not None:
            self.host.dispose()
        self.tmp.cleanup()

    def open_host(self, **kwargs):
        if self.host is not None:
            self.host.dispose()
        kwargs.setdefault("cwd", str(self.cwd))
        kwargs.setdefault("profile_home", str(self.cwd))
        self.fs, self.fake = services(**kwargs)
        self.host = TestHost(PLUGIN, services=self.fs, plugin_id="hermes-swarm")
        self.host.__enter__()
        self.handle = runtime_mod.try_runtime()
        self.assertIsNotNone(self.handle)
        return self.host

    def start_swarm(self, task="race task"):
        return self.host.run_command("swarm", task)

    def swarm(self):
        swarms = self.handle.board.running_swarms()
        self.assertTrue(swarms)
        return swarms[-1]

    def dispatch_one(self, name="parser"):
        self.fake.delegate_plan = [
            {"status": "dispatched", "count": 1, "subagent_ids": ["sa-1"]}
        ]
        result = self.host.call_tool("swarm_dispatch", {"tasks": [
            {"name": name, "brief": "work"}]})
        self.assertIsInstance(result, dict, result)
        goal = self.fake.delegate_calls()[-1]["tasks"][0]["goal"]
        return result, goal

    def bind_child(self, goal, child_session="child-1", subagent_id="sa-1"):
        self.host.fire_hook("subagent_start", {
            "child_goal": goal, "child_session_id": child_session,
            "child_subagent_id": subagent_id, "parent_session_id": "coord-session",
            "parent_turn_id": "", "child_role": "leaf",
        })

    def finish_child(self, child_session="child-1", summary="done"):
        self.host.fire_hook("subagent_stop", {
            "parent_session_id": "coord-session", "child_session_id": child_session,
            "child_summary": summary, "child_status": "completed",
            "tool_call_history": [], "duration_ms": 1,
        })


class ParallelBoardWriteTests(RaceBase):
    def test_parallel_posts_same_board_strict_monotonic_no_gaps(self):
        # Bug class: SQLite WAL contention — parallel writers must not duplicate or
        # skip seq values, and every post must be readable afterwards.
        with tempfile.TemporaryDirectory() as tmp:
            board = Board(Path(tmp) / "swarm.db")
            try:
                swarm = board.create_swarm(conv_key="cv", session_id="s", session_key="",
                                           task="t", cwd="/tmp")
                threads_n, per = 8, 20
                barrier = threading.Barrier(threads_n)
                errors = []

                def writer(idx):
                    try:
                        barrier.wait()
                        for j in range(per):
                            board.post(swarm["id"], f"w{idx}", f"m-{idx}-{j}")
                    except Exception as exc:  # pragma: no cover - failure signal
                        errors.append(exc)

                threads = [threading.Thread(target=writer, args=(i,)) for i in range(threads_n)]
                for t in threads:
                    t.start()
                for t in threads:
                    t.join(timeout=15)
                self.assertEqual(errors, [])
                posts = board.posts(swarm["id"], limit=threads_n * per + 10)
                seqs = [p["seq"] for p in posts]
                self.assertEqual(len(seqs), threads_n * per)
                self.assertEqual(seqs, list(range(1, threads_n * per + 1)))
                self.assertEqual(len({p["text"] for p in posts}), threads_n * per)
            finally:
                board.close()

    def test_concurrent_board_open_and_writes_on_fresh_file(self):
        # Bug class: concurrent open/migration race and WAL busy errors.
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "swarm.db"
            setup = Board(path)
            swarm_id = setup.create_swarm(conv_key="cv", session_id="s", session_key="",
                                          task="t", cwd="/tmp")["id"]
            setup.close()
            n = 4
            barrier = threading.Barrier(n)
            errors = []
            boards = []
            seqs = []

            def worker(idx):
                try:
                    barrier.wait()
                    board = Board(path)
                    boards.append(board)
                    own = []
                    for j in range(5):
                        own.append(board.post(swarm_id, f"t{idx}", f"p{idx}-{j}"))
                    seqs.extend(own)
                except Exception as exc:  # pragma: no cover - failure signal
                    errors.append(exc)

            threads = [threading.Thread(target=worker, args=(i,)) for i in range(n)]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=20)
            for board in boards:
                board.close()
            self.assertEqual(errors, [])
            check = Board(path)
            try:
                posts = check.posts(swarm_id, limit=100)
                self.assertEqual(len(posts), n * 5)
                self.assertEqual([p["seq"] for p in posts], list(range(1, n * 5 + 1)))
                self.assertEqual(sorted(seqs), list(range(1, n * 5 + 1)))
            finally:
                check.close()

    def test_parallel_create_swarm_exactly_one_winner(self):
        # Bug class: check-then-insert race — two concurrent starts in one
        # conversation must never create two running swarms.
        with tempfile.TemporaryDirectory() as tmp:
            board = Board(Path(tmp) / "swarm.db")
            try:
                n = 8
                barrier = threading.Barrier(n)
                wins = []
                conflicts = []
                errors = []

                def creator(idx):
                    try:
                        barrier.wait()
                        try:
                            row = board.create_swarm(conv_key="same-cv", session_id="s",
                                                     session_key="", task=f"t{idx}", cwd="/tmp")
                            wins.append(row["id"])
                        except SwarmExists as exc:
                            conflicts.append(exc.swarm_id)
                    except Exception as exc:  # pragma: no cover
                        errors.append(exc)

                threads = [threading.Thread(target=creator, args=(i,)) for i in range(n)]
                for t in threads:
                    t.start()
                for t in threads:
                    t.join(timeout=15)
                self.assertEqual(errors, [])
                self.assertEqual(len(wins), 1)
                self.assertEqual(len(conflicts), n - 1)
                self.assertEqual(len(board.running_swarms()), 1)
                self.assertEqual(board.running_swarms()[0]["id"], wins[0])
            finally:
                board.close()

    def test_double_swarm_start_command_in_one_conversation(self):
        # Bug class: two concurrent `/swarm <task>` command handlers in one chat.
        barrier = threading.Barrier(2)
        outputs = []
        errors = []

        def starter(task):
            try:
                barrier.wait()
                outputs.append(self.host.run_command("swarm", task))
            except Exception as exc:  # pragma: no cover
                errors.append(exc)

        t1 = threading.Thread(target=starter, args=("task A",))
        t2 = threading.Thread(target=starter, args=("task B",))
        t1.start(); t2.start()
        t1.join(timeout=15); t2.join(timeout=15)
        self.assertEqual(errors, [])
        self.assertEqual(len(outputs), 2)
        self.assertEqual(sum("started" in o for o in outputs), 1, outputs)
        self.assertEqual(sum("already active" in o for o in outputs), 1, outputs)
        self.assertEqual(len(self.handle.board.running_swarms()), 1)
        self.assertEqual(len(self.handle.board.posts(self.swarm()["id"])), 1)

    def test_board_writes_from_hook_and_command_handler_concurrently(self):
        # Bug class: hook board writes racing command handler board writes.
        self.start_swarm()
        _, goal = self.dispatch_one()
        self.bind_child(goal)
        swarm_id = self.swarm()["id"]
        threads_n = 2
        barrier = threading.Barrier(threads_n)
        errors = []

        def say_loop():
            try:
                barrier.wait()
                for i in range(10):
                    self.host.run_command("swarm", f"say @parser msg {i}")
            except Exception as exc:  # pragma: no cover
                errors.append(exc)

        def hook_loop():
            try:
                barrier.wait()
                for i in range(10):
                    self.finish_child(summary=f"report {i}")
            except Exception as exc:  # pragma: no cover
                errors.append(exc)

        t1 = threading.Thread(target=say_loop)
        t2 = threading.Thread(target=hook_loop)
        t1.start(); t2.start()
        t1.join(timeout=20); t2.join(timeout=20)
        self.assertEqual(errors, [])
        posts = self.handle.board.posts(swarm_id, limit=100)
        seqs = [p["seq"] for p in posts]
        self.assertEqual(seqs, list(range(1, len(seqs) + 1)))
        self.assertGreaterEqual(len(posts), 21)  # user + 10 says + 10 reports
        self.assertEqual(self.handle.board.member(swarm_id, "parser")["state"], states.WAITING)


class StopDispatchRaceTests(RaceBase):
    def test_dispatch_while_stop_in_flight_retires_and_stops_bound_child(self):
        # Bug class: dispatch/stop race — /swarm stop runs while delegate_task is in
        # flight, before subagent_id is bound. Dispatch must not leave a phantom
        # ACTIVE row or an unstoppable child.
        class StopDuringDelegate(FakeTools):
            def __init__(self, host_ref, handle_ref):
                super().__init__()
                self._host_ref = host_ref
                self._handle_ref = handle_ref

            def call(self, name, args):
                if name == "delegate_task":
                    self.calls.append((name, dict(args)))
                    handle = self._handle_ref[0]
                    swarm = handle.board.running_swarms()[-1]
                    for member in handle.board.members(swarm["id"]):
                        if member["state"] == states.ACTIVE:
                            handle.board.set_member_state(
                                swarm["id"], member["name"], states.STOPPED,
                                "swarm stopped while dispatch in flight")
                    handle.board.set_swarm_status(swarm["id"], "stopped")
                    return json.dumps({"status": "dispatched", "count": 1,
                                       "subagent_ids": ["sa-race"]})
                return super().call(name, args)

        host_ref, handle_ref = [None], [None]
        tools_obj = StopDuringDelegate(host_ref, handle_ref)
        self.open_host(tools=tools_obj)
        host_ref[0] = self.host
        handle_ref[0] = self.handle
        self.start_swarm()
        result = self.host.call_tool("swarm_dispatch", {"tasks": [
            {"name": "parser", "brief": "x"}]})
        self.assertIsInstance(result, dict, result)
        self.assertIn("stopped while dispatch was in flight", " ".join(result["warnings"]))
        swarm_id = self.swarm()["id"] if self.handle.board.running_swarms() else \
            self.handle.board.swarm_by_conv("coord-session", include_stopped=True)["id"]
        member = self.handle.board.member(swarm_id, "parser")
        self.assertEqual(member["state"], states.STOPPED)
        self.assertEqual(member["subagent_id"], "sa-race")
        self.assertFalse(any(m["state"] == states.ACTIVE
                             for m in self.handle.board.members(swarm_id)))
        pending = self.handle.board.pending_deliveries(swarm_id)
        self.assertTrue(any(d["kind"] == "stop" and d["target"] == "parser" for d in pending), pending)
        self.assertIn("dispatch:stopped_race",
                      [e["kind"] for e in self.handle.board.events(swarm_id)])

    def test_monitor_tick_after_stop_or_kill_never_nudges(self):
        # Bug class: monitor tick firing during/after stop or kill.
        self.start_swarm()
        _, goal = self.dispatch_one()
        self.bind_child(goal)
        self.finish_child()
        swarm_id = self.swarm()["id"]
        self.host.run_command("swarm", "stop")
        future = time.time() + 7200
        self.assertEqual(monitor.check_swarms(self.handle, now=future), 0)
        self.assertEqual([p for p in self.handle.board.posts(swarm_id) if p["author"] == "monitor"], [])

    def test_monitor_tick_racing_swarm_stop_does_not_crash_or_double(self):
        # Bug class: check_swarms racing /swarm stop.
        self.open_host(settings={"stall_minutes": 5})
        self.start_swarm()
        _, goal = self.dispatch_one()
        self.bind_child(goal)
        self.finish_child()
        swarm_id = self.swarm()["id"]
        future = time.time() + 7200
        barrier = threading.Barrier(2)
        results = {}
        errors = []

        def tick():
            try:
                barrier.wait()
                results["nudges"] = monitor.check_swarms(self.handle, now=future)
            except Exception as exc:  # pragma: no cover
                errors.append(exc)

        def stop():
            try:
                barrier.wait()
                results["stop"] = self.host.run_command("swarm", "stop")
            except Exception as exc:  # pragma: no cover
                errors.append(exc)

        t1 = threading.Thread(target=tick)
        t2 = threading.Thread(target=stop)
        t1.start(); t2.start()
        t1.join(timeout=15); t2.join(timeout=15)
        self.assertEqual(errors, [])
        self.assertEqual(self.handle.board.swarm(swarm_id)["status"], "stopped")
        nudges = [p for p in self.handle.board.posts(swarm_id) if p["author"] == "monitor"]
        self.assertLessEqual(len(nudges), 1)
        self.assertLessEqual(results.get("nudges", 0), 1)
        # once stopped, a later tick is always silent
        self.assertEqual(monitor.check_swarms(self.handle, now=future + 1000), 0)

    def test_parallel_hook_events_and_admin_kill_do_not_corrupt_state(self):
        # Bug class: kill racing child-finish hook — tombstone must win permanently.
        self.start_swarm()
        _, goal = self.dispatch_one()
        self.bind_child(goal)
        swarm_id = self.swarm()["id"]
        barrier = threading.Barrier(2)
        errors = []

        def killer():
            try:
                barrier.wait()
                self.host.call_tool("swarm_admin", {"action": "kill", "name": "parser"})
            except Exception as exc:  # pragma: no cover
                errors.append(exc)

        def finisher():
            try:
                barrier.wait()
                self.finish_child()
            except Exception as exc:  # pragma: no cover
                errors.append(exc)

        t1 = threading.Thread(target=killer)
        t2 = threading.Thread(target=finisher)
        t1.start(); t2.start()
        t1.join(timeout=15); t2.join(timeout=15)
        self.assertEqual(errors, [])
        self.assertEqual(self.handle.board.member(swarm_id, "parser")["state"], states.KILLED)
        posts = self.handle.board.posts(swarm_id, limit=100)
        self.assertEqual([p["seq"] for p in posts], list(range(1, len(posts) + 1)))


if __name__ == "__main__":
    unittest.main()
