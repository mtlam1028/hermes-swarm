"""Subagent and session lifecycle hooks.

``subagent.started`` (ChildRequested) carries ``child_goal`` — the dispatch
marker ``[swarm:<id> @<name>]`` at the top of every worker goal binds the child
to its member row. Verified in Hermes v1.1.1 that the hook fires on BOTH the
initial spawn and every ``action=continue`` wake (continuation rebuilds the
child from the retained original goal and goes through ``_build_children``).

``subagent.stopped`` (ChildFinished) carries ``child_session_id``, summary and
status (it has no child_goal / child_subagent_id), so the member is matched by
the session bound at start (or by conversation lineage if compression moved it).
"""

from __future__ import annotations

import json

from hermes_sdk import HookContext
from hermes_sdk.hooks import ChildFinished, ChildRequested, Compacted, subagent

from . import dispatch, identity, runtime as rt, states


def _post_report(board, swarm_id: str, name: str, summary: object, status: object) -> int | None:
    if summary is None:
        text = ""
    elif isinstance(summary, str):
        text = summary.strip()
    else:
        try:
            text = json.dumps(summary, ensure_ascii=False)
        except (TypeError, ValueError):
            text = str(summary)
    if not text:
        return None
    seq = board.post(swarm_id, name, text[:4000], mentions=["coordinator"])
    board.queue_delivery(
        swarm_id, "coordinator", "notify",
        payload=f"@{name} finished (status={status})", post_seq=seq,
    )
    return seq


def on_subagent_started(ctx: HookContext, event: ChildRequested) -> None:
    handle = rt.try_runtime()
    if handle is None:
        return
    match = dispatch.parse_marker(event.child_goal or "")
    if not match:
        return  # not a swarm child
    swarm_id, name = match
    board = handle.board
    swarm = board.swarm(swarm_id)
    if swarm is None:
        board.record_event(swarm_id, "hook:unknown_swarm", member=name,
                           detail=str(event.child_subagent_id or ""))
        return
    member = board.member(swarm_id, name)
    if member is None:
        board.record_event(swarm_id, "hook:unknown_member", member=name,
                           detail=str(event.child_subagent_id or ""))
        return
    child_session = str(event.child_session_id or "")
    # Parent scope: a marker in some other conversation's delegate_task goal must
    # never bind this swarm's member (forged marker / prompt injection).
    parent = str(event.parent_session_id or "")
    if parent:
        parent_conv = identity.conv_key(ctx.services, parent)
        if parent != swarm["session_id"] and parent_conv != swarm["conv_key"]:
            board.record_event(swarm_id, "guard:foreign_parent", member=name,
                               detail=f"parent={parent}")
            return
    # A child session already bound to a different member must not be cross-bound.
    if child_session:
        existing = board.member_by_child_session(child_session)
        if existing is not None and (existing["swarm_id"] != swarm_id
                                     or existing["name"] != name):
            board.record_event(swarm_id, "guard:cross_bind", member=name,
                               detail=f"{child_session} already bound to @{existing['name']}")
            return
    child_conv = identity.conv_key(ctx.services, child_session) if child_session else ""
    subagent_id = str(event.child_subagent_id or "")
    old = member.get("child_session_id") or ""
    if old and child_session and old != child_session:
        board.record_event(swarm_id, "session_rebound", member=name, detail=f"{old}->{child_session}")
    state = member["state"]
    if state == states.KILLED:
        board.record_event(swarm_id, "guard:start_on_killed", member=name,
                           detail="hook saw a killed member start; tombstone kept")
        return
    if state == states.STOPPED:
        # A continued child of a retired member: record the guard, do not bind/revive.
        board.record_event(swarm_id, dispatch.guard_kind("continue", states.STOPPED),
                           member=name, detail="child started for a stopped member")
        return
    board.bind_child(
        swarm_id, name, subagent_id=subagent_id,
        child_session_id=child_session or old,
        child_conv_key=child_conv or (member.get("child_conv_key") or ""),
    )
    if state == states.WAITING:
        try:
            board.set_member_state(swarm_id, name, states.ACTIVE, "subagent_start (continue wake)")
        except states.IllegalTransition:
            # Raced with a stop/kill between read and transition: keep terminal state.
            now_state = board.member(swarm_id, name)["state"]
            board.record_event(swarm_id, dispatch.guard_kind("continue", now_state),
                               member=name, detail="start hook raced a state change")
            return
    elif state == states.ACTIVE:
        board.record_event(swarm_id, "child:started", member=name, detail=subagent_id)
    pin = member.get("model_pin") or ""
    if pin and child_session:
        handle.pin(child_session, pin)
    board.record_event(
        swarm_id, "child:started" if state != states.WAITING else "child:woken",
        member=name, detail=f"session={child_session} subagent={subagent_id}",
    )


def on_subagent_stopped(ctx: HookContext, event: ChildFinished) -> None:
    handle = rt.try_runtime()
    if handle is None:
        return
    board = handle.board
    child_session = str(event.child_session_id or "")
    if not child_session:
        return
    member = board.member_by_child_session(child_session)
    if member is None:
        # Compression may have moved the child's session; try its lineage root.
        conv = identity.conv_key(ctx.services, child_session)
        if conv and conv != child_session:
            member = board.member_by_child_session("", conv)
    if member is None:
        return
    swarm_id, name = member["swarm_id"], member["name"]
    state = member["state"]
    if state == states.ACTIVE:
        try:
            board.set_member_state(swarm_id, name, states.WAITING, "subagent_stop (finished child)")
        except states.IllegalTransition:
            # A concurrent kill/stop won the race; never overwrite a terminal state.
            now_state = board.member(swarm_id, name)["state"]
            board.record_event(swarm_id, f"guard:finish_on_{now_state}", member=name,
                               detail="subagent_stop raced a state change")
    elif state in (states.WAITING,):
        board.record_event(swarm_id, "child:finished_again", member=name)
    else:
        board.record_event(swarm_id, "child:stopped_in_state", member=name, detail=state)
    seq = _post_report(board, swarm_id, name, event.child_summary, event.child_status)
    board.record_event(
        swarm_id, "child:stopped", member=name,
        detail=f"status={event.child_status} post={seq} duration_ms={event.duration_ms}",
    )


def on_session_compacted(ctx: HookContext, event: Compacted) -> None:
    """Track compression moving a coordinator or child to a new session id (C4)."""
    handle = rt.try_runtime()
    if handle is None:
        return
    board = handle.board
    new_id = str(event.session_id or "")
    old_id = str(event.old_session_id or "")
    if not new_id or not old_id or old_id == new_id:
        return
    swarm = board.swarm_by_coordinator_session(old_id)
    if swarm is not None:
        board.update_swarm_session(swarm["id"], new_id)
        board.record_event(swarm["id"], "session:moved", detail=f"{old_id}->{new_id}")
    member = board.member_by_child_session(old_id)
    if member is not None:
        conv = identity.conv_key(ctx.services, new_id)
        board.bind_child(member["swarm_id"], member["name"],
                         child_session_id=new_id, child_conv_key=conv)
        board.record_event(member["swarm_id"], "session:child_moved", member=member["name"],
                           detail=f"{old_id}->{new_id}")
