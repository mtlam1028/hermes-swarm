"""Conversation identity for swarm membership (C4).

Swarm membership is keyed by ``conv_key``, NOT the raw session_id, because
compaction can move a chat to a new session id (the SDK documents that
``ToolCall.conversation_id`` stays the same when compression moves a chat).

Resolution order for a caller:
  1. ``ToolCall.conversation_id``  (present on every model tool call)
  2. gateway ``session_key``       (present on slash commands in gateway chats)
  3. ``services.sessions.lineage(session_id)[0]`` — the oldest id of the
     compression chain, a public SessionReader method (never a private import)
  4. the raw ``session_id``

``session_id`` itself stays the wire key (inject/post/delegate).
"""

from __future__ import annotations

from typing import Any


def conv_key(
    services: Any,
    session_id: str = "",
    conversation_id: str | None = None,
    session_key: str = "",
) -> str:
    """Stable conversation identity for one caller."""
    if conversation_id:
        return str(conversation_id)
    if session_key:
        return str(session_key)
    sid = str(session_id or "")
    if not sid:
        return ""
    try:
        lineage = services.sessions.lineage(sid)
        if lineage:
            return str(lineage[0])
    except Exception:
        # FakeServices without a SessionReader, or a store error: fall back.
        pass
    return sid
