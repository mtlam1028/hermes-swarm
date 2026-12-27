# hermes-swarm — Research Brief (orchestrator input, T3)

Status: **research brief, not the binding plan.** Verified Phase-1 findings and
a recommended architecture for the domain owner. Under DLE-IA the `dev` card
authors its own implementation plan (recorded as `PLAN:` on the card) and may
deviate from §4 where evidence says so. Scale: **T3** — single domain
(code/engineering, owner `dev`), catalog publication is an irreversible external
step. Chain: advisor go/no-go on this brief → dev plan+execute → independent qa
judge → publication. User standing approval 2026-12-27: proceed through
publication on protocol gates without further opinion asks.

> **C10 errata (dev, post-ruling; advisor ruling 2026-12-27):**
> 1. The §4 ✅ marks mean **"drafted in the archived prototype (untested prior
>    art)"** — NOT done and NOT verified. The archived prototype was not reused
>    as-is; the shipped implementation was written and verified separately.
> 2. §3 "No per-task worktree seam in core (global flag) → plugin-managed git
>    worktrees" is incomplete: Hermes v1.1.1 **does** have
>    `delegation.worktree_isolation` (per-child worktree under
>    `<repo>/.worktrees/subagent-<id>`, branch `hermes-subagent/<id>`, local
>    terminal backend only, global all-or-nothing). What core lacks is a
>    per-worker `share|branch` choice, a `land` command and a per-task switch.
> 3. The brief's §3 claim that a plugin can spawn/continue/steer/stop children
>    through `services.tools.call("delegate_task", …)` is **false on v1.1.1**:
>    `delegate_task` is in `tools/calls.py::_AGENT_LOOP_TOOLS` and the nested
>    call returns `delegate_task must be handled by the agent loop`
>    (filed as NousResearch/hermes-agent#177386). The shipped plugin uses a
>    documented hand-off for that capability; see docs/seam-issues.md.
> 4. Live catalog re-check (2026-12-27): latest release is v1.1.1 so
>    `requires_hermes: ">=1.1.1"` satisfies rule 14; rule 21 requires the entry
>    file `plugin-catalog/hermes-swarm.yaml` (no existing entry with that name).

Note: a direct-execution prototype of §4 (10 modules) was archived to
/opt/data/backups/hermes-swarm-direct-exec-20261227/ when the task was re-routed
through the fleet protocol. It is prior art only — untested, unvalidated; dev
owns the implementation and re-verifies every seam it relies on.

## 1. Product

Port Google Antigravity `/swarm` into a Hermes Python-SDK community plugin,
then publish to the Hermes Plugin Catalog (github.com/NousResearch/hermes-agent,
plugin-catalog/). MIT. Working name `hermes-swarm` (collision check pending in
Phase 5; catalog has `swarm-board` by bwotec — rule-16 differentiation below).

UX: `/swarm <task>` makes the session the coordinator; `/swarm status|board [N]|
add|say|kill|land|stop`. Coordinator splits non-overlapping work, never does
technical work itself. Workers: clean context, public briefs (owns / must-not-
touch / done-when), named `@parser` or pools `@fix-1..@fix-4`. Append-only board
with monotonic `#seq`; `@name/@group/@all/@coordinator` mentions; no private
worker channels. Waiting workers sleep at zero token cost, wake on mention.
Independent `@verifier` per 2–4 workers. Deterministic `@monitor` stall watch.
Hop-capped worker relays escalate to coordinator. Kill = permanent tombstone.
Per-worker worktree `share|branch`; `/swarm land` merges, aborts on conflict.

## 2. Verified environment (evidence, Phase 1)

- Installed Hermes: **v1.0.0 (2026.9.24)** commit 2e0157dd, Docker, Python
  3.14.9 — **no hermes_sdk, no `plugins manifest`, no `--require-sdk`**.
  An SDK plugin cannot load on the installed build. Disclosed, not hidden.
- Test runtime: v1.1.1 source clone + venv at
  `/opt/data/cache/scratch/swarm-research/hermes-1.1.1/.venv/bin/hermes`
  (built with uv; `hermes_sdk.API_VERSION = 0.1.0-beta`; validate supports
  `--require-sdk --install-deps --catalog-entry`). Scratch prunes after 24h —
  Phase 3 must re-create or relocate the runtime if pruned (uv at
  /opt/data/home/.local/bin/uv; `uv sync --frozen --python /opt/hermes/.venv/bin/python`).
- Manifest contract (plugin_sdk/manifest.py): repo root = plugin dir; exactly
  one regular plugin.yaml + regular `__init__.py` exporting module-level
  `plugin`; `provides_*` must equal `plugin.declarations()` — generate with
  `hermes plugins manifest`, never hand-write.
- `Plugin()` ctor takes NO arguments.

## 3. Public-SDK seams (all traced to v1.1.1 source; no private imports)

| Need | Seam | Evidence |
|---|---|---|
| Spawn/steer/stop/continue workers | `services.tools.call("delegate_task", …)` **inside a running plugin tool** (nested-tool grant) | plugin_sdk/adapters.py:74 → plugins_context.py:859 → tools/calls.py:379 `_grant` guard |
| Slash commands cannot spawn | commands mutate board + `ctx.session.inject` a coordinator turn; coordinator's model calls plugin tools | services.py:1274 inject; plugins_injection.py host routing |
| Worker lifecycle binding | `hooks.subagent.started/stopped` + goal-text marker `[swarm:<id> @<name>]` parsed from child goal | dispatch.py MARKER_RE; hook emission sites verified |
| Per-worker model pin | `middleware("llm_request")` → `ReplaceRequest(request={**event.request, "model": pin})` keyed on child session_id; host REPLACES visible payload (hermes_cli/middleware.py:74 `_safe_copy(next_payload)`) — must return full request | turn_api_request.py:177 passes session_id for subagent requests too |
| Wake waiting workers | `delegate_task action=continue subagent_id=…` (same child conversation) | delegate_task_tool.py actions |
| Board persistence | own SQLite WAL under `services.data_dir` (services.state is JSON KV, unsuitable) | services.py StateService |
| Monitor | `SetupContext.spawn(asyncio loop)`; deterministic predicate, no model calls; cancelled on unload | services.py:1520 |
| Chat output / nudges | `ctx.session.post` (immediate), `ctx.session.inject` (next user turn; gateway chats need `allow_gateway_injection: true` in plugin entry — document) | services.py:1262/1274 |
| Worktrees + land | git via `services.tools.call("terminal", …)` inside tools (approval-visible); `git worktree add -b swarm/<id>/<name>`; land = merge --no-ff, `merge --abort` on conflict | worktree.py |
| Offline tests | `hermes_sdk.testing` TestHost/FakeServices/FakeLlm — run_command/fire_hook/call_tool | sdk/testing.md |

Known limitations to disclose in README + PR (rule 13):
- No per-task model/provider field in vanilla delegate_task → pin is
  same-provider model-name rewrite only; cross-provider needs delegation.backend.
- Core worktree isolation is a global, all-or-nothing config
  (`delegation.worktree_isolation`, branch `hermes-subagent/<id>`, local backend
  only); what core lacks is per-worker `share|branch` + `land` → plugin-managed
  git worktrees, cooperative isolation; shell commands disclosed.
- Gateway injection requires allow_gateway_injection opt-in.
- Installed 1.0.0 cannot load SDK plugins; requires_hermes ">=1.1.1".
- Quota: each active worker is a full agent session.

## 4. Architecture (repo /opt/data/hermes-swarm, branch main)

Legend for the ✅/⬜ marks below: ✅ = **drafted in the archived prototype
(untested prior art)**, not done or verified; ⬜ = not drafted there.

```
plugin.yaml            generated provides_*; requires_hermes >=1.1.1; config_schema
__init__.py            plugin = Plugin(); includes hermes_swarm bindings
hermes_swarm/
  states.py    ✅ ACTIVE/WAITING/STOPPED/KILLED machine; KILLED tombstone
  routing.py   ✅ mention parse, group expansion, Route(wake/steer/notify), hop guard
  board.py     ✅ SQLite WAL, migrations v1, swarms/members/posts/deliveries/events
  settings.py  ✅ defaults + JSON config_schema (hop cap 3, live cap 8, stall 10m…)
  dispatch.py  ✅ markers, name rules, BOARD_PROTOCOL worker prompt
  worktree.py  ✅ plan/land/remove command builders, conflict-safe land
  runtime.py   ✅ shared Runtime handle (board+pins), init in @plugin.setup
  modelpin.py  ✅ llm_request handler (full-request ReplaceRequest)
  monitor.py   ✅ deterministic stall loop + pure predicate
  prompt.py    ✅ coordinator system-prompt section
  tools.py     ⬜ swarm_dispatch / swarm_post / swarm_read / swarm_relay / swarm_admin
  commands.py  ⬜ /swarm subcommands (board mutate + inject; never spawn directly)
  hooks.py     ⬜ subagent.started/stopped → bind child ids, states, final reports
desktop/plugin.js ⬜ optional pane (Board/Members/Graph) via plugin RPC or HTTP
tests/         ⬜ TestHost unit suite + e2e script vs real v1.1.1 profile
docs/          ⬜ demo transcript, screenshots
README.md LICENSE .github/workflows ⬜
```

Tool design (sync fns, ToolCall first, annotated params, pydantic models):
- `swarm_dispatch(tasks: list[DispatchTask])` coordinator-only: validate names,
  live-cap, create members + public briefs, worktree setup via terminal, ONE
  delegate_task spawn call with marker-embedded goals; hook binds child ids.
- `swarm_post(text)` any swarm session: author = worker (by child session) or
  coordinator; append #seq; route mentions → queued deliveries (wake/steer) +
  coordinator notify; hop cap → escalate; inject coordinator when deliveries pending.
- `swarm_read(since, limit)` board tail + roster + pending deliveries.
- `swarm_relay()` coordinator-only: drain deliveries via delegate_task
  continue/steer/stop; update states + hop_depth; report per-target results.
- `swarm_admin(action, name, model)` kill (tombstone+stop), stop (land-first if
  branch), land (merge/abort), model (pin update; active workers switch on next
  request, waiting on wake), status.
Commands mirror admin/post/read for humans; `/swarm <task>` creates swarm row,
posts task, injects coordinator turn with the protocol reminder.

## 5. Phases & acceptance criteria

**Phase 2 — headless core completion (dev).** Finish tools/commands/hooks, root
`__init__.py`, plugin.yaml (generated). AC: `hermes plugins validate .
--require-sdk --install-deps` (v1.1.1 runtime) passes, output pasted on card;
manifest consistent with declarations; no private imports (grep proof).

**Phase 3 — tests (dev).** Unit suite via hermes_sdk.testing covering: state
machine + tombstone; mention/group routing + hop cap; board seq monotonic +
migrations; dispatch marker binding via fire_hook; relay drain; monitor
predicate; modelpin full-request rewrite; worktree land conflict abort.
E2E: real v1.1.1 profile, `/swarm` demo task with ≥2 workers + verifier,
transcript committed docs/demo-transcript.md. AC: all tests pass with pasted
output; e2e transcript real (no fabricated model output).

**Phase 4 — desktop pane (dev, optional-but-planned).** desktop/plugin.js pane:
board tail, roster states, mention graph; reads via plugin RPC/HTTP surface
verified against desktop-sdk docs first; if the pane→Python bridge is not
public, drop the pane and record the seam gap (do NOT fake it). AC: pane loads
in v1.1.1 desktop or documented drop decision.

**Phase 5 — packaging + publication (dev prepares, orchestrator submits).**
README (install/uninstall/settings/quota/disclosures + Antigravity-differences
table), MIT LICENSE, CI workflow, catalog entry yaml per catalog-submission
rules; collision check (`hermes plugins search`, plugin-catalog/ grep); rule-16
differentiation vs swarm-board stated (pools, monitor, verifier role, in-session
runtime, land, per-worker worktrees, native /swarm). Repo pushed to
github.com/mtlam1028/hermes-swarm (private until PR; gh authed). Catalog PR to
NousResearch/hermes-agent with surfaces-used + rule-13 disclosures + CI output
against pinned commit. AC: PR URL verified live; CI green awaited; no fabricated
"done". If a required seam proves missing at any phase: STOP that capability,
file a GitHub issue naming the seam, continue the rest.

**Judge (qa, independent).** Re-runs validate + tests from pinned bytes, checks
each AC, VERDICT per judge-card-template R1–R5.

## 6. Risks

- Scratch venv prune (24h) → Phase 3 rebuild step included.
- delegate_task result shape variance → defensive parsing + raw event log.
- Hook payload field names unverified at runtime → Phase 3 fire_hook tests pin them.
- Desktop RPC seam unconfirmed → Phase 4 verify-first, drop-if-missing.
- Catalog CI may require entry schema fields not in local docs → fetch live
  plugin-catalog/README.md at Phase 5.
