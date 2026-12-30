"""Model-facing swarm tools.

Every tool takes the SDK-supplied ``ToolCall`` first. Spawning, steering and
stopping children goes through the public ``delegate_task`` tool via
``ctx.services.tools.call`` — nested-tool calls are only granted inside a
running tool, which is why slash commands never spawn directly.

State machine guards (C2): a control action that the member's state does not
admit is a guarded no-op plus a board event; no delegate_task call is made.
"""

from __future__ import annotations

import json
import time
import uuid
from typing import Any, Literal

from hermes_sdk import ToolCall, ToolError, ToolParams
from pydantic import Field

from . import dispatch, identity, kanban, modelpin, prompt, routing, runtime as rt, states, worktree
from .board import SwarmExists, new_swarm_id


class DispatchTask(ToolParams, extra="ignore"):
    """One worker brief."""

    name: str = Field(description="Worker handle, e.g. parser or fix-1 (pool member).")
    brief: str = Field(description="Public brief: what to do.")
    role: Literal["worker", "verifier"] = "worker"
    group: str = Field(default="", description="Pool name for @group mentions, e.g. fix.")
    owns: str = Field(default="", description="Files/packages this worker owns.")
    avoid: str = Field(default="", description="What it must NOT touch.")
    done_when: str = Field(default="", description="Definition of done.")
    model: str = Field(default="", description="Same-provider model pin (empty = inherit).")
    worktree: Literal["", "share", "branch"] = Field(
        default="", description="Per-worker workspace mode; empty = plugin default."
    )


def _runtime() -> rt.Runtime | None:
    return rt.try_runtime()


# Public-SDK seam gap (issue NousResearch/hermes-agent#177386): delegate_task is in
# tools/calls.py::_AGENT_LOOP_TOOLS, so a plugin's nested services.tools.call is
# refused with this text. We degrade to a "handoff": the plugin prepares the exact
# delegate_task arguments (markers intact) and the coordinator model calls the
# native tool itself; the subagent hooks then bind the child. When a future Hermes
# lets nested calls dispatch delegate_task, the same call succeeds and auto mode runs.
SEAM_ISSUE = "https://github.com/NousResearch/hermes-agent/issues/177386"


def is_agent_loop_refusal(error: str) -> bool:
    return "must be handled by the agent loop" in (error or "")


def handoff_instruction(tool: str = "delegate_task") -> str:
    return (
        f"Call the {tool} tool NOW with exactly the arguments in delegate_task_call "
        "(keep every [swarm:<id> @<name>] marker at the start of its goal). This is the "
        "plugin's documented hand-off: the public SDK has no programmatic delegate_task "
        f"seam yet ({SEAM_ISSUE})."
    )


def _caller_key(ctx: ToolCall) -> str:
    return identity.conv_key(
        ctx.services, ctx.session_id, getattr(ctx, "conversation_id", None)
    )


def _is_delegated_child(ctx: ToolCall) -> bool:
    """Whether this tool call runs inside a delegate_task child agent."""
    try:
        return bool(ctx.session.in_delegated_child())
    except Exception:
        return False


def find_swarm_for_coordinator(
    ctx: ToolCall, handle: rt.Runtime, *, include_stopped: bool = False
) -> dict | None:
    # A delegated child inherits its parent's conversation_id, but it is never the
    # coordinator: only a top-level chat may dispatch/relay/administer the swarm.
    if _is_delegated_child(ctx):
        return None
    key = _caller_key(ctx)
    swarm = handle.board.swarm_by_conv(key, include_stopped=include_stopped)
    if swarm is None:
        swarm = handle.board.swarm_by_coordinator_session(
            ctx.session_id, include_stopped=include_stopped
        )
    return swarm


def find_member_for_caller(ctx: ToolCall, handle: rt.Runtime) -> dict | None:
    return handle.board.member_by_child_session(ctx.session_id, _caller_key(ctx))


def call_delegate(ctx: ToolCall, args: dict) -> dict:
    try:
        result = ctx.services.tools.call("delegate_task", args)
    except Exception as exc:  # host refusal, plugin-host error, no grant...
        return {"error": f"{type(exc).__name__}: {exc}"}
    return dispatch.parse_delegate_result(result)


def run_terminal(ctx: ToolCall, command: str) -> tuple[str, int | None]:
    """Run one shell command through the public terminal tool (approval-visible)."""
    try:
        result = ctx.services.tools.call("terminal", {"command": command, "timeout": 120})
    except Exception as exc:
        return f"ERROR {type(exc).__name__}: {exc}", None
    if isinstance(result, dict):
        output = str(result.get("output") or result.get("error") or "")
        exit_code = result.get("exit_code")
        return output, (int(exit_code) if isinstance(exit_code, int) else None)
    if isinstance(result, str):
        return result, None
    return str(result), None


def _warning(handle: rt.Runtime, swarm_id: str, member: str, text: str) -> str:
    handle.board.record_event(swarm_id, "warn:worktree", member=member, detail=text)
    return text


def resolve_worktree_choice(
    ctx: ToolCall, handle: rt.Runtime, swarm_id: str, name: str, requested: str
) -> tuple[str, str]:
    """Return (mode, warning). Raises ValueError for a loud refusal."""
    mode = (requested or "").strip() or handle.settings.default_worktree
    if mode in ("share", "none"):
        return "share", ""
    if mode != "branch":
        raise ValueError(f"unknown worktree mode {mode!r}: use share or branch")
    if not rt.backend_is_local(ctx.services):
        backend = rt.terminal_backend(ctx.services) or "unknown"
        raise ValueError(
            f"worktree=branch needs a persistent local checkout; terminal backend is {backend!r}. "
            "Re-run with worktree=share."
        )
    if handle.core_isolation():
        text = _warning(
            handle, swarm_id, name,
            "core delegation.worktree_isolation is ON: plugin branch mode downgraded to share "
            "to avoid nested worktree layers.",
        )
        return "share", text
    return "branch", ""


def _derive_group(name: str, group: str) -> str:
    if group:
        return group
    head, dash, tail = name.rpartition("-")
    return head if dash and tail.isdigit() else ""


def _setup_worktree(
    ctx: ToolCall, handle: rt.Runtime, swarm_id: str, name: str, mode: str, cwd: str
) -> tuple[str, str, str, str]:
    """Create a per-worker branch worktree through the terminal tool.

    Returns (path, branch, base_branch, warning). Empty path means share / failed.
    """
    if mode != "branch":
        return "", "", "", ""
    if not cwd:
        return "", "", "", _warning(handle, swarm_id, name, "no cwd available; branch worktree skipped (share)")
    plan = worktree.plan_worktree(mode="branch", cwd=cwd, swarm_id=swarm_id, member=name)
    base_out, base_code = run_terminal(ctx, worktree.base_branch_command(cwd))
    base_branch = (base_out or "").strip().splitlines()[-1].strip() if (base_out or "").strip() else ""
    if not worktree.command_ok(base_code) or not base_branch:
        return "", "", "", _warning(
            handle, swarm_id, name,
            f"git unavailable in cwd (exit={base_code}): {(base_out or '').strip()[:200]}",
        )
    for command in plan.commands:
        out, code = run_terminal(ctx, command)
        if not worktree.command_ok(code):
            handle.board.record_event(swarm_id, "worktree:failed", member=name,
                                      detail=f"exit={code}: {(out or '')[:300]}")
            return "", "", "", _warning(
                handle, swarm_id, name,
                f"worktree creation failed ({command.split(' ', 2)[0]}…, exit={code}): "
                f"{(out or '').strip()[:160]}",
            )
    return plan.path, plan.branch, base_branch, ""


