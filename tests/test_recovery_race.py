"""Regression tests for the recovery ↔ handoff race (SPEC-v2 PART A / ruling M1–M2).

_recover_after_restart must preserve an ACTIVE member whose owner lease is the
CURRENT live process instance (hot-reload / pending handoff), preserve a member
owned by another live process, and retire everything else (genuine restart with
a reused PID, dead owner, no lease). STOPPED/KILLED rows are never revived.
"""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from hermes_sdk.testing import TestHost

from support import PLUGIN, PKG, services

runtime_mod = PKG.runtime
board_mod = PKG.board
states = PKG.states
Board = board_mod.Board


class RecoveryBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cwd = Path(self.tmp.name)
        self.fs, self.fake = services(cwd=str(self.cwd), profile_home=str(self.cwd))
        self.host = TestHost(PLUGIN, services=self.fs, plugin_id="hermes-swarm")
        self.host.__enter__()
        self.handle = runtime_mod.try_runtime()
        self.assertIsNotNone(self.handle)
        self.board = self.handle.board

    def tearDown(self):
        self.host.dispose()
        self.tmp.cleanup()

    def start(self, task="recovery task"):
        self.host.run_command("swarm", task)
        return self.board.running_swarms()[-1]["id"]

    def set_owner(self, swarm_id, name, pid, token):
        with self.board._lock:
            self.board._db.execute(
                "INSERT OR REPLACE INTO member_owners (swarm_id, name, pid, proc_start, updated_at)"
                " VALUES (?,?,?,?,0)", (swarm_id, name, pid, token))
            self.board._db.commit()

    def clear_owner(self, swarm_id, name):
        with self.board._lock:
            self.board._db.execute(
                "DELETE FROM member_owners WHERE swarm_id=? AND name=?", (swarm_id, name))
            self.board._db.commit()

    def kinds(self, swarm_id):
        return [e["kind"] for e in self.board.events(swarm_id)]

    def recover(self):
        return runtime_mod._recover_after_restart(self.board)


class SameInstancePreserveTests(RecoveryBase):
    def test_handoff_member_preserved_then_binds_end_to_end(self):
        # The race: a dispatch handoff leaves an ACTIVE, unbound member; a re-init
        # in the SAME live process must preserve it so the start hook can still bind.
        swarm_id = self.start()
        self.fake.delegate_plan = [
            {"error": "delegate_task must be handled by the agent loop"}
        ]
        result = self.host.call_tool("swarm_dispatch", {"tasks": [
            {"name": "parser", "brief": "work"}]})
        self.assertIsInstance(result, dict, result)
        self.assertEqual(result.get("mode"), "handoff")
        goal = self.fake.delegate_calls()[-1]["tasks"][0]["goal"]
        member = self.board.member(swarm_id, "parser")
        self.assertEqual(member["state"], states.ACTIVE)
        self.assertEqual(member["child_session_id"], "")

        retired = self.recover()  # hot-reload in the same live process
        self.assertEqual(retired, 0)
        self.assertEqual(self.board.member(swarm_id, "parser")["state"], states.ACTIVE)
        self.assertIn("recovery:live_workers_preserved", self.kinds(swarm_id))
        self.assertNotIn("recovery:orphaned_active", self.kinds(swarm_id))

        # Bind-after-preserve through the real start hook.
        self.host.fire_hook("subagent_start", {
            "child_goal": goal, "child_session_id": "child-hot",
            "child_subagent_id": "sa-hot", "parent_session_id": "coord-session",
            "parent_turn_id": "", "child_role": "leaf",
        })
        bound = self.board.member(swarm_id, "parser")
        self.assertEqual(bound["state"], states.ACTIVE)
        self.assertEqual(bound["child_session_id"], "child-hot")
        self.assertEqual(bound["subagent_id"], "sa-hot")

    def test_both_empty_tokens_pid_match_preserved(self):
        # E1: unreadable /proc (e.g. macOS) degrades identity to pid-only; both
        # tokens '' with a matching PID must preserve, never orphan a live handoff.
        swarm_id = self.start()
        self.board.add_member(swarm_id, "worker", state=states.ACTIVE)
        self.set_owner(swarm_id, "worker", os.getpid(), "")
        with mock.patch.object(runtime_mod, "current_process_identity",
                               return_value=(os.getpid(), "")):
            retired = self.recover()
        self.assertEqual(retired, 0)
        self.assertEqual(self.board.member(swarm_id, "worker")["state"], states.ACTIVE)
        self.assertIn("recovery:live_workers_preserved", self.kinds(swarm_id))


