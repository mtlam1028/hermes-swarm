# hermes-swarm

Antigravity-style `/swarm` for Hermes Agent, built only on the public Python
plugin SDK (`hermes_sdk.Plugin`): a coordinator splits a task across named
workers with clean context, a public append-only board carries every handoff,
mentions route to wake/steer deliveries, a `@verifier` checks 2–4 workers, a
deterministic `@monitor` posts a stall nudge, and `kill` is a permanent
tombstone. MIT licensed. **0.2.0** adds an optional kanban card bridge
(`/swarm --card`, `swarm_admin sync`) and fixes a recovery↔handoff race that
could orphan workers on a same-process hot-reload. **0.3.0** upgrades the
optional Desktop pane to Antigravity-style **Board / Members / Graph** tabs
(search / member-filter / follow / unread-divider, coordinator-first member
grouping, and a weighted mention graph with step/play/Live replay) while keeping
the animated swarm stage and all core swarm behaviour unchanged. **0.4.0** turns
that pane into a live agent-interaction story: event-sourced cues
(wake/steer/stop/dispatch/land) from a new read-only `events` feed, visible
flows for every post — including coordinator→unborn dispatch staging —
TTL-decaying live highlights, a decluttered curved-edge graph, member briefs,
real Follow auto-scroll, a replay transport (scrubber / speed / pacing) and
incremental polling, backed by additive read-only `/board` fields. Core swarm
behaviour is unchanged.

> **Scope note (honest):** this is a small, transparent coordinator plugin, not
> a replacement for the richer `swarm-board` plugin (bwotec/hermes-swarm) in the
> Hermes catalog. Shared prior art and the real feature differences are listed
> in [docs/prior-art-swarm-board.md](docs/prior-art-swarm-board.md) and below.

## Requirements

- Hermes Agent **>= 1.1.1** with the Python plugin SDK (`hermes_sdk`, API
  `0.1.0-beta`). Installed Hermes v1.0.0 has no `hermes_sdk` and cannot load
  this plugin (`requires_hermes: ">=1.1.1"` in `plugin.yaml`).
- Linux or macOS (worktree mode uses `git` via the terminal tool).
- A working chat model and `delegate_task` (delegation) enabled.

## Install

From GitHub, pinned to a commit (the catalog entry pins the same SHA):

```bash
SHA=<40-hex commit sha>
hermes plugins install mtlam1028/hermes-swarm --ref "$SHA" --enable
```

Then enable the plugin in the profile and allow the `/swarm` command to inject
the coordinator turn on gateway-backed surfaces (classic CLI attached to a
gateway, TUI, Desktop):

```yaml
# <profile>/config.yaml
plugins:
  enabled:
    - hermes-swarm
  entries:
    hermes-swarm:
      allow_gateway_injection: true
      settings:
        stall_minutes: 10
        max_live_members: 8
```

Restart the gateway after installing (plugin discovery runs at start).

Uninstall:

```bash
hermes plugins remove hermes-swarm
```

The Desktop half (`desktop/plugin.js`) is opt-in (`defaultEnabled: false`) and
separately toggled in **Capabilities → Plugins**; the terminal-only plugin works
without it. It shows the animated swarm stage plus three switchable tabs —
**Board**, **Members**, **Graph** — with the 0.4.0 live-interaction upgrade
described below. The desktop plugin **loads uncompiled**: installing or
upgrading the pane is a direct file copy of `desktop/plugin.js` into the
desktop plugin directory — there is no build step.

## Use