def _bind_spawn_result(
    handle: rt.Runtime, swarm_id: str, names: list[str], payload: dict
) -> None:
    """Bind subagent ids from a delegate_task response when hooks could not (fallback)."""
    board = handle.board

    def _bind(name: str, subagent_id: str) -> None:
        member = board.member(swarm_id, name)
        if not member or member.get("subagent_id"):
            return
        board.bind_child(swarm_id, name, subagent_id=subagent_id)
        # Race guard: if /swarm stop or kill retired the member while the spawn
        # call was in flight, the newly bound child still has to be stopped.
        if member["state"] in (states.STOPPED, states.KILLED):
            pending = board.pending_deliveries(swarm_id)
            if not any(d["kind"] == "stop" and d["target"] == name for d in pending):
                board.queue_delivery(swarm_id, name, "stop", payload="stop: bound after stop/kill")
                board.record_event(swarm_id, "relay:stop_after_bind", member=name,
                                   detail=f"state={member['state']}")

    ids = payload.get("subagent_ids")
    if isinstance(ids, list):
        for index, name in enumerate(names):
            if index < len(ids) and isinstance(ids[index], str) and ids[index]:
                _bind(name, ids[index])
    results = payload.get("results")
    if isinstance(results, list):
        for entry in results:
            if not isinstance(entry, dict):
                continue
            idx = entry.get("task_index")
            if isinstance(idx, int) and 0 <= idx < len(names):
                if entry.get("subagent_id"):
                    _bind(names[idx], str(entry["subagent_id"]))


def post_to_board(
    handle: rt.Runtime, swarm: dict, author: str, text: str, *,
    inbound_depth: int = 0, suppress_notify: bool = False,
) -> dict:
    """Append one public post, route mentions and queue deliveries."""
    board = handle.board
    swarm_id = swarm["id"]
    members = board.members(swarm_id)
    mentions = routing.parse_mentions(text)
    routes: list[routing.Route] = []
    unknown: list[str] = []
    if swarm["status"] == "running":
        routes, unknown = routing.route_post(
            author=author, text=text, members=members,
            hop_cap=handle.settings.loop_hop_cap, inbound_depth=inbound_depth,
        )
    seq = board.post(swarm_id, author, text, mentions=mentions, hop_depth=inbound_depth)
    queued = []
    for route in routes:
        kind = {"wake": "wake", "steer": "steer", "notify": "notify"}[route.kind]
        delivery_id = board.queue_delivery(
            swarm_id, route.target, kind, payload=text, hop_depth=route.hop_depth, post_seq=seq,
        )
        queued.append({"id": delivery_id, "target": route.target, "kind": kind,
                       "hop_depth": route.hop_depth})
    escalated = any(r.target == routing.COORDINATOR for r in routes) and any(
        t != routing.COORDINATOR for t in mentions
    ) and author in {m["name"] for m in members}
    if escalated and swarm["status"] == "running":
        board.record_event(swarm_id, "hop_cap_escalated", member=author, detail=f"post #{seq}")
    worker_bound = author in {m["name"] for m in members}
    needs_relay = any(q["target"] != routing.COORDINATOR for q in queued)
    if needs_relay and not suppress_notify and swarm["status"] == "running":
        board.queue_delivery(
            swarm_id, routing.COORDINATOR, "notify",
            payload=f"deliveries pending from post #{seq} by @{author}", post_seq=seq,
        )
        handle.notify_coordinator(
            swarm_id,
            f"[hermes-swarm] board post #{seq} by @{author} queued deliveries. "
            "Call swarm_relay to deliver them.",
        )
    return {
        "seq": seq, "author": author, "mentions": mentions,
        "routes": queued, "unknown_mentions": unknown,
        "escalated_to_coordinator": bool(escalated),
        "worker_author": worker_bound,
    }


# ---------------------------------------------------------------------------
# swarm_dispatch
# ---------------------------------------------------------------------------

def swarm_dispatch(
    ctx: ToolCall,
    tasks: list[DispatchTask],
    context: str = "",
    card: str = "",
    board: str = "",
) -> dict | ToolError:
    """Coordinator-only: spawn workers with public briefs on the shared swarm board.

    Creates member rows, optional per-worker branch worktrees (through the
    terminal tool), and spawns every worker with ONE delegate_task call. Each
    worker's goal starts with a marker the subagent hooks bind to its member
    row. On inline (one-shot/cron) surfaces the call joins and blocks until the
    children finish; on interactive surfaces it returns a background dispatch.

    Optional card/board bind this swarm to a kanban card when it is still
    unbound; a best-effort kanban_comment announces the bind and a failed
    comment surfaces as a warning (the binding itself is durable).
    """
    card_id = (card or "").strip()
    board_slug = (board or "").strip()
    handle = _runtime()
    if handle is None:
        return ToolError("hermes-swarm runtime is not initialised", {"reason": "no_runtime"})
    swarm = find_swarm_for_coordinator(ctx, handle)
    if swarm is None:
        return ToolError(
            "No active swarm in this conversation. Start one with /swarm <task>.",
            {"reason": "no_swarm"},
        )
    if swarm["status"] != "running":
        return ToolError("This swarm is stopped. Start a new one with /swarm <task>.",
                         {"reason": "swarm_stopped"})
    if not tasks:
        return ToolError("tasks must contain at least one worker.", {"reason": "empty"})

    board = handle.board
    swarm_id = swarm["id"]
    bind_warning = ""
    if card_id and not (swarm.get("card_id") or ""):
        board.set_swarm_card(swarm_id, card_id, board_slug)
        swarm = board.swarm(swarm_id) or swarm
        err = kanban.comment(ctx.services, card_id, kanban.bind_body(swarm), board_slug)
        if err:
            bind_warning = (
                f"kanban bind comment failed for card {card_id}: {err}. "
                "The swarm is bound; retry with swarm_admin action=sync."
            )
            board.record_event(swarm_id, "kanban:bind_failed", detail=err[:300])
        else:
            board.record_event(swarm_id, "kanban:bind", detail=card_id)
    existing = {m["name"]: m for m in board.members(swarm_id)}
    live = [m for m in existing.values() if states.is_live(m["state"])]
    if len(live) + len(tasks) > handle.settings.max_live_members:
        return ToolError(
            f"Live member cap reached ({len(live)} live, cap {handle.settings.max_live_members}). "
            "Stop or wait for members before dispatching more.",
            {"reason": "live_cap"},
        )

    seen: set[str] = set()
    for task in tasks:
        name = task.name
        if not dispatch.valid_name(name):
            return ToolError(
                f"Invalid worker name {name!r}: use a lowercase slug ([a-z0-9_-], max 32) "
                "and not all/coordinator/user/monitor.",
                {"reason": "invalid_name"},
            )
        if name in seen:
            return ToolError(f"Duplicate worker name {name!r} in this dispatch.",
                             {"reason": "duplicate_name"})
        seen.add(name)
        prior = existing.get(name)
        if prior is not None:
            if prior["state"] == states.KILLED:
                return ToolError(
                    f"@{name} is a permanent tombstone and can never be revived; pick a new name.",
                    {"reason": "tombstone"},
                )
            return ToolError(f"@{name} already exists in this swarm.", {"reason": "duplicate_name"})

    cwd = ctx.session.cwd or swarm.get("cwd") or ""
    warnings: list[str] = [bind_warning] if bind_warning else []
    planned: list[dict] = []
    for task in tasks:
        try:
            mode, warning = resolve_worktree_choice(ctx, handle, swarm_id, task.name, task.worktree)
        except ValueError as exc:
            return ToolError(str(exc), {"reason": "worktree_backend"})
        if warning:
            warnings.append(warning)
        role = task.role
        model_pin = (task.model or handle.settings.model_for_role(role) or "").strip()
        member = board.add_member(
            swarm_id, task.name, role=role, grp=_derive_group(task.name, task.group),
            brief=task.brief, owns=task.owns, avoid=task.avoid, done_when=task.done_when,
            model_pin=model_pin, worktree_mode=mode, state=states.ACTIVE,
        )
        path, branch, base_branch, wt_warning = _setup_worktree(
            ctx, handle, swarm_id, task.name, mode, cwd
        )
        if wt_warning:
            warnings.append(wt_warning)
        if mode == "branch" and not path:
            mode = "share"
            board.set_worktree(swarm_id, task.name, path="", branch="",
                               mode="share", base_branch="")
        if path:
            board.set_worktree(swarm_id, task.name, path=path, branch=branch, mode=mode,
                               base_branch=base_branch)
        planned.append({
            "name": task.name, "member": member, "mode": mode,
            "worktree_path": path, "brief": task.brief, "owns": task.owns,
            "avoid": task.avoid, "done_when": task.done_when, "role": role,
        })

    board_tail = dispatch.format_board(board.posts(swarm_id, limit=10))
    goals = []
    for item in planned:
        goal = dispatch.worker_goal(
            swarm_id=swarm_id, name=item["name"], role=item["role"],
            brief=item["brief"], owns=item["owns"], avoid=item["avoid"],
            done_when=item["done_when"], worktree_path=item["worktree_path"],
        )
        goals.append({
            "goal": goal,
            "context": dispatch.worker_context(task=swarm["task"], board_tail=board_tail) + (
                f"\n\n{context.strip()}" if context.strip() else ""
            ),
        })

    payload = call_delegate(ctx, dispatch.spawn_args(goals))
    error = dispatch.result_error(payload)
    names = [item["name"] for item in planned]
    if error:
        if is_agent_loop_refusal(error):
            board.record_event(swarm_id, "seam:delegate_nested_unavailable", detail=error[:200])
            board.post(
                swarm_id, "coordinator",
                f"handoff: call delegate_task for {len(names)} worker(s): "
                + ", ".join(f"@{n}" for n in names),
            )
            return {
                "swarm_id": swarm_id,
                "mode": "handoff",
                "workers": names,
                "warnings": warnings,
                "seam_gap": error,
                "seam_issue": SEAM_ISSUE,
                "delegate_task_call": dispatch.spawn_args(goals),
                "instruction": handoff_instruction(),
            }
        for name in names:
            board.set_member_state(swarm_id, name, states.STOPPED, f"spawn failed: {error[:120]}")
        board.record_event(swarm_id, "dispatch:failed", detail=error[:300])
        return ToolError(f"delegate_task spawn failed: {error}", {"reason": "delegate_failed"})

    _bind_spawn_result(handle, swarm_id, names, payload)
    mode = dispatch.response_mode(payload)
    # C1 confirmation: joined results carry a `worktree` key when core isolation engaged.
    results = payload.get("results") if isinstance(payload.get("results"), list) else []
    if any(isinstance(e, dict) and e.get("worktree") for e in results):
        if not handle.core_isolation():
            handle.core_worktree_isolation = True
        warnings.append(
            "core delegation.worktree_isolation was active for this spawn; children ran in "
            "core worktrees (hermes-subagent/<id>). Plugin worktree mode is share."
        )

    # Race guard: /swarm stop or kill may have run while delegate_task was in flight.
    swarm_now = board.swarm(swarm_id)
    stopped_during = swarm_now is not None and swarm_now["status"] != "running"
    if stopped_during:
        for name in names:
            member = board.member(swarm_id, name)
            if member and states.is_live(member["state"]):
                board.set_member_state(swarm_id, name, states.STOPPED,
                                       "swarm stopped while dispatch was in flight")
                if member.get("subagent_id"):
                    board.queue_delivery(swarm_id, name, "stop", payload="swarm stopped during dispatch")
        board.record_event(swarm_id, "dispatch:stopped_race", detail=",".join(names))
        warnings.append("swarm was stopped while dispatch was in flight; workers retired")
    else:
        board.post(
            swarm_id, "coordinator",
            f"dispatched {len(names)} worker(s): " + ", ".join(f"@{n}" for n in names)
            + f" (mode={mode})",
        )
        board.record_event(swarm_id, "dispatch:ok", detail=f"mode={mode} names={','.join(names)}")
    return {
        "swarm_id": swarm_id,
        "mode": mode,
        "workers": names,
        "subagent_ids": payload.get("subagent_ids") or [],
        "warnings": warnings,
        "delegate": {
            "status": payload.get("status"),
            "count": payload.get("count"),
            "results": [
                {k: e.get(k) for k in ("task_index", "subagent_id", "status", "summary") if k in e}
                for e in results if isinstance(e, dict)
            ],
        },
    }


