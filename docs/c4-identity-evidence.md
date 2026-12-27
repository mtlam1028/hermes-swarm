# C4 — conversation identity evidence

Swarm membership is keyed by a conversation key (`conv_key`), never by a raw
`session_id`. Compression can move a chat to a new `session_id`; the SDK
documents that `ToolCall.conversation_id` stays the same, and a public
`SessionReader.lineage()` exposes the compression chain.

## Resolution order (`hermes_swarm/identity.py`)

1. `ToolCall.conversation_id` — present on every model tool call.
2. gateway `session_key` — present on slash commands in gateway chats.
3. `services.sessions.lineage(session_id)[0]` — the oldest id of the compression
   chain (`SessionReader.lineage`, public SDK).
4. the raw `session_id`.

`session_id` stays the wire key (`ctx.session.inject/post`, delegate sessions).

## Verified in the real v1.1.1 profile (e2e run, 2026-12-27)

Board row from `/opt/data/swarm-e2e/hermes-home/plugin-data/hermes-swarm/swarm.db`:

```
swarm ddd8b7a15dff conv_key=agent:main:local:dm:local-cd2975cf651e25591fb05935b46e4d8986b646da415112a7b859280753aba614
        session_id=local-cd2975cf651e25591fb05935b46e4d8986b646da415112a7b859280753aba614
```

The coordinator's `/swarm` command ran with a gateway `session_key`
(`agent:main:local:dm:local-…`); the swarm row stores that as `conv_key` and the
local session id separately.

Children:

```
member @alpha     subagent_id=sa-0-9ccf9e37 child_session_id=20261227_171602_d92a2c
member @beta      subagent_id=sa-1-9aff3573 child_session_id=20261227_171602_77c346
member @verifier  subagent_id=sa-2-068f1bd5 child_session_id=20261227_171602_3ed0e9
```

`@verifier` finished its first run, was woken by the coordinator's board mention
(`#9`), and `swarm_relay` issued `delegate_task(action="continue",
subagent_id="sa-2-068f1bd5")`. The continued child kept the same
`subagent_id` and `child_session_id` (`20261227_171602_3ed0e9`), posted `#10` and
`#11`, and the start hook re-bound the same row by its goal marker — no
`session_rebound` event was recorded.

## What is pinned by unit tests (offline, `hermes_sdk.testing`)

- `identity.conv_key` order: conversation_id > session_key > lineage root > raw id
  (`tests/test_swarm_core.py::IdentityTests`).
- A swarm created from `s-1` (lineage `cv-root → s-1`) is found by a tool call
  from `s-2` (same lineage) after compression moves the session
  (`tests/test_swarm_flows.py::C4IdentityFlowTests.test_swarm_found_by_conversation_identity_after_session_move`).
- `subagent.started` re-binding across `continue` with the same
  `child_session_id` records no `session_rebound`; a changed id re-binds and
  records `session_rebound` with `old->new` detail
  (`C4IdentityFlowTests.test_child_session_id_stability_and_rebind_evidence`).
- `post_compaction` tracks a coordinator session move and a child session move
  (`C4IdentityFlowTests.test_session_compacted_hook_tracks_moves`).

## Not exercised live

Compaction itself was not triggered in the e2e chat (the conversation stayed
under the context limit), so the `post_compaction` hook path is covered by unit
tests and by the documented `SessionReader.lineage` contract, not by a live
compression event. The live run confirms the non-compressed path and the
continuation stability.
