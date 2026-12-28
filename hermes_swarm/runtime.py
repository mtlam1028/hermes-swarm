"""Shared runtime handle: the Board plus helpers, created once in plugin setup.

Tools, commands, hooks and middleware all reach the same Board through this
module. Nothing here imports Hermes internals; services arrive from the SDK.
"""

from __future__ import annotations

import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from . import states
from .board import Board, current_process_identity, process_is_alive
from .settings import Settings

_LOCAL_BACKENDS = ("", "local")


def read_delegation_worktree_isolation(services: Any) -> bool:
    """Whether core ``delegation.worktree_isolation`` is on (read-only config peek).

    The public Backends.section('delegation') does not expose this key, so we
    read the serving profile's config.yaml (declared in the manifest's
    ``config_keys`` and disclosed in the README rule-13 section). ruamel.yaml is
    a core Hermes dependency; a tiny indentation scan is the fallback. Any read
    or parse error is treated as "off" and never fails the call.
    """
    try:
        home = Path(services.profile_home)
        path = home / "config.yaml"
        if not path.is_file():
            return False
        text = path.read_text(encoding="utf-8")
        try:
            from ruamel.yaml import YAML

            data = YAML(typ="safe").load(text) or {}
            section = data.get("delegation") if isinstance(data, dict) else None
            return bool(isinstance(section, dict) and section.get("worktree_isolation") is True)
        except ImportError:
            pass
        in_delegation = False
        for raw in text.splitlines():
            line = raw.split("#", 1)[0].rstrip()
            if not line.strip():
                continue
            if not line.startswith((" ", "\t")):
                in_delegation = line.strip() == "delegation:"
                continue
            if in_delegation:
                key, _, value = line.strip().partition(":")
                if key.strip() == "worktree_isolation":
                    return value.strip().strip("'\"").lower() in ("true", "yes", "on", "1")
        return False
    except Exception:
        return False


def terminal_backend(services: Any) -> str:
    """The serving profile's terminal backend name ('' when unknown/unset)."""
    try:
        value = services.host_settings.get("terminal.backend")
    except Exception:
        return ""
    return str(value or "").strip().lower()


def backend_is_local(services: Any) -> bool:
    return terminal_backend(services) in _LOCAL_BACKENDS


@dataclass
class Runtime:
    services: Any
    board: Board
    settings: Settings
    data_dir: Path
    plugin_id: str = "hermes-swarm"
    # child session_id -> model pin applied by the llm_request middleware
    pins: dict[str, str] = field(default_factory=dict)
    # session_id -> model pin for members bound before child_session_id was known
    # throttle coordinator nudges: swarm_id -> last nudge epoch
    last_nudge: dict[str, float] = field(default_factory=dict)
    # swarm_id -> the coordinator SessionService last seen (for background injects)
    coordinator_sessions: dict[str, Any] = field(default_factory=dict)
    # C1: core worktree_isolation detected (cached once per activation)
    core_worktree_isolation: bool | None = None
    # serialize deterministic monitor passes so two activations/tasks never double-nudge
    monitor_lock: threading.Lock = field(default_factory=threading.Lock)

    def pin(self, session_id: str, model: str) -> None:
        if not session_id:
            return
        if model:
            self.pins[session_id] = model
        else:
            self.pins.pop(session_id, None)

    def core_isolation(self) -> bool:
        if self.core_worktree_isolation is None:
            self.core_worktree_isolation = read_delegation_worktree_isolation(self.services)
        return self.core_worktree_isolation

    def remember_coordinator(self, swarm_id: str, session: Any) -> None:
        if session is not None:
            self.coordinator_sessions[swarm_id] = session

    def notify_coordinator(self, swarm_id: str, text: str) -> bool:
        """Try to inject a coordinator turn via the captured SessionService.

        Background tasks (the monitor) and worker tool calls have no chat of
        their own, so this is best-effort: it returns False when no session was
        captured or the host refuses the inject. Callers always keep the board
        post + notify delivery as the durable record.
        """
        session = self.coordinator_sessions.get(swarm_id)
        if session is None:
            return False
        try:
            return bool(session.inject(text))
        except Exception:
            return False