# ---------------------------------------------------------------------------
# swarm_post / swarm_read
# ---------------------------------------------------------------------------

def swarm_post(ctx: ToolCall, text: str) -> dict | ToolError:
    """Append a public post to the swarm board (append-only, monotonic #seq).

    Any swarm session can post. Use @name, @group (e.g. @fix), @all or
    @coordinator. Workers never message privately: every post is public and a
    mention queues a wake (waiting worker), a steer (running worker) or a
    coordinator notification, delivered by the coordinator's swarm_relay.
    """
    handle = _runtime()
    if handle is None:
        return ToolError("hermes-swarm runtime is not initialised", {"reason": "no_runtime"})
    if not text or not text.strip():
        return ToolError("text must not be empty.", {"reason": "empty"})
    board = handle.board
    member = find_member_for_caller(ctx, handle)
    if member is not None:
        swarm = board.swarm(member["swarm_id"])
        author = member["name"]
        depth = int(member.get("hop_depth") or 0)
    else:
        swarm = find_swarm_for_coordinator(ctx, handle)
        author = routing.COORDINATOR
        depth = 0
    if swarm is None:
        return ToolError(
            "This session is not part of a swarm. Start one with /swarm <task>.",
            {"reason": "no_swarm"},
        )
    if author == routing.COORDINATOR:
        handle.remember_coordinator(swarm["id"], ctx.session)
    result = post_to_board(handle, swarm, author, text.strip()[:8000], inbound_depth=depth)
    return result


def swarm_read(
    ctx: ToolCall,
    since: int = 0,
    limit: int = 0,
    include_events: bool = False,
) -> dict | ToolError:
    """Read the public board tail, the roster and pending delivery count.

    since: only posts with seq > since (0 = newest `limit` posts).
    """
    handle = _runtime()
    if handle is None:
        return ToolError("hermes-swarm runtime is not initialised", {"reason": "no_runtime"})
    board = handle.board
    member = find_member_for_caller(ctx, handle)
    if member is not None:
        swarm = board.swarm(member["swarm_id"])
    else:
        swarm = find_swarm_for_coordinator(ctx, handle)
    if swarm is None:
        return ToolError(
            "This session is not part of a swarm. Start one with /swarm <task>.",
            {"reason": "no_swarm"},
        )
    page = limit if limit and limit > 0 else handle.settings.board_page
    page = min(int(page), 200)
    posts = board.posts(swarm["id"], since=since if since and since > 0 else None, limit=page)
    roster = [
        {
            "name": m["name"], "role": m["role"], "state": m["state"], "group": m["grp"],
            "model_pin": m["model_pin"], "worktree": m["worktree_mode"],
            "branch": m["branch"], "subagent_bound": bool(m["subagent_id"]),
        }
        for m in board.members(swarm["id"])
    ]
    result = {
        "swarm": {"id": swarm["id"], "status": swarm["status"], "task": swarm["task"]},
        "posts": posts,
        "last_seq": posts[-1]["seq"] if posts else 0,
        "roster": roster,
        "pending_deliveries": len(board.pending_deliveries(swarm["id"])),
    }
    if include_events:
        result["events"] = board.events(swarm["id"], limit=30)
    return result


# ---------------------------------------------------------------------------
# swarm_relay
# ---------------------------------------------------------------------------

def _guard(handle: rt.Runtime, swarm_id: str, member: str, action: str, state: str) -> dict:
    kind = dispatch.guard_kind(action, state)
    handle.board.record_event(swarm_id, kind, member=member, detail=f"{action} not legal in state {state}")
    return {"outcome": "guarded_noop", "guard": kind, "state": state}


STOP_JOIN_TIMEOUT_SECONDS = 5.0
STOP_JOIN_POLL_SECONDS = 0.05


def _member_joined(board, swarm_id: str, name: str, timeout: float) -> bool:
    """Wait until *name* is no longer ACTIVE (its child finished / was joined)."""
    deadline = time.monotonic() + max(0.0, timeout)
    while True:
        current = board.member(swarm_id, name)
        if current is None or current["state"] != states.ACTIVE:
            return True
        if time.monotonic() >= deadline:
            return False
        time.sleep(STOP_JOIN_POLL_SECONDS)


