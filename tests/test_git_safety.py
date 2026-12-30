"""Git-safety tests for the land/commit/merge path.

Covers the maintainer review requirements:
* commit and merge failures are detected from git RETURN CODES, not output prefixes;
* a long conflict output (>400 chars) is still detected and aborts;
* the worker worktree and edits are preserved on any failed commit or merge;
* landing an ACTIVE worker stops and joins it first (it never commits/merges a
  worktree while the child is still writing to it).
"""

from __future__ import annotations

import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from hermes_sdk.testing import TestHost

from support import PLUGIN, PKG, FakeTools, services

tools = PKG.tools
states = PKG.states
runtime_mod = PKG.runtime

GIT = shutil.which("git")


def git(repo: Path, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(["git", "-C", str(repo), *args], capture_output=True,
                          text=True, timeout=30)


def sh(command: str) -> subprocess.CompletedProcess:
    return subprocess.run(command, shell=True, capture_output=True, text=True, timeout=60)


class GitSafetyBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cwd = Path(self.tmp.name)
        self.host = None
        self.handle = None

    def tearDown(self):
        if self.host is not None:
            self.host.dispose()
        self.tmp.cleanup()

    def open_host(self, **kwargs):
        if self.host is not None:
            self.host.dispose()
        kwargs.setdefault("cwd", str(self.cwd))
        kwargs.setdefault("profile_home", str(self.cwd))
        tools_obj = kwargs.pop("tools", None)
        self.fs, self.fake = services(tools=tools_obj, **kwargs)
        self.host = TestHost(PLUGIN, services=self.fs, plugin_id="hermes-swarm")
        self.host.__enter__()
        self.addCleanup(self.host.dispose)
        self.handle = runtime_mod.try_runtime()
        self.assertIsNotNone(self.handle)
        return self.host

    def start_swarm(self):
        out = self.host.run_command("swarm", "build the widget")
        self.assertIn("started", out)

    def swarm(self):
        swarms = self.handle.board.running_swarms()
        self.assertTrue(swarms)
        return swarms[-1]

    def dispatch_branch_worker(self, name="fix-1", subagent_id="sa-1"):
        self.fake.terminal_plan = [
            {"output": "main\n", "exit_code": 0},        # base branch
            {"output": "true\n", "exit_code": 0},        # inside work tree
            {"output": "prepared\n", "exit_code": 0},    # worktree add
        ]
        self.fake.delegate_plan = [
            {"status": "dispatched", "count": 1, "subagent_ids": [subagent_id]}
        ]
        result = self.host.call_tool("swarm_dispatch", {"tasks": [
            {"name": name, "brief": "edit files", "worktree": "branch"},
        ]})
        self.assertIsInstance(result, dict, result)
        goal = self.fake.delegate_calls()[0]["tasks"][0]["goal"]
        return goal

    def bind_child(self, goal, child_session="child-1", subagent_id="sa-1"):
        self.host.fire_hook("subagent_start", {
            "child_goal": goal, "child_session_id": child_session,
            "child_subagent_id": subagent_id, "parent_session_id": "coord-session",
            "parent_turn_id": "", "child_role": "leaf",
        })

    def finish_child(self, child_session="child-1"):
        self.host.fire_hook("subagent_stop", {
            "parent_session_id": "coord-session", "child_session_id": child_session,
            "child_summary": "done", "child_status": "completed",
            "tool_call_history": [], "duration_ms": 10,
        })

    def bind_and_finish(self, goal, child_session="child-1", subagent_id="sa-1"):
        self.bind_child(goal, child_session=child_session, subagent_id=subagent_id)
        self.finish_child(child_session)

    def commands_after(self, before_index):
        return [args.get("command", "") for name, args in self.fake.calls[before_index:]
                if name == "terminal"]


class FailedCommitAndMergeTests(GitSafetyBase):
    def test_failed_commit_preserves_worktree_and_aborts(self):
        self.open_host()
        self.start_swarm()
        goal = self.dispatch_branch_worker()
        self.bind_and_finish(goal)
        swarm_id = self.swarm()["id"]
        before = self.handle.board.member(swarm_id, "fix-1")
        self.assertIn("branch", (before["worktree_mode"],))
        self.fake.calls.clear()
        # Commit fails (non-zero). The merge/removal steps must never run, even
        # though FakeTools' default terminal answer would report LAND_OK.
        self.fake.terminal_plan = [
            {"output": "fatal: pre-commit hook rejected the commit\n", "exit_code": 1},
        ]
        land = self.host.call_tool("swarm_admin", {"action": "land", "name": "fix-1"})
        self.assertEqual(land["outcome"], "error")
        self.assertEqual(land.get("stage"), "commit")
        self.assertEqual(land.get("exit_code"), 1)
        commands = self.commands_after(0)
        self.assertEqual(len(commands), 1, commands)
        self.assertIn("commit -m", commands[0])
        self.assertFalse(any("worktree remove" in c or "branch -D" in c for c in commands))
        after = self.handle.board.member(swarm_id, "fix-1")
        self.assertEqual(after["worktree_mode"], "branch")
        self.assertEqual(after["branch"], before["branch"])
        self.assertEqual(after["worktree_path"], before["worktree_path"])
        events = [e["kind"] for e in self.handle.board.events(swarm_id)]
        self.assertIn("land:commit_failed", events)

    def test_long_conflict_output_detected_by_return_code_and_preserves_worktree(self):
        self.open_host()
        self.start_swarm()
        goal = self.dispatch_branch_worker()
        self.bind_and_finish(goal)
        swarm_id = self.swarm()["id"]
        before = self.handle.board.member(swarm_id, "fix-1")
        long_conflict = "".join(
            f"CONFLICT (content): Merge conflict in generated/module_{i:03d}.py\n"
            for i in range(20)
        ) + "Automatic merge failed; fix conflicts and then commit the result.\n"
        self.assertGreater(len(long_conflict), 400)
        self.assertNotIn("LAND_CONFLICT", long_conflict)
        self.fake.calls.clear()
        self.fake.terminal_plan = [
            {"output": "", "exit_code": 0},                    # commit
            {"output": "", "exit_code": 0},                    # rev-parse base
            {"output": "", "exit_code": 0},                    # checkout base
            {"output": long_conflict, "exit_code": 1},         # merge fails
        ]
        land = self.host.call_tool("swarm_admin", {"action": "land", "name": "fix-1"})
        self.assertEqual(land["outcome"], "conflict_aborted")
        self.assertEqual(land.get("exit_code"), 1)
        commands = self.commands_after(0)
        self.assertEqual(len(commands), 4, commands)
        self.assertTrue(any("merge --no-ff" in c for c in commands))
        self.assertFalse(any("worktree remove" in c or "branch -D" in c for c in commands))
        after = self.handle.board.member(swarm_id, "fix-1")
        self.assertEqual(after["worktree_mode"], "branch")
        self.assertEqual(after["branch"], before["branch"])
        self.assertEqual(after["worktree_path"], before["worktree_path"])
        events = [e["kind"] for e in self.handle.board.events(swarm_id)]
        self.assertIn("land:conflict_aborted", events)

    def test_long_clean_merge_output_succeeds_by_return_code(self):
        self.open_host()
        self.start_swarm()
        goal = self.dispatch_branch_worker()
        self.bind_and_finish(goal)
        swarm_id = self.swarm()["id"]
        long_clean = "".join(
            f" merge bookkeeping line {i:04d} for the fast-forward-free merge\n"
            for i in range(20)
        )
        self.assertGreater(len(long_clean), 400)
        self.assertNotIn("LAND_OK", long_clean)
        self.fake.calls.clear()
        self.fake.terminal_plan = [
            {"output": "", "exit_code": 0},
            {"output": "", "exit_code": 0},
            {"output": "", "exit_code": 0},
            {"output": long_clean, "exit_code": 0},
            {"output": "", "exit_code": 0},   # worktree remove
            {"output": "", "exit_code": 0},   # branch -D
        ]
        land = self.host.call_tool("swarm_admin", {"action": "land", "name": "fix-1"})
        self.assertEqual(land["outcome"], "landed")
        after = self.handle.board.member(swarm_id, "fix-1")
        self.assertEqual(after["worktree_mode"], "share")
        self.assertEqual(after["branch"], "")
        commands = self.commands_after(0)
        self.assertTrue(any("worktree remove" in c for c in commands))
        self.assertTrue(any("branch -D" in c for c in commands))


class StopJoiningTools(FakeTools):
    """FakeTools whose stop call invokes a hook (simulating child completion)."""

    def __init__(self):
        super().__init__()
        self.on_stop = None
        self.board = None
        self.swarm_id = ""
        self.member_name = ""
        self.state_at_commit = None

    def call(self, name, args):
        result = super().call(name, args)
        if name == "delegate_task" and args.get("action") == "stop":
            if self.on_stop:
                self.on_stop()
        if name == "terminal" and "commit -m" in str(args.get("command") or ""):
            if self.board is not None and self.state_at_commit is None:
                member = self.board.member(self.swarm_id, self.member_name)
                self.state_at_commit = member["state"] if member else None
        return result


class StopJoinBeforeLandTests(GitSafetyBase):
    def test_landing_active_worker_stops_and_joins_first(self):
        tools_obj = StopJoiningTools()
        self.open_host(tools=tools_obj)
        self.start_swarm()
        goal = self.dispatch_branch_worker()
        swarm_id = self.swarm()["id"]
        self.bind_child(goal)  # ACTIVE and bound to sa-1
        member = self.handle.board.member(swarm_id, "fix-1")
        self.assertEqual(member["state"], states.ACTIVE)
        self.assertEqual(member["subagent_id"], "sa-1")
        tools_obj.board = self.handle.board
        tools_obj.swarm_id = swarm_id
        tools_obj.member_name = "fix-1"
        tools_obj.on_stop = lambda: self.finish_child("child-1")
        self.fake.calls.clear()
        self.fake.delegate_plan = [
            {"action": "stop", "subagent_id": "sa-1", "status": "interrupt_requested"}
        ]
        self.fake.terminal_plan = [
            {"output": "", "exit_code": 0},        # commit
            {"output": "", "exit_code": 0},        # rev-parse base
            {"output": "", "exit_code": 0},        # checkout base
            {"output": "LAND_OK\n", "exit_code": 0},
            {"output": "", "exit_code": 0},        # worktree remove
            {"output": "", "exit_code": 0},        # branch -D
        ]
        land = self.host.call_tool("swarm_admin", {"action": "land", "name": "fix-1"})
        self.assertEqual(land["outcome"], "landed")
        # The stop call must come before any git command for the land.
        stop_index = next(
            i for i, (name, args) in enumerate(self.fake.calls)
            if name == "delegate_task" and args.get("action") == "stop"
        )
        first_git = next(
            i for i, (name, _args) in enumerate(self.fake.calls) if name == "terminal"
        )
        self.assertLess(stop_index, first_git)
        # By the time the commit runs, the worker has finished (joined).
        self.assertEqual(tools_obj.state_at_commit, states.WAITING)
        after = self.handle.board.member(swarm_id, "fix-1")
        self.assertNotEqual(after["state"], states.ACTIVE)
        self.assertEqual(after["worktree_mode"], "share")
        events = [e["kind"] for e in self.handle.board.events(swarm_id)]
        self.assertIn("land:joined", events)

    def test_active_worker_join_timeout_aborts_land_and_preserves_worktree(self):
        old_timeout = tools.STOP_JOIN_TIMEOUT_SECONDS
        tools.STOP_JOIN_TIMEOUT_SECONDS = 0.15
        try:
            self.open_host()
            self.start_swarm()
            goal = self.dispatch_branch_worker()
            swarm_id = self.swarm()["id"]
            self.bind_child(goal)  # stays ACTIVE: stop is never acknowledged
            before = self.handle.board.member(swarm_id, "fix-1")
            self.fake.calls.clear()
            self.fake.delegate_plan = [
                {"action": "stop", "subagent_id": "sa-1", "status": "interrupt_requested"}
            ]
            land = self.host.call_tool("swarm_admin", {"action": "land", "name": "fix-1"})
            self.assertEqual(land["outcome"], "error")
            self.assertIn("not stopped and joined", land["detail"])
            self.assertEqual(self.commands_after(0), [])
            after = self.handle.board.member(swarm_id, "fix-1")
            self.assertEqual(after["state"], states.ACTIVE)
            self.assertEqual(after["worktree_mode"], "branch")
            self.assertEqual(after["branch"], before["branch"])
            self.assertEqual(after["worktree_path"], before["worktree_path"])
            events = [e["kind"] for e in self.handle.board.events(swarm_id)]
            self.assertIn("land:join_timeout", events)
            self.assertIn("land:aborted_worker_running", events)
        finally:
            tools.STOP_JOIN_TIMEOUT_SECONDS = old_timeout


class RealTerminalTools(FakeTools):
    """Records calls; executes terminal commands for real inside the temp repo."""

    def call(self, name, args):
        if name == "terminal":
            self.calls.append((name, dict(args)))
            proc = subprocess.run(args["command"], shell=True, capture_output=True,
                                  text=True, timeout=60)
            return {"output": (proc.stdout or "") + (proc.stderr or ""),
                    "exit_code": proc.returncode}
        return super().call(name, args)


class RealGitBase(GitSafetyBase):
    def setUp(self):
        super().setUp()
        self.repo = self.cwd / "repo"
        self.repo.mkdir()
        for args in (("init", "-b", "main"), ("config", "user.email", "t@example.com"),
                     ("config", "user.name", "Tester")):
            proc = git(self.repo, *args)
            self.assertEqual(proc.returncode, 0, proc.stderr)
        (self.repo / "shared.txt").write_text("base\n", encoding="utf-8")
        git(self.repo, "add", "shared.txt")
        proc = git(self.repo, "commit", "-m", "base")
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def open_real_host(self):
        self.open_host(tools=RealTerminalTools(), cwd=str(self.repo),
                       profile_home=str(self.cwd))
        self.start_swarm()


@unittest.skipUnless(GIT, "git binary required")
class RealGitSafetyTests(RealGitBase):
    def test_real_failed_commit_preserves_worktree_and_worker_edits(self):
        self.open_real_host()
        goal = self.dispatch_branch_worker()
        swarm_id = self.swarm()["id"]
        member = self.handle.board.member(swarm_id, "fix-1")
        wpath = Path(member["worktree_path"])
        self.assertTrue(wpath.is_dir())
        self.bind_and_finish(goal)
        (wpath / "feature.txt").write_text("worker edits\n", encoding="utf-8")
        hook = self.repo / ".git" / "hooks" / "pre-commit"
        hook.write_text("#!/bin/sh\necho 'hook rejected' >&2\nexit 1\n", encoding="utf-8")
        hook.chmod(0o755)
        branch_head_before = git(self.repo, "rev-parse", member["branch"]).stdout.strip()
        land = self.host.call_tool("swarm_admin", {"action": "land", "name": "fix-1"})
        self.assertEqual(land["outcome"], "error")
        self.assertEqual(land.get("stage"), "commit")
        # The worktree, its edits and the branch survive the failed commit.
        self.assertTrue(wpath.is_dir())
        self.assertEqual((wpath / "feature.txt").read_text(encoding="utf-8"), "worker edits\n")
        self.assertEqual(git(self.repo, "rev-parse", member["branch"]).stdout.strip(),
                         branch_head_before)
        after = self.handle.board.member(swarm_id, "fix-1")
        self.assertEqual(after["worktree_mode"], "branch")
        self.assertEqual(after["worktree_path"], member["worktree_path"])
        self.assertEqual(after["branch"], member["branch"])
        events = [e["kind"] for e in self.handle.board.events(swarm_id)]
        self.assertIn("land:commit_failed", events)

    def test_real_long_conflict_output_aborts_and_preserves_worktree(self):
        self.open_real_host()
        goal = self.dispatch_branch_worker()
        swarm_id = self.swarm()["id"]
        member = self.handle.board.member(swarm_id, "fix-1")
        wpath = Path(member["worktree_path"])
        self.bind_and_finish(goal)
        # 25 add/add conflicts produce well over 400 characters of merge output.
        files = [f"conflict_{i:02d}.txt" for i in range(25)]
        for i, name in enumerate(files):
            (self.repo / name).write_text(f"main {i}\n", encoding="utf-8")
            (wpath / name).write_text(f"worker {i}\n", encoding="utf-8")
        self.assertEqual(git(self.repo, "add", "--", *files).returncode, 0)
        self.assertEqual(git(self.repo, "commit", "-m", "main conflicts").returncode, 0)
        self.assertEqual(git(wpath, "add", "--", *files).returncode, 0)
        self.assertEqual(git(wpath, "commit", "-m", "worker conflicts").returncode, 0)
        land = self.host.call_tool("swarm_admin", {"action": "land", "name": "fix-1"})
        self.assertEqual(land["outcome"], "conflict_aborted")
        self.assertEqual(land.get("exit_code"), 1)
        self.assertTrue(wpath.is_dir())
        self.assertEqual((wpath / "conflict_00.txt").read_text(encoding="utf-8"), "worker 0\n")
        # The branch still exists (not deleted after the failed merge).
        self.assertEqual(git(self.repo, "rev-parse", member["branch"]).returncode, 0)
        self.assertEqual(git(self.repo, "status", "--porcelain", "--untracked-files=no").stdout, "")
        self.assertEqual(git(self.repo, "ls-files", "-u").stdout, "")
        self.assertNotEqual(
            git(self.repo, "rev-parse", "-q", "--verify", "MERGE_HEAD").returncode, 0)
        after = self.handle.board.member(swarm_id, "fix-1")
        self.assertEqual(after["worktree_mode"], "branch")
        self.assertEqual(after["worktree_path"], member["worktree_path"])
        events = [e["kind"] for e in self.handle.board.events(swarm_id)]
        self.assertIn("land:conflict_aborted", events)


class WorktreeMarkerTests(unittest.TestCase):
    def test_land_commands_carry_markers_and_abort_recovery(self):
        commands = PKG.worktree.land_commands(
            cwd="/repo root", branch="swarm/s/fix-1", base_branch="main"
        )
        merge = commands[-1]
        for token in ("LAND_OK", "LAND_CONFLICT", "LAND_ABORT_FAILED",
                      "merge --abort", "merge_rc=$?", "abort_rc=$?", "exit 3"):
            self.assertIn(token, merge)

    def test_abort_failed_helpers_parse_exit_codes(self):
        wt = PKG.worktree
        out = "LAND_ABORT_FAILED merge_rc=1 abort_rc=128\n"
        self.assertTrue(wt.land_abort_failed(out))
        self.assertEqual(wt.abort_exit_codes(out), (1, 128))
        self.assertEqual(wt.abort_exit_codes("LAND_ABORT_FAILED\n"), (None, None))
        self.assertEqual(wt.abort_exit_codes("plain output\n"), (None, None))
        self.assertFalse(wt.land_abort_failed("LAND_OK\n"))

    def test_land_succeeded_excludes_conflict_and_abort_failed(self):
        wt = PKG.worktree
        self.assertTrue(wt.land_succeeded("LAND_OK\n"))
        self.assertFalse(wt.land_succeeded("LAND_OK\nLAND_CONFLICT\n"))
        self.assertFalse(wt.land_succeeded(
            "LAND_OK\nLAND_ABORT_FAILED merge_rc=1 abort_rc=128\n"))
        self.assertFalse(wt.land_succeeded("LAND_ABORT_FAILED\n"))
        self.assertTrue(wt.land_conflicted("LAND_CONFLICT\n"))
        self.assertFalse(wt.land_conflicted("LAND_ABORT_FAILED merge_rc=1 abort_rc=128\n"))

    def test_cleanup_already_done_matches_only_real_git_messages(self):
        wt = PKG.worktree
        self.assertTrue(wt.cleanup_already_done(
            "fatal: '.swarm-worktrees/s-fix-1' is not a working tree\n"))
        self.assertTrue(wt.cleanup_already_done(
            "error: branch 'swarm/s/fix-1' not found.\n"))
        self.assertFalse(wt.cleanup_already_done(
            "error: the branch 'swarm/s/fix-1' is not fully merged\n"))
        self.assertFalse(wt.cleanup_already_done("fatal: something else\n"))
        self.assertFalse(wt.cleanup_already_done(""))


class LandAbortAndCleanupTests(GitSafetyBase):
    def prepare_member(self):
        self.open_host()
        self.start_swarm()
        goal = self.dispatch_branch_worker()
        self.bind_and_finish(goal)
        swarm_id = self.swarm()["id"]
        before = self.handle.board.member(swarm_id, "fix-1")
        self.assertEqual(before["worktree_mode"], "branch")
        self.fake.calls.clear()
        return swarm_id, before

    def land(self):
        return self.host.call_tool("swarm_admin", {"action": "land", "name": "fix-1"})

    def test_abort_failure_reports_abort_failed_and_preserves_worktree(self):
        swarm_id, before = self.prepare_member()
        self.fake.terminal_plan = [
            {"output": "", "exit_code": 0},  # commit
            {"output": "", "exit_code": 0},  # rev-parse base
            {"output": "", "exit_code": 0},  # checkout base
            {"output": "LAND_ABORT_FAILED merge_rc=1 abort_rc=128\n", "exit_code": 3},
        ]
        land = self.land()
        self.assertEqual(land["outcome"], "error")
        self.assertNotEqual(land["outcome"], "conflict_aborted")
        self.assertEqual(land.get("stage"), "abort_failed")
        self.assertNotIn("nothing clobbered", json.dumps(land))
        self.assertEqual(land.get("merge_exit_code"), 1)
        self.assertEqual(land.get("abort_exit_code"), 128)
        self.assertEqual(land.get("branch"), before["branch"])
        self.assertEqual(land.get("base"), "main")
        self.assertEqual(land.get("worktree_path"), before["worktree_path"])
        self.assertIn("LAND_ABORT_FAILED", land.get("output", ""))
        after = self.handle.board.member(swarm_id, "fix-1")
        self.assertEqual(after["worktree_mode"], "branch")
        self.assertEqual(after["branch"], before["branch"])
        self.assertEqual(after["worktree_path"], before["worktree_path"])
        events = [e["kind"] for e in self.handle.board.events(swarm_id)]
        self.assertIn("land:abort_failed", events)
        self.assertNotIn("land:conflict_aborted", events)
        commands = self.commands_after(0)
        self.assertFalse(any("worktree remove" in c or "branch -D" in c for c in commands))

    def test_cleanup_failure_retains_binding_and_returns_retryable(self):
        swarm_id, before = self.prepare_member()
        self.fake.terminal_plan = [
            {"output": "", "exit_code": 0},                 # commit
            {"output": "", "exit_code": 0},                 # rev-parse base
            {"output": "", "exit_code": 0},                 # checkout base
            {"output": "LAND_OK\n", "exit_code": 0},        # merge
            {"output": "", "exit_code": 0},                 # worktree remove
            {"output": "error: the branch 'swarm/x/fix-1' is not fully merged\n",
             "exit_code": 1},                               # branch -D
        ]
        land = self.land()
        self.assertEqual(land["outcome"], "landed_cleanup_failed")
        self.assertNotEqual(land["outcome"], "landed")
        after = self.handle.board.member(swarm_id, "fix-1")
        self.assertEqual(after["worktree_mode"], "branch")
        self.assertEqual(after["branch"], before["branch"])
        self.assertEqual(after["worktree_path"], before["worktree_path"])
        self.assertEqual(after["base_branch"], before["base_branch"])
        self.assertEqual(after["base_branch"], "main")
        events = [e["kind"] for e in self.handle.board.events(swarm_id)]
        self.assertIn("land:cleanup_failed", events)
        self.assertNotIn("land:ok", events)
        self.assertIn("branch -D", land.get("failed_command", ""))
        self.assertEqual(land.get("exit_code"), 1)
        self.assertEqual(land.get("worktree_path"), before["worktree_path"])
        self.assertEqual(land.get("branch"), before["branch"])
        self.assertEqual(land.get("base"), "main")

    def test_cleanup_retry_is_idempotent_and_clears_binding(self):
        swarm_id, before = self.prepare_member()
        self.fake.terminal_plan = [
            {"output": "", "exit_code": 0},
            {"output": "", "exit_code": 0},
            {"output": "", "exit_code": 0},
            {"output": "LAND_OK\n", "exit_code": 0},
            {"output": "", "exit_code": 0},
            {"output": "error: branch not fully merged\n", "exit_code": 1},
        ]
        first = self.land()
        self.assertEqual(first["outcome"], "landed_cleanup_failed")
        self.fake.calls.clear()
        self.fake.terminal_plan = [
            {"output": f"fatal: '{before['worktree_path']}' is not a working tree\n",
             "exit_code": 128},
            {"output": "Deleted branch swarm/x/fix-1 (was abc1234).\n", "exit_code": 0},
        ]
        second = self.land()
        self.assertEqual(second["outcome"], "landed")
        after = self.handle.board.member(swarm_id, "fix-1")
        self.assertEqual(after["worktree_mode"], "share")
        self.assertEqual(after["branch"], "")
        self.assertEqual(after["worktree_path"], "")
        self.assertEqual(after["base_branch"], "")
        events = [e["kind"] for e in self.handle.board.events(swarm_id)]
        self.assertIn("land:ok", events)
        commands = self.commands_after(0)
        self.assertEqual(len(commands), 2, commands)
        self.assertFalse(any("merge --no-ff" in c for c in commands), commands)
        self.assertFalse(any("commit -m" in c for c in commands), commands)

    def test_cleanup_retry_ignores_join_only_land_events(self):
        # A retry may stop/join an ACTIVE member first, which records
        # land:joined events; that must not hide the pending cleanup failure.
        swarm_id, before = self.prepare_member()
        self.fake.terminal_plan = [
            {"output": "", "exit_code": 0},
            {"output": "", "exit_code": 0},
            {"output": "", "exit_code": 0},
            {"output": "LAND_OK\n", "exit_code": 0},
            {"output": "", "exit_code": 0},
            {"output": "error: branch not fully merged\n", "exit_code": 1},
        ]
        self.assertEqual(self.land()["outcome"], "landed_cleanup_failed")
        self.handle.board.record_event(
            swarm_id, "land:joined", member="fix-1", detail="status=stop_recorded"
        )
        self.fake.calls.clear()
        self.fake.terminal_plan = [
            {"output": f"fatal: '{before['worktree_path']}' is not a working tree\n",
             "exit_code": 128},
            {"output": "Deleted branch (was abc1234).\n", "exit_code": 0},
        ]
        second = self.land()
        self.assertEqual(second["outcome"], "landed")
        commands = self.commands_after(0)
        self.assertEqual(len(commands), 2, commands)
        self.assertFalse(any("merge --no-ff" in c for c in commands), commands)
        after = self.handle.board.member(swarm_id, "fix-1")
        self.assertEqual(after["worktree_mode"], "share")
        self.assertEqual(after["branch"], "")

    def test_backcompat_abort_failed_marker_wins_over_conflict_marker(self):
        swarm_id, _before = self.prepare_member()
        self.fake.terminal_plan = [
            {"output": "", "exit_code": 0},
            {"output": "", "exit_code": 0},
            {"output": "", "exit_code": 0},
            {"output": "LAND_CONFLICT\nLAND_ABORT_FAILED merge_rc=1 abort_rc=128\n",
             "exit_code": 0},
        ]
        land = self.land()
        self.assertEqual(land["outcome"], "error")
        self.assertEqual(land.get("stage"), "abort_failed")
        self.assertNotIn("nothing clobbered", json.dumps(land))
        self.assertEqual(land.get("merge_exit_code"), 1)
        self.assertEqual(land.get("abort_exit_code"), 128)
        events = [e["kind"] for e in self.handle.board.events(swarm_id)]
        self.assertIn("land:abort_failed", events)
        self.assertNotIn("land:conflict_aborted", events)

    def test_kill_on_landed_cleanup_failed_leaves_member_unchanged(self):
        swarm_id, before = self.prepare_member()
        self.fake.terminal_plan = [
            {"output": "", "exit_code": 0},
            {"output": "", "exit_code": 0},
            {"output": "", "exit_code": 0},
            {"output": "LAND_OK\n", "exit_code": 0},
            {"output": "", "exit_code": 0},
            {"output": "error: branch not fully merged\n", "exit_code": 1},
        ]
        first = self.land()
        self.assertEqual(first["outcome"], "landed_cleanup_failed")
        state_before = self.handle.board.member(swarm_id, "fix-1")["state"]
        pending_before = len(self.handle.board.pending_deliveries(swarm_id))
        self.fake.calls.clear()
        self.fake.terminal_plan = [
            {"output": "", "exit_code": 0},
            {"output": "error: branch not fully merged\n", "exit_code": 1},
        ]
        kill = self.host.call_tool("swarm_admin", {"action": "kill", "name": "fix-1"})
        self.assertEqual(kill["outcome"], "landed_cleanup_failed")
        self.assertIn("NOT killed", kill["detail"])
        self.assertIn("retryable", kill["detail"])
        self.assertNotIn("land conflict, merge aborted", kill["detail"])
        after = self.handle.board.member(swarm_id, "fix-1")
        self.assertEqual(after["state"], state_before)
        self.assertNotEqual(after["state"], states.KILLED)
        self.assertEqual(after["worktree_mode"], "branch")
        self.assertEqual(after["branch"], before["branch"])
        self.assertIn("branch -D", kill.get("failed_command", ""))
        self.assertEqual(kill.get("exit_code"), 1)
        self.assertEqual(kill.get("worktree_path"), before["worktree_path"])
        self.assertEqual(kill.get("branch"), before["branch"])
        self.assertEqual(kill.get("base"), "main")
        self.assertEqual(len(self.handle.board.pending_deliveries(swarm_id)), pending_before)

    def test_kill_on_abort_failed_reports_land_failed_stage(self):
        swarm_id, _before = self.prepare_member()
        self.fake.terminal_plan = [
            {"output": "", "exit_code": 0},
            {"output": "", "exit_code": 0},
            {"output": "", "exit_code": 0},
            {"output": "LAND_ABORT_FAILED merge_rc=1 abort_rc=128\n", "exit_code": 3},
        ]
        kill = self.host.call_tool("swarm_admin", {"action": "kill", "name": "fix-1"})
        self.assertEqual(kill["outcome"], "error")
        self.assertIn("land failed (error:abort_failed)", kill["detail"])
        self.assertNotIn("land conflict, merge aborted", kill["detail"])
        after = self.handle.board.member(swarm_id, "fix-1")
        self.assertNotEqual(after["state"], states.KILLED)


if __name__ == "__main__":
    unittest.main()
