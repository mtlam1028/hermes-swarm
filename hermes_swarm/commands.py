"""The /swarm slash command family.

Slash commands run outside any tool call, so they have no nested-tool grant
and can never spawn a child or run git directly. Everything they do is:
mutate the SQLite board, queue deliveries, inject a coordinator turn with
``ctx.session.inject`` telling the coordinator which tool to call
(``swarm_dispatch`` / ``swarm_relay`` / ``swarm_admin``), and post best-effort
kanban card comments (bind / stop) through the public ``kanban_comment`` tool
when a card is bound — a failed comment only adds a warning to the reply.
"""

from __future__ import annotations

import json
import shlex

from hermes_sdk import CommandContext

from . import dispatch, identity, kanban, modelpin, prompt, routing, runtime as rt, states
from . import tools as T
from .board import SwarmExists

USAGE = (
    "Usage: /swarm <task> [--card <id> [--board <slug>]] | /swarm status | /swarm board [N] | "
    "/swarm add <name> [--model M] [--worktree share|branch] [--role worker|verifier] <brief> | "
    "/swarm say <@target> <text> | /swarm kill <name|all> | /swarm land <name> | /swarm stop"
)

_SUBCOMMANDS = {"status", "board", "add", "say", "kill", "land", "stop"}


def _split(raw: str) -> list[str]:
    try:
        return shlex.split(raw or "")
    except ValueError:
        return (raw or "").split()


def _state_line(handle: rt.Runtime, swarm: dict) -> str:
    board = handle.board
    members = board.members(swarm["id"])
    pending = len(board.pending_deliveries(swarm["id"]))
    lines = [
        f"swarm {swarm['id']} [{swarm['status']}] task: {swarm['task'][:120]}",
        f"members: {len(members)}  pending deliveries: {pending}",
    ]
    for m in members:
        extra = []
        if m["model_pin"]:
            extra.append(f"model={m['model_pin']}")
        if m["worktree_mode"] == "branch":
            extra.append(f"branch={m['branch'] or '?'}")
        if m["grp"]:
            extra.append(f"group={m['grp']}")
        suffix = (" (" + ", ".join(extra) + ")") if extra else ""
        lines.append(f"  @{m['name']:<16} {m['state']:<7} {m['role']}{suffix}")
    return "\n".join(lines)


def _inject(ctx: CommandContext, text: str) -> bool:
    try:
        return bool(ctx.session.inject(text))
    except Exception:
        return False


def _get_swarm(ctx: CommandContext, handle: rt.Runtime, *, include_stopped: bool = False) -> dict | None:
    key = identity.conv_key(ctx.services, ctx.session_id, None, ctx.session_key)
    swarm = handle.board.swarm_by_conv(key, include_stopped=include_stopped)
    if swarm is None:
        swarm = handle.board.swarm_by_coordinator_session(
            ctx.session_id, include_stopped=include_stopped
        )
    return swarm


def _parse_start_flags(parts: list[str]) -> tuple[list[str], str, str, str]:
    """Split ``--card <id>`` / ``--board <slug>`` out of a start command.

    Returns (task_parts, card_id, board_slug, error). Flags may appear anywhere
    among the task words; everything else is joined back into the task text.
    """
    task_parts: list[str] = []
    card_id = ""
    board_slug = ""
    i = 0
    while i < len(parts):
        token = parts[i]
        if token in ("--card", "--board"):
            if i + 1 >= len(parts):
                return [], "", "", f"Missing value for {token}. Usage: /swarm <task> [--card <id> [--board <slug>]]"
            value = parts[i + 1]
            if token == "--card":
                card_id = value
            else:
                board_slug = value
            i += 2
            continue
        task_parts.append(token)
        i += 1
    return task_parts, card_id.strip(), board_slug.strip(), ""


