"""Tests: dashboard board path resolves the active profile, with HERMES_HOME fallback."""

from __future__ import annotations

import importlib.util
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from fastapi import APIRouter

import support

PKG = support.PKG
Board = PKG.board.Board


def _load_dashboard_api():
    """Load dashboard/plugin_api.py by path (its directory has no package name)."""
    name = "hermes_swarm_dashboard_plugin_api_under_test"
    if name in sys.modules:
        return sys.modules[name]
    path = support.ROOT / "dashboard" / "plugin_api.py"
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


DASH = _load_dashboard_api()


def _make_db(profile_home: Path, label: str) -> Path:
    """Create a real swarm.db under `<profile_home>/plugin-data/hermes-swarm/`."""
    data_dir = profile_home / "plugin-data" / "hermes-swarm"
    data_dir.mkdir(parents=True, exist_ok=True)
    path = data_dir / "swarm.db"
    board = Board(path)
    try:
        board.create_swarm(
            conv_key=f"conv-{label}",
            session_id=f"session-{label}",
            session_key="",
            task=f"{label} task",
            cwd="/tmp",
            swarm_id=f"swarm-{label}",
        )
    finally:
        board.close()
    return path


class _FakeServices:
    """Minimal public SDK Services surface used by the dashboard backend."""

    def __init__(self, *, data_dir: Path | None = None, profile_home: Path | None = None,
                 error: Exception | None = None):
        self._data_dir = data_dir
        self._profile_home = profile_home
        self._error = error

    @property
    def data_dir(self) -> Path:
        if self._error is not None:
            raise self._error
        assert self._data_dir is not None
        return self._data_dir

    @property
    def profile_home(self) -> Path:
        if self._error is not None:
            raise self._error
        assert self._profile_home is not None
        return self._profile_home


class _FakeDashboard:
    """Stands in for DashboardServices: `.services` raises when no host is bound."""

    def __init__(self, services):
        self._services = services

    @property
    def services(self):
        if isinstance(self._services, Exception):
            raise self._services
        return self._services


def _board_route(dashboard):
    router = DASH.dashboard_backend.build_router(dashboard)
    route = next(r for r in router.routes if getattr(r, "path", "") == "/board")
    return route.endpoint


class DashboardPathTests(unittest.TestCase):
    def test_backend_exports_dashboard_backend_only(self):
        self.assertTrue(isinstance(DASH.dashboard_backend.build_router(_FakeDashboard(None)), APIRouter))
        self.assertFalse(hasattr(DASH, "router"), "dashboard_router forbids exporting both backend and router")

    def test_active_profile_data_dir_beats_hermes_home(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            active_home = root / "profiles" / "active"
            legacy_home = root / "legacy"
            _make_db(active_home, "active")
            _make_db(legacy_home, "legacy")
            services = _FakeServices(
                data_dir=active_home / "plugin-data" / "hermes-swarm",
                profile_home=active_home,
            )
            endpoint = _board_route(_FakeDashboard(services))
            with mock.patch.dict(os.environ, {"HERMES_HOME": str(legacy_home)}):
                answer = endpoint()
            self.assertTrue(answer["available"])
            self.assertEqual(answer["swarm"]["task"], "active task")

    def test_board_path_resolves_per_request(self):
        """A route mounted once answers for whichever profile the request acts for."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            home_a, home_b = root / "a", root / "b"
            _make_db(home_a, "a")
            _make_db(home_b, "b")

            class SwappableDashboard:
                current = _FakeServices(
                    data_dir=home_a / "plugin-data" / "hermes-swarm", profile_home=home_a
                )

                @property
                def services(self):
                    return self.current

            dashboard = SwappableDashboard()
            endpoint = _board_route(dashboard)
            first = endpoint()
            self.assertEqual(first["swarm"]["task"], "a task")
            dashboard.current = _FakeServices(
                data_dir=home_b / "plugin-data" / "hermes-swarm", profile_home=home_b
            )
            second = endpoint()
            self.assertEqual(second["swarm"]["task"], "b task")

    def test_profile_home_fallback_when_data_dir_unavailable(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            active_home = root / "active"
            _make_db(active_home, "active")

            class ProfileHomeOnly:
                def __init__(self):
                    self.profile_home = active_home

                @property
                def data_dir(self):
                    raise RuntimeError("data dir unavailable")

            answer = _board_route(_FakeDashboard(ProfileHomeOnly()))()
            self.assertEqual(answer["swarm"]["task"], "active task")

    def test_hermes_home_fallback_when_no_active_profile(self):
        with tempfile.TemporaryDirectory() as tmp:
            legacy_home = Path(tmp) / "legacy"
            _make_db(legacy_home, "legacy")
            for dashboard in (_FakeDashboard(RuntimeError("no mounted host")), _FakeDashboard(None)):
                with mock.patch.dict(os.environ, {"HERMES_HOME": str(legacy_home)}):
                    answer = _board_route(dashboard)()
                self.assertTrue(answer["available"])
                self.assertEqual(answer["swarm"]["task"], "legacy task")

    def test_home_dir_fallback_when_hermes_home_unset(self):
        with tempfile.TemporaryDirectory() as tmp:
            fake_home = Path(tmp) / "home"
            _make_db(fake_home / ".hermes", "homeonly")
            env = {"HOME": str(fake_home)}
            with mock.patch.dict(os.environ, env, clear=False):
                os.environ.pop("HERMES_HOME", None)
                answer = _board_route(_FakeDashboard(RuntimeError("no host")))()
            self.assertEqual(answer["swarm"]["task"], "homeonly task")

    def test_missing_board_reports_unavailable(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            services = _FakeServices(data_dir=root / "empty", profile_home=root)
            with mock.patch.dict(os.environ, {"HERMES_HOME": str(root / "also-empty")}):
                answer = _board_route(_FakeDashboard(services))()
            self.assertFalse(answer["available"])
            self.assertEqual(answer["posts"], [])

    def test_message_flow_fields_present_for_animations(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            board_path = _make_db(root, "flow")
            board = Board(board_path)
            try:
                board.post("swarm-flow", "coordinator", "hi @worker", mentions=["worker"], hop_depth=1)
            finally:
                board.close()
            services = _FakeServices(
                data_dir=root / "plugin-data" / "hermes-swarm", profile_home=root
            )
            answer = _board_route(_FakeDashboard(services))()
            self.assertEqual(answer["available"], True)
            self.assertEqual(answer["posts"][0]["author"], "coordinator")
            self.assertEqual(answer["posts"][0]["hop_depth"], 1)
            self.assertEqual(answer["posts"][0]["mentions"], ["worker"])
            self.assertEqual(answer["mentions"], [{"edge": "coordinator -> @worker", "count": 1}])


if __name__ == "__main__":
    unittest.main()
