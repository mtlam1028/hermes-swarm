# Adversarial hardening (t_ea45aed1)

Adversarial test pass over the published plugin (`60b8449`). The goal was to
break the plugin in 11 attack classes; 77 new stdlib tests now live in:

- `tests/test_swarm_adversarial.py` (59 tests: state machine, routing, board
  integrity, model pin, command parsing, monitor, limits/restart, prompt
  injection, identity/C4)
- `tests/test_swarm_races.py` (9 tests: SQLite WAL contention, concurrent
  `/swarm` starts, dispatch/stop race, hook/command board writes, kill/finish
  race, monitor tick races)
- `tests/test_swarm_worktree_git.py` (9 tests: real-git conflicting/clean
  land, land-twice, nonexistent branches, share mode, non-local backend,
  core `worktree_isolation` double-layer detection, traversal names)

Run:

```bash
PYTHONPATH=$PWD /opt/data/dev-runtimes/hermes-1.1.1/.venv/bin/python \
  -m unittest discover -s tests -p 'test_*.py'
```

## Findings fixed

Every fix is covered by at least one new test asserting the invariant, and
sibling code paths were checked where noted.

1. **Non-idempotent schema migration** (`board.py`): `CREATE TABLE` without
   `IF NOT EXISTS` crashed reopening a DB whose `meta.schema_version` row was
   missing while tables existed. Migrations are now idempotent, `busy_timeout`
   is set for concurrent writers, and the connection is closed when migration
   refuses a newer schema.
2. **Duplicate running swarm race** (`board.py`, `commands.py`): two concurrent
   `/swarm <task>` calls (or two board writers) could insert two running
   swarms for one conversation. Added atomic check-and-insert (`SwarmExists`)
   caught by the command handler.
3. **Empty `/swarm ""` blocked the chat** (`commands.py`): created an
   empty-task swarm that then refused the real start; empty tasks now return
   usage.
4. **Name-validation bypass** (`dispatch.py`): `$` accepted a trailing newline
   (`"abc\n"`) and non-string input could raise; switched to `\Z` + `isinstance`.
5. **Mention false positives and dead authors** (`routing.py`): `@name` inside
   emails-adjacent text, URLs, inline code spans and fenced blocks could wake
   workers; quoted/URL spans are masked before matching. Killed/stopped member
   authors now route nothing (their posts remain board data only).
6. **Stop deliveries could not drain** (`board.py`, `tools.py`, `commands.py`):
   after `/swarm stop` the swarm lookup excluded stopped swarms, so the
   documented "next `swarm_relay` drains stop deliveries" never found the swarm.
   Added `include_stopped` lookups for relay/admin/status/land.
7. **Stale model pin after kill/stop** (`modelpin.py`, `tools.py`): the board
   fallback kept returning `model_pin` for terminal members; terminal members
   also accepted new `model` admin updates. Pins now apply only to live bound
   members and terminal model admin calls are guarded no-ops.
8. **`/swarm kill all` killed nobody** (`commands.py`, `tools.py`): the command
   queued a literal target `"all"` and relay looked for a member named `all`.
   The command now queues per-member kills (with an honest zero-member reply)
   and relay also expands an `"all"` delivery.
9. **Dangling `/swarm add` flags became the brief** (`commands.py`):
   `/swarm add w --model` queued a worker whose brief was `"--model"`; missing
   values for `--model/--worktree/--role` now return usage.
10. **Delegated child could act as coordinator** (`tools.py`): a `delegate_task`
    child inherits its parent `conversation_id`; an unbound (or bound) child
    with that id could post/admin/relay/dispatch as the coordinator. Coordinator
    resolution now rejects calls where `session.in_delegated_child()` is true
    (public SDK seam).
11. **Forged goal markers / cross-bind** (`hooks.py`): `subagent_started`
    accepted a swarm marker from any parent conversation and could bind a child
    session already bound to another member. Added parent-scope check
    (`session_id` / `conv_key`) and a cross-bind guard; stopped members are not
    bound or revived.
12. **Land twice misreported a deleted branch as conflict** (`tools.py`, `board.py`):
    a successful land removed the branch but left `worktree_mode=branch`; a second
    land tried to merge the deleted branch and reported `conflict_aborted`. The
    member row is cleared to `share` on success so the second land is `not_branch`.
13. **Failed branch worktree left row in `branch` mode** (`tools.py`): both
    dispatch and relay-spawn downgraded the local mode to `share` on setup
    failure without persisting the row's `worktree_mode`. Both call paths now
    persist `share`.
14. **Tombstone could be overwritten by a racing finish hook** (`board.py`,
    `hooks.py`): `set_member_state` read state, checked the transition, and
    updated in separate lock scopes; a concurrent `ACTIVE->WAITING` hook could
    overwrite a `KILLED` tombstone. Read-check-update is now one critical
    section; hooks catch `IllegalTransition` and record a guard event.
15. **Dispatch/stop race left an unstoppable bound child** (`tools.py`):
    `/swarm stop` or kill during `delegate_task` could retire an unbound ACTIVE
    member (no subagent id yet) and then spawn binding attached the subagent id
    without a stop delivery. `_bind_spawn_result` now queues a stop for
    stopped/killed rows; dispatch re-checks swarm status and retires/warns on a
    stop-in-flight race.
16. **Gateway restart left phantom ACTIVE members** (`runtime.py`): in-flight
    child rows stayed `ACTIVE` across process restart, consuming the live cap and
    silencing the stall monitor. Runtime init now retires orphaned `ACTIVE`
    members to `STOPPED` with a `recovery:orphaned_active` event; running swarms,
    posts/seq and tombstones stay durable. **Refined in review round 2:** ACTIVE
    rows carry an owner-process lease (PID + start-time token) and are retired
    only when that owner is dead/reused or the row has no lease. A second
    process loading the plugin while the coordinator that owns the live workers
    is still running preserves them (`recovery:live_workers_preserved`) instead
    of marking them stopped — see `docs/maintainer-review-round2.md`.
17. **Worktree path traversal in direct helper** (`worktree.py`):
    `plan_worktree` accepted `../x` member/swarm ids and built escaping paths;
    unsafe ids/names now raise `ValueError` (names are also validated upstream).
18. **Concurrent monitor passes double-nudged** (`runtime.py`, `monitor.py`):
    two monitor ticks could both pass the cooldown check before either wrote
    `last_nudge`; `check_swarms` is serialized by a runtime lock.
19. **Wake message lost the post author** (`tools.py`, `board.py`): the wake
    template read a nonexistent `member["author"]` field and always said
    `from board`; it now resolves the real author via `post_by_seq`.

## Seam notes

No new missing public seam was required; `session.in_delegated_child()` is a
public SDK property and the existing nested-`delegate_task` seam remains issue
`NousResearch/hermes-agent#177386` (unchanged). All new tests use the public
`hermes_sdk` surface and stdlib only; no plugin monkeypatching or private
imports were introduced.
