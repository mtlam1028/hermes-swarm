"""Unit tests: pure core (state machine, routing, board, worktree, monitor predicate)."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from support import PKG, PLUGIN, FakeSessions, FakeTools, services, worker_call

states = PKG.states
routing = PKG.routing
dispatch = PKG.dispatch
worktree = PKG.worktree
identity = PKG.identity
monitor = PKG.monitor
modelpin = PKG.modelpin
tools = PKG.tools
Board = PKG.board.Board
SCHEMA_VERSION = PKG.board.SCHEMA_VERSION
Settings = PKG.settings.Settings


class StateMachineTests(unittest.TestCase):
    def test_legal_and_illegal_transitions(self):
        states.check_transition(states.ACTIVE, states.WAITING)
        states.check_transition(states.ACTIVE, states.KILLED)
        states.check_transition(states.WAITING, states.ACTIVE)
        states.check_transition(states.STOPPED, states.KILLED)
        with self.assertRaises(states.IllegalTransition):
            states.check_transition(states.KILLED, states.ACTIVE)
        with self.assertRaises(states.IllegalTransition):
            states.check_transition(states.KILLED, states.WAITING)
        with self.assertRaises(states.IllegalTransition):
            states.check_transition(states.KILLED, states.STOPPED)

    def test_c2_allowed_delegate_actions(self):
        # WAITING = finished child eligible for continue only (plus stop).
        self.assertTrue(states.allows(states.WAITING, "continue"))
        self.assertFalse(states.allows(states.WAITING, "steer"))
        # ACTIVE = running child, steer/stop only; continue is refused.
        self.assertTrue(states.allows(states.ACTIVE, "steer"))
        self.assertFalse(states.allows(states.ACTIVE, "continue"))
        # terminal states admit nothing
        for state in (states.STOPPED, states.KILLED):
            self.assertFalse(states.allows(state, "continue"))
            self.assertFalse(states.allows(state, "steer"))
            self.assertFalse(states.allows(state, "stop"))

    def test_live_and_terminal(self):
        self.assertTrue(states.is_live(states.ACTIVE))
        self.assertTrue(states.is_live(states.WAITING))
        self.assertFalse(states.is_live(states.STOPPED))
        self.assertFalse(states.is_live(states.KILLED))
        self.assertTrue(states.is_terminal(states.KILLED))


def _members():
    return [
        {"name": "fix-1", "state": "waiting", "grp": "fix", "role": "worker"},
        {"name": "fix-2", "state": "active", "grp": "fix", "role": "worker"},
        {"name": "parser", "state": "waiting", "grp": "", "role": "worker"},
        {"name": "verifier", "state": "waiting", "grp": "", "role": "verifier"},
        {"name": "ghost", "state": "killed", "grp": "", "role": "worker"},
    ]


class RoutingTests(unittest.TestCase):
    def test_parse_mentions_dedup(self):
        self.assertEqual(routing.parse_mentions("@parser check @fix and @parser"), ["parser", "fix"])
        # an email-like token is not a mention: the char before @ is a word char
        self.assertEqual(routing.parse_mentions("mail a@b.com"), [])

    def test_group_expansion(self):
        self.assertEqual(routing.resolve_groups("fix", _members()), ["fix-1", "fix-2"])

    def test_route_wake_vs_steer(self):
        routes, unknown = routing.route_post(
            author="coordinator", text="@fix-1 @fix-2 go", members=_members(), hop_cap=3, inbound_depth=0,
        )
        by_target = {r.target: r for r in routes}
        self.assertEqual(by_target["fix-1"].kind, "wake")     # waiting -> continue
        self.assertEqual(by_target["fix-2"].kind, "steer")    # active -> steer
        self.assertEqual(unknown, [])

    def test_killed_target_never_receives(self):
        routes, _ = routing.route_post(
            author="coordinator", text="@ghost @all", members=_members(), hop_cap=3, inbound_depth=0,
        )
        targets = {r.target for r in routes}
        self.assertNotIn("ghost", targets)
        self.assertIn("parser", targets)

    def test_worker_to_worker_hop_cap_escalates(self):
        routes, _ = routing.route_post(
            author="parser", text="@fix-1 next", members=_members(), hop_cap=2, inbound_depth=2,
        )
        self.assertTrue(all(r.target == routing.COORDINATOR for r in routes))
        self.assertEqual(routes[0].kind, "notify")
        ok, _ = routing.route_post(
            author="parser", text="@fix-1 next", members=_members(), hop_cap=3, inbound_depth=1,
        )
        self.assertEqual(ok[0].target, "fix-1")
        self.assertEqual(ok[0].hop_depth, 2)

    def test_coordinator_mention_is_notify(self):
        routes, _ = routing.route_post(
            author="parser", text="@coordinator done", members=_members(), hop_cap=3, inbound_depth=1,
        )
        self.assertEqual(routes, [routing.Route("coordinator", "notify", 0)])

    def test_unknown_mention_reported(self):
        routes, unknown = routing.route_post(
            author="coordinator", text="@nobody hi", members=_members(), hop_cap=3, inbound_depth=0,
        )
        self.assertEqual(routes, [])
        self.assertEqual(unknown, ["nobody"])


class BoardTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / "swarm.db"
        self.board = Board(self.path)
        self.swarm = self.board.create_swarm(
            conv_key="cv-1", session_id="s-1", session_key="", task="t", cwd="/tmp"
        )

    def tearDown(self):
        self.board.close()
        self.tmp.cleanup()

    def test_schema_version_and_wal(self):
        self.assertEqual(self.board.schema_version, SCHEMA_VERSION)
        self.assertEqual(self.board._db.execute("PRAGMA journal_mode").fetchone()[0].lower(), "wal")

    def test_posts_seq_monotonic_across_reopen(self):
        first = self.board.post(self.swarm["id"], "coordinator", "one")
        second = self.board.post(self.swarm["id"], "coordinator", "two")
        self.assertEqual((first, second), (1, 2))
        self.board.close()
        self.board = Board(self.path)
        third = self.board.post(self.swarm["id"], "coordinator", "three")
        self.assertEqual(third, 3)
        self.assertEqual([p["seq"] for p in self.board.posts(self.swarm["id"])], [1, 2, 3])

    def test_migrate_one_step_only_once(self):
        # A second Board over the same file must not re-run migrations.
        other = Board(self.path)
        try:
            self.assertEqual(other.schema_version, SCHEMA_VERSION)
        finally:
            other.close()

    def test_conv_key_lookup_and_member_binding(self):
        self.assertIsNone(self.board.swarm_by_conv("cv-other"))
        self.assertEqual(self.board.swarm_by_conv("cv-1")["id"], self.swarm["id"])
        self.board.add_member(self.swarm["id"], "parser", brief="b")
        self.board.bind_child(self.swarm["id"], "parser", subagent_id="sa-1",
                              child_session_id="cs-1", child_conv_key="cv-child")
        found = self.board.member_by_child_session("cs-1")
        self.assertEqual(found["name"], "parser")
        found_by_conv = self.board.member_by_child_session("", "cv-child")
        self.assertEqual(found_by_conv["name"], "parser")

    def test_tombstone_blocks_transition(self):
        self.board.add_member(self.swarm["id"], "parser", state=states.ACTIVE)
        self.board.set_member_state(self.swarm["id"], "parser", states.KILLED, "test")
        with self.assertRaises(states.IllegalTransition):
            self.board.set_member_state(self.swarm["id"], "parser", states.ACTIVE, "revive")
        self.assertEqual(self.board.member(self.swarm["id"], "parser")["state"], states.KILLED)


class DispatchHelperTests(unittest.TestCase):
    def test_marker_roundtrip(self):
        goal = dispatch.worker_goal(
            swarm_id="abc123", name="parser", role="worker", brief="do it",
            owns="a.py", avoid="b.py", done_when="tests pass", worktree_path="",
        )
        self.assertTrue(goal.startswith("[swarm:abc123 @parser]"))
        self.assertEqual(dispatch.parse_marker(goal), ("abc123", "parser"))
        self.assertIsNone(dispatch.parse_marker("not a swarm child"))

    def test_valid_names(self):
        self.assertTrue(dispatch.valid_name("parser"))
        self.assertTrue(dispatch.valid_name("fix-1"))
        self.assertFalse(dispatch.valid_name("Bad"))
        self.assertFalse(dispatch.valid_name("all"))
        self.assertFalse(dispatch.valid_name("coordinator"))
        self.assertFalse(dispatch.valid_name(""))

    def test_result_mode_parsing(self):
        bg = dispatch.parse_delegate_result(
            '{"status": "dispatched", "mode": "background", "count": 2, "subagent_ids": ["a", "b"]}'
        )
        self.assertEqual(dispatch.response_mode(bg), "background")
        inline = dispatch.parse_delegate_result(
            '{"results": [{"task_index": 0, "status": "completed", "summary": "ok"}], "note": "no_async"}'
        )
        self.assertEqual(dispatch.response_mode(inline), "inline")
        err = dispatch.parse_delegate_result("plain error text")
        self.assertEqual(dispatch.response_mode(err), "error")
        self.assertIn("plain error", dispatch.result_error(err))


class WorktreeTests(unittest.TestCase):
    def test_plan_share_and_branch(self):
        self.assertEqual(worktree.plan_worktree(mode="share", cwd="/r", swarm_id="s", member="m").commands, [])
        plan = worktree.plan_worktree(mode="branch", cwd="/r", swarm_id="s", member="m")
        self.assertEqual(plan.branch, "swarm/s/m")
        self.assertTrue(plan.path.endswith("/r/.swarm-worktrees/s-m"))
        self.assertIn("worktree add -b", plan.commands[1])
        with self.assertRaises(ValueError):
            worktree.plan_worktree(mode="weird", cwd="/r", swarm_id="s", member="m")

    def test_land_commands_abort_on_conflict(self):
        commands = worktree.land_commands(cwd="/r", branch="swarm/s/m", base_branch="main")
        self.assertTrue(any("merge --no-ff" in c for c in commands))
        last = commands[-1]
        self.assertIn("merge --abort", last)
        self.assertIn("LAND_CONFLICT", last)
        self.assertNotIn("reset --hard", last)
        self.assertTrue(worktree.land_succeeded("blah\nLAND_OK\n"))
        self.assertFalse(worktree.land_succeeded("blah\nLAND_CONFLICT\n"))
        self.assertTrue(worktree.land_conflicted("LAND_CONFLICT"))


class MonitorPredicateTests(unittest.TestCase):
    def test_predicate(self):
        waiting = [{"name": "a", "state": states.WAITING}]
        active = [{"name": "a", "state": states.ACTIVE}]
        self.assertFalse(monitor.stall_detected(
            last_activity=1000, now=2000, stall_seconds=600, live_members=waiting, swarm_status="stopped"))
        self.assertFalse(monitor.stall_detected(
            last_activity=1000, now=2000, stall_seconds=600, live_members=[], swarm_status="running"))
        self.assertFalse(monitor.stall_detected(
            last_activity=1000, now=2000, stall_seconds=600, live_members=active, swarm_status="running"))
        self.assertFalse(monitor.stall_detected(
            last_activity=1800, now=2000, stall_seconds=600, live_members=waiting, swarm_status="running"))
        self.assertFalse(monitor.stall_detected(
            last_activity=None, now=2000, stall_seconds=600, live_members=waiting, swarm_status="running"))
        self.assertTrue(monitor.stall_detected(
            last_activity=1000, now=2000, stall_seconds=600, live_members=waiting, swarm_status="running"))


class IdentityTests(unittest.TestCase):
    def test_resolution_order(self):
        fs, _ = services(sessions=FakeSessions({"s2": ["cv-root", "s2"]}))
        bound = fs.to_services()
        # 1. ToolCall.conversation_id wins over everything
        self.assertEqual(identity.conv_key(bound, "s2", "cv-from-call", "gw-key"), "cv-from-call")
        # 2. gateway session_key
        self.assertEqual(identity.conv_key(bound, "s2", None, "gw-key"), "gw-key")
        # 3. compression lineage root
        self.assertEqual(identity.conv_key(bound, "s2"), "cv-root")
        # 4. raw session id fallback
        self.assertEqual(identity.conv_key(bound, "s-no-lineage"), "s-no-lineage")
        self.assertEqual(identity.conv_key(bound, ""), "")


class SettingsTests(unittest.TestCase):
    def test_prompt_section_renders_with_session(self):
        prompt = PKG.prompt
        text = prompt.render(None)
        self.assertIn("COORDINATOR", text)
        self.assertIn("prompt-level guidance", text)   # C7
        self.assertIn("idle workers only", text)       # C7
        self.assertIn("Quota:", text)
        # the public section is a renderer that accepts the host's PromptSession positional
        section = [s for s in PLUGIN.surfaces if type(s).__name__ == "SystemPromptSection"][0]
        self.assertIs(section.content, prompt.render)

    def test_defaults_and_overrides(self):
        fs, _ = services(settings={"loop_hop_cap": 5, "default_worktree": "bogus", "role_models": {"verifier": "m2"}})
        s = Settings(fs.to_services())
        self.assertEqual(s.loop_hop_cap, 5)
        self.assertEqual(s.default_worktree, "share")
        self.assertEqual(s.model_for_role("verifier"), "m2")
        self.assertEqual(s.max_live_members, 8)
        self.assertTrue(s.monitor_enabled)


if __name__ == "__main__":
    unittest.main()