def _stop_and_join_member(
    ctx: ToolCall, handle: rt.Runtime, swarm_id: str, member: dict
) -> tuple[bool, str, str]:
    """Stop a running (ACTIVE) worker and join it before landing its branch.

    Landing must never commit or merge a worktree while its child is still
    writing to it. Returns ``(joined, outcome, detail)``: when the worker cannot
    be stopped and joined, landing aborts and preserves the worktree/edits.
    """
    board = handle.board
    name = member["name"]
    if member["state"] != states.ACTIVE:
        return True, "", ""
    subagent_id = member.get("subagent_id") or ""
    if not subagent_id:
        board.record_event(swarm_id, "land:join_unbound", member=name,
                           detail="active member has no bound subagent; nothing to stop")
        return True, "", ""
    payload = call_delegate(ctx, dispatch.stop_args(subagent_id))
    error = dispatch.result_error(payload)
    status = str(payload.get("status") or "")
    action = str(payload.get("action") or "")
    if error:
        if is_agent_loop_refusal(error):
            board.record_event(swarm_id, "land:join_refused", member=name, detail=error[:200])
            return False, "error", "worker is running and cannot be stopped before land"
        # Stop may report failure because the child already finished; let the
        # stop hook land its state, otherwise refuse to land over a live child.
        if _member_joined(board, swarm_id, name, STOP_JOIN_TIMEOUT_SECONDS):
            board.record_event(swarm_id, "land:joined", member=name,
                               detail=f"stop reply: {error[:160]}")
            return True, "", ""
        board.record_event(swarm_id, "land:join_timeout", member=name, detail=error[:200])
        return False, "error", f"worker did not stop before land: {error[:160]}"
    if status in ("dismissed", "stop_recorded"):
        # The child was not running (waiting / queued): nothing to interrupt.
        current = board.member(swarm_id, name)
        if current is not None and current["state"] == states.ACTIVE:
            try:
                board.set_member_state(swarm_id, name, states.WAITING, f"stop {status} before land")
            except states.IllegalTransition:
                pass
        board.record_event(swarm_id, "land:joined", member=name, detail=f"status={status}")
        return True, "", ""
    if action == "stop" or status == "interrupt_requested":
        if _member_joined(board, swarm_id, name, STOP_JOIN_TIMEOUT_SECONDS):
            board.record_event(swarm_id, "land:joined", member=name,
                               detail=f"status={status or action}")
            return True, "", ""
        board.record_event(swarm_id, "land:join_timeout", member=name,
                           detail=f"still active after stop ({status or action})")
        return False, "error", "worker still active after stop; not joined"
    # A host/seam that does not return a stop acknowledgement: the stop request
    # was issued, but there is no join signal to wait on.
    board.record_event(swarm_id, "land:stop_unacknowledged", member=name,
                       detail=str(payload)[:160])
    return True, "", ""


_JOIN_ONLY_LAND_EVENTS = frozenset({
    "land:joined",
    "land:join_unbound",
    "land:join_timeout",
    "land:stop_unacknowledged",
    "land:aborted_worker_running",
})


def _cleanup_pending(board, swarm_id: str, name: str) -> bool:
    """True iff the most recent terminal ``land:*`` event for this member is a cleanup failure."""
    for event in board.events(swarm_id, limit=200):
        kind = str(event.get("kind") or "")
        if event.get("member") == name and kind.startswith("land:"):
            if kind in _JOIN_ONLY_LAND_EVENTS:
                continue
            return kind == "land:cleanup_failed"
    return False


def _land_abort_failed_result(
    board,
    swarm_id: str,
    name: str,
    *,
    branch: str,
    base: str,
    path: str,
    exit_code: int | None,
    output: str,
    merge_exit_code: int | None,
    abort_exit_code: int | None,
) -> dict:
    """Error dict for a merge whose recovery ``git merge --abort`` also failed."""
    board.record_event(
        swarm_id, "land:abort_failed", member=name,
        detail=(f"branch {branch} vs {base}: merge_exit_code={merge_exit_code} "
                f"abort_exit_code={abort_exit_code} exit={exit_code}"),
    )
    return {
        "outcome": "error",
        "stage": "abort_failed",
        "detail": (
            "merge failed AND recovery `git merge --abort` failed; worktree and edits "
            f"preserved; base branch {base} may be left mid-merge with MERGE_HEAD "
            "remaining \u2014 run `git merge --abort` before retrying"
        ),
        "branch": branch,
        "base": base,
        "worktree_path": path,
        "merge_exit_code": merge_exit_code,
        "abort_exit_code": abort_exit_code,
        "exit_code": exit_code,
        "output": (output or "")[-800:],
    }


def _land_failure_reason(land: dict) -> str:
    """Failure reason for a non-landed land outcome (kill/stop reporting)."""
    outcome = str(land.get("outcome") or "")
    if outcome == "conflict_aborted":
        return "land conflict, merge aborted"
    if outcome == "landed_cleanup_failed":
        return "land merged but cleanup failed (retryable; worktree binding retained)"
    stage = land.get("stage")
    if outcome == "error" and stage:
        return f"land failed ({outcome}:{stage})"
    return f"land failed ({outcome})"


def _retryable_cleanup_fields(land: dict) -> dict:
    return {
        "failed_command": land.get("failed_command", ""),
        "exit_code": land.get("exit_code"),
        "output": land.get("output", ""),
        "worktree_path": land.get("worktree_path", ""),
        "branch": land.get("branch", ""),
        "base": land.get("base", ""),
    }


