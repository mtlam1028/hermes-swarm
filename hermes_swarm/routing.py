"""Mention parsing, group resolution and the worker-to-worker hop guard."""

from __future__ import annotations

import re
from dataclasses import dataclass

MENTION_RE = re.compile(r"(?<![\w.-])@([a-zA-Z0-9_-]+)")

# False-positive shields: a mention inside a fenced block, an inline code span or
# a URL is quoted text, not an address. Without masking, a worker's report that
# quotes `@all` in a code sample wakes every member of the swarm.
CODE_FENCE_RE = re.compile(r"```.*?(?:```|\Z)", re.DOTALL)
CODE_SPAN_RE = re.compile(r"`[^`\n]*`")
URL_RE = re.compile(r"https?://[^\s<>\"']+")

COORDINATOR = "coordinator"
ALL = "all"
USER = "user"

# A member name is a short slug. Pools are named @fix-1..@fix-4 and share grp="fix".
MEMBER_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}\Z")
RESERVED_NAMES = frozenset({COORDINATOR, ALL, USER, "monitor"})


@dataclass(frozen=True)
class Route:
    """One resolved delivery target for a post."""

    target: str          # member name, or "coordinator"
    kind: str            # "wake" | "steer" | "notify"
    hop_depth: int       # worker->worker relay depth this delivery would carry


def _addressable_text(text: str) -> str:
    """Post text with quoted/code/URL spans blanked out (same length, so offsets stay)."""
    masked = CODE_FENCE_RE.sub(lambda m: " " * len(m.group(0)), text or "")
    masked = CODE_SPAN_RE.sub(lambda m: " " * len(m.group(0)), masked)
    return URL_RE.sub(lambda m: " " * len(m.group(0)), masked)


def parse_mentions(text: str) -> list[str]:
    """Raw @tokens in order of appearance, deduplicated, case preserved."""
    seen: list[str] = []
    for match in MENTION_RE.finditer(_addressable_text(text or "")):
        token = match.group(1)
        if token not in seen:
            seen.append(token)
    return seen


def resolve_groups(token: str, members: list[dict]) -> list[str]:
    """Expand a pool/group token (@fix for fix-1..fix-4) to live member names."""
    names = [m["name"] for m in members if m.get("grp") == token]
    if names:
        return names
    prefixed = [
        m["name"] for m in members
        if m["name"].startswith(token + "-") and m["name"][len(token) + 1:].isdigit()
    ]
    return prefixed


def route_post(
    *,
    author: str,
    text: str,
    members: list[dict],
    hop_cap: int,
    inbound_depth: int,
) -> tuple[list[Route], list[str]]:
    """Resolve a post's mentions into deliveries.

    ``members`` are the swarm's member rows (name/state/grp/role).
    ``inbound_depth`` is the relay depth the author itself was woken with.
    Returns (routes, unknown_tokens). Worker->worker relays deeper than
    ``hop_cap`` are escalated to the coordinator instead of delivered.
    """
    by_name = {m["name"]: m for m in members}
    routes: list[Route] = []
    unknown: list[str] = []
    author_member = by_name.get(author)
    author_is_worker = author_member is not None and author_member["role"] != "coordinator"
    if author_member is not None and author_member["state"] in ("killed", "stopped"):
        # Tombstone/retired authors are data only: a killed member must never
        # wake or steer a live worker (its conversation is over).
        return [], []

    for token in parse_mentions(text):
        if token == COORDINATOR:
            routes.append(Route(COORDINATOR, "notify", 0))
            continue
        if token == ALL:
            targets = [m["name"] for m in members if m["state"] in ("active", "waiting")]
        elif token in by_name:
            targets = [token]
        else:
            targets = resolve_groups(token, members)
            if not targets:
                unknown.append(token)
                continue
        for name in targets:
            member = by_name.get(name)
            if member is None or name == author:
                continue
            state = member["state"]
            if state in ("killed", "stopped"):
                continue  # tombstone / retired: never deliver, never revive
            if author_is_worker and member["role"] != "coordinator":
                depth = inbound_depth + 1
                if depth > hop_cap:
                    routes.append(Route(COORDINATOR, "notify", 0))
                    continue
            else:
                depth = 0
            kind = "wake" if state == "waiting" else "steer"
            routes.append(Route(name, kind, depth))

    # Deduplicate (target, kind) keeping the deepest hop depth.
    best: dict[tuple[str, str], Route] = {}
    for route in routes:
        key = (route.target, route.kind)
        if key not in best or route.hop_depth > best[key].hop_depth:
            best[key] = route
    return list(best.values()), unknown


def escalation_note(cap: int) -> str:
    return (
        f"Loop guard: worker-to-worker relay cap ({cap}) reached. "
        "Escalated to @coordinator instead of waking another worker."
    )