class GenuineRestartRetireTests(RecoveryBase):
    def test_same_pid_different_start_token_retired(self):
        # PID reused by a new process instance: start tokens differ → retire.
        swarm_id = self.start()
        self.board.add_member(swarm_id, "worker", state=states.ACTIVE)
        self.set_owner(swarm_id, "worker", os.getpid(), "previous-process-instance")
        retired = self.recover()
        self.assertEqual(retired, 1)
        self.assertEqual(self.board.member(swarm_id, "worker")["state"], states.STOPPED)
        self.assertIn("recovery:orphaned_active", self.kinds(swarm_id))

    def test_asymmetric_tokens_retired(self):
        # E2: one token '' and one not fails the same-instance match → retire.
        swarm_id = self.start()
        self.board.add_member(swarm_id, "worker", state=states.ACTIVE)
        self.set_owner(swarm_id, "worker", os.getpid(), "")
        # Current identity on Linux carries a real start token, so '' != real.
        _, cur_start = board_mod.current_process_identity()
        self.assertTrue(cur_start, "test requires a readable /proc start token")
        retired = self.recover()
        self.assertEqual(retired, 1)
        self.assertEqual(self.board.member(swarm_id, "worker")["state"], states.STOPPED)

    def test_dead_owner_retired(self):
        swarm_id = self.start()
        self.board.add_member(swarm_id, "worker", state=states.ACTIVE)
        proc = subprocess.Popen([sys.executable, "-c", "pass"])
        proc.wait()
        self.set_owner(swarm_id, "worker", proc.pid, "")
        retired = self.recover()
        self.assertEqual(retired, 1)
        self.assertEqual(self.board.member(swarm_id, "worker")["state"], states.STOPPED)

    def test_no_lease_retired(self):
        swarm_id = self.start()
        self.board.add_member(swarm_id, "worker", state=states.ACTIVE)
        self.clear_owner(swarm_id, "worker")
        retired = self.recover()
        self.assertEqual(retired, 1)
        self.assertEqual(self.board.member(swarm_id, "worker")["state"], states.STOPPED)


class CrossProcessPreserveTests(RecoveryBase):
    def test_other_live_process_owner_preserved(self):
        swarm_id = self.start()
        self.board.add_member(swarm_id, "worker", state=states.ACTIVE)
        other_pid = os.getppid()  # a live process that is not this one
        self.assertNotEqual(other_pid, os.getpid())
        token = board_mod._read_proc_start(other_pid)
        self.set_owner(swarm_id, "worker", other_pid, token)
        retired = self.recover()
        self.assertEqual(retired, 0)
        self.assertEqual(self.board.member(swarm_id, "worker")["state"], states.ACTIVE)
        self.assertIn("recovery:live_workers_preserved", self.kinds(swarm_id))


class NoRevivalTests(RecoveryBase):
    def test_stopped_and_killed_never_revived(self):
        swarm_id = self.start()
        self.board.add_member(swarm_id, "stopped", state=states.STOPPED)
        self.board.add_member(swarm_id, "tomb", state=states.KILLED)
        retired = self.recover()
        self.assertEqual(retired, 0)
        self.assertEqual(self.board.member(swarm_id, "stopped")["state"], states.STOPPED)
        self.assertEqual(self.board.member(swarm_id, "tomb")["state"], states.KILLED)
        self.assertNotIn("recovery:orphaned_active", self.kinds(swarm_id))


if __name__ == "__main__":
    unittest.main()