def _start(ctx: CommandContext, handle: rt.Runtime, task: str,
           card_id: str = "", board_slug: str = "") -> str:
    key = identity.conv_key(ctx.services, ctx.session_id, None, ctx.session_key)
    swarm = _get_swarm(ctx, handle)
    if swarm is not None:
        return (
            f"A swarm is already active here ({swarm['id']}). Use /swarm add to queue a worker, "
            "or /swarm stop before starting another."
        )
    if not (task or "").strip():
        # `/swarm ""` must not create a swarm with an empty task (it would then block
        # the real `/swarm <task>` behind "already active").
        return USAGE
    cwd = ctx.session.cwd or ""
    try:
        swarm = handle.board.create_swarm(
            conv_key=key, session_id=ctx.session_id, session_key=ctx.session_key,
            task=task.strip(), cwd=cwd, card_id=card_id, board_slug=board_slug,
        )
    except SwarmExists as exc:
        return (
            f"A swarm is already active here ({exc.swarm_id}). Use /swarm add to queue a worker, "
            "or /swarm stop before starting another."
        )
    handle.remember_coordinator(swarm["id"], ctx.session)
    handle.board.post(swarm["id"], "user", task.strip(), mentions=[])
    handle.board.record_event(swarm["id"], "swarm:started", detail=key[:24])
    bind_note = ""
    if card_id:
        err = kanban.comment(ctx.services, card_id, kanban.bind_body(swarm), board_slug)
        if err:
            handle.board.record_event(swarm["id"], "kanban:bind_failed", detail=err[:300])
            bind_note = (
                f" WARNING: kanban bind comment failed for card {card_id}: {err}."
                " The swarm is bound; use swarm_admin action=sync to retry."
            )
        else:
            handle.board.record_event(swarm["id"], "kanban:bind", detail=card_id)
    turn = (
        f"[hermes-swarm] You are now the COORDINATOR of swarm {swarm['id']} in this conversation.\n"
        f"Task: {task.strip()}\n\n"
        "Split the task into non-overlapping pieces (one worker per file/package/track), pick "
        "worker names (@parser, @api-tests, or a pool @fix-1..@fix-4), and call swarm_dispatch "
        "with one task per worker. Every brief must say what it owns, what it must not touch and "
        "what done means. Add one @verifier per 2-4 workers. Then end your turn: finished "
        "children sleep at zero token cost and re-enter when they finish; worker @mentions queue "
        "deliveries that you drain with swarm_relay.\n\n"
        "Reminder: this protocol is prompt-level guidance; you coordinate and never do the "
        "technical work yourself. Quota: every active worker is a full agent session."
    )
    injected = _inject(ctx, turn)
    card_note = f" Bound to kanban card {card_id}." if card_id else ""
    return (
        f"Swarm {swarm['id']} started.{card_note} Coordinator turn {'queued' if injected else 'NOT queued'}.{bind_note}\n"
        + _state_line(handle, swarm)
    )


def _cmd_add(ctx: CommandContext, handle: rt.Runtime, swarm: dict, parts: list[str]) -> str:
    if not parts:
        return USAGE
    name = parts[0]
    model = ""
    worktree = ""
    role = "worker"
    brief_parts: list[str] = []
    i = 1
    while i < len(parts):
        token = parts[i]
        if token in ("--model", "--worktree", "--role"):
            if i + 1 >= len(parts):
                return f"Missing value for {token}. Usage: /swarm add <name> [--model M] [--worktree share|branch] <brief>"
            value = parts[i + 1]
            if token == "--model":
                model = value
            elif token == "--worktree":
                worktree = value
            else:
                role = value
            i += 2
            continue
        brief_parts.append(token)
        i += 1
    brief = " ".join(brief_parts).strip()
    if not dispatch.valid_name(name):
        return f"Invalid worker name {name!r}: use a lowercase slug ([a-z0-9_-], max 32), not all/coordinator/user/monitor."
    if not brief:
        return "Usage: /swarm add <name> [--model M] [--worktree share|branch] <brief>"
    if role not in ("worker", "verifier"):
        role = "worker"
    if worktree not in ("", "share", "branch", "none"):
        return "worktree must be share or branch"
    swarm_id = swarm["id"]
    prior = handle.board.member(swarm_id, name)
    if prior is not None:
        if prior["state"] == states.KILLED:
            return f"@{name} is a permanent tombstone and can never be revived; pick a new name."
        return f"@{name} already exists in swarm {swarm_id} ({prior['state']})."
    for delivery in handle.board.pending_deliveries(swarm_id):
        if delivery["kind"] == "spawn":
            try:
                pending_spec = json.loads(delivery["payload"] or "{}")
            except ValueError:
                continue
            if pending_spec.get("name") == name:
                return f"@{name} is already queued for spawn; coordinator must call swarm_relay."
    # C1 loud checks now, before the coordinator spends a turn on it.
    if worktree == "branch":
        if not rt.backend_is_local(ctx.services):
            return (
                f"worktree=branch needs a persistent local checkout; terminal backend is "
                f"{rt.terminal_backend(ctx.services) or 'unknown'!r}. Use --worktree share."
            )
        if handle.core_isolation():
            worktree = "share"
            handle.board.record_event(swarm_id, "warn:worktree", member=name,
                                      detail="core delegation.worktree_isolation ON: branch downgraded to share")
    spec = {
        "name": name, "role": role, "group": T._derive_group(name, ""), "brief": brief,
        "owns": "", "avoid": "", "done_when": "", "model": model,
        "worktree": worktree or handle.settings.default_worktree,
    }
    delivery_id = handle.board.queue_delivery(
        swarm_id, routing.COORDINATOR, "spawn", payload=json.dumps(spec),
    )
    handle.remember_coordinator(swarm_id, ctx.session)
    injected = _inject(
        ctx,
        f"[hermes-swarm] /swarm add @{name} queued spawn delivery #{delivery_id}. "
        "Call swarm_relay now to spawn it.",
    )
    return (
        f"Queued @{name} for spawn (delivery #{delivery_id}, worktree={spec['worktree']}, "
        f"role={role}{', model=' + model if model else ''}). "
        f"Coordinator turn {'queued' if injected else 'NOT queued'} — it must call swarm_relay."
    )


