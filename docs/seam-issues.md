# C9 — public-SDK seam gap: programmatic `delegate_task`

**Issue filed:** https://github.com/NousResearch/hermes-agent/issues/177386
("Python SDK: no public seam to spawn/control subagents — nested delegate_task
call is refused by the agent-loop intercept (tools/calls.py:71,608)")

## Evidence (real v1.1.1 runtime, fresh profile, 2026-12-27)

Calling the public nested-tool seam inside a plugin tool:

```python
ctx.services.tools.call("delegate_task", {"tasks": [{"goal": ...}, ...]})
```

returned:

```json
{"error": "delegate_task must be handled by the agent loop", "error_type": "tool_error"}
```

Source (Hermes v1.1.1, commit `4f19896848cf7d09d934ec99c12f1c2e6c7de6ec`):

- `tools/calls.py:71` — `_AGENT_LOOP_TOOLS = {"todo_list", "memory", "session_search", "delegate_task"}`
- `tools/calls.py:608-609` — `if function_name in _AGENT_LOOP_TOOLS: return tool_error(f"{function_name} must be handled by the agent loop")`
- Nested plugin calls go `hermes_cli/plugin_sdk/adapters.py` `_Tools.call` →
  `hermes_cli/plugins_context.py` `call_tool` → `tools/calls.py` `call_nested_tool`
  → `handle_function_call`, which hits that intercept. The real dispatch
  (`run_agent.py:1418 _dispatch_delegate_task`) is only reachable from the model-facing
  agent loop.

The nested grant check itself passes (`delegate_task` is in the live
selection); what fails is the dispatch.

## Per-capability stop rule (C9) — what was stopped and what continues

Stopped: the plugin cannot **programmatically** spawn, wake (`continue`),
steer or stop a child itself.

Continues (all public surfaces, no private import, no monkeypatch, no side
channel):

- the SQLite WAL board, append-only `#seq`, rosters, events;
- the `/swarm` command family (board mutate + `ctx.session.inject`);
- the subagent lifecycle hooks (`subagent.started/stopped`) that bind a child
  to its member row by the `[swarm:<id> @<name>]` goal marker;
- the `llm_request` model pin (full-request replace, no-op outside bound child
  sessions);
- the deterministic `@monitor` stall watch;
- per-worker `share|branch` worktrees and conflict-safe land (git via the
  nested `terminal` tool, which is NOT agent-loop-intercepted);
- mention/group routing, hop cap, tombstone kill, state-machine guards.

Degraded path shipped instead of a fake: **hand-off mode**. `swarm_dispatch`
builds the briefs, markers, member rows and worktrees, then returns
`{"mode": "handoff", "delegate_task_call": {...}, "instruction": ...}`. The
coordinator model calls the native `delegate_task` tool itself with those exact
arguments; the hooks then bind the child. `swarm_relay` returns the same shape
for `continue`/`steer`/`stop` actions when the nested call is refused.

In handoff mode the wake/steer delivery is consumed before the coordinator
calls `delegate_task`, so the relay `hop_depth` is persisted on the target
member row when that delivery is removed; the hop cap keeps binding the same
way it does in auto mode (see `docs/maintainer-review-round2.md`).

Verified end-to-end in the real v1.1.1 profile: `swarm_dispatch` returned
`mode=handoff`, the coordinator called `delegate_task` with the marked goals,
three children (two workers + `@verifier`) ran, inherited the plugin toolset,
posted to the board and were woken by `continue` (docs/demo-transcript.md).

When a future Hermes lets a nested `delegate_task` call dispatch, the same code
path succeeds and the plugin switches to auto mode with no change.

## B2 (0.2.0) — cross-profile worker seam: profile-pinned workers CUT

A second, distinct seam blocks **profile-pinned workers** (routing a worker to a
different Hermes profile). It is NOT the `delegate_task` intercept above; the
mechanics of passing a `profile` through `delegate_task` are fine. The blocker is
that a cross-profile worker cannot use the coordinator's board:

1. **Plugin tools are profile-confined.** `tools/registry.py:551-555` — plugin
   overlays are keyed by the resolved `HERMES_HOME` and "remain confined to the
   profile that loaded them"; `register()` forbids a plugin caller naming another
   scope (`registry.py:876-890`). `hermes_cli/plugins.py` keeps manager-local
   registries per profile.
2. **Children are built inside `delegated_profile_scope(profile_home)`**
   (`agent/subagents/spawn.py:310-365`); `_build_child_preserving_parent_tools`
   (`results.py:337`) only protects the parent's resolved-names cache — it does
   NOT inject the parent's plugin tools into the child.
3. **Per-profile board.** Each profile instance opens its own profile-local
   `services.data_dir/swarm.db`; `init_runtime` overwrites the process-global
   `_RUNTIME` per profile activation. Installing the plugin into every target
   profile does not share a board (separate DBs; the runtime flips between
   profiles). The `llm_request` model-pin middleware is likewise manager-local.

⇒ A profile-routed worker would bind (the start hook fires in the coordinator's
context) but have **no `swarm_post`/`swarm_read`/`swarm_relay`** — its brief's
board protocol references unavailable tools → silent board failure. This is
prior-ruling condition **C5** (prove workers actually receive the plugin tools in
a fresh real profile, else stop + file issue).

**Disposition (advisor §4, binding):** B2 is CUT from 0.2.0. Ship the recovery
fix + kanban bridge (A+B1); a public cross-profile seam issue is filed as
NousResearch/hermes-agent issue **#178579**
(https://github.com/NousResearch/hermes-agent/issues/178579, tracked alongside
#177386); profile pinning is re-scoped as a follow-up card
that must first design cross-profile board access and pass a C5 existence proof
(real multiplexed gateway, fresh real profile, worker posts to the coordinator's
board and the coordinator reads it). No private-import / monkeypatch workaround
is used (C9).

Secondary dependency (also disclosed): a per-task `profile` is accepted only when
the session's delegation backend **declares** it (here the user-layer
`advanced-delegation` `profile_routes` provider). On a vanilla default backend the
parameter is undeclared and the task is refused.
