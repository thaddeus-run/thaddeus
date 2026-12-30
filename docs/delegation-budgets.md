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
budget consumption (`consumeBudget`), terminal revocation (`revokeBudget`),
audit inspection (`readBudget`), and legacy adoption (`seedLegacyBudget`).
`ConditionalBudgetStore` implements it over any `Backend & ConditionalBackend`
(`MemoryBackend`, `FileBackend`, `S3Backend`, or `DurableBackend`) with no
second coordination scheme:

- `budget/v1/<keyHash>/state`: single record updated exclusively with `putIf`.
  Holds `seq`, BLAKE3-chained `checkpointHash`, `highWaterTimeMs`, `revoked`,
  `lifetimeChanges`, `lifetimeSpend`, `windowEntries`, and unarchived
  `recentOps`. Because both consumption and revocation update this same key via
  `putIf`, concurrent replicas cannot overspend and revocation races linearize
  into one total order.
- `budget/v1/<keyHash>/op/<opHash>`: immutable `putIfAbsent` receipt keyed by
  operation/run ID (the signed head ID on land). Exact retries return
  `duplicate` without double-charging even after archiving past inline capacity;
  reusing an operation ID with different charge values fails closed with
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
  `revoked/` records for verification and rollback compatibility.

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
  and fails closed with `corrupt_state` on tampering.
- **Offline and partition behavior**: Every authorization and consumption reads
  authoritative storage. When the backend is unreachable, `push`, `land`,
  `grant`, `revoke`, and budget inspection fail closed with HTTP 503
  (`budget_storage_unavailable`) instead of falling back to cached state.
  Offline verification (`verifyDelegation` / `thaddeus verify`) checks
  signatures and `not_before`/`not_after` locally, while revocation and budget
  consumption require reaching the shared backend.

## Read and audit API

`GET /repos/:name/grants/:agent/budget` (CLI: `thaddeus grants <did> [--json]`,
client: `Client.grantBudget`) requires a signed request from either the
repository owner or the named delegate (`401` unsigned, `403` other caller,
`404` unknown repo or agent). The response explains `limits`, `expiry`, `used`,
`remaining`, `eligible`, `rejectionCode`, `rejectionReason`, `lastRejection`,
`checkpoint` (`seq`, `hash`, `highWaterTimeMs`, `storageVersion`), consumed
`events`, and `audit` decisions without exposing private content or file paths.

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
