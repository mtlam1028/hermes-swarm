"""Per-worker git worktrees and conflict-safe landing (C1).

Facts about Hermes v1.1.1 core (verified in ``agent/subagents/worktree.py``):
core HAS ``delegation.worktree_isolation`` — a global, all-or-nothing switch,
one worktree per child under ``<repo>/.worktrees/subagent-<id>`` on branch
``hermes-subagent/<id>``, local terminal backend only, dirty trees archived
under ``refs/hermes/archive/<tree>``. What core lacks is a per-worker
``share|branch`` choice, a ``land`` command and a per-task switch. This plugin
therefore:

* reads ``delegation.worktree_isolation`` (declared in ``config_keys``) and the
  ``worktree`` keys of joined spawn results; when core isolation is on it WARNs
  and downgrades ``branch`` to ``share`` so two worktree layers never nest;
* requires a persistent local checkout for ``branch``: on a non-local terminal
  backend the request fails loud instead of silently degrading;
* runs every git command through the public ``terminal`` tool
  (``services.tools.call("terminal", ...)``) inside a running tool, so the
  approval system sees it. Commands are disclosed in the README (rule 13).

Landing merges the worker branch into the base branch and ABORTS on conflict
(``git merge --abort``) instead of clobbering either side.
"""

from __future__ import annotations

import re
import shlex
from dataclasses import dataclass

WORKTREE_DIR = ".swarm-worktrees"
SWARM_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}\Z")
MEMBER_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}\Z")


@dataclass(frozen=True)
class WorktreePlan:
    mode: str            # "share" | "branch"
    path: str            # absolute worktree path ("" for share)
    branch: str          # branch name ("" for share)
    commands: list[str]  # shell commands to create it, in order


def branch_name(swarm_id: str, member: str) -> str:
    return f"swarm/{swarm_id}/{member}"


def plan_worktree(*, mode: str, cwd: str, swarm_id: str, member: str) -> WorktreePlan:
    if mode in ("share", "none", ""):
        return WorktreePlan("share", "", "", [])
    if mode != "branch":
        raise ValueError(f"unknown worktree mode: {mode!r}")
    if not SWARM_ID_RE.match(swarm_id or ""):
        raise ValueError(f"unsafe swarm id for worktree path: {swarm_id!r}")
    if not MEMBER_NAME_RE.match(member or ""):
        raise ValueError(f"unsafe member name for worktree path: {member!r}")
    branch = branch_name(swarm_id, member)
    path = f"{cwd.rstrip('/')}/{WORKTREE_DIR}/{swarm_id}-{member}"
    commands = [
        f"git -C {shlex.quote(cwd)} rev-parse --is-inside-work-tree",
        f"git -C {shlex.quote(cwd)} worktree add -b {shlex.quote(branch)} {shlex.quote(path)} HEAD",
    ]
    return WorktreePlan("branch", path, branch, commands)


def land_commands(*, cwd: str, branch: str, base_branch: str) -> list[str]:
    """Merge branch into base_branch; abort cleanly on conflict.

    The last command prints LAND_OK or LAND_CONFLICT so the caller branches on
    real output instead of exit codes alone.
    """
    q = shlex.quote
    return [
        f"git -C {q(cwd)} rev-parse --verify {q(base_branch)}",
        f"git -C {q(cwd)} checkout {q(base_branch)}",
        (
            f"if git -C {q(cwd)} merge --no-ff --no-edit {q(branch)}; "
            f"then echo LAND_OK; "
            f"else git -C {q(cwd)} merge --abort; echo LAND_CONFLICT; fi"
        ),
    ]


def remove_worktree_commands(*, cwd: str, path: str, branch: str) -> list[str]:
    q = shlex.quote
    return [
        f"git -C {q(cwd)} worktree remove --force {q(path)}",
        f"git -C {q(cwd)} branch -D {q(branch)}",
    ]


CONFLICT_RE = re.compile(r"LAND_CONFLICT")
OK_RE = re.compile(r"LAND_OK")


def land_succeeded(output: str) -> bool:
    return bool(OK_RE.search(output or "")) and not CONFLICT_RE.search(output or "")


def land_conflicted(output: str) -> bool:
    return bool(CONFLICT_RE.search(output or ""))


def base_branch_command(cwd: str) -> str:
    return f"git -C {shlex.quote(cwd)} rev-parse --abbrev-ref HEAD"
