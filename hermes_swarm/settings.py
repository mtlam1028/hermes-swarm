"""Declared settings and typed reads from services.settings.

The plugin.yaml ``config_schema`` block mirrors CONFIG_SCHEMA below (mapping
key -> spec, the format Hermes validates at load time and renders in the
Desktop Plugins tab).
"""

from __future__ import annotations

from typing import Any

DEFAULTS: dict[str, Any] = {
    "loop_hop_cap": 3,
    "max_live_members": 8,
    "stall_minutes": 10,
    "default_worktree": "share",
    "role_models": {},
    "board_page": 30,
    "monitor_enabled": True,
}

# Flat mapping key -> spec, matching the manifest config_schema format (#64165).
CONFIG_SCHEMA: dict[str, Any] = {
    "loop_hop_cap": {
        "type": "int", "default": 3,
        "description": "Max worker-to-worker relay hops before escalating to @coordinator.",
    },
    "max_live_members": {
        "type": "int", "default": 8,
        "description": "Cap on simultaneously live (active + waiting) members per swarm.",
    },
    "stall_minutes": {
        "type": "int", "default": 10,
        "description": "Quiet minutes before @monitor posts a deterministic stall nudge.",
    },
    "default_worktree": {
        "type": "str", "default": "share",
        "description": "Default workspace mode for new workers: share or branch.",
    },
    "role_models": {
        "type": "dict", "default": {},
        "description": "Per-role model pins, e.g. {verifier: strong-model}. Same-provider model-name rewrite only.",
    },
    "board_page": {
        "type": "int", "default": 30,
        "description": "Default number of posts shown by /swarm board.",
    },
    "monitor_enabled": {
        "type": "bool", "default": True,
        "description": "Run the deterministic @monitor stall watch (no model calls).",
    },
}


class Settings:
    """Typed view over services.settings with safe defaults."""

    def __init__(self, services: Any):
        self._services = services

    def _get(self, key: str) -> Any:
        try:
            value = self._services.settings.get(key, DEFAULTS[key])
        except Exception:
            return DEFAULTS[key]
        return DEFAULTS[key] if value is None else value

    @property
    def loop_hop_cap(self) -> int:
        return max(1, int(self._get("loop_hop_cap")))

    @property
    def max_live_members(self) -> int:
        return max(1, int(self._get("max_live_members")))

    @property
    def stall_minutes(self) -> int:
        return max(1, int(self._get("stall_minutes")))

    @property
    def default_worktree(self) -> str:
        value = str(self._get("default_worktree"))
        return value if value in ("share", "branch") else "share"

    @property
    def role_models(self) -> dict[str, str]:
        value = self._get("role_models")
        return {str(k): str(v) for k, v in value.items() if v} if isinstance(value, dict) else {}

    @property
    def board_page(self) -> int:
        return max(5, int(self._get("board_page")))

    @property
    def monitor_enabled(self) -> bool:
        return bool(self._get("monitor_enabled"))

    def model_for_role(self, role: str) -> str:
        return str(self.role_models.get(role, "") or "")
