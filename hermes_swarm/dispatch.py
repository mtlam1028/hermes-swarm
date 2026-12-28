"""Pure helpers that compose delegate_task calls and embed/parse swarm markers.

Workers are spawned through the public ``delegate_task`` tool (via
``services.tools.call`` inside a running plugin tool). A marker in the goal
text lets the ``subagent.started`` hook bind the child session to its member
row without any private import. Verified in Hermes v1.1.1: ``_build_children``
fires ``subagent_start`` with the goal on BOTH spawn and continue (continuation
passes the retained original goal), so a wake re-binds with the same marker.
"""

from __future__ import annotations

import json
import re

MARKER_RE = re.compile(r"\[swarm:([a-f0-9]{6,32})\s+@([a-zA-Z0-9_-]+)\]")

# \Z (not $): `$` also matches just before a trailing newline, so "abc\n" would
# pass validation and then break marker parsing and branch names downstream.
NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}\Z")
RESERVED_NAMES = frozenset({"all", "coordinator", "user", "monitor"})

BOARD_PROTOCOL = (
    "You are a member of a hermes-swarm. Your ONLY communication channel is the "
    "shared public board: call the swarm_post tool to report findings, handoffs "
    "and questions (use @name, @group, @all or @coordinator mentions). Never "
    "message another worker privately. Call swarm_read to catch up on the board. "
    "Stay inside the ownership boundary in your brief; do not touch files or "
    "tracks owned by other members. When your done-when criterion is met, post "
    "a final report mentioning @coordinator and stop."
)


def marker(swarm_id: str, name: str) -> str:
    return f"[swarm:{swarm_id} @{name}]"


def parse_marker(text: str) -> tuple[str, str] | None:
    match = MARKER_RE.search(text or "")
    if not match:
        return None
    return match.group(1), match.group(2)


def valid_name(name: str) -> bool:
    return isinstance(name, str) and bool(NAME_RE.match(name)) and name not in RESERVED_NAMES


def worker_goal(
    *, swarm_id: str, name: str, role: str, brief: str, owns: str, avoid: str,
    done_when: str, worktree_path: str,
) -> str:
    lines = [marker(swarm_id, name), f"Role: {role}. Member name: @{name}.", "", brief.strip()]
    if owns:
        lines += ["", f"You own: {owns}"]
    if avoid:
        lines += [f"Do NOT touch: {avoid}"]
    if done_when:
        lines += [f"Done when: {done_when}"]
    if worktree_path:
        lines += ["", f"Work only inside this worktree: {worktree_path}"]
    lines += ["", BOARD_PROTOCOL]
    return "\n".join(lines)


def worker_context(*, task: str, board_tail: str) -> str:
    parts = [f"Swarm task: {task}"]
    if board_tail:
        parts += ["", "Recent public board posts:", board_tail]
    return "\n".join(parts)


def spawn_args(goals: list[dict]) -> dict:
    """Compose delegate_task spawn arguments. goals: [{goal, context}]."""
    return {"tasks": [{"goal": g["goal"], "context": g.get("context", "")} for g in goals]}


def continue_args(subagent_id: str, message: str) -> dict:
    return {"action": "continue", "subagent_id": subagent_id, "message": message}


def steer_args(subagent_id: str, message: str) -> dict:
    return {"action": "steer", "subagent_id": subagent_id, "message": message}


def stop_args(subagent_id: str) -> dict:
    return {"action": "stop", "subagent_id": subagent_id}


def wake_message(*, name: str, post_seq: int, author: str, text: str, board_tail: str) -> str:
    parts = [
        f"You were woken by a board mention. Post #{post_seq} from {author}:",
        text,
        "",
        "Catch up with swarm_read, act on the mention, then post your result "
        "to the board with swarm_post.",
    ]
    if board_tail:
        parts += ["", "Recent board:", board_tail]
    return "\n".join(parts)


def format_board(posts: list[dict]) -> str:
    lines = []
    for post in posts:
        lines.append(f"#{post['seq']} {post['author']}: {post['text']}")
    return "\n".join(lines)


def parse_delegate_result(result: object) -> dict:
    """Normalize a delegate_task tool result (dict, JSON string, or plain error)."""
    if isinstance(result, dict):
        return result
    if isinstance(result, str):
        try:
            parsed = json.loads(result)
        except (ValueError, TypeError):
            return {"error": result}
        return parsed if isinstance(parsed, dict) else {"value": parsed}
    return {"error": str(result)}


def result_error(payload: dict) -> str:
    err = payload.get("error")
    return str(err) if err else ""


def response_mode(payload: dict) -> str:
    """'background' (interactive async dispatch), 'inline' (joined in-call) or 'error'."""
    if result_error(payload):
        return "error"
    if payload.get("status") == "dispatched":
        return "background"
    if "results" in payload:
        return "inline"
    return "unknown"


def guard_kind(action: str, state: str) -> str:
    """Board event kind for a state-machine guarded no-op (C2)."""
    return f"guard:{action}_on_{state}"