| Command | Effect |
|---|---|
| `/swarm <task> [--card <id> [--board <slug>]]` | Turns this conversation into the swarm coordinator: creates the swarm row, posts the task publicly, and injects a coordinator turn (requires `allow_gateway_injection` on gateway-backed surfaces). With `--card`, binds the swarm to a kanban card and posts a best-effort bind comment (`--board` selects a non-default kanban board slug). |
| `/swarm status` | Swarm id/status, roster with states, per-member model/branch/group. |
| `/swarm board [N]` | Newest N board posts (default `board_page`). |
| `/swarm add <name> [--model M] [--worktree share\|branch] [--role worker\|verifier] <brief>` | Queues a spawn delivery; injects a coordinator turn to call `swarm_relay`. |
| `/swarm say <@target> <text>` | Coordinator posts to the board; mentions queue wake/steer deliveries. |
| `/swarm kill <name\|all>` | Queues a kill (lands branch changes first; a conflict is reported as aborted only when `git merge --abort` succeeds, then permanent tombstone; an abort failure preserves the worktree and member for retry). |
| `/swarm land <name>` | Queues a merge of that worker's branch into the base branch (conflict aborts only when `git merge --abort` is verified; abort failure preserves the worktree/edits and returns retryable `abort_failed`; cleanup failure returns `landed_cleanup_failed` and keeps the binding). |
| `/swarm stop` | Retires live members and stops the swarm (unlanded branch worktrees are reported). |

Tools (called by the coordinator model):

- `swarm_dispatch(tasks, context, card, board)` — validates names/live cap, creates member
  rows and optional branch worktrees, and spawns workers with public briefs.
  Optional `card`/`board` bind an unbound swarm to a kanban card (best-effort
  bind comment).
- `swarm_post(text)` — any swarm session appends a public post (`@name`,
  `@group`, `@all`, `@coordinator`).
- `swarm_read(since, limit, include_events)` — board tail, roster, pending
  deliveries.
- `swarm_relay()` — coordinator-only; drains queued spawn/wake/steer/stop/land/
  kill/model deliveries with state-machine guards.
- `swarm_admin(action, name, model, task, context, card, board)` —
  `create | status | kill | stop | land | model | sync`. `create` starts an
  ACTIVE swarm bound to the calling session/conversation from a headless tool
  call (the `/swarm <task>` equivalent; `task` required, `context` optional,
  `card`/`board` optional kanban bind) and returns the swarm id + status.
  `sync` posts a bounded roster + recent-board summary to the bound kanban card.

