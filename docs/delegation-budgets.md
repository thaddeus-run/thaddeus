# Durable multi-node delegation expiry and budget accounting

THA-116 replaces process-local delegation meters and untimed grants with
durable, atomic, multi-node-safe expiry, rolling-window rate limits, lifetime
change caps, and spend accounting across open-source Thaddeus core
(`@thaddeus.run/store`, `@thaddeus.run/agent`, `@thaddeus.run/server`,
`@thaddeus.run/client`, and `@thaddeus.run/cli`).

## Signed delegations (v2)

A `Delegation` signed by the repository owner carries:

- `paths`: path globs the delegate may touch (`..` segments are rejected).
- `maxChanges`: lifetime integer cap on operations authored by the delegate.
- `maxSpend`: lifetime cap measured in `spendUnit` (`'land'`: 1 unit per
  committed land containing one or more new operations by the delegate).
- `maxChangesPerHour`: optional integer cap on operations inside any trailing
  `rollingWindowMs` (default `3_600_000` ms, one hour).
- `not_before` and `not_after`: optional strict UTC RFC 3339 timestamps ending
  in `Z`. Non-UTC offsets, loose dates, and invalid calendar dates are rejected.
  `not_before` is inclusive (`now >= not_before`); `not_after` is exclusive
  (`now >= not_after`). When both are set, `not_before < not_after` is required.
- `spendUnit`: `'land'`. Legacy v1 grants without v2 fields keep verifying under
  `thaddeus.delegation.v1` and default to `spendUnit: 'land'`. Any grant setting
  `not_before`, `not_after`, `rollingWindowMs`, or `spendUnit` signs under
  `thaddeus.delegation.v2`, preventing downgrade or field stripping.

The server never trusts a client-reported `spend`, `cost`, or `meter` field in
`POST /repos/:name/land`; requests containing those fields fail closed with HTTP
400 (`unverified_spend`). Change and spend counts are derived strictly from the
verified signed operations in the landing closure.

## Backend contract and linearization

`DelegationBudgetBackend` in `@thaddeus.run/store` defines atomic, idempotent
budget consumption (`consumeBudget`), refunds (`releaseBudget`), grant
replacement (`activateGrant`), terminal revocation (`revokeBudget`), audit
inspection (`readBudget`), and legacy adoption (`seedLegacyBudget`). Grant pages
call `readBudgetAuthority` to check the active grant ID and revocation without
reconstructing rolling usage. `ConditionalBudgetStore` implements it over any
`Backend & ConditionalBackend` (`MemoryBackend`, `FileBackend`, `S3Backend`, or
`DurableBackend`) with no second coordination scheme. Even adapters with native
budget methods must provide conditional writes for the ledger to publish the
selected grant safely. Owner-only lands work on basic backends without those
methods. Cross-node accounting requires `conditionalWrites: 'shared'`. Memory
and file stores coordinate writers only within one process. Other server writes
still require one server per store.

On a basic backend with neither conditional writes nor native budgets, owners
can still publish to existing members. The CLI shares keys with recipients of
verified, unrevoked legacy grants. An owner can revoke a recipient and rotate
the affected content keys. New grants and delegated writes remain unavailable.
If the repository already has a delegation log or the delegate has a budget
record, listing and revocation require access to that authority. A backend
downgrade cannot silently restore an older grant.

- `delegation/native/<agent>` records when a delegate starts using a native
  budget adapter. The ledger writes this marker before the first native budget
  mutation. If a revocation commits there before the shared log or tombstone is
  written, the marker prevents a server without the adapter from sharing keys
  with that delegate or treating the portable budget as unused.
- `budget/v1/<keyHash>/state`: single record updated exclusively with `putIf`.
  Holds `seq`, BLAKE3-chained `checkpointHash`, `highWaterTimeMs`, `revoked`,
  `lifetimeChanges`, `lifetimeSpend`, `windowEntries`, and unarchived
  `recentOps`. The active grant ID and its position in the delegation log share
  this record. A replacement changes the version before the server acknowledges
  it, so a pending charge under an older grant loses its conditional write.
  Grant updates leave the usage sequence unchanged.
- `budget/v1/<keyHash>/op/<opHash>`: receipt keyed by operation/run ID (the
  signed head ID on land). A conditional write advances the receipt only when a
  refunded operation is retried. Exact retries return `duplicate` without
  double-charging even after archiving past inline capacity; reusing an
  operation ID with different charge values fails closed with
  `operation_conflict`.
- `budget/v1/<keyHash>/log/<12-digit seq>`: immutable sequential event log
  flushed from `recentOps`. If a writer crashes after `putIf` and before
  flushing `op/` or `log/`, the next reader still observes the event in
  `recentOps` and the next writer finishes flushing before evicting.
- `budget/v1/<keyHash>/audit/<ms>-<instance>-<seq>`: non-conflicting allow/deny
  audit entries containing metadata only (no file contents, file paths, or
  commit messages).
- `delegation/log/<12-digit seq>`: shared sequential log (`putIfAbsent`) for
  grant and revocation visibility across replicas, alongside legacy `grant/` and
  `revoked/` records for verification and rollback compatibility. A grant starts
  as an intent. The server stages its log position in `pendingGrants` alongside
  the previous signed grant. The budget record selects the active log position.
  If activation fails, the previous grant remains usable. If the server stops
  after activation, the next reader can finish the pending grant. One
  conditional write publishes the signed grant and removes its pending position.
  A later legacy edit has no pending position to replay, even if it restores
  identical file contents. The owner must republish after a conflicting edit.

