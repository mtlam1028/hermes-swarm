# Maintainer review round 2 — behavior contract

Changes addressing the `CHANGES_REQUESTED` review of catalog PR #177410 at
`969557593d4331b1a1e20cbebeee7076d645d6b9` plus the Antigravity-style live
animation feature. Behavior-level notes; tests live in `tests/` and
`tests-js/`.

## Git safety (`branch` / `land` / `kill`)

- **Return codes, not output prefixes.** Every git step in the
  `branch`/`land`/`kill` paths is judged by the terminal result's
  `exit_code` (and failure/timeout state), never by inspecting the first 400
  characters of output. Long conflict output can no longer be misread as
  success or failure.
- **Worker edits survive failure.** If `git commit` or `git merge` fails, the
  worker's worktree, branch and uncommitted changes are left in place. Only a
  completed land removes the worktree/branch; failed commits and failed/aborted
  merges never delete the worktree.
- **Conflict handling.** A merge conflict runs `git merge --abort` and reports
  `LAND_CONFLICT`; the worker's edits remain in its worktree/branch.
- **Stop and join before landing.** Landing a worker that is still `active`
  first requests stop and waits for it to join (leave `active`, default 5 s)
  before committing and merging, so no worker is editing while its worktree is
  landed. If the worker cannot be stopped and joined (for example the nested
  `delegate_task` stop is refused in handoff mode), landing aborts with an
  error event and preserves the worktree and edits; it never lands over a live
  child.

## Lifecycle and process ownership

- **Owner leases on `active` members.** An `active` member row records the
  owning host process (PID plus the Linux `/proc/<pid>/stat` start-time token,
  which survives PID reuse). Entering `active` or binding a child stamps the
  owner; reaching a terminal state clears it.
- **Loading the plugin is not a restart.** Startup recovery retires an `active`
  member only when its owner is provably gone: the recorded PID is dead or
  reused, the owner is this process after shutdown, or the row predates owner
  leases (no lease recorded). When another process is still alive and owns the
  live worker, that worker is preserved (with a
  `recovery:live_workers_preserved` event) instead of being marked `stopped`.
  Genuinely orphaned rows are retired as before with a
  `recovery:orphaned_active` event.
- **Hooks and recovery agree.** Live workers in another process still answer
  their own `subagent.stopped` hooks and move `active -> waiting` normally.

## Queued stops when a second swarm starts

- If `/swarm stop` queues stop/land deliveries and a new `/swarm <task>` is
  started in the same conversation, the old swarm's queued deliveries are not
  stranded: relay lookup (`include_stopped`) keeps selecting a stopped swarm
  that still has pending deliveries until its queue has drained, then returns
  to the new running swarm.

## Hop counts in handoff mode

- In handoff mode the coordinator calls native `delegate_task` after the
  delivery is drained, so the relay depth is persisted on the target member
  row when the wake/steer delivery is consumed. The hop cap (`loop_hop_cap`)
  therefore binds in handoff mode exactly as it does in auto mode; post and
  delivery rows continue to carry `hop_depth`.

## Dashboard paths: active profile, not just `HERMES_HOME`

- `dashboard/plugin_api.py` exports a `dashboard_backend` whose
  `build_router(dashboard)` builds the read-only `/board` route. On every
  request it resolves the board DB from the public SDK services surface for the
  profile the request acts for (`DashboardServices.services.data_dir`, i.e.
  `<active profile>/plugin-data/hermes-swarm/swarm.db`). Two profiles with
  separate boards each see their own board; no private Hermes import is used.
- Only when no active profile is resolvable (standalone import/route
  inspection, or services unavailable) does it fall back to
  `$HERMES_HOME/plugin-data/hermes-swarm/swarm.db`, then `~/.hermes/...`.
- Covered by `tests/test_dashboard_path.py` (active profile wins over
  `HERMES_HOME`, per-request resolution, `profile_home` fallback,
  `HERMES_HOME` fallback, `HOME` fallback, missing DB, message-flow fields).

## Catalog / docs metadata

- `catalog/hermes-swarm.yaml.template` `docs_url` points at the stable default
  branch README (`https://github.com/mtlam1028/hermes-swarm#readme`), not a
  `blob/<sha>/README.md` tied to the catalog pin.
- `plugin.yaml` `homepage` uses the same stable repo README URL.

## Desktop pane: Antigravity-style live swarm animations

- The optional Desktop pane (`desktop/plugin.js`, packaged browser build under
  `dashboard/dist/`) animates an active swarm read-only from
  `GET /api/plugins/hermes-swarm/board`:
  - `active` workers pulse with a spinning orbit ring; `waiting` workers breathe
    slowly; `stopped` dim; `killed` fade to a red cross.
  - New board posts/mentions drive transient message-flow edges and travelling
    dots (derived from post `seq` deltas and mention edges).
  - Member state transitions (wake/finish/spawn/stop/kill) emit a transition
    ring.
  - `prefers-reduced-motion` disables all motion (static state colours remain)
    and never starts the animation ticker; when no swarm is running the ticker
    is stopped and torn down (the read-only board poll still runs while the
    pane is mounted).
- The pure animation state logic, timer lifecycle and ESM contract are covered
  by the Node tests in `tests-js/`; the Electron pixel render is not
  runtime-verified in this build environment.