Worker protocol (written into each worker's goal): post findings to the board
with `swarm_post`, read with `swarm_read`, stay inside the brief's ownership
boundary, finish with a final report mentioning `@coordinator`.

### Kanban card bridge (0.2.0)

A swarm can be bound to a kanban card so its progress persists on the card and
is judgeable after the chat ends:

- **Bind:** `/swarm <task> --card <id> [--board <slug>]` or
  `swarm_dispatch(card=…, board=…)` (only when the swarm is still unbound). A
  best-effort `kanban_comment` announces the bind.
- **Sync:** `swarm_admin action=sync` posts a **bounded** summary (swarm id +
  task + member roster with states/roles + the last few board posts, each
  length-capped) to the bound card. No card bound → error `reason=no_card`.
- **Stop:** a whole-swarm stop (`swarm_admin stop` / `/swarm stop`) auto-posts a
  final summary comment when a card is bound.

All comments go through the public `kanban_comment` tool
(`{task_id, body, board?}`; `board` omitted → active board). `kanban_comment` is
not an agent-loop tool, so there is no nested-call seam. Comments are
**best-effort**: a failure never fails start/dispatch/stop — bind/stop surface a
`WARNING` in the output, and `sync` returns a clear error while leaving the swarm
intact (the binding is durable; retry with `action=sync`). Decision rule: use a
swarm for live multi-worker coordination; bind it to a card with `--card` when
the result must persist and be independently judged.

### Desktop pane: live interaction + Board / Members / Graph (0.4.0)

The opt-in Desktop pane keeps the animated swarm stage (ACTIVE pulse + orbit,
WAITING breathe, message-flow dots, transition rings) and three switchable
tabs. 0.4.0 upgrades it to an Antigravity-style **live agent-interaction
story**: every post and backend event produces a visible cue, the aggregate
graph stays readable while animating, and replay becomes a real transport.
Everything is derived **only** from the read-only
`GET /api/plugins/hermes-swarm/board` response — the backend stays strictly
read-only (`mode=ro`); 0.4.0 adds response fields only (existing keys/shapes
unchanged), and the pane degrades gracefully against an older backend.

**Live interaction (event-sourced):**

- Semantic event cues from the new `events` response field: wake / steer /
  stop / dispatch / land / state transitions map to rings, packets and badges,
  deduped by event id and rendered in event order — transitions faster than the
  poll interval are still shown. Events carry monotonic ids, so the pane
  cursors them incrementally.
- Every post produces a visible flow, including coordinator→unborn dispatches
  and user posts: unborn members get reserved staging slots on a dashed outer
  arc (`not spawned yet`) and transition to their ring position when spawned;
  the coordinator stays center; non-roster authors (`user`) get a fixed ingress
  slot; genuine self-mentions draw a small loop instead of being skipped.
- Live flows are TTL-gated: recently touched edges highlight and carry packet
  dots for `FLOW_TTL_MS`, then decay — no permanent "live" accent on a quiet
  board. All motion respects `prefers-reduced-motion`; idle/stopped swarms
  render zero animations.

**Board** — single-line post anatomy (bold `@author`, recipient chips with `+N`
overflow, right-aligned `#seq · time`), ~6-line body clamp with click-to-expand
(expanded state survives polls), `@mention` / `#N` chips in bodies, tab count
badges, and a **Follow** toggle that really auto-scrolls to the newest post —
only when you are near the bottom, so scrolling up is never yanked back.
Search, member filter and the "New" unread divider work as before, over full
post text (not the clamped preview).

**Members** — coordinator first, then workers grouped **Active / Standing by /
Retired** (empty groups hidden). Rows now show each member's **brief**
(clamped, expandable) plus `owns` / `avoid` / `done_when` metadata, alongside
name, role, state, model (`model_pin` or `inherited`) and the latest
plain-text post snippet, with a **Search members** box. The coordinator is the
parent conversation, not a member row, so its row is synthesized from board
posts.

**Graph (decluttered)** — roster members (state-colored rings), coordinator
(center), dashed-hollow unborn nodes and a distinct `user` ingress glyph;
`@all` renders as a dashed broadcast halo, not a node. Prose false-positive
targets are dropped authoritatively by the backend's mention classification
(`mention_targets` + `reserved_names`), with a roster/dispatch heuristic
fallback on older backends. Curved directed edges with arrowheads, width ∝
mention count, count labels with halos and collision avoidance, node-label
halos, a legend, **Hide inactive** / **Expand @all** toggles, and a status edge
count that matches the rendered edges. In Live mode, new posts highlight the
touched edges and run packet dots along them (same TTL grammar as the stage).

**Replay transport** — timeline scrubber (drag = seek to any `#seq`), speed
selector (0.5× / 1× / 2× / 4×), pacing toggle (fixed-step vs real-time from
`created_at` deltas, gap capped at 5 s) and an `N posts over Xm Ys` metadata
line, plus the existing step / play / Live semantics. Auto-play remains gated
by `prefers-reduced-motion` and torn down when paused / at the end / off the
tab / unmounted.

**Incremental polling** — after the first full fetch the pane polls
`/board?since=<lastSeq>&limit=200`, merges new posts client-side (dedupe,
200-post window trim), cursors events by id, and staggers simultaneous flows.
The stage and graph re-layout to the measured pane size and follow
browser/pane resize live, without a reload.

**Additive read-only backend (0.4.0)** — `/board` gains: `events`
(newest-first, bounded, `events_limit` capped at 500, monotonic ids for
cursoring); roster `brief` / `owns` / `avoid` / `done_when` fields;
`mention_targets` classification (`member | unborn | broadcast | token`) +
`reserved_names`; and `pending` delivery targets (`{target, kind, queued_at}`)
alongside the unchanged pending count. All additive; `mode=ro`, no writes, no
Hermes core imports.

The pane loads the latest **200-post window** (the API caps `limit` at 200);
Board / Members / Graph and replay all operate over that window. See the
disclosures below for the omitted member-conversation interaction and the
render-verification caveat.

## How it works

- **State machine (C2).** `active` = a child turn is running → `steer`/`stop`
  only; `waiting` = the child FINISHED, its conversation is retained and it is
  eligible for `delegate_task action=continue` only; `stopped` = retired;
  `killed` = permanent tombstone (no transitions out, name never reusable). A
  wrong action is a guarded no-op plus a board event (`guard:<action>_on_<state>`),
  never a control call.
- **Identity (C4).** Swarms are keyed by `conv_key`: `ToolCall.conversation_id`
  → gateway `session_key` → `services.sessions.lineage(session_id)[0]` → raw
  `session_id`. Compression moving a session does not lose the swarm. Evidence:
  [docs/c4-identity-evidence.md](docs/c4-identity-evidence.md).
- **Board.** SQLite WAL in `services.data_dir` (`swarm.db`, schema v2 with
  ordered migrations; v2 adds `swarms.card_id`/`board_slug` for the kanban
  bridge): `swarms`, `members`, `posts` (monotonic `#seq`), `deliveries`,
  `events`.
- **Recovery.** On re-init, an ACTIVE member whose owner lease is the SAME live
  process instance (pid + `/proc` start token) is preserved (hot-reload / pending
  handoff), as is a member owned by another live process; everything else
  (genuine restart with a reused PID, dead owner, no lease) is retired. STOPPED/
  KILLED rows are never revived. This fixes the race where a same-process
  hot-reload retired an ACTIVE-but-unbound handoff worker, which the start hook
  then refused to bind.
- **Hooks.** `subagent.started` binds a child to its member row by the
  `[swarm:<id> @<name>]` marker at the start of its goal (fires on spawn and on
  `continue`); `subagent.stopped` moves `active → waiting` and posts the child's
  final summary to the board; `post_compaction` tracks session moves.
- **Model pin.** `middleware.llm_request` returns
  `ReplaceRequest(request={**event.request, "model": pin})` only for bound
  swarm child sessions; outside them it returns `None` (no-op).
- **Monitor.** One asyncio task per activation (`SetupContext.spawn`); a pure
  predicate detects "all live members waiting and quiet past `stall_minutes`",
  then posts `@monitor` on the board, queues a coordinator notify and
  best-effort injects a coordinator turn. No model calls.
- **Worktrees.** `worktree=branch` creates `git worktree` under
  `.swarm-worktrees/<swarm>-<name>` on branch `swarm/<swarm>/<name>`; land
  commits the worker's worktree changes, merges `--no-ff`, and runs
  `git merge --abort` on conflict (`LAND_CONFLICT`), reporting the abort rather
  than clobbering. The abort is reported as `conflict_aborted` only when
  `git merge --abort` is **verified to succeed** (exit status checked in
  `land_commands`: `LAND_OK` / `LAND_CONFLICT` exit 1 / `LAND_ABORT_FAILED`
  exit 3). When abort recovery fails, land returns outcome `error` stage
  `abort_failed` (event `land:abort_failed`) with the worktree, binding and
  worker edits preserved and retryable info (`MERGE_HEAD` may remain — re-run
  `git merge --abort` before retry); it never claims a conflict abort. A
  post-merge cleanup failure returns `landed_cleanup_failed` (event
  `land:cleanup_failed`) and **retains** the worktree binding for an idempotent
  retry instead of claiming `landed`; the binding is cleared only when all
  removals succeed or are already achieved.

## Known limitations and disclosures (rule 13 / advisor conditions)

- **Programmatic spawn seam is missing (C9, issue
  [#177386](https://github.com/NousResearch/hermes-agent/issues/177386)).**
  `services.tools.call("delegate_task", …)` inside a plugin tool is refused by
  Hermes v1.1.1's agent-loop intercept (`tools/calls.py:71,608` —
  `delegate_task must be handled by the agent loop`). The plugin therefore runs
  in **hand-off mode**: `swarm_dispatch`/`swarm_relay` build the exact
  `delegate_task` arguments (markers intact) and the coordinator model calls the
  native tool itself; the hooks then bind the child. No private import,
  monkeypatch or side channel is used. If a future Hermes lets nested calls
  dispatch, the same code path switches to auto mode. Details:
  [docs/seam-issues.md](docs/seam-issues.md).
- **Profile-pinned workers (B2) are CUT (0.2.0).** A distinct cross-profile seam
  blocks routing a worker to another profile: plugin tools are profile-confined
  (`tools/registry.py:551-555`), children are built inside
  `delegated_profile_scope` (`agent/subagents/spawn.py:310-365`) without the
  parent's plugin tools, and each profile opens its own profile-local `swarm.db`.
  A cross-profile worker would bind but have no `swarm_post`/`swarm_read` →
  silent board failure. Per the advisor ruling, B2 is cut, tracked in public seam
  issue [#178579](https://github.com/NousResearch/hermes-agent/issues/178579),
  and profile pinning is re-scoped as a follow-up needing a cross-profile
  board-access design + a C5 existence proof. No private-import workaround.
  Details: [docs/seam-issues.md](docs/seam-issues.md).
- **Backend-declares-profile dependency.** A per-task `profile` (future B2) is
  accepted only when the session's delegation backend DECLARES it (the user-layer
  `advanced-delegation` `profile_routes` provider). On a vanilla default backend
  the parameter is undeclared and the task is refused.
- **Kanban-worker profile-route refusal.** From a kanban-worker coordinator,
  `kanban_comment` on a card other than its own task is refused by core
  (`agent/subagents/routes.py:193-202` `_refuse_under_worker_snapshot`).
  `swarm_admin sync` surfaces the refusal as a clear error and leaves the swarm
  intact; commenting the worker's OWN card is allowed.
- **Non-Linux pid-only identity degradation (E1).** On macOS there is no `/proc`,
  so `current_process_identity()` degrades to pid-only (both start tokens `''`).
  A same-instance hot-reload still preserves correctly, but a genuine restart
  that REUSES the PID can leave a stale ACTIVE member until the `@monitor` stall
  nudge or an explicit stop. Linux uses the `/proc` start token to distinguish
  process instances.
- **No downgrade (schema v2).** v2 adds `swarms.card_id`/`board_slug`. The
  downgrade guard refuses to open a newer board with an older plugin
  (`RuntimeError`). Do not run an older plugin against an upgraded `swarm.db`.
- **Gateway injection flag.** `/swarm <task>` needs
  `plugins.entries.hermes-swarm.allow_gateway_injection: true` on gateway-backed
  surfaces; without it `ctx.session.inject` returns `False` and the reply says
  `Coordinator turn NOT queued`.
- **Surface variance (C3).** Interactive chats dispatch children in the
  background; one-shot/cron/`delegation.gateway_mode` sessions join inline, and
  a one-shot session has no next user turn for `/swarm` injection. `continue`
  is unavailable in one-shot sessions and the relay records the host's refusal.
  See [docs/surface-variance.md](docs/surface-variance.md).
- **"Zero token cost while waiting" means idle (finished) children only.** An
  active worker and the coordinator are full agent sessions.
- **"The coordinator never does the technical work" is prompt-level guidance**,
  not host enforcement; the plugin cannot stop the model from editing files.
- **Quota warning.** Every active worker is a full agent session; a swarm burns
  quota much faster than a single chat. Check before large dispatches.
- **Model pin scope.** Same-provider model-name rewrite only; cross-provider
  routing needs `delegation.provider`/`delegation.backend` and is not offered by
  the public SDK. The middleware no-ops outside bound child sessions. Pin
  changes apply to active workers on their next request and to waiting workers
  on wake.
- **System-prompt section caveat.** The coordinator protocol section is rendered
  once per NEW session; an existing chat turned coordinator by `/swarm` relies
  on the injected coordinator turn instead.
- **Core worktree truth (C1).** Hermes v1.1.1 already has
  `delegation.worktree_isolation`: a per-child worktree under
  `<repo>/.worktrees/subagent-<id>` on branch `hermes-subagent/<id>`, local
  backend only, **global and all-or-nothing**, with no `land` command and no
  per-task switch. This plugin adds per-worker `share|branch` + `/swarm land`.
  It reads `delegation.worktree_isolation` from the profile's `config.yaml`
  (declared in `config_keys`; the public `Backends.section("delegation")` does
  not expose it) and from the `worktree` keys of joined spawn results; when core
  isolation is ON it WARNs and downgrades `branch → share` so two worktree
  layers never nest. `branch` needs a persistent local checkout: on a
  docker/ssh/modal terminal backend the request fails loud instead of silently
  degrading.
- **Shell commands.** Only in `branch`/`land`/`kill` paths, through the public
  `terminal` tool (`git -C … rev-parse/worktree add/checkout/merge --abort/
  worktree remove/branch -D/commit`), so Hermes approvals see them. No other
  shell execution.
- **Background process.** One asyncio task per activation for `@monitor`
  (30 s tick, deterministic, no model calls), cancelled on unload; skipped when
  no event loop is running.
- **Network calls.** None by the plugin. Tool calls (`delegate_task`, `terminal`)
  and model calls are Hermes's own.
- **Reads outside plugin data.** `<profile>/config.yaml` — the
  `delegation.worktree_isolation` boolean only (after `config_keys`
  declaration). The optional Desktop backend reads the plugin's own
  `plugin-data/hermes-swarm/swarm.db` read-only.
- **Credentials.** None stored, read or transmitted by the plugin.
- **Data at rest.** Board posts, briefs and events are plain text in
  `swarm.db`; do not put secrets on the board. SQLite WAL/SHM files sit beside
  it.
- **Security scan caution `role_hijack` (`commands.py`).** The `/swarm <task>`
  reply injects a coordinator turn containing the words "You are now the
  COORDINATOR" plus protocol rules. That is the intended, user-initiated
  coordinator turn; it is a prompt-level instruction, not a hidden side effect.
- **Desktop pane (Phase 4; 0.4.0 live interaction).** Shipped opt-in as
  `desktop/plugin.js` + `dashboard/plugin_api.py`
  (`GET /api/plugins/hermes-swarm/board`, read-only). 0.4.0 keeps the animated
  swarm stage and Board / Members / Graph tabs and adds the live-interaction
  upgrade (event cues, unborn dispatch staging, TTL-decay live flows,
  decluttered graph, member briefs, real Follow scroll, replay transport,
  incremental polling), backed by additive read-only response fields
  (`events`, roster brief/owns/avoid/done_when, `mention_targets` /
  `reserved_names`, `pending`). Verified: Node ESM contract load test with
  stubbed SDK packages (`tests-js/desktop_plugin.test.mjs` — imports the
  committed bytes, calls `register(ctx)`, asserts the `panes` contribution,
  placement and rendered element); the animation state suite
  (`tests-js/animations.test.mjs`, 11 tests); pane-tabs logic
  (`tests-js/pane_tabs.test.mjs`, 15 tests — tabs, board search / member-filter /
  follow / unread-divider, members grouping, graph replay + live-flow TTL
  expiry); the 0.4.0 pane/backend logic suite (`tests-js/pane_v040.test.mjs`,
  29 tests — event→cue mapping, staging, graph grammar, briefs, replay
  cursor/step, polling merge); replay-transport logic
  (`tests-js/pane_replay.test.mjs`, 22 tests — speed / pacing / replayMeta);
  responsive sizing (`tests-js/pane_resize.test.mjs`, 24 tests);
  `hermes plugins validate` desktop-surface check;
  and the Python route invoked directly against a real `swarm.db` (225 tests,
  incl. 34 dashboard-backend tests). Rendering was independently re-measured in
  a Playwright harness at 320×900 against real read-only fixtures, with a
  vision pass vs the Antigravity references
  (`docs/eval-2026-12-29/VERIFY.md`, final PASS). **Not verified:** rendering
  inside the Electron Desktop app itself — no Desktop runtime exists in the
  build environment, so the harness proves the rendered DOM/CSS/geometry, not
  the Electron host. **Drop decision:** the pane is optional and droppable —
  deleting `desktop/` and `dashboard/` leaves the agent-side plugin fully
  functional and the catalog capabilities unchanged (neither is in
  `provides_*`).
- **Omitted SDK interaction: "click a member to open its conversation" (seam
  gap).** Antigravity opens a member's conversation on click. This pane OMITS
  that interaction: the public board API exposes no per-member session /
  conversation id (roster carries name/role/state/grp/model_pin/worktree/branch
  plus, since 0.4.0, brief/owns/avoid/done_when — still no session id), and the
  public Desktop SDK exposes no conversation-open action for a
  named swarm member. Fabricating it would require private surfaces, so member
  rows are read-only. Disclosed rather than faked.
- **Replay / board window is the latest 200 posts.** The pane fetches
  `/board?limit=200` (the API caps `limit` at 200), then polls incrementally
  with `since` and trims the oldest posts to keep the window at 200; Board,
  Members and Graph replay all operate over that loaded window, not the full
  board history. Replay steps ascending `#seq` within the window; older posts
  beyond the window are not replayable here.
- **Name collisions.** Repo name collides with `bwotec/hermes-swarm` (catalog
  key `swarm-board`); a future core `/swarm` command (#156407) would collide
  with this plugin's command and in v1.1.1 makes activation raise
  `Cannot register slash command /swarm` (`hermes_cli/plugin_sdk/activation.py`).
  **Co-installation is unsupported:** `swarm-board` declares the same
  `swarm_admin`, `swarm_post` and `swarm_read` tool names, and Hermes core
  `tools/registry.py` cannot retain two independent handlers for the same tool
  name in one scope — do NOT enable both `hermes-swarm` and `swarm-board` in the
  same profile (the second plugin's same-named handlers are dropped).
  See [docs/prior-art-swarm-board.md](docs/prior-art-swarm-board.md).
- **Prior art honesty (C6).** Worker/verifier board, resume-member, stall
  detection, delegate_task runtime, per-member model rewrite and a Desktop pane
  already exist in `swarm-board`(bwotec/hermes-swarm). Honest differences here:
  built-in `/swarm` command set, deterministic `@monitor` nudge + wake,
  permanent tombstone `kill`, hop-capped relays, per-worker `share|branch` +
  conflict-safe `land`, mention/group routing state semantics, SDK-native
  implementation. `swarm-board` is richer on board depth, routing and Desktop UI.

## Differences from Google Antigravity `/swarm`

| Antigravity `/swarm` | hermes-swarm | Why / status |
|---|---|---|
| `/swarm`, status/board/add/say/kill/stop in the product | Same command family as a Hermes plugin command | Implemented (`/swarm land` added for git branches) |
| Coordinator splits work, workers get clean context + public brief | Same; briefs are composed and posted by the plugin | Prompt-level for the split itself |
| Append-only board with monotonic `#seq`; public handoffs | Same, SQLite WAL board | Implemented |
| Waiting workers sleep at zero token cost and wake on mention | Finished children are idle; a mention queues `delegate_task continue` | Background surfaces only; inline degrades (C3) |
| Independent `@verifier` per 2–4 workers | Role `verifier`; protocol asks for one per 2–4 workers | Prompt-level, not enforced |
| Deterministic `@monitor` stall nudge | asyncio watch posts `@monitor` + queues notify + best-effort inject | Implemented; no model calls |
| Relay hop cap → escalate to coordinator | Mention routing hop cap (`loop_hop_cap`, default 3) | Implemented |
| `kill` permanent tombstone; remove lands changes first | `killed` never revived; branch workers land before kill/stop | Implemented (a land conflict aborts the kill only when `git merge --abort` is verified; abort failure keeps the member retryable) |
| Worker worktree `share`/`branch`; `/swarm land` aborts on conflict | Same, via `git worktree` + `merge --abort` (abort verified; failure preserves worktree + edits with retryable `abort_failed`; cleanup failure retains the binding as `landed_cleanup_failed`) | Needs persistent local checkout (C1) |
| Product-internal spawn/steer/stop | Hand-off to native `delegate_task` until #177386 lands | Public-SDK seam gap, disclosed |
| (no kanban equivalent) | Optional `--card` binding + `swarm_admin sync` bounded comments via public `kanban_comment` | Added 0.2.0; best-effort, coordinator-only |
| Desktop/TUI rendering of the swarm | Opt-in Desktop pane: animated stage + Board / Members / Graph tabs with 0.4.0 live event cues, flow packets, decluttered graph and replay transport; TUI/CLI show the board through `/swarm board` | Pane logic + harness render verified; Electron host not exercised here |
| Click a member to open its conversation | Omitted — no per-member session id in the public board API and no conversation-open SDK action | Seam gap, disclosed (member rows read-only) |

## Settings (`config_schema`)

| Key | Default | Meaning |
|---|---|---|
| `loop_hop_cap` | `3` | Max worker-to-worker relay hops before escalation to `@coordinator`. |
| `max_live_members` | `8` | Cap on simultaneously live (active + waiting) members per swarm. |
| `stall_minutes` | `10` | Quiet minutes before `@monitor` posts a stall nudge. |
| `default_worktree` | `share` | Default workspace mode (`share`/`branch`) for new workers. |
| `role_models` | `{}` | Per-role same-provider model pins, e.g. `{"verifier": "strong-model"}`. |
| `board_page` | `30` | Default `/swarm board` and `swarm_read` page size. |
| `monitor_enabled` | `true` | Run the deterministic `@monitor` watch. |

Read through `services.settings.get(key)` (so `plugins.entries.hermes-swarm.settings`
wins).

## Development and verification

```bash
scripts/bootstrap.sh
```

builds a clean Hermes v1.1.1 runtime from the pinned commit
`4f19896848cf7d09d934ec99c12f1c2e6c7de6ec` with `uv sync --frozen` (C8), then
runs `hermes plugins manifest --check`, `hermes plugins validate . --require-sdk
--install-deps` and the stdlib `unittest` suite (**225 tests**: 191 baseline —
including the recovery-race and kanban-bridge regressions in
`tests/test_recovery_race.py` and `tests/test_kanban_bridge.py` — plus 34
dashboard-backend tests in `tests/test_dashboard_backend.py`), plus three Node
suites run against stubbed SDK packages: the desktop-contract load test
(`tests-js/desktop_plugin.test.mjs`, 1 test), the animation state logic
(`tests-js/animations.test.mjs`, 11 tests) and the pane-tabs logic
(`tests-js/pane_tabs.test.mjs`, 15 tests — Board / Members / Graph + live-flow
TTL). CI runs the same script, so those three Node suites are in the gate. The
0.4.0 pane/backend logic suite (`tests-js/pane_v040.test.mjs`, 29 tests), the
replay-transport suite (`tests-js/pane_replay.test.mjs`, 22 tests — speed /
pacing / replayMeta) and the responsive-sizing suite
(`tests-js/pane_resize.test.mjs`, 24 tests) run directly via
`node tests-js/<name>.test.mjs` — **102 JS tests** green in total
(1 + 11 + 15 + 29 + 22 + 24) alongside the 225 Python tests.

Manual run against an existing runtime:

```bash
PY=.venv/bin/python            # the Hermes v1.1.1 venv python
PYTHONPATH=. "$PY" -m unittest discover -s tests -p 'test_*.py'
.venv/bin/hermes plugins validate . --require-sdk --install-deps
```

## Docs

- [docs/eval-2026-12-29/](docs/eval-2026-12-29/) — 0.4.0 pane/backend upgrade audit: `REPORT.md` (defects D1–D19), `SPEC.md` (PANE-1..13 + BACKEND-1..4), `VERIFY.md` (independent re-verification, final PASS).
- [docs/demo-transcript.md](docs/demo-transcript.md) — real fresh-profile v1.1.1 e2e run (2 workers + verifier, board dump, C5 proof).
- [docs/c4-identity-evidence.md](docs/c4-identity-evidence.md) — identity keying + child session stability evidence.
- [docs/surface-variance.md](docs/surface-variance.md) — C3 background vs inline observations.
- [docs/seam-issues.md](docs/seam-issues.md) — C9 nested `delegate_task` seam gap and hand-off design.
- [docs/prior-art-swarm-board.md](docs/prior-art-swarm-board.md) — C6 pinned feature diff vs `swarm-board`.
- [docs/RESEARCH-BRIEF.md](docs/RESEARCH-BRIEF.md) — pre-implementation research brief (with the C10 errata noted inline).
- `catalog/hermes-swarm.yaml.template` — catalog entry template for the publication card (pins the judged SHA).

## License

MIT — see [LICENSE](LICENSE).