## Land recovery

The final policy gate records a unique attempt in `meta/land-effects/` before
reserving budget for each author. Direct callers of `consumeForLand` must also
supply a durable reservation for batches with multiple delegates. Each charge
reads the clock after the storage reads on every attempt. The server rechecks
all authors' expiry after the journal writes and before sending the signed head.
The attempt starts in `preparing`. Once all gates pass, the server records
`publishing` with the earliest expiry and the version of the empty head slot.
Reservations count against the limits. A refusal cancels the attempt. Each
refund appends a `release` event tied to the original charge sequence, and
restores both lifetime and rolling allowance. A retry of the same head has its
own attempt ID, so replaying a refund cannot undo the retry.

Recovery during open or land gives a live writer 60 seconds before taking over
an interrupted attempt with a conditional write. It refunds unfinished
preparations. For a publication with a lost reply, the signed successor in
durable history decides which land won. If the slot is still empty and the
deadline has not passed, recovery retries the same signed successor.

After expiry, recovery conditionally writes a fence into the empty slot before
refunding. This changes the slot version so that a delayed write cannot land
after the refund. If a signed head wins the race, recovery checks that head
instead. A new authorized land can replace the fence. If storage is unavailable,
the journal stays in place for the next recovery. On a cold open, the server
checks for new signed heads even if a peer already cleared the journal. It then
loads the objects and operations those heads reference. If recovery finds a peer
commit ahead of a cached repository, the server reopens that repository.

The budget keeps a trailing window and the point through which it pruned older
entries. A longer replacement grant that reaches past that point rebuilds its
usage from the durable event log, excluding refunded charges and untimed legacy
totals. Refunds and revocations commit before rebuilding their response
snapshots. If the archive cannot be read or verified, the snapshot reports
`storage_unavailable` or `corrupt_state`, marks the delegate ineligible, and
shows no remaining allowance for a capped window. In that case the retained
window usage is only a lower bound.

## Clock skew, partitions, and offline behavior

- **Clock boundaries**: `not_before` is inclusive (`now < not_before` denies
  with `not_yet_valid`); `not_after` is exclusive (`now >= not_after` denies
  with `expired`). Rolling-window entries expire when
  `entry.at <= now - window`.
- **Clock skew and rollback**: Every committed state advances `highWaterTimeMs`.
  If a replica's local clock lags `highWaterTimeMs` within `maxClockSkewMs`
  (default 5,000 ms), `effectiveNow = max(now, highWaterTimeMs)` is used for
  `not_after` and timestamps while `now` is used for `not_before` and
  rolling-window pruning (fail-closed in both directions). If local clock
  regression exceeds `maxClockSkewMs`, consumption fails closed with
  `clock_skew`. Emergency revocation always succeeds by advancing monotonically.
- **Stale counters and corruption**: Each live replica tracks its highest
  observed `(seq, checkpointHash)`. If storage returns an older or forked
  checkpoint while a replica is live, it fails closed with `stale_counter`.
  Every state decode verifies the hash chain from `baseHash` through `recentOps`
  and a checksum covering the checkpoint, grant, clock and rolling window.
  Corruption in state or in archived events needed to reconstruct a window fails
  closed with `corrupt_state`. These checks detect storage damage. They assume
  the backend itself is trusted.
- **Offline and partition behavior**: Every authorization and consumption reads
  authoritative storage. When the backend is unreachable, `push`, `land`,
  `grant`, `revoke`, and budget inspection fail closed with HTTP 503
  (`budget_storage_unavailable`) instead of falling back to cached state.
  Offline callers can use `verifyDelegation` to check the signature and
  canonical fields. An expired grant can still pass that check. Call
  `evaluateDelegationTime` separately to check the validity bounds.
  `thaddeus verify` fetches records from the server.

## Read and audit API

`GET /repos/:name/grants/:agent/budget` (CLI: `thaddeus grants <did> [--json]`,
client: `Client.grantBudget`) requires a signed request from either the
repository owner or the named delegate (`401` unsigned, `403` other caller,
`404` unknown repo or agent). Responses carry `Cache-Control: no-store`. The
report explains `limits`, `expiry`, `used`, `remaining`, `eligible`,
`rejectionCode`, `rejectionReason`, `lastRejection`, `checkpoint` (`seq`,
`hash`, `highWaterTimeMs`, `storageVersion`), consumed `events`, and `audit`
decisions without exposing private content or file paths. If a grant changes
between reading its limits and its usage, inspection reads both again once. A
second mismatch returns HTTP 503.

## Migration and backup recovery

Pre-THA-116 stores with `grant/<agent>`, `revoked/<agent>`, `meter/<agent>`, and
`meter-land/<head>/<agent>` migrate automatically on first access via
`putIf(..., { absent: true })`. Untimestamped legacy totals seed lifetime usage
without stamping historical counts into the current rolling window, and migrated
`meter-land/` heads are seeded as idempotency receipts so replaying them charges
nothing.

To restore from backup, stop every server, copy and verify the store with
`store-copy` and `store-verify`, then start fresh processes on the restored
store. Fresh processes verify the restored checkpoint chain and resume enforcing
exact lifetime totals, rolling-window entries, expiry, and revocations.