def _cmd_say(ctx: CommandContext, handle: rt.Runtime, swarm: dict, parts: list[str]) -> str:
    if len(parts) < 2:
        return "Usage: /swarm say <@target> <text>"
    text = " ".join(parts)
    if not routing.parse_mentions(text):
        target = parts[0] if parts[0].startswith("@") else "@" + parts[0]
        text = f"{target} {' '.join(parts[1:])}"
    result = T.post_to_board(handle, swarm, routing.COORDINATOR, text)
    handle.remember_coordinator(swarm["id"], ctx.session)
    queued = result["routes"]
    msg = f"Posted #{result['seq']}."
    if queued:
        msg += " Queued: " + ", ".join(f"{q['kind']}->@{q['target']}" for q in queued) + "."
        _inject(
            ctx,
            f"[hermes-swarm] /swarm say queued deliveries from post #{result['seq']}. "
            "Call swarm_relay to deliver them.",
        )
    if result["unknown_mentions"]:
        msg += " Unknown mentions: " + ", ".join("@" + u for u in result["unknown_mentions"])
    return msg


def _cmd_kill(ctx: CommandContext, handle: rt.Runtime, swarm: dict, parts: list[str]) -> str:
    if not parts:
        return "Usage: /swarm kill <name|all>"
    target = parts[0]
    swarm_id = swarm["id"]
    if target != "all" and handle.board.member(swarm_id, target) is None:
        return f"No member @{target} in swarm {swarm_id}."
    if target == "all":
        targets = [m["name"] for m in handle.board.members(swarm_id)
                   if m["state"] != states.KILLED]
        if not targets:
            return f"No live members to kill in swarm {swarm_id}."
        ids = [handle.board.queue_delivery(swarm_id, name, "kill", payload="kill")
               for name in targets]
        handle.remember_coordinator(swarm_id, ctx.session)
        injected = _inject(
            ctx,
            f"[hermes-swarm] /swarm kill all queued {len(ids)} deliveries. "
            "Call swarm_relay now: branches land first, conflicts abort, then tombstones.",
        )
        return (
            f"Queued kill of {len(targets)} member(s) (deliveries {', '.join('#' + str(i) for i in ids)}). "
            f"Tombstones are permanent. Coordinator turn {'queued' if injected else 'NOT queued'}."
        )
    delivery_id = handle.board.queue_delivery(swarm_id, target, "kill", payload="kill")
    handle.remember_coordinator(swarm_id, ctx.session)
    injected = _inject(
        ctx,
        f"[hermes-swarm] /swarm kill {target} queued as delivery #{delivery_id}. "
        "Call swarm_relay now: it lands branch changes first, aborts on conflict, then tombstones.",
    )
    return (
        f"Queued kill of @{target} (delivery #{delivery_id}). Tombstone is permanent; "
        f"branch changes are landed first. Coordinator turn {'queued' if injected else 'NOT queued'}."
    )


def _cmd_land(ctx: CommandContext, handle: rt.Runtime, swarm: dict, parts: list[str]) -> str:
    if not parts:
        return "Usage: /swarm land <name>"
    name = parts[0]
    member = handle.board.member(swarm["id"], name)
    if member is None:
        return f"No member @{name} in swarm {swarm['id']}."
    if member["worktree_mode"] != "branch":
        return f"@{name} is in share mode; there is no branch to land."
    delivery_id = handle.board.queue_delivery(swarm["id"], name, "land", payload="land")
    handle.remember_coordinator(swarm["id"], ctx.session)
    injected = _inject(
        ctx,
        f"[hermes-swarm] /swarm land @{name} queued as delivery #{delivery_id}. "
        "Call swarm_relay now to merge (it aborts on conflict).",
    )
    return (
        f"Queued land of @{name} (delivery #{delivery_id}). "
        f"Coordinator turn {'queued' if injected else 'NOT queued'}."
    )


