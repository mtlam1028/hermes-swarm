"""Per-worker model pinning through the public llm_request middleware.

A member's ``model_pin`` is applied to model requests whose session_id matches
a bound swarm child. Hermes REPLACES the visible payload with what the handler
returns, so the handler always returns ``{**event.request, "model": pin}`` — the
complete request — never a partial patch.

Scope (C7): outside a bound child session the handler returns None (no-op).
The rewrite changes only the model NAME on the session's existing provider
route; cross-provider routing is not available through the public SDK and is
disclosed in the README.
"""

from __future__ import annotations

from hermes_sdk.middleware import MiddlewareContext, ModelRequest, ReplaceRequest

from . import runtime as rt
from . import states


def pin_for_session(session_id: str) -> str:
    handle = rt.try_runtime()
    if handle is None or not session_id:
        return ""
    if session_id in handle.pins:
        return handle.pins[session_id]
    member = handle.board.member_by_child_session(session_id)
    # A retired/tombstoned member's child session is no longer pinned: kill and
    # stop clear the effective pin even though the board row keeps the history.
    if member and states.is_live(member["state"]) and member.get("model_pin"):
        return str(member["model_pin"])
    return ""


def llm_request_handler(ctx: MiddlewareContext, event: ModelRequest) -> ReplaceRequest | None:
    """Rewrite the model field for pinned swarm children; pass everything else through."""
    session_id = str(event.session_id or "")
    pinned = pin_for_session(session_id)
    if not pinned or pinned == (event.model or ""):
        return None
    request = {**dict(event.request or {}), "model": pinned}
    return ReplaceRequest(
        request=request,
        reason=f"hermes-swarm model pin for session {session_id[:12]}",
    )


def apply_member_pin(member: dict) -> None:
    """Register (or clear) the in-memory pin for a member's child session."""
    handle = rt.try_runtime()
    if handle is None:
        return
    child_session = member.get("child_session_id") or ""
    if child_session:
        handle.pin(child_session, str(member.get("model_pin") or ""))
