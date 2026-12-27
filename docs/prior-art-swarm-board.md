# C6 — prior art: `swarm-board` (bwotec/hermes-swarm), pinned feature diff

Cloned and inspected at commit **`f366d5f587c9ea12acb10844494327f593e42c6e`**
(origin `https://github.com/bwotec/hermes-swarm.git`, default branch `main`,
pushed 2026-12-26). The catalog entry `plugin-catalog/swarm-board.yaml` in
Hermes v1.1.1 pins an older commit (`fb8536e608e9179c2aa650839f038dad1bd709bf`,
version `1.0.0-beta.1`); the feature facts below were read from the pinned clone
above, not from the catalog description alone.

Other catalog entries with "swarm" in the name: `swarm-for-hire`,
`swarm-studio`, `myswarm`. **No `clockwork` entry exists** in the v1.1.1 catalog
checkout or the live catalog tree — not claimed as prior art. **No catalog entry
named `hermes-swarm`** exists (live check: `plugin-catalog/hermes-swarm.yaml`
returns 404; `hermes plugins search swarm` lists no `hermes-swarm`).

## Collisions disclosed

1. **Repository name** — `bwotec/hermes-swarm` already uses the GitHub repo name
   `hermes-swarm`; its catalog key is `swarm-board`. This repo is
   `mtlam1028/hermes-swarm` (different owner), catalog key `hermes-swarm`, and
   is not a fork of bwotec's project. Nothing is copied from it.
2. **Command name** — a future core `/swarm` command (tracked upstream as
   #156407) would collide with this plugin's `/swarm` command. In Hermes v1.1.1,
   `hermes_cli/plugin_sdk/activation.py` raises `ValueError("Cannot register
   slash command /swarm")` when `register_command` returns `None` (the
   built-in-conflict path in `hermes_cli/plugins_context.py::_register_entry`),
   which stops the plugin from loading. Mitigation if that lands: the command is
   registered from one place (`hermes_swarm/bindings.py`) and can be renamed
   (e.g. `/swarmx`) or the plugin can detect a built-in and skip its own command
   in a follow-up release.

## Feature diff (pinned clone `f366d5f`)

| Capability | swarm-board (bwotec @ `f366d5f`) | hermes-swarm (this repo) | Verdict |
|---|---|---|---|
| Shared worker/verifier board with `@name` mentions, `#seq` posts | Yes (Board, Plans, Waves, Groups, Lanes, sub-coordinators, scouts) | Yes (single swarm per coordinator conversation, roles worker/verifier, pools `@fix` groups) | **common** (bwotec's is broader) |
| Delegate-based worker runtime | Yes (Lead calls `delegate_task`) | Yes (hand-off to native `delegate_task`; same seam gap) | **common** |
| Resume a finished member with `delegate_task(action='continue')` | Yes (Lead resumes a Member; mentions do **not** wake a stopped member) | Yes, and a board mention on a WAITING child is routed to `continue` | **common** (wake-on-mention routing is this plugin's addition) |
| Stall detection | Deterministic **Stall projection** in Overview/status, raised by CLI/Desktop; no board post, no wake | Deterministic `@monitor` asyncio watch that posts a public `@monitor` nudge, queues a coordinator notify and best-effort injects a coordinator turn | **differentiator** (this plugin: board-visible nudge + wake) |
| Per-member model route | `member_models` + `model_map`/delegation backend (tool_request middleware); strongest routing story | `llm_request` middleware: same-provider model-name pin per bound child session (full-request replace; no cross-provider) | **common capability, bwotec ahead** |
| Desktop pane | Rich pane: Board, Members, Colony, Mentions, Graph, Replay, Decisions, transcripts, i18n (pt-BR), many tests | Minimal read-only pane: board tail, roster, mention graph via `ctx.rest('/board')` | **common capability, bwotec ahead** |
| Native `/swarm` command family | Not a plugin command; optional separate *skill* `swarm` providing `/swarm <goal>`, plus `/swarm-board:coordinator`; the TUI rewrites `/swarm` | Built-in SDK plugin command `/swarm <task>\|status\|board [N]\|add\|say\|kill\|land\|stop` (no extra skill) | **differentiator** (command set, subject to the #156407 collision above) |
| Permanent tombstone `kill` + never-revive names | No tombstone; closing/retiring updates the Board and **stops no running subagent** | `kill` = permanent `killed` state, name never reusable, stop delivery queued; land-first for branch workers | **differentiator** |
| Hop-capped worker-to-worker relays | No relay/hop concept (Lead drives; mentions inform) | `@name/@group/@all/@coordinator` routed with a hop cap; beyond cap escalates to coordinator | **differentiator** |
| Per-worker `share\|branch` git worktrees + conflict-safe land | `workspace_policy: "paths"` write-set declaration only; "A declared worktree does not create an isolated directory" | `worktree=share\|branch` creates `git worktree` branches via the terminal tool; `/swarm land` merges and aborts on conflict (`merge --abort`) | **differentiator** |
| Write-set conflict refusal | Yes (`paths` + `owned_paths`, refuses empty/overlapping sets) | No write-set validation (relies on briefs + per-worker worktrees) | **bwotec only** |
| Advice tool (`advisor` route), call notices, GitHub work links, skill/ops i18n, division=lanes/checkers | Yes | No | **bwotec only** |
| Implementation kind | Legacy `register(ctx)` plugin, `requires_hermes >=1.0.0`, `kind: standalone` | Python SDK `hermes_sdk.Plugin`, `requires_hermes >=1.1.1` | **differentiator** (SDK-native) |
| State machine guards | n/a (no `continue`/`steer` state machine on the board; mentions do not wake) | ACTIVE→steer/stop, WAITING→continue, guarded wrong actions as no-op + board event (C2) | **differentiator** |

Summary: worker/verifier board + resume-member + stall detection + delegate_task
runtime + per-member model rewrite + Desktop pane are **shared prior art**, not
differentiators. This plugin's honest differences are the built-in `/swarm`
command set, the deterministic `@monitor` nudge + wake, permanent tombstone
`kill`, hop-capped relays, per-worker `share|branch` + conflict-safe `land`, and
C2 mention-routing state semantics. On board depth, routing breadth and Desktop
UI, bwotec's `swarm-board` is the richer plugin and the README says so.