def _cmd_stop(ctx: CommandContext, handle: rt.Runtime, swarm: dict) -> str:
    board = handle.board
    swarm_id = swarm["id"]
    retired = []
    for member in board.members(swarm_id):
        if member["state"] in (states.ACTIVE, states.WAITING):
            board.set_member_state(swarm_id, member["name"], states.STOPPED, "swarm stopped")
            if member.get("subagent_id"):
                board.queue_delivery(swarm_id, member["name"], "stop", payload="swarm stop")
            handle.pin(member.get("child_session_id") or "", "")
            retired.append(member["name"])
        elif member["state"] == states.STOPPED:
            pass
    board.set_swarm_status(swarm_id, "stopped")
    board.post(swarm_id, "coordinator", "swarm stopped", mentions=[])
    board.record_event(swarm_id, "swarm:stopped", detail=",".join(retired))
    unlanded = [
        m["name"] for m in board.members(swarm_id)
        if m["state"] == states.STOPPED and m["worktree_mode"] == "branch"
    ]
    pending = len(board.pending_deliveries(swarm_id))
    note = ""
    if pending:
        note += f" {pending} stop deliveries are queued; the coordinator's next swarm_relay drains them."
    if unlanded:
        note += " Unlanded branch worktrees remain for: " + ", ".join("@" + n for n in unlanded) + "."
    card_id = swarm.get("card_id") or ""
    if card_id:
        stopped_swarm = board.swarm(swarm_id) or swarm
        err = kanban.sync_card(ctx.services, board, stopped_swarm)
        if err:
            board.record_event(swarm_id, "kanban:stop_failed", detail=err[:300])
            note += f" WARNING: kanban stop summary failed for card {card_id}: {err}."
        else:
            board.record_event(swarm_id, "kanban:stop_sync", detail=card_id)
    return f"Swarm {swarm_id} stopped; retired {len(retired)} member(s).{note}"


def handle_swarm(ctx: CommandContext, raw_args: str) -> str:
    """The /swarm command family. See USAGE for the subcommands."""
    handle = rt.try_runtime()
    if handle is None:
        return "hermes-swarm runtime is not initialised (plugin setup did not run)."
    parts = _split(raw_args)
    try:
        if not parts:
            swarm = _get_swarm(ctx, handle)
            return _state_line(handle, swarm) if swarm else USAGE
        head = parts[0]
        if head not in _SUBCOMMANDS:
            task_parts, card_id, board_slug, flag_error = _parse_start_flags(parts)
            if flag_error:
                return flag_error
            return _start(ctx, handle, " ".join(task_parts),
                          card_id=card_id, board_slug=board_slug)
        swarm = _get_swarm(ctx, handle, include_stopped=head in ("status", "board", "land"))
        if head == "status":
            if swarm is None:
                return "No active swarm in this conversation. Start one with /swarm <task>."
            handle.remember_coordinator(swarm["id"], ctx.session)
            return _state_line(handle, swarm)
        if swarm is None:
            return "No active swarm in this conversation. Start one with /swarm <task>."
        handle.remember_coordinator(swarm["id"], ctx.session)
        if head == "board":
            limit = 0
            if len(parts) > 1:
                try:
                    limit = max(1, min(200, int(parts[1])))
                except ValueError:
                    return "Usage: /swarm board [N]"
            if not limit:
                limit = handle.settings.board_page
            posts = handle.board.posts(swarm["id"], limit=limit)
            if not posts:
                return "(board is empty)"
            return "\n".join(f"#{p['seq']} {p['author']}: {p['text'][:500]}" for p in posts)
        if head == "add":
            return _cmd_add(ctx, handle, swarm, parts[1:])
        if head == "say":
            return _cmd_say(ctx, handle, swarm, parts[1:])
        if head == "kill":
            return _cmd_kill(ctx, handle, swarm, parts[1:])
        if head == "land":
            return _cmd_land(ctx, handle, swarm, parts[1:])
        if head == "stop":
            return _cmd_stop(ctx, handle, swarm)
        return USAGE
    except Exception as exc:  # a command must never crash the chat surface
        return f"hermes-swarm error: {type(exc).__name__}: {exc}"
