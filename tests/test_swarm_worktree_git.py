"""Worktree/land adversarial tests, including real git repositories (no mocks).

Hunts partial merges left in the index, land-twice corruption, path traversal in
worktree names, non-local branch escalation and core worktree_isolation double layers.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from hermes_sdk import ToolError
from hermes_sdk.testing import TestHost

from support import PLUGIN, PKG, FakeHostSettings, FakeTools, services

tools = PKG.tools
states = PKG.states
worktree = PKG.worktree
runtime_mod = PKG.runtime

GIT = shutil.which("git")


def git(repo: Path, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(["git", "-C", str(repo), *args], capture_output=True,
                          text=True, timeout=30)


def sh(command: str) -> subprocess.CompletedProcess:
    return subprocess.run(command, shell=True, capture_output=True, text=True, timeout=60)


@unittest.skipUnless(GIT, "git binary required")
class RealGitLandTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.repo = Path(self.tmp.name) / "repo"
        self.repo.mkdir()
        for args in (("init", "-b", "main"), ("config", "user.email", "t@example.com"),
                     ("config", "user.name", "Tester")):
            p = git(self.repo, *args)
            self.assertEqual(p.returncode, 0, p.stderr)
        (self.repo / "shared.txt").write_text("base\n", encoding="utf-8")
        git(self.repo, "add", "shared.txt")
        p = git(self.repo, "commit", "-m", "base")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.base = git(self.repo, "rev-parse", "HEAD").stdout.strip()

    def tearDown(self):
        self.tmp.cleanup()

    def _make_worktree(self, swarm_id="abc123", member="fix-1"):
        plan = worktree.plan_worktree(mode="branch", cwd=str(self.repo),
                                      swarm_id=swarm_id, member=member)
        for command in plan.commands:
            p = sh(command)
            self.assertEqual(p.returncode, 0, (command, p.stdout, p.stderr))
        return plan

    def test_conflicting_merge_aborts_with_empty_index_and_no_merge_head(self):
        # Bug class: C1 land conflict leaving partial merge artifacts (MERGE_HEAD,
        # unmerged index entries, dirty worktree).
        plan = self._make_worktree()
        wpath = Path(plan.path)
        (wpath / "shared.txt").write_text("worker\n", encoding="utf-8")
        self.assertEqual(git(wpath, "add", "shared.txt").returncode, 0)
        self.assertEqual(git(wpath, "commit", "-m", "worker change").returncode, 0)
        (self.repo / "shared.txt").write_text("main\n", encoding="utf-8")
        self.assertEqual(git(self.repo, "add", "shared.txt").returncode, 0)
        self.assertEqual(git(self.repo, "commit", "-m", "main change").returncode, 0)
        main_head = git(self.repo, "rev-parse", "HEAD").stdout.strip()
        outputs = []
        for command in worktree.land_commands(cwd=str(self.repo), branch=plan.branch,
                                              base_branch="main"):
            p = sh(command)
            outputs.append(p.stdout + p.stderr)
        joined = "\n".join(outputs)
        self.assertTrue(worktree.land_conflicted(joined), joined)
        self.assertFalse(worktree.land_succeeded(joined), joined)
        self.assertEqual(git(self.repo, "status", "--porcelain", "--untracked-files=no").stdout, "")
        self.assertEqual(git(self.repo, "ls-files", "-u").stdout, "")
        self.assertNotEqual(git(self.repo, "rev-parse", "-q", "--verify", "MERGE_HEAD").returncode, 0)
        self.assertEqual(git(self.repo, "rev-parse", "HEAD").stdout.strip(), main_head)
        self.assertEqual((self.repo / "shared.txt").read_text(encoding="utf-8"), "main\n")

    def test_clean_land_merges_and_second_land_command_is_inert(self):
        # Bug class: C1 clean merge and idempotence — second land of a removed branch
        # must not mutate the base branch or re-merge anything.
        plan = self._make_worktree(swarm_id="abc124", member="fix-2")
        wpath = Path(plan.path)
        (wpath / "feature.txt").write_text("feat\n", encoding="utf-8")
        self.assertEqual(git(wpath, "add", "feature.txt").returncode, 0)
        self.assertEqual(git(wpath, "commit", "-m", "feature").returncode, 0)
        outputs = []
        for command in worktree.land_commands(cwd=str(self.repo), branch=plan.branch,
                                              base_branch="main"):
            p = sh(command)
            outputs.append(p.stdout + p.stderr)
        joined = "\n".join(outputs)
        self.assertTrue(worktree.land_succeeded(joined), joined)
        self.assertEqual((self.repo / "feature.txt").read_text(encoding="utf-8"), "feat\n")
        head_after = git(self.repo, "rev-parse", "HEAD").stdout.strip()
        # Remove worktree/branch like the plugin does, then try landing again.
        scratch = Path(self.tmp.name) / "gone-worktree"
        for command in worktree.remove_worktree_commands(cwd=str(self.repo), path=plan.path,
                                                         branch=plan.branch):
            sh(command)
        self.assertFalse(self.repo.joinpath(".swarm-worktrees", plan.path.rsplit("/", 1)[-1]).exists())
        # Nothing left to merge: merge output reports conflict/abort but HEAD stays put.
        self.assertNotEqual(sh(f"git -C {self.repo} merge --no-ff --no-edit {plan.branch}").returncode, 0)
        sh(f"git -C {self.repo} merge --abort")
        self.assertEqual(git(self.repo, "rev-parse", "HEAD").stdout.strip(), head_after)
        self.assertEqual(git(self.repo, "status", "--porcelain").stdout, "")
        del scratch


class RealTerminalTools(FakeTools):
    """Records calls; executes terminal commands for real inside the temp repo."""

    def call(self, name, args):
        if name == "terminal":
            self.calls.append((name, dict(args)))
            p = subprocess.run(args["command"], shell=True, capture_output=True,
                               text=True, timeout=60)
            return {"output": (p.stdout or "") + (p.stderr or ""), "exit_code": p.returncode}
        return super().call(name, args)


class WorktreeFlowBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.repo = self.root / "repo"
        self.repo.mkdir()
        if GIT:
            for args in (("init", "-b", "main"), ("config", "user.email", "t@example.com"),
                         ("config", "user.name", "Tester")):
                git(self.repo, *args)
            (self.repo / "shared.txt").write_text("base\n", encoding="utf-8")
            git(self.repo, "add", "shared.txt")
            git(self.repo, "commit", "-m", "base")
        self.host = None

    def tearDown(self):
        if self.host is not None:
            self.host.dispose()
        self.tmp.cleanup()

    def open_host(self, **kwargs):
        if self.host is not None:
            self.host.dispose()
        tools_obj = kwargs.pop("tools", None) or FakeTools()
        kwargs.setdefault("cwd", str(self.repo))
        kwargs.setdefault("profile_home", str(self.root))
        self.fs, self.fake = services(tools=tools_obj, **kwargs)
        self.host = TestHost(PLUGIN, services=self.fs, plugin_id="hermes-swarm")
        self.host.__enter__()
        self.handle = runtime_mod.try_runtime()
        return self.host

    def start_swarm(self):
        return self.host.run_command("swarm", "build the feature")

    def swarm(self):
        return self.handle.board.running_swarms()[-1]

    def bind_child(self, goal, child_session="child-1", subagent_id="sa-1"):
        self.host.fire_hook("subagent_start", {
            "child_goal": goal, "child_session_id": child_session,
            "child_subagent_id": subagent_id, "parent_session_id": "coord-session",
            "parent_turn_id": "", "child_role": "leaf",
        })


@unittest.skipUnless(GIT, "git binary required")
class WorktreePluginRealGitTests(WorktreeFlowBase):
    def test_plugin_branch_dispatch_real_git_conflict_then_clean_land(self):
        # Bug class: C1 end-to-end plugin flow on real git — conflict abort leaves no
        # partial merge; kill/land in share vs branch behave; second land is not_branch.
        self.open_host(tools=RealTerminalTools())
        self.start_swarm()
        self.fake.delegate_plan = [
            {"status": "dispatched", "count": 1, "subagent_ids": ["sa-1"]}
        ]
        result = self.host.call_tool("swarm_dispatch", {"tasks": [
            {"name": "fix-1", "brief": "edit shared", "worktree": "branch"}]})
        self.assertIsInstance(result, dict, result)
        swarm_id = self.swarm()["id"]
        member = self.handle.board.member(swarm_id, "fix-1")
        self.assertEqual(member["worktree_mode"], "branch")
        self.assertEqual(member["branch"], f"swarm/{swarm_id}/fix-1")
        self.assertEqual(member["base_branch"], "main")
        wpath = Path(member["worktree_path"])
        self.assertTrue(wpath.is_dir())
        goal = self.fake.delegate_calls()[0]["tasks"][0]["goal"]
        self.bind_child(goal)
        # conflict: worker changes shared.txt, main also changes shared.txt
        (wpath / "shared.txt").write_text("worker\n", encoding="utf-8")
        (self.repo / "shared.txt").write_text("main\n", encoding="utf-8")
        git(self.repo, "add", "shared.txt")
        git(self.repo, "commit", "-m", "main edit")
        main_head = git(self.repo, "rev-parse", "HEAD").stdout.strip()
        land = self.host.call_tool("swarm_admin", {"action": "land", "name": "fix-1"})
        self.assertEqual(land["outcome"], "conflict_aborted")
        self.assertEqual(git(self.repo, "status", "--porcelain", "--untracked-files=no").stdout, "")
        self.assertEqual(git(self.repo, "ls-files", "-u").stdout, "")
        self.assertNotEqual(git(self.repo, "rev-parse", "-q", "--verify", "MERGE_HEAD").returncode, 0)
        self.assertEqual(git(self.repo, "rev-parse", "HEAD").stdout.strip(), main_head)
        self.assertEqual(self.handle.board.member(swarm_id, "fix-1")["state"], states.ACTIVE)
        self.assertIn("land:conflict_aborted",
                      [e["kind"] for e in self.handle.board.events(swarm_id)])
        # resolve by resetting the worker file to a non-conflicting addition, land clean.
        (wpath / "shared.txt").write_text("main\n", encoding="utf-8")
        (wpath / "new.txt").write_text("new\n", encoding="utf-8")
        git(wpath, "add", "-A")
        git(wpath, "commit", "-m", "worker resolved")
        landed = self.host.call_tool("swarm_admin", {"action": "land", "name": "fix-1"})
        self.assertEqual(landed["outcome"], "landed")
        self.assertEqual((self.repo / "new.txt").read_text(encoding="utf-8"), "new\n")
        self.assertEqual(git(self.repo, "status", "--porcelain").stdout, "")
        after = self.handle.board.member(swarm_id, "fix-1")
        self.assertEqual(after["worktree_mode"], "share")
        self.assertEqual(after["branch"], "")
        # second land after a successful land is a clean no-op, no git calls needed
        before_calls = len(self.fake.terminal_calls())
        again = self.host.call_tool("swarm_admin", {"action": "land", "name": "fix-1"})
        self.assertEqual(again["outcome"], "not_branch")
        self.assertEqual(len(self.fake.terminal_calls()), before_calls)

    def test_plugin_land_nonexistent_member_and_branch_leave_repo_clean(self):
        # Bug class: C1 land nonexistent member/branch must not corrupt the repo.
        self.open_host(tools=RealTerminalTools())
        self.start_swarm()
        swarm_id = self.swarm()["id"]
        missing = self.host.call_tool("swarm_admin", {"action": "land", "name": "nobody"})
        self.assertIsInstance(missing, ToolError)
        self.assertEqual(missing.details["reason"], "unknown_member")
        self.handle.board.add_member(swarm_id, "ghostbranch")
        self.handle.board.set_worktree(swarm_id, "ghostbranch", path="", branch="swarm/missing/nope",
                                       mode="branch", base_branch="main")
        head_before = git(self.repo, "rev-parse", "HEAD").stdout.strip()
        out = self.host.call_tool("swarm_admin", {"action": "land", "name": "ghostbranch"})
        self.assertIn(out["outcome"], ("conflict_aborted", "error"), out)
        self.assertEqual(git(self.repo, "status", "--porcelain").stdout, "")
        self.assertEqual(git(self.repo, "ls-files", "-u").stdout, "")
        self.assertEqual(git(self.repo, "rev-parse", "HEAD").stdout.strip(), head_before)


class WorktreeAdversarialFakeTests(WorktreeFlowBase):
    def test_land_share_mode_and_unknown_member(self):
        # Bug class: land on share-mode member / nonexistent member.
        self.open_host()
        self.start_swarm()
        swarm_id = self.swarm()["id"]
        self.handle.board.add_member(swarm_id, "sharer", worktree_mode="share")
        self.assertEqual(self.host.call_tool("swarm_admin", {"action": "land", "name": "sharer"})["outcome"],
                         "not_branch")
        self.assertEqual(self.host.run_command("swarm", "land sharer"),
                         "@sharer is in share mode; there is no branch to land.")
        missing = self.host.call_tool("swarm_admin", {"action": "land", "name": "nobody"})
        self.assertIsInstance(missing, ToolError)
        self.assertEqual(missing.details["reason"], "unknown_member")
        self.assertEqual(self.host.run_command("swarm", "land"), "Usage: /swarm land <name>")

    def test_relay_spawn_branch_on_non_local_backend_refused(self):
        # Bug class: C1 non-local terminal backend must refuse branch even on the
        # /swarm add -> relay spawn path (not just dispatch).
        self.open_host(host_settings=FakeHostSettings("docker"))
        self.start_swarm()
        swarm_id = self.swarm()["id"]
        spec = {"name": "w1", "role": "worker", "group": "", "brief": "x", "model": "",
                "worktree": "branch"}
        self.handle.board.queue_delivery(swarm_id, "coordinator", "spawn", payload=json.dumps(spec))
        result = self.host.call_tool("swarm_relay", {})
        entry = [e for e in result["relayed"] if e["kind"] == "spawn"][0]
        self.assertEqual(entry["outcome"], "error")
        self.assertIn("persistent local checkout", entry["detail"])
        self.assertIsNone(self.handle.board.member(swarm_id, "w1"))
        self.assertEqual(self.fake.delegate_calls(), [])
        self.assertIn("relay:spawn_rejected",
                      [e["kind"] for e in self.handle.board.events(swarm_id)])

    def test_joined_result_worktree_key_detects_core_isolation_double_layer(self):
        # Bug class: C1 double-layer detection — a joined delegate result carrying a
        # `worktree` key (core isolation active) must warn and downgrade later branch.
        self.open_host()
        self.start_swarm()
        self.fake.delegate_plan = [{
            "results": [{"task_index": 0, "status": "completed", "summary": "ok",
                         "worktree": "hermes-subagent/sa-1"}],
            "note": "no_async",
        }]
        first = self.host.call_tool("swarm_dispatch", {"tasks": [
            {"name": "a", "brief": "x", "worktree": "branch"}]})
        self.assertIsInstance(first, dict, first)
        self.assertTrue(any("worktree_isolation" in w for w in first["warnings"]), first["warnings"])
        terminal_calls_after_first = len(self.fake.terminal_calls())
        self.fake.delegate_plan = [{"status": "dispatched", "count": 1, "subagent_ids": ["sa-2"]}]
        second = self.host.call_tool("swarm_dispatch", {"tasks": [
            {"name": "b", "brief": "y", "worktree": "branch"}]})
        self.assertIsInstance(second, dict, second)
        self.assertTrue(second["warnings"])
        member = self.handle.board.member(self.swarm()["id"], "b")
        self.assertEqual(member["worktree_mode"], "share")
        self.assertEqual(len(self.fake.terminal_calls()), terminal_calls_after_first)

    def test_branch_worktree_creation_failure_degrades_to_share_with_event(self):
        # Bug class: C1 failed worktree setup must not leave mode=branch with no path.
        self.open_host()
        self.start_swarm()
        self.fake.terminal_plan = [
            {"output": "main\n", "exit_code": 0},        # base branch
            {"output": "not a git repository fatal\n", "exit_code": 128},
        ]
        self.fake.delegate_plan = [
            {"status": "dispatched", "count": 1, "subagent_ids": ["sa-1"]}
        ]
        result = self.host.call_tool("swarm_dispatch", {"tasks": [
            {"name": "fix-1", "brief": "x", "worktree": "branch"}]})
        self.assertIsInstance(result, dict, result)
        member = self.handle.board.member(self.swarm()["id"], "fix-1")
        self.assertEqual(member["worktree_mode"], "share")
        self.assertEqual(member["branch"], "")
        events = [e["kind"] for e in self.handle.board.events(self.swarm()["id"])]
        self.assertIn("worktree:failed", events)
        self.assertIn("warn:worktree", events)

    def test_worktree_plan_rejects_traversal_names(self):
        # Bug class: path traversal in worktree helper names.
        for swarm_id, member in (("s", "../x"), ("../evil", "m"), ("s", "Bad"),
                                 ("s", "a/b"), ("s", "..")):
            with self.assertRaises(ValueError, msg=(swarm_id, member)):
                worktree.plan_worktree(mode="branch", cwd="/r", swarm_id=swarm_id, member=member)


if __name__ == "__main__":
    unittest.main()