def _land_member(ctx: ToolCall, handle: rt.Runtime, swarm: dict, member: dict) -> dict:
    board = handle.board
    swarm_id = swarm["id"]
    name = member["name"]
    if member["worktree_mode"] != "branch" or not member.get("branch"):
        return {"outcome": "not_branch", "detail": f"@{name} uses the shared workspace"}
    cwd = swarm.get("cwd") or ""
    path = member.get("worktree_path") or ""
    branch = member["branch"]
    base = member.get("base_branch") or ""
    # A previous land merged but failed cleanup: the binding was retained for
    # retry, so skip commit/merge and go straight to the cleanup loop. Compute
    # this before stop/join, which records its own land:joined events.
    retry_cleanup = _cleanup_pending(board, swarm_id, name)
    # Stop and join a running worker before touching its worktree.
    joined, stop_outcome, stop_detail = _stop_and_join_member(ctx, handle, swarm_id, member)
    if not joined:
        board.record_event(swarm_id, "land:aborted_worker_running", member=name,
                           detail=f"branch {branch}: {stop_detail}")
        return {"outcome": stop_outcome or "error",
                "detail": f"@{name} was not stopped and joined before land: {stop_detail}"}
    if not base:
        out, code = run_terminal(ctx, worktree.base_branch_command(cwd))
        if not worktree.command_ok(code):
            board.record_event(swarm_id, "land:failed", member=name,
                               detail=f"base branch lookup failed (exit={code}): {(out or '')[-300:]}")
            return {"outcome": "error", "detail": "could not resolve base branch",
                    "output": (out or "")[-800:]}
        base = (out or "").strip().splitlines()[-1].strip() if out.strip() else ""
    if not base:
        return {"outcome": "error", "detail": "could not resolve base branch"}
    transcript: list[str] = []
    raw_outputs: list[str] = []
    if not retry_cleanup:
        if path:
            # Commit whatever the worker left in its worktree so the merge carries it.
            msg = f"swarm: land @{name}"
            out, code = run_terminal(ctx, worktree.commit_command(path=path, message=msg))
            text_out = out or ""
            transcript.append(text_out.strip()[:300])
            raw_outputs.append(text_out)
            if not worktree.command_ok(code):
                # Preserve the worktree and the worker's edits on a failed commit.
                board.record_event(swarm_id, "land:commit_failed", member=name,
                                   detail=f"exit={code} {text_out.strip()[-300:]}")
                return {"outcome": "error", "stage": "commit", "exit_code": code,
                        "detail": "worker commit failed; worktree and edits preserved",
                        "output": text_out[-800:]}
        commands = worktree.land_commands(cwd=cwd, branch=branch, base_branch=base)
        for index, command in enumerate(commands):
            out, code = run_terminal(ctx, command)
            text_out = out or ""
            transcript.append(text_out.strip()[:400])
            raw_outputs.append(text_out)
            if not worktree.command_ok(code):
                if index == len(commands) - 1:
                    abort_failed = (
                        worktree.land_abort_failed(text_out)
                        or code == 3
                        or (isinstance(code, int) and not isinstance(code, bool)
                            and code != 1 and not worktree.land_conflicted(text_out))
                    )
                    if abort_failed:
                        merge_rc, abort_rc = worktree.abort_exit_codes(text_out)
                        return _land_abort_failed_result(
                            board, swarm_id, name, branch=branch, base=base, path=path,
                            exit_code=code, output="\n".join(transcript),
                            merge_exit_code=merge_rc if merge_rc is not None else code,
                            abort_exit_code=abort_rc if abort_rc is not None else code,
                        )
                    # The merge command aborts cleanly and exits non-zero on conflict;
                    # a long conflict message is still a failure via the return code.
                    board.record_event(swarm_id, "land:conflict_aborted", member=name,
                                       detail=f"branch {branch} vs {base}: merge failed "
                                              f"(exit={code}), worktree preserved")
                    return {"outcome": "conflict_aborted",
                            "detail": "merge conflict: aborted, nothing clobbered",
                            "exit_code": code, "output": "\n".join(transcript)[-800:]}
                board.record_event(swarm_id, "land:failed", member=name,
                                   detail=f"land setup failed (exit={code}): {text_out[-300:]}")
                return {"outcome": "error", "stage": "merge_setup", "exit_code": code,
                        "detail": "land command failed; worktree and edits preserved",
                        "output": "\n".join(transcript)[-800:]}
        joined_out = "\n".join(transcript)
        full_output = "\n".join(raw_outputs)
        if worktree.land_abort_failed(full_output):
            # Back-compat: a host/wrapper that reports LAND_ABORT_FAILED with exit 0.
            merge_rc, abort_rc = worktree.abort_exit_codes(full_output)
            return _land_abort_failed_result(
                board, swarm_id, name, branch=branch, base=base, path=path,
                exit_code=None, output=full_output,
                merge_exit_code=merge_rc, abort_exit_code=abort_rc,
            )
        if worktree.land_conflicted(full_output):
            # Back-compat for hosts/wrappers that report LAND_CONFLICT with exit 0.
            board.record_event(swarm_id, "land:conflict_aborted", member=name,
                               detail=f"branch {branch} vs {base}: merge aborted, nothing clobbered")
            return {"outcome": "conflict_aborted",
                    "detail": "merge conflict: aborted, nothing clobbered",
                    "output": joined_out[-800:]}
    if path:
        # Only a confirmed exit-0 commit and merge may remove the worktree. A
        # failed removal keeps the binding so a retry can finish cleanup; git's
        # already-gone messages count as done.
        for command in worktree.remove_worktree_commands(cwd=cwd, path=path, branch=branch):
            out, code = run_terminal(ctx, command)
            text_out = out or ""
            if not worktree.command_ok(code) and not worktree.cleanup_already_done(text_out):
                board.record_event(
                    swarm_id, "land:cleanup_failed", member=name,
                    detail=f"{branch} -> {base}: {command} exit={code}: {text_out[-160:]}",
                )
                return {
                    "outcome": "landed_cleanup_failed",
                    "detail": (f"{branch} merged into {base}, but cleanup failed; "
                               f"worktree binding retained for retry "
                               f"({command} exit={code})"),
                    "failed_command": command,
                    "exit_code": code,
                    "output": text_out[-800:],
                    "worktree_path": path,
                    "branch": branch,
                    "base": base,
                }
    # The branch is gone after a successful land: clear the row so a second land
    # is a clean no-op instead of merging a deleted branch as a fake conflict.
    board.set_worktree(swarm_id, name, path="", branch="", mode="share", base_branch="")
    board.record_event(swarm_id, "land:ok", member=name, detail=f"{branch} -> {base}")
    return {"outcome": "landed", "detail": f"{branch} merged into {base}"}


def _relay_spawn(ctx: ToolCall, handle: rt.Runtime, swarm: dict, delivery: dict) -> dict:
    board = handle.board
    swarm_id = swarm["id"]
    try:
        spec = json.loads(delivery["payload"] or "{}")
    except ValueError:
        board.delete_delivery(delivery["id"])
        return {"outcome": "error", "detail": "malformed spawn payload"}
    name = str(spec.get("name") or "")
    if not dispatch.valid_name(name):
        board.delete_delivery(delivery["id"])
        board.record_event(swarm_id, "relay:spawn_rejected", detail=f"invalid name {name!r}")
        return {"outcome": "error", "detail": f"invalid worker name {name!r}"}
    prior = board.member(swarm_id, name)
    if prior is not None:
        board.delete_delivery(delivery["id"])
        if prior["state"] == states.KILLED:
            return {"outcome": "guarded_noop", "guard": dispatch.guard_kind("spawn", "killed"),
                    "state": states.KILLED}
        return {"outcome": "guarded_noop", "guard": dispatch.guard_kind("spawn", prior["state"]),
                "state": prior["state"]}
    if swarm["status"] != "running":
        board.delete_delivery(delivery["id"])
        return {"outcome": "guarded_noop", "guard": "swarm_stopped", "state": swarm["status"]}
    live = board.live_members(swarm_id)
    if len(live) + 1 > handle.settings.max_live_members:
        return {"outcome": "deferred_capacity", "detail": "live member cap reached; delivery kept"}
    role = str(spec.get("role") or "worker")
    if role not in ("worker", "verifier"):
        role = "worker"
    try:
        mode, warning = resolve_worktree_choice(ctx, handle, swarm_id, name, str(spec.get("worktree") or ""))
    except ValueError as exc:
        board.delete_delivery(delivery["id"])
        board.record_event(swarm_id, "relay:spawn_rejected", member=name, detail=str(exc))
        return {"outcome": "error", "detail": str(exc)}
    model_pin = str(spec.get("model") or handle.settings.model_for_role(role) or "").strip()
    cwd = ctx.session.cwd or swarm.get("cwd") or ""
    board.add_member(
        swarm_id, name, role=role, grp=_derive_group(name, str(spec.get("group") or "")),
        brief=str(spec.get("brief") or ""), owns=str(spec.get("owns") or ""),
        avoid=str(spec.get("avoid") or ""), done_when=str(spec.get("done_when") or ""),
        model_pin=model_pin, worktree_mode=mode, state=states.ACTIVE,
    )
    path, branch, base_branch, wt_warning = _setup_worktree(ctx, handle, swarm_id, name, mode, cwd)
    if mode == "branch" and not path:
        mode = "share"
        board.set_worktree(swarm_id, name, path="", branch="", mode="share", base_branch="")
    if path:
        board.set_worktree(swarm_id, name, path=path, branch=branch, mode=mode, base_branch=base_branch)
    goal = dispatch.worker_goal(
        swarm_id=swarm_id, name=name, role=role, brief=str(spec.get("brief") or ""),
        owns=str(spec.get("owns") or ""), avoid=str(spec.get("avoid") or ""),
        done_when=str(spec.get("done_when") or ""), worktree_path=path,
    )
    board_tail = dispatch.format_board(board.posts(swarm_id, limit=10))
    context = dispatch.worker_context(task=swarm["task"], board_tail=board_tail)
    if spec.get("context"):
        context += f"\n\n{spec['context']}"
    payload = call_delegate(ctx, dispatch.spawn_args([{"goal": goal, "context": context}]))
    error = dispatch.result_error(payload)
    if error:
        if is_agent_loop_refusal(error):
            board.record_event(swarm_id, "seam:delegate_nested_unavailable", member=name, detail=error[:200])
            board.delete_delivery(delivery["id"])
            board.post(swarm_id, "coordinator", f"handoff: call delegate_task for @{name} via /swarm add")
            call = dispatch.spawn_args([{"goal": goal, "context": context}])
            result = {
                "outcome": "action_issued",
                "delegate_task_call": call,
                "instruction": handoff_instruction(),
            }
            if wt_warning:
                result["warning"] = wt_warning
            if warning:
                result["warning"] = (result.get("warning", "") + " " + warning).strip()
            return result
        board.set_member_state(swarm_id, name, states.STOPPED, f"spawn failed: {error[:120]}")
        board.delete_delivery(delivery["id"])
        board.record_event(swarm_id, "relay:spawn_failed", member=name, detail=error[:300])
        return {"outcome": "error", "detail": error}
    _bind_spawn_result(handle, swarm_id, [name], payload)
    mode_tag = dispatch.response_mode(payload)
    board.post(swarm_id, "coordinator", f"dispatched @{name} (mode={mode_tag}) via /swarm add")
    board.record_event(swarm_id, "dispatch:ok", member=name, detail=f"mode={mode_tag}")
    board.delete_delivery(delivery["id"])
    result = {"outcome": "spawned", "mode": mode_tag}
    if wt_warning:
        result["warning"] = wt_warning
    if warning:
        result["warning"] = (result.get("warning", "") + " " + warning).strip()
    return result


