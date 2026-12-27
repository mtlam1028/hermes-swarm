"""Shared test helpers for the hermes-swarm unit suite (stdlib unittest)."""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

from hermes_sdk import ToolCall
from hermes_sdk.testing import FakeServices, FakeSession

ROOT = Path(__file__).resolve().parents[1]


def load_plugin_module():
    """Load the repo-root __init__.py as a package (its dir name has a dash)."""
    name = "hermes_swarm_plugin_under_test"
    if name in sys.modules:
        return sys.modules[name]
    spec = importlib.util.spec_from_file_location(
        name, ROOT / "__init__.py", submodule_search_locations=[str(ROOT)]
    )
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


PLUGIN_MODULE = load_plugin_module()
PLUGIN = PLUGIN_MODULE.plugin
PKG = PLUGIN_MODULE.hermes_swarm


class FakeTools:
    """Records nested tool calls; returns queued canned delegate_task/terminal answers."""

    def __init__(self):
        self.calls: list[tuple[str, dict]] = []
        self.delegate_plan: list[object] = []
        self.terminal_plan: list[object] = []

    def call(self, name: str, args):
        self.calls.append((name, dict(args)))
        if name == "delegate_task":
            answer = (
                self.delegate_plan.pop(0)
                if self.delegate_plan
                else {"status": "dispatched", "count": 1, "subagent_ids": ["sa-default"]}
            )
            return answer if isinstance(answer, str) else json.dumps(answer)
        if name == "terminal":
            answer = (
                self.terminal_plan.pop(0)
                if self.terminal_plan
                else {"output": "LAND_OK\n", "exit_code": 0}
            )
            return answer
        return json.dumps({"error": f"unexpected tool {name}"})

    def delegate_calls(self) -> list[dict]:
        return [args for name, args in self.calls if name == "delegate_task"]

    def terminal_calls(self) -> list[dict]:
        return [args for name, args in self.calls if name == "terminal"]


class FakeHostSettings:
    def __init__(self, backend: str = "local"):
        self.backend = backend

    def get(self, key: str):
        if key == "terminal.backend":
            return self.backend
        return None


class FakeSessions:
    """Minimal SessionReader: lineage only."""

    def __init__(self, lineages: dict[str, list[str]] | None = None):
        self.lineages = lineages or {}

    def lineage(self, session_id: str):
        return tuple(self.lineages.get(session_id, [session_id]))


def services(**kwargs):
    """FakeServices with a coordinator session and a recording tools service."""
    tools = kwargs.pop("tools", None) or FakeTools()
    session_id = kwargs.pop("session_id", "coord-session")
    session_key = kwargs.pop("session_key", "")
    cwd = kwargs.pop("cwd", "")
    host_settings = kwargs.pop("host_settings", None) or FakeHostSettings()
    sessions = kwargs.pop("sessions", None) or FakeSessions()
    fs = FakeServices(
        session=FakeSession(session_id, cwd=cwd, surface="cli", key=session_key),
        tools=tools,
        host_settings=host_settings,
        sessions=sessions,
        **kwargs,
    )
    return fs, tools


def worker_call(services_obj, session_id: str, conversation_id: str | None = None) -> ToolCall:
    """A ToolCall as a delegated child would make it (bound to the same profile services)."""
    session = FakeSession(session_id).to_session_service()
    return ToolCall(
        session_id,
        conversation_id=conversation_id,
        _services=services_obj.to_services(),
        _session=session,
    )
