"""Best-effort swarm ⇄ kanban card bridge via the public kanban_comment tool.

Every write goes through ``services.tools.call("kanban_comment", ...)`` — the
public tool surface (args: ``task_id``, ``body``, optional ``board`` slug).
``kanban_comment`` is NOT an agent-loop tool, so nested calls from plugin tools
and slash commands are not subject to the ``delegate_task`` seam (#177386).

Comments are best-effort: a failure never fails swarm start / dispatch / stop.
Callers surface the returned error text as a warning (bind / stop paths) or as
a ToolError (explicit ``swarm_admin action=sync``). The board binding itself
(``swarms.card_id`` / ``swarms.board_slug``) is durable regardless of whether
the comment landed, so a failed comment can be retried with ``action=sync``.
"""

from __future__ import annotations

import json
from typing import Any

KANBAN_TOOL = "kanban_comment"

# Bounded sync summary: a long board must never produce an oversized comment.
SYNC_MAX_POSTS = 10
SYNC_POST_CHARS = 300
SYNC_TASK_CHARS = 300
SYNC_MAX_CHARS = 4000


def comment(services: Any, card_id: str, body: str, board_slug: str = "") -> str:
    """Post one comment to *card_id*; return '' on success, error text on failure."""
    args: dict[str, Any] = {"task_id": card_id, "body": body}
    if board_slug:
        args["board"] = board_slug
    try:
        result = services.tools.call(KANBAN_TOOL, args)
    except Exception as exc:
        return f"{type(exc).__name__}: {exc}"
    return result_error(result)


def result_error(result: object) -> str:
    """'' when the kanban reply is a success; the error text otherwise.

    Core replies are JSON strings: ``{"ok": true, ...}`` on success and
    ``{"error": ...}`` on handler failure; guard refusals (delegated-child,
    worker task scope) are plain non-JSON refusal text. Anything unexpected
    is treated as a failure so the caller surfaces a warning rather than
    silently claiming the comment landed.
    """
    if isinstance(result, dict):
        err = result.get("error")
        return str(err) if err else ""
    if isinstance(result, str):
        text = result.strip()
        if not text:
            return "empty kanban_comment reply"
        try:
            parsed = json.loads(text)
        except ValueError:
            return text  # plain refusal text from a core guard
        if isinstance(parsed, dict):
            err = parsed.get("error")
            return str(err) if err else ""
        return text
    return f"unexpected kanban_comment reply: {result!r}"


def bind_body(swarm: dict) -> str:
    """Short bind-time comment posted when a swarm is attached to a card."""
    task = (swarm.get("task") or "")[:SYNC_TASK_CHARS]
    return f"hermes-swarm {swarm['id']} started for this card (task: {task})"


def bounded_summary(board: Any, swarm: dict) -> str:
    """Bounded roster + recent-board summary for a sync / stop comment."""
    swarm_id = swarm["id"]
    lines = [
        f"hermes-swarm {swarm_id} [{swarm.get('status') or 'running'}]",
        f"task: {(swarm.get('task') or '')[:SYNC_TASK_CHARS]}",
        "members:",
    ]
    for member in board.members(swarm_id):
        lines.append(f"  @{member['name']} {member['state']} ({member['role']})")
    posts = board.posts(swarm_id, limit=SYNC_MAX_POSTS)
    if posts:
        lines.append(f"last {len(posts)} board post(s):")
        for post in posts:
            text = post["text"]
            if len(text) > SYNC_POST_CHARS:
                text = text[:SYNC_POST_CHARS] + "…"
            lines.append(f"  #{post['seq']} {post['author']}: {text}")
    summary = "\n".join(lines)
    if len(summary) > SYNC_MAX_CHARS:
        summary = summary[: SYNC_MAX_CHARS - 1] + "…"
    return summary


def sync_card(services: Any, board: Any, swarm: dict) -> str:
    """Post the bounded summary to the swarm's bound card; '' ok, error otherwise."""
    return comment(
        services,
        swarm.get("card_id") or "",
        bounded_summary(board, swarm),
        swarm.get("board_slug") or "",
    )