def _relay_control(ctx: ToolCall, handle: rt.Runtime, swarm: dict, delivery: dict) -> dict:
    """Drain one wake/steer/stop delivery with the C2 state guards."""
    board = handle.board
    swarm_id = swarm["id"]
    target = delivery["target"]
    kind = delivery["kind"]
    member = board.member(swarm_id, target)
    if member is None:
        board.delete_delivery(delivery["id"])
        board.record_event(swarm_id, "guard:unknown_target", member=target, detail=kind)
        return {"outcome": "guarded_noop", "guard": "guard:unknown_target", "state": ""}
    state = member["state"]
    action = {"wake": "continue", "steer": "steer", "stop": "stop"}[kind]
    if kind in ("wake", "steer") and not states.allows(state, action):
        board.delete_delivery(delivery["id"])
        return _guard(handle, swarm_id, target, action, state)
    subagent_id = member.get("subagent_id") or ""
    if not subagent_id:
        board.delete_delivery(delivery["id"])
        if kind == "stop":
            return {"outcome": "noop_unbound", "detail": "no subagent bound; nothing to stop"}
        board.record_event(swarm_id, dispatch.guard_kind(action, "unbound"), member=target)
        return {"outcome": "guarded_noop", "guard": dispatch.guard_kind(action, "unbound"), "state": state}

    if kind == "wake":
        text = delivery.get("payload") or ""
        post_seq = int(delivery.get("post_seq") or 0)
        source = board.post_by_seq(post_seq) if post_seq else None
        board_tail = dispatch.format_board(board.posts(swarm_id, limit=10))
        message = dispatch.wake_message(
            name=target, post_seq=post_seq,
            author=(source or {}).get("author") or "board", text=text, board_tail=board_tail,
        )
        payload = call_delegate(ctx, dispatch.continue_args(subagent_id, message))
        error = dispatch.result_error(payload)
        if error:
            board.delete_delivery(delivery["id"])
            if is_agent_loop_refusal(error):
                board.record_event(swarm_id, "seam:delegate_nested_unavailable", member=target, detail=error[:200])
                board.record_event(swarm_id, "relay:action_issued", member=target,
                                   detail=f"continue post #{delivery.get('post_seq')}")
                return {
                    "outcome": "action_issued",
                    "delegate_task_call": dispatch.continue_args(subagent_id, message),
                    "instruction": handoff_instruction(),
                }
            board.record_event(swarm_id, "relay:continue_failed", member=target, detail=error[:300])
            return {"outcome": "error", "detail": error}
        board.set_member_state(swarm_id, target, states.ACTIVE, "wake (delegate_task continue)")
        board.set_hop_depth(swarm_id, target, int(delivery.get("hop_depth") or 0))
        board.record_event(swarm_id, "relay:wake", member=target,
                           detail=f"post #{delivery.get('post_seq')} depth={delivery.get('hop_depth')}")
        board.delete_delivery(delivery["id"])
        return {"outcome": "woken", "mode": dispatch.response_mode(payload)}

    if kind == "steer":
        text = delivery.get("payload") or ""
        payload = call_delegate(ctx, dispatch.steer_args(subagent_id, text))
        error = dispatch.result_error(payload)
        board.delete_delivery(delivery["id"])
        if error:
            if is_agent_loop_refusal(error):
                board.record_event(swarm_id, "seam:delegate_nested_unavailable", member=target, detail=error[:200])
                board.record_event(swarm_id, "relay:action_issued", member=target,
                                   detail=f"steer post #{delivery.get('post_seq')}")
                return {
                    "outcome": "action_issued",
                    "delegate_task_call": dispatch.steer_args(subagent_id, text),
                    "instruction": handoff_instruction(),
                }
            board.record_event(swarm_id, "relay:steer_failed", member=target, detail=error[:300])
            return {"outcome": "error", "detail": error}
        board.record_event(swarm_id, "relay:steer", member=target,
                           detail=f"post #{delivery.get('post_seq')}")
        return {"outcome": "steered"}

    # kind == "stop"
    payload = call_delegate(ctx, dispatch.stop_args(subagent_id))
    error = dispatch.result_error(payload)
    board.delete_delivery(delivery["id"])
    if member["state"] in (states.ACTIVE, states.WAITING):
        board.set_member_state(swarm_id, target, states.STOPPED, "stop requested")
    handle.pin(member.get("child_session_id") or "", "")
    if error and is_agent_loop_refusal(error):
        board.record_event(swarm_id, "seam:delegate_nested_unavailable", member=target, detail=error[:200])
        board.record_event(swarm_id, "relay:action_issued", member=target, detail="stop")
        return {
            "outcome": "action_issued",
            "delegate_task_call": dispatch.stop_args(subagent_id),
            "instruction": handoff_instruction(),
        }
    board.record_event(swarm_id, "relay:stop", member=target,
                       detail=f"status={payload.get('status')} error={error[:120] if error else ''}")
    return {"outcome": "stopped" if not error else "error", "detail": error}


def swarm_relay(ctx: ToolCall) -> dict | ToolError:
    """Coordinator-only: drain queued board deliveries.

    Each delivery becomes exactly one delegate_task control call: spawn (from
    /swarm add), continue (wake a WAITING/finished worker), steer (running
    worker), stop, land (/swarm land) or kill (tombstone after land-first).
    A delivery the target's state does not admit is a guarded no-op with a
    board event (C2); nothing is delivered silently.
    """
    handle = _runtime()
    if handle is None:
        return ToolError("hermes-swarm runtime is not initialised", {"reason": "no_runtime"})
    # Relay still drains queued stop/land deliveries after /swarm stop retired the swarm.
    swarm = find_swarm_for_coordinator(ctx, handle, include_stopped=True)
    if swarm is None:
        return ToolError(
            "No active swarm in this conversation. Start one with /swarm <task>.",
            {"reason": "no_swarm"},
        )
    handle.remember_coordinator(swarm["id"], ctx.session)
    board = handle.board
    swarm_id = swarm["id"]
    results: list[dict] = []
    for delivery in board.pending_deliveries(swarm_id):
        kind = delivery["kind"]
        entry = {"id": delivery["id"], "target": delivery["target"], "kind": kind}
        try:
            if kind == "notify":
                board.delete_delivery(delivery["id"])
                entry.update(outcome="noted", detail=delivery.get("payload") or "")
            elif kind == "spawn":
                entry.update(_relay_spawn(ctx, handle, swarm, delivery))
            elif kind in ("wake", "steer", "stop"):
                entry.update(_relay_control(ctx, handle, swarm, delivery))
            elif kind == "land":
                name = delivery["target"]
                member = board.member(swarm_id, name)
                if member is None:
                    board.delete_delivery(delivery["id"])
                    entry.update(outcome="guarded_noop", guard="guard:unknown_target", detail=name)
                else:
                    entry.update(_land_member(ctx, handle, swarm, member))
                    board.delete_delivery(delivery["id"])
            elif kind == "kill":
                name = delivery["target"]
                if name == "all":
                    killed = []
                    for member in board.members(swarm_id):
                        if member["state"] == states.KILLED:
                            killed.append({"name": member["name"], "outcome": "already_killed"})
                            continue
                        killed.append({"name": member["name"], **_kill_member(ctx, handle, swarm, member["name"])})
                    entry.update(outcome="killed_all", results=killed)
                else:
                    entry.update(_kill_member(ctx, handle, swarm, name))
                board.delete_delivery(delivery["id"])
            elif kind == "model":
                spec = json.loads(delivery["payload"] or "{}")
                entry.update(_set_model(handle, swarm_id, delivery["target"], str(spec.get("model") or "")))
                board.delete_delivery(delivery["id"])
            else:
                board.delete_delivery(delivery["id"])
                entry.update(outcome="error", detail=f"unknown delivery kind {kind!r}")
        except Exception as exc:  # one bad delivery must not stall the whole relay
            board.delete_delivery(delivery["id"])
            board.record_event(swarm_id, "relay:exception", member=delivery["target"],
                               detail=f"{kind}: {type(exc).__name__}: {exc}"[:300])
            entry.update(outcome="error", detail=f"{type(exc).__name__}: {exc}")
        results.append(entry)
    remaining = len(board.pending_deliveries(swarm_id))
    actions = [
        {"for": entry["target"], "tool": "delegate_task", "args": entry["delegate_task_call"]}
        for entry in results
        if isinstance(entry.get("delegate_task_call"), dict)
    ]
    out = {"swarm_id": swarm_id, "relayed": results, "remaining": remaining}
    if actions:
        out["actions"] = actions
        out["instruction"] = handoff_instruction()
        out["seam_issue"] = SEAM_ISSUE
    return out


