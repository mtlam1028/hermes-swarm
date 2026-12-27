"""Member state machine for hermes-swarm.

States mirror the Antigravity /swarm roster semantics, pinned to the public
delegate_task control surface of Hermes v1.1.1:

  active   - a child turn is running right now. ``steer`` and ``stop`` only.
             ``delegate_task action=continue`` refuses a running child.
  waiting  - the child FINISHED; its conversation is retained and it is eligible
             for ``delegate_task action=continue`` (the only wake path).
             ``steer`` on a finished child is a guarded no-op.
  stopped  - retired (swarm stopped, or member removed after landing).
  killed   - permanent tombstone; never revived and its name is never reusable.

Legal transitions:
  active  -> waiting (subagent_stop), stopped (stop/remove), killed (kill)
  waiting -> active  (wake via continue), stopped, killed
  stopped -> killed (only tombstone upgrade)
  killed  -> (none)
"""

from __future__ import annotations

ACTIVE = "active"
WAITING = "waiting"
STOPPED = "stopped"
KILLED = "killed"

ALL_STATES = (ACTIVE, WAITING, STOPPED, KILLED)

_LEGAL: dict[str, frozenset[str]] = {
    ACTIVE: frozenset({WAITING, STOPPED, KILLED}),
    WAITING: frozenset({ACTIVE, STOPPED, KILLED}),
    STOPPED: frozenset({KILLED}),
    KILLED: frozenset(),
}

# Which delegate_task control action each state admits (C2).
_ALLOWED_ACTIONS: dict[str, frozenset[str]] = {
    ACTIVE: frozenset({"steer", "stop"}),
    WAITING: frozenset({"continue", "stop"}),
    STOPPED: frozenset(),
    KILLED: frozenset(),
}


class IllegalTransition(ValueError):
    """Raised when a state change is not allowed by the machine."""


def check_transition(current: str, target: str) -> None:
    if current not in _LEGAL:
        raise IllegalTransition(f"unknown state: {current!r}")
    if target not in ALL_STATES:
        raise IllegalTransition(f"unknown state: {target!r}")
    if target not in _LEGAL[current]:
        raise IllegalTransition(f"{current} -> {target} is not allowed")


def allows(state: str, delegate_action: str) -> bool:
    """Whether delegate_task's *delegate_action* is legal for a member in *state*."""
    return delegate_action in _ALLOWED_ACTIONS.get(state, frozenset())


def is_live(state: str) -> bool:
    """Live members count against max_live_members and receive @all."""
    return state in (ACTIVE, WAITING)


def is_terminal(state: str) -> bool:
    return state in (STOPPED, KILLED)