_RUNTIME: Runtime | None = None


def _recover_after_restart(board: Board) -> int:
    """Retire ACTIVE members whose owning process instance is gone.

    Loading the plugin is not the same as restarting the host. Two cases must
    preserve an ACTIVE member's lease:

    1. SAME live process instance (owner_pid == cur_pid AND owner_start ==
       cur_start): a hot-reload / re-init inside the still-running coordinator
       process. Its subagent children are alive here, or a dispatch handoff is
       pending and the start hook has not bound the child yet. Retiring such a
       member would make the start hook refuse the bind (stopped-member guard)
       and strand the worker unbound — the handoff↔recovery race this fixes.
    2. Owner alive in ANOTHER process (owner_pid != cur_pid AND
       process_is_alive(owner_pid, owner_start)): a second process (dashboard,
       another gateway, a CLI call) opened the same durable board while the
       coordinator that owns the live workers keeps running.

    Everything else is retired: a genuine restart (same PID reused but a
    different /proc start token, or a different PID whose process is dead), and
    rows with no recorded lease. Only ACTIVE rows are considered — STOPPED and
    KILLED members are never revived, and stop/kill semantics are unchanged.

    Edge cases:
    - Both start tokens '' with matching PID (unreadable /proc, or non-Linux):
      preserve. Never orphan a possibly-live handoff worker. On macOS there is
      no /proc, so identity degrades to pid-only and a genuine restart that
      reuses the PID can leave a stale ACTIVE member (disclosed in the README).
    - Asymmetric tokens (one '' and one not) fail the same-instance match and
      retire. Effectively impossible mid-process on Linux: /proc/self/stat
      readability does not change while the process runs.
    - Trade-off: a same-instance ACTIVE member whose child died WITHOUT the
      stop hook firing (crash / missed hook) is no longer swept by re-init; it
      lingers until the @monitor stall nudge or an explicit stop. Acceptable
      backstop — the monitor and stop paths still retire it.
    """
    cur_pid, cur_start = current_process_identity()
    retired = 0
    for swarm in board.running_swarms():
        preserved = 0
        for member in board.members(swarm["id"]):
            if member["state"] != states.ACTIVE:
                continue
            owner = board.member_owner(swarm["id"], member["name"])
            if owner is not None:
                owner_pid, owner_start = owner
                if owner_pid == cur_pid and owner_start == cur_start:
                    preserved += 1
                    continue
                if owner_pid != cur_pid and process_is_alive(owner_pid, owner_start):
                    preserved += 1
                    continue
            board.set_member_state(
                swarm["id"], member["name"], states.STOPPED,
                "recovery: active child lost across restart",
            )
            board.record_event(
                swarm["id"], "recovery:orphaned_active", member=member["name"],
                detail=f"subagent={member.get('subagent_id') or ''} session={member.get('child_session_id') or ''}",
            )
            retired += 1
        if preserved:
            board.record_event(
                swarm["id"], "recovery:live_workers_preserved",
                detail=f"owner process still alive; preserved {preserved} active member(s)",
            )
    return retired


def init_runtime(services: Any, plugin_id: str = "hermes-swarm") -> Runtime:
    global _RUNTIME
    data_dir = Path(services.data_dir)
    data_dir.mkdir(parents=True, exist_ok=True)
    board = Board(data_dir / "swarm.db")
    _recover_after_restart(board)
    _RUNTIME = Runtime(
        services=services,
        board=board,
        settings=Settings(services),
        data_dir=data_dir,
        plugin_id=plugin_id,
    )
    return _RUNTIME


def runtime() -> Runtime:
    if _RUNTIME is None:
        raise RuntimeError("hermes-swarm runtime is not initialised (plugin setup did not run)")
    return _RUNTIME


def try_runtime() -> Runtime | None:
    return _RUNTIME


def shutdown_runtime() -> None:
    global _RUNTIME
    if _RUNTIME is not None:
        try:
            _RUNTIME.board.close()
        except Exception:
            pass
        _RUNTIME = None