# ---------------------------------------------------------------------------
# swarm start (shared by /swarm <task> and swarm_admin action=create)
# ---------------------------------------------------------------------------

def start_swarm(
    ctx: Any,
    handle: rt.Runtime,
    task: str,
    *,
    context: str = "",
    card_id: str = "",
    board_slug: str = "",
    conv_key: str | None = None,
) -> dict:
    """Create one ACTIVE swarm row bound to the caller's session/conversation.

    The single internal start path for the ``/swarm <task>`` command and
    ``swarm_admin action=create``: create the running swarm, remember the
    coordinator session, post the task (and optional context) to the board,
    record the start event, best-effort bind a kanban card, and queue the
    coordinator turn. Raises ``SwarmExists`` when this conversation already has
    a running swarm. Returns ``{swarm, key, injected, bind_warning}``.
    """
    board = handle.board
    key = conv_key if conv_key is not None else _caller_key(ctx)
    session_id = getattr(ctx, "session_id", "") or ""
    sk = ""
    if hasattr(ctx, "session_key"):
        sk = ctx.session_key or ""
    else:
        try:
            sk = ctx.session.key or ""
        except Exception:
            sk = ""
    cwd = ctx.session.cwd or ""
    swarm = board.create_swarm(**{
        "conv_key": key, "session_id": session_id, "session_key": sk,
        "task": task.strip(), "cwd": cwd, "card_id": card_id, "board_slug": board_slug,
    })
    handle.remember_coordinator(swarm["id"], ctx.session)
    board.post(swarm["id"], "user", task.strip(), mentions=[])
    context_text = (context or "").strip()
    if context_text:
        board.post(swarm["id"], "user", f"Context: {context_text}", mentions=[])
    board.record_event(swarm["id"], "swarm:started", detail=key[:24])
    bind_warning = ""
    if card_id:
        err = kanban.comment(ctx.services, card_id, kanban.bind_body(swarm), board_slug)
        if err:
            board.record_event(swarm["id"], "kanban:bind_failed", detail=err[:300])
            bind_warning = (
                f"kanban bind comment failed for card {card_id}: {err}. "
                "The swarm is bound; use swarm_admin action=sync to retry."
            )
        else:
            board.record_event(swarm["id"], "kanban:bind", detail=card_id)
    header = [
        f"[hermes-swarm] You are now the COORDINATOR of swarm {swarm['id']} in this conversation.",
        f"Task: {task.strip()}",
    ]
    if context_text:
        header.append(f"Context: {context_text}")
    turn = "\n".join(header) + "\n\n" + (
        "Split the task into non-overlapping pieces (one worker per file/package/track), pick "
        "worker names (@parser, @api-tests, or a pool @fix-1..@fix-4), and call swarm_dispatch "
        "with one task per worker. Every brief must say what it owns, what it must not touch and "
        "what done means. Add one @verifier per 2-4 workers. Then end your turn: finished "
        "children sleep at zero token cost and re-enter when they finish; worker @mentions queue "
        "deliveries that you drain with swarm_relay.\n\n"
        "Reminder: this protocol is prompt-level guidance; you coordinate and never do the "
        "technical work yourself. Quota: every active worker is a full agent session."
    )
    try:
        injected = bool(ctx.session.inject(turn))
    except Exception:
        injected = False
    return {"swarm": swarm, "key": key, "injected": injected, "bind_warning": bind_warning}


def _create_swarm(
    ctx: ToolCall, handle: rt.Runtime, task: str, context: str,
    card_id: str, board_slug: str,
) -> dict | ToolError:
    """swarm_admin action=create: headless equivalent of ``/swarm <task>``."""
    if _is_delegated_child(ctx):
        return ToolError(
            "A delegated child cannot create a swarm; only the top-level coordinator chat may.",
            {"reason": "delegated_child"},
        )
    task_text = (task or "").strip()
    if not task_text:
        return ToolError("action='create' needs a non-empty task.", {"reason": "missing_task"})
    existing = find_swarm_for_coordinator(ctx, handle)
    if existing is not None:
        return ToolError(
            f"A swarm is already active here ({existing['id']}). Use /swarm add to queue a worker, "
            "or /swarm stop before starting another.",
            {"reason": "swarm_exists", "swarm_id": existing["id"]},
        )
    try:
        started = start_swarm(
            ctx, handle, task_text, context=context or "", card_id=card_id,
            board_slug=board_slug, conv_key=_caller_key(ctx),
        )
    except SwarmExists as exc:
        return ToolError(
            f"A swarm is already active here ({exc.swarm_id}). Use /swarm add to queue a worker, "
            "or /swarm stop before starting another.",
            {"reason": "swarm_exists", "swarm_id": exc.swarm_id},
        )
    swarm = started["swarm"]
    result = {
        "outcome": "created",
        "swarm_id": swarm["id"],
        "status": swarm["status"],
        "swarm": {
            "id": swarm["id"], "status": swarm["status"], "task": swarm["task"],
            "card_id": swarm.get("card_id") or "", "board_slug": swarm.get("board_slug") or "",
        },
        "coordinator_turn_queued": bool(started["injected"]),
        "roster": [],
        "pending_deliveries": len(handle.board.pending_deliveries(swarm["id"])),
    }
    if card_id:
        result["card_id"] = card_id
        result["board"] = board_slug
    if started["bind_warning"]:
        result["warnings"] = [started["bind_warning"]]
    return result


# ---------------------------------------------------------------------------
# swarm_admin
# ---------------------------------------------------------------------------

def _set_model(handle: rt.Runtime, swarm_id: str, name: str, model: str) -> dict:
    board = handle.board
    member = board.member(swarm_id, name)
    if member is None:
        return {"outcome": "error", "detail": f"no member @{name}"}
    if not states.is_live(member["state"]):
        return _guard(handle, swarm_id, name, "model", member["state"])
    board.set_model_pin(swarm_id, name, model)
    child_session = member.get("child_session_id") or ""
    if child_session:
        handle.pin(child_session, model)
    board.record_event(swarm_id, "model_pin", member=name, detail=model or "(inherit)")
    return {"outcome": "model_updated", "model": model or "(inherit)"}


def _kill_member(ctx: ToolCall, handle: rt.Runtime, swarm: dict, name: str) -> dict:
    board = handle.board
    swarm_id = swarm["id"]
    member = board.member(swarm_id, name)
    if member is None:
        return {"outcome": "error", "detail": f"no member @{name}"}
    if member["state"] == states.KILLED:
        return _guard(handle, swarm_id, name, "kill", states.KILLED)
    landed = ""
    # Removing a worker lands its changes first; any failed land aborts the kill.
    if member["worktree_mode"] == "branch" and member.get("branch"):
        land = _land_member(ctx, handle, swarm, member)
        if land["outcome"] != "landed":
            failure = {"outcome": land["outcome"],
                       "detail": f"@{name} NOT killed: {_land_failure_reason(land)}"}
            if land["outcome"] == "landed_cleanup_failed":
                failure.update(_retryable_cleanup_fields(land))
            return failure
        landed = land["outcome"]
    was_live = states.is_live(member["state"])
    board.set_member_state(swarm_id, name, states.KILLED, "killed (permanent tombstone)")
    if member.get("subagent_id") and was_live:
        board.queue_delivery(swarm_id, name, "stop", payload="kill", post_seq=None)
    handle.pin(member.get("child_session_id") or "", "")
    board.post(swarm_id, "coordinator", f"@{name} killed (permanent tombstone)", mentions=[])
    return {"outcome": "killed", "detail": f"@{name} is a permanent tombstone", "landed": landed}


