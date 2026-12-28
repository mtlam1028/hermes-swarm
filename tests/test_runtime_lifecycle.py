"""Lifecycle tests: second-process plugin load vs genuine host restart.

A second process loading the plugin (dashboard, another gateway, CLI) opens the
same durable board while the coordinator process that owns live workers is still
running. Recovery must preserve those live ACTIVE members and only retire
orphans when the owning process is actually gone.
"""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path

from support import PKG, ROOT

states = PKG.states
runtime_mod = PKG.runtime


class _StubSettings:
    def get(self, key, default=None):
        return default


class _StubServices:
    """Minimal services surface needed by runtime.init_runtime."""

    def __init__(self, data_dir: Path):
        self.data_dir = Path(data_dir)
        self.profile_home = Path(data_dir).parent
        self.settings = _StubSettings()


def _run_subprocess(code: str, *args: str) -> subprocess.CompletedProcess:
    env = dict(os.environ)
    pythonpath = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = str(ROOT) + (os.pathsep + pythonpath if pythonpath else "")
    return subprocess.run(
        [sys.executable, "-c", textwrap.dedent(code), *args],
        capture_output=True,
        text=True,
        env=env,
        timeout=60,
    )


class RuntimeLifecycleTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.data_dir = Path(self.tmp.name) / "data"
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.addCleanup(runtime_mod.shutdown_runtime)

    def test_second_process_load_preserves_live_active_workers(self):
        handle = runtime_mod.init_runtime(_StubServices(self.data_dir), "hermes-swarm")
        swarm = handle.board.create_swarm(
            conv_key="cv", session_id="s", session_key="", task="live", cwd=self.tmp.name
        )
        swarm_id = swarm["id"]
        handle.board.add_member(swarm_id, "worker", state=states.ACTIVE)
        handle.board.bind_child(swarm_id, "worker", subagent_id="sa-1",
                                child_session_id="child-1")
        self.assertEqual(handle.board.member(swarm_id, "worker")["state"], states.ACTIVE)

        code = """
            import sys
            from pathlib import Path
            from hermes_swarm import runtime as rt

            class Settings:
                def get(self, key, default=None):
                    return default

            class Services:
                def __init__(self, data_dir):
                    self.data_dir = Path(data_dir)
                    self.profile_home = Path(data_dir).parent
                    self.settings = Settings()

            handle = rt.init_runtime(Services(sys.argv[1]), "hermes-swarm")
            member = handle.board.member(sys.argv[2], sys.argv[3])
            events = [e["kind"] for e in handle.board.events(sys.argv[2])]
            print(member["state"])
            print(",".join(events))
            rt.shutdown_runtime()
        """
        proc = _run_subprocess(code, str(self.data_dir), swarm_id, "worker")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        lines = [line.strip() for line in proc.stdout.splitlines() if line.strip()]
        self.assertEqual(lines[0], states.ACTIVE)
        self.assertNotIn("recovery:orphaned_active", proc.stdout)

        # The owning process still sees its worker live after the other process loaded.
        member = handle.board.member(swarm_id, "worker")
        self.assertEqual(member["state"], states.ACTIVE)
        kinds = [e["kind"] for e in handle.board.events(swarm_id)]
        self.assertNotIn("recovery:orphaned_active", kinds)
        self.assertIn("recovery:live_workers_preserved", kinds)

    def test_genuine_restart_retires_orphaned_active_member(self):
        # A process creates an ACTIVE member and exits: its children are truly lost.
        code = """
            import sys
            from pathlib import Path
            from hermes_swarm.board import Board
            from hermes_swarm import states

            board = Board(Path(sys.argv[1]) / "swarm.db")
            swarm = board.create_swarm(
                conv_key="cv", session_id="s", session_key="",
                task="restart", cwd=sys.argv[1])
            board.add_member(swarm["id"], "ghost", state=states.ACTIVE)
            board.bind_child(swarm["id"], "ghost", subagent_id="sa-dead",
                             child_session_id="child-dead")
            print(swarm["id"])
            board.close()
        """
        proc = _run_subprocess(code, str(self.data_dir))
        self.assertEqual(proc.returncode, 0, proc.stderr)
        swarm_id = proc.stdout.strip().splitlines()[-1].strip()

        handle = runtime_mod.init_runtime(_StubServices(self.data_dir), "hermes-swarm")
        member = handle.board.member(swarm_id, "ghost")
        self.assertEqual(member["state"], states.STOPPED)
        self.assertFalse(any(m["state"] == states.ACTIVE
                             for m in handle.board.members(swarm_id)))
        kinds = [e["kind"] for e in handle.board.events(swarm_id)]
        self.assertIn("recovery:orphaned_active", kinds)
        self.assertNotIn("recovery:live_workers_preserved", kinds)


if __name__ == "__main__":
    unittest.main()