def swarm_admin(
    ctx: ToolCall,
    action: Literal["create", "status", "kill", "stop", "land", "model", "sync"],
    name: str = "",
    model: str = "",
    task: str = "",
    context: str = "",
    card: str = "",
    board: str = "",
) -> dict | ToolError:
    """Coordinator-only swarm administration.

    create: start a new ACTIVE swarm bound to this session/conversation — the
    headless equivalent of /swarm <task>. task is required; context is optional
    background posted to the board and included in the coordinator turn; card
    and board optionally bind a kanban card (same best-effort bind comment as
    /swarm --card). Returns the swarm id and status.
    status: swarm status + roster. kill <name|all>: permanent tombstone (lands
    branch changes first; a conflict aborts the kill). stop [name]: retire a
    member (land-first when branch) or the whole swarm. land <name>: merge a
    branch worktree, aborting on conflict. model <name> [model]: update a pin
    (empty model clears it). sync: post a bounded roster + recent-board summary
    to the bound kanban card via the public kanban_comment tool (errors with
    reason no_card when nothing is bound; comment failures leave the swarm
    intact and surface the kanban error).
    """
    handle = _runtime()
    if handle is None:
        return ToolError("hermes-swarm runtime is not initialised", {"reason": "no_runtime"})
    card_id = (card or "").strip()
    board_slug = (board or "").strip()
    if action == "create":
        return _create_swarm(ctx, handle, task, context, card_id, board_slug)
    # Admin can still inspect / land a stopped swarm's unlanded branch worktrees.
    swarm = find_swarm_for_coordinator(ctx, handle, include_stopped=True)
    if swarm is None:
        return ToolError(
            "No active swarm in this conversation. Start one with /swarm <task>.",
            {"reason": "no_swarm"},
        )
    handle.remember_coordinator(swarm["id"], ctx.session)
    store = handle.board
    swarm_id = swarm["id"]

    if action == "status":
        return {
            "swarm": {"id": swarm_id, "status": swarm["status"], "task": swarm["task"]},
            "roster": [
                {k: m[k] for k in ("name", "role", "state", "grp", "model_pin", "worktree_mode", "branch")}
                for m in store.members(swarm_id)
            ],
            "pending_deliveries": len(store.pending_deliveries(swarm_id)),
        }
    if action == "sync":
        bound_card = swarm.get("card_id") or ""
        if not bound_card:
            return ToolError(
                "No kanban card is bound to this swarm. Bind one with /swarm <task> --card <id>"
                " or swarm_dispatch(card=...).",
                {"reason": "no_card"},
            )
        summary = kanban.bounded_summary(store, swarm)
        err = kanban.comment(ctx.services, bound_card, summary, swarm.get("board_slug") or "")
        if err:
            store.record_event(swarm_id, "kanban:sync_failed", detail=err[:300])
            return ToolError(f"kanban_comment failed: {err}",
                             {"reason": "kanban_failed", "card_id": bound_card})
        store.record_event(swarm_id, "kanban:sync", detail=bound_card)
        return {"outcome": "synced", "swarm_id": swarm_id, "card_id": bound_card,
                "board": swarm.get("board_slug") or "", "chars": len(summary)}
    if action == "model":
        if not name:
            return ToolError("action='model' needs a member name.", {"reason": "missing_name"})
        return _set_model(handle, swarm_id, name, model)
    if action == "land":
        if not name:
            return ToolError("action='land' needs a member name.", {"reason": "missing_name"})
        member = store.member(swarm_id, name)
        if member is None:
            return ToolError(f"no member @{name}", {"reason": "unknown_member"})
        return _land_member(ctx, handle, swarm, member)
    if action == "kill":
        target = (name or "").strip()
        if not target:
            return ToolError("action='kill' needs a member name or 'all'.", {"reason": "missing_name"})
        if target == "all":
            results = []
            for member in store.members(swarm_id):
                if member["state"] == states.KILLED:
                    results.append({"name": member["name"], "outcome": "already_killed"})
                    continue
                outcome = _kill_member(ctx, handle, swarm, member["name"])
                results.append({"name": member["name"], **outcome})
            return {"swarm_id": swarm_id, "results": results}
        return _kill_member(ctx, handle, swarm, target)
    # action == "stop"
    target = (name or "").strip()
    if target:
        member = store.member(swarm_id, target)
        if member is None:
            return ToolError(f"no member @{name}", {"reason": "unknown_member"})
        if member["state"] == states.KILLED:
            return _guard(handle, swarm_id, target, "stop", states.KILLED)
        landed = ""
        if member["worktree_mode"] == "branch" and member.get("branch"):
            land = _land_member(ctx, handle, swarm, member)
            if land["outcome"] != "landed":
                failure = {"outcome": land["outcome"],
                           "detail": f"@{target} not stopped: {_land_failure_reason(land)}"}
                if land["outcome"] == "landed_cleanup_failed":
                    failure.update(_retryable_cleanup_fields(land))
                return failure
            landed = land["outcome"]
        was_live = states.is_live(member["state"])
        if member["state"] != states.STOPPED:
            store.set_member_state(swarm_id, target, states.STOPPED, "stopped")
        if member.get("subagent_id") and was_live:
            store.queue_delivery(swarm_id, target, "stop", payload="stop")
        handle.pin(member.get("child_session_id") or "", "")
        return {"outcome": "stopped", "name": target, "landed": landed}
    results = []
    for member in store.members(swarm_id):
        if member["state"] in (states.ACTIVE, states.WAITING):
            was_live = True
        else:
            was_live = False
        if member["state"] == states.KILLED:
            continue
        if member["state"] == states.STOPPED:
            continue
        store.set_member_state(swarm_id, member["name"], states.STOPPED, "swarm stopped")
        if member.get("subagent_id") and was_live:
            store.queue_delivery(swarm_id, member["name"], "stop", payload="swarm stop")
        handle.pin(member.get("child_session_id") or "", "")
        results.append(member["name"])
    store.set_swarm_status(swarm_id, "stopped")
    store.post(swarm_id, "coordinator", "swarm stopped", mentions=[])
    store.record_event(swarm_id, "swarm:stopped", detail=",".join(results))
    stop_warning = ""
    bound_card = swarm.get("card_id") or ""
    if bound_card:
        stopped_swarm = store.swarm(swarm_id) or swarm
        err = kanban.sync_card(ctx.services, store, stopped_swarm)
        if err:
            stop_warning = f"kanban stop summary failed for card {bound_card}: {err}"
            store.record_event(swarm_id, "kanban:stop_failed", detail=err[:300])
        else:
            store.record_event(swarm_id, "kanban:stop_sync", detail=bound_card)
    result = {"outcome": "stopped", "swarm_id": swarm_id, "retired": results,
              "unlanded_branches": [m["name"] for m in store.members(swarm_id)
                                    if m["state"] == states.STOPPED and m["worktree_mode"] == "branch"]}
    if stop_warning:
        result["warnings"] = [stop_warning]
    return result


# Re-exported for the commands module.
__all__ = [
    "DispatchTask", "swarm_dispatch", "swarm_post", "swarm_read", "swarm_relay",
    "swarm_admin", "start_swarm", "post_to_board", "call_delegate", "run_terminal",
    "find_swarm_for_coordinator", "find_member_for_caller", "resolve_worktree_choice",
    "_setup_worktree", "_derive_group", "_relay_spawn", "_relay_control", "_land_member",
    "_kill_member", "_set_model", "_guard",
]
