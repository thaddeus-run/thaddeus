# Backend conditional writes

THA-15 defines what a storage `Backend` must do so that two writers of one
record cannot silently overwrite each other. This document is the contract.
`ConditionalBackend` in `packages/store/src/backend.ts` is its interface, and
the shared suite in `packages/persist/test/conformance.ts` checks it.

Four backends implement it today:

| Backend                    | Where                   | Domain    | Version                         |
| -------------------------- | ----------------------- | --------- | ------------------------------- |
| `MemoryBackend`            | `@thaddeus.run/persist` | `process` | a counter, new on every write   |
| `FileBackend`              | `@thaddeus.run/persist` | `process` | SHA-256 of the stored bytes     |
| `DurableBackend` (ThadHub) | `ee/hub`                | `shared`  | a random ID, new on every write |
| `S3Backend`                | `@thaddeus.run/persist` | `shared`  | the object's ETag               |

`Authority.land` in `@thaddeus.run/authority` is the first caller (THA-67). It
reserves the version each landing attempt lands at with `putIf`, so a retried
attempt never lands twice; the
[THA-67 design](superpowers/specs/2026-12-09-tha-67-shared-head-advancement-design.md)
has the protocol. THA-68 puts the rest of the trusted service's mutable records,
revocations and vetoes, in logs written with atomic creates, so several
authority processes can share one `shared` backend
([THA-68 design](superpowers/specs/2026-12-10-tha-68-multi-node-coordination-design.md)).
Delegation budgets (THA-116) are next. The S3 backend (THA-16) passes the same
suite, and [s3-backend.md](s3-backend.md) says what S3 adds. The SQLite backend
(THA-17) must pass it too. THA-69 makes a second keyless server on a store
refuse to start unless both the server's own write ordering and the backend's
domain are `shared`; the server's is `process`, so every second server is
refused ([node-guard.md](node-guard.md)).

## Why `put` is not enough

`put` lets the last writer win. The operation log, for example, writes a view's
heads with a plain `put` (`packages/log/src/oplog.ts`). Suppose two writers read
heads `[A]`, each appends an operation and each writes its new heads. The second
`put` replaces the first, one operation drops out of the view, and nothing
reports an error.

A conditional write closes that gap. The writer reads the record with its
version, computes the new value, and asks the backend to write it only if the
record still has that version. If another write came first, the writer gets a
`conflict` and starts again from a fresh read.

An S3 adapter that maps `put` to an object upload does not change this. It moves
the same race onto more machines. That is why the contract comes before the S3
backend.

## Which records need it

Use a conditional write for any record that more than one writer updates, or
that one writer updates while another may be retrying. Views, meters, claims and
registries are such records.

Two kinds of keys do not need it:

- Content-addressed records, such as `obj/<id>` and `op/<id>`. The key fixes the
  bytes, so every writer writes the same value. `put` or `putIfAbsent` is
  enough.
- Records with exactly one writer, for example a per-process cache file.

Once a record is written conditionally, every writer of it must use `putIf`. A
plain `put` from a writer that read an old value is exactly the stale write this
contract exists to stop.

## The interface

```ts
interface ConditionalBackend {
  readonly conditionalWrites: 'process' | 'shared';
  getVersioned(key: string): Promise<VersionedValue | undefined>;
  putIf(
    key: string,
    bytes: Uint8Array,
    expected: { absent: true } | { version: string }
  ): Promise<{ status: 'written'; version: string } | { status: 'conflict' }>;
}
```

- `getVersioned` returns the bytes and the version that names them, or
  `undefined` when the key is absent.
- `putIf` with `{ absent: true }` creates the key only if it does not exist.
  This is the same check as `putIfAbsent`, with a version in the result.
- `putIf` with `{ version }` replaces the value only if the key still holds the
  value that version was read with.
- On success `putIf` returns the new version, so a writer can chain a second
  update without reading again.
- A mismatch returns `{ status: 'conflict' }`. A conflict is a normal result,
  not an error, and the key is untouched.

`hasConditionalWrites(backend)` tells whether a backend has these methods.
`scoped(backend, prefix)` passes them through when the backend has them.
Wrappers that hold writes back in a batch, such as the server's
`QuotaAccounting`, must not offer them, because a staged write is not visible to
the next `getVersioned`.

There is no conditional delete. To retire a record that others write
conditionally, write a tombstone value with `putIf`. A plain `delete` still ends
every version, so a later `putIf` naming one gets `conflict`.

## Linearization

Within its domain, a backend orders every write to a key, conditional or not, in
one sequence that agrees with real time. `put`, `putIfAbsent`, `putIf` and
`delete` all take part. Each `getVersioned` returns the value and version left
by the last write before it in that sequence.

`putIf` checks and writes as one step in that sequence. Nothing comes between
the check and the write.

The contract covers one key. Nothing is atomic across two keys. An invariant
between two records needs one record that both writers update conditionally; see
land and revoke below.

### Domains

`conditionalWrites` says between whom that sequence holds:

- `process`: callers in one process. `FileBackend` orders writes to a key
  through a queue shared by every `FileBackend` over the same root in that
  process. A second process over the same root has its own queue, so two server
  processes can still race. `putIfAbsent` and `putIf` with `{ absent: true }`
  stay atomic between processes, because they publish with a hard link that
  fails if the file exists.
- `shared`: every caller of the store, on any node. `DurableBackend` is `shared`
  because every Worker reaches the same Durable Object, which runs one call at a
  time and checks and writes inside one SQLite transaction.

A deployment with more than one writing process needs a `shared` backend.

## Versions

A version is an opaque string. Compare versions only for equality, and only
versions from the same backend. Do not parse them, order them or store them as
data.

A backend may choose either kind of version:

- **Per write.** `MemoryBackend` and `DurableBackend` give every write a new
  version, even when the bytes are the same.
- **From content.** `FileBackend` uses the SHA-256 of the bytes. Two writes of
  the same bytes have the same version, and it survives a restart without an
  extra file.

Both kinds give one guarantee: when `putIf` succeeds, the key held exactly the
bytes the writer read with that version. A content version cannot see an A to B
and back to A sequence of writes. If a record must detect that, it keeps its own
counter inside the bytes, as signed head records do with their `version` field.

A version the backend never issued, such as an empty string, is a `conflict`.

Versions survive a restart on durable backends. A writer that read a version
before a restart can still use it afterwards, and it still conflicts if the
record changed.

## Stale writers

A stale writer is one that read a record, then paused (a long GC pause, a
suspended process, a slow network) while others wrote. Its `putIf` names a
version that is no longer current, so it gets `conflict` and writes nothing. It
must then read again and decide from the current value.

This only protects records that every writer updates with `putIf`. A stale
writer that uses `put` overwrites newer data, which is why the rule above
forbids it.

## Retries, idempotency and unknown outcomes

A writer cannot always tell whether its write happened. A timeout or a crashed
connection can come after the backend stored the value. The rules:

1. Make the writer's intent visible in the record. A view update names the
   operation it adds, and a meter entry names the request it counts. After any
   doubt, the writer reads the record and checks for its own mark.
2. After an unknown outcome, read before writing again. If the record already
   shows the writer's mark, the write happened. If not, compute the new value
   from what is there and `putIf` against that version.
3. Retrying `putIf` with the old version is safe. If the first attempt landed,
   the version has changed and the retry gets `conflict`, never a second write.
4. Bound every retry loop and fail with a clear error when it runs out. Under
   heavy contention a writer can lose many rounds in a row.

## Errors

| Outcome                             | How the caller sees it                       | Written? | What the caller does                     |
| ----------------------------------- | -------------------------------------------- | -------- | ---------------------------------------- |
| The write happened                  | `{ status: 'written', version }`             | Yes      | Go on with the new version               |
| Another write came first            | `{ status: 'conflict' }`                     | No       | Read again, recompute or give up         |
| The store could not do it right now | throws `BackendError`, `code: 'unavailable'` | No       | Retry the same call after a backoff      |
| Anything else thrown by `putIf`     | any other error                              | Unknown  | Read, look for its own mark, then decide |
| A bad argument                      | `TypeError` or `RangeError`                  | No       | Fix the caller                           |

A backend throws `unavailable` only when it knows the key did not change:

- `FileBackend` throws it for a failure before the rename or hard link that
  publishes the new file, such as a full disk or a missing directory.
- `DurableBackend` throws it when the upload of a large value to R2 fails, or
  when the SQLite transaction fails and rolls back.

A failure after the new value is in place is not `unavailable`. `FileBackend`
rethrows an error from removing a legacy file after the rename as it is, so the
caller reads to find out.

Other `Backend` methods (`get`, `put`, `delete`, `list`) do not use
`BackendError` yet. A caller treats their errors as unknown outcomes.

## How the listed cases use it

| Case                           | How it uses the contract                                                                                                                                                                       | Moved by           |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| View re-points (`view/<name>`) | Read heads with their version, add the operation, `putIf` the new heads. The record names the operations, so a retry sees its own                                                              | not scheduled      |
| Nonce consumption              | Keeps `consumeNonce`. It also cleans expired nonces and enforces capacity, which one-key compare-and-swap cannot do. `DurableBackend` is `shared` for it already                               | none needed        |
| Delegation meters and budgets  | One record per delegation (`budget/v1/<hash>/state`) updated with `putIf`, paired with immutable `op/` receipts and sequential `log/` entries ([delegation-budgets.md](delegation-budgets.md)) | THA-116 (shipped)  |
| Reveal claiming                | `putIf` with `{ absent: true }` on a claim key. The winner reveals, and every other claimant reads the claim                                                                                   | the caller's issue |
| Safe repository creation       | `putIf` with `{ absent: true }` on the repository record. A second creator gets `conflict` and reads who won                                                                                   | not scheduled      |
| Idempotent ingestion           | Content-addressed keys need no versions: `putIfAbsent`, then compare bytes on `false`, as `HeadStore` already does                                                                             | none needed        |
| Land and revoke                | Both update one record conditionally, such as the delegation that grants the land. Whichever `putIf` comes first wins, and the other reads the result and decides again                        | THA-83             |

The trusted service's landings (THA-67) do not need the first and last rows in
that form. A service head chain is one immutable record per version, created
with `putIfAbsent`, so creating the next version is itself the compare-and-swap,
and each landing attempt's reservation is the record that `putIf` protects.
Within one `Authority` instance the tenant lock orders landings with
revocations, vetoes and policy changes, as one ThadHub Durable Object does.
Since THA-68 every instance reads its tenant's revocation log and the view's
veto log forward before it lands, and again just before it writes, so a
revocation or veto that one instance acknowledged refuses the next landing on
every other. A landing that had finished its last read can still commit after
one, and its audit entry names the positions it read; the
[THA-68 design](superpowers/specs/2026-12-10-tha-68-multi-node-coordination-design.md),
section 4, says why no single-key write closes that without serializing every
landing in a tenant. The keyless server's first and last rows above are not
scheduled: it runs one process per store.

## Conformance suite

`conditionalWriteConformance(target)` in `packages/persist/test/conformance.ts`
registers the tests. A target gives a name, the domain the backend must declare,
`open()` for an empty store, and the optional hooks its stores have:

- `restart` opens the same store again as a restarted process would.
- `breakWrites` makes `putIf` fail partway until a repair function runs.
- `killDuringPutIf` runs one `putIf` in another process and kills it partway.

A test that needs a missing hook is skipped, so a run shows what it left out.

The suite checks:

- the declared domain;
- absent keys, creation once, replacement with the current version, and
  `conflict` for a stale, unknown or ended version;
- that `put` and `delete` end a version;
- empty values, and that bytes are copied in and out;
- 20 writers racing on one version, of whom exactly one wins;
- 20 writers racing to create one key, of whom exactly one wins;
- a `put` racing those writers, which no conditional write may overwrite;
- a counter that 20 racing writers increment, with no lost update and more
  attempts than writers, so the race really happened;
- with `restart`, that a version read before a restart still works after it;
- with `breakWrites`, that a write failing partway throws `unavailable` and
  leaves the old value and version, and that the same call then succeeds;
- with `killDuringPutIf`, that a writer killed partway leaves either the old
  value with its old version or the new value whole.

The racing tests use values over 32 KiB, so `DurableBackend` takes its R2 path,
where a call awaits the upload and other calls run in between.

Where each target runs:

| Target                | Hooks                                       | Command                                                    |
| --------------------- | ------------------------------------------- | ---------------------------------------------------------- |
| `MemoryBackend`       | none                                        | `moonx persist:test`                                       |
| `FileBackend`         | `restart`, `breakWrites`, `killDuringPutIf` | `moonx persist:test`                                       |
| `scoped(FileBackend)` | `restart`                                   | `moonx persist:test`                                       |
| `DurableBackend`      | `restart`, `breakWrites`                    | `bun --smol test test/durable-backend.test.ts` in `ee/hub` |
| `S3Backend`           | `restart`, `breakWrites`, `killDuringPutIf` | `moonx persist:test` with `THADDEUS_TEST_S3_*` set         |

`FileBackend`'s `breakWrites` puts a regular file where its staging directory
belongs, so the real error path runs. Its `killDuringPutIf` starts a child
process that writes a 4 MiB value and sends it SIGKILL 0 to 20 ms after the
write begins. In 80 such kills, 69 left the old value, 11 the new one, and none
a torn value.

`DurableBackend` runs the suite in workerd through the `/__test/backend` hook:
each call is one HTTP request, so racing writers meet inside the Durable Object
as separate Workers would. `restart` evicts the object. `breakWrites` sets a
test flag that makes `putIf` fail after its R2 upload and before its
transaction. The hub has no kill hook yet.

A new backend adds one `conditionalWriteConformance` call with its own `open()`
and passes every test before anything uses it. It also passes
`backendConformance`, the suite for the plain `Backend` methods, which
[backend-recovery.md](backend-recovery.md#conformance-suites) describes.

## Operations

### Migration

The change is additive. Existing data needs no migration step.

- `FileBackend` stores nothing new. A version is the hash of bytes already on
  disk.
- `DurableBackend` adds a nullable column `t` to its `kv` table when an object
  opens, the same way it added `n`. A row without a version gets one the first
  time `getVersioned` reads it.

### Rollback

- **ThadHub Worker.** An older Worker does not know column `t`. Its writes name
  their columns, so they leave `t` empty. The next `getVersioned` gives that row
  a new version, so a writer holding a version from before the older Worker's
  write gets `conflict`. The hub test "a row written by a Worker from before
  versions gets a new one" checks this with a row written the way an older
  Worker writes one.
- **FileBackend.** An older library ignores versions and does not use the
  per-key queue. Nothing on disk changes, so rolling back and forward again
  needs no repair. Until the rollback is undone, conditional writes are not
  available.

### Backup and restore

A restore rewinds records, and their versions with them. A writer that read a
version after the backup gets `conflict` against the restored record, which is
safe. A writer that read a version from before the backup may succeed if the
restored record has the same bytes. It wrote against that value, so this is also
safe.

What is not safe is a writer that keeps running across the restore with
in-memory state from after the backup. Stop every writer before a restore and
start them after, so each one reads again.

- **FileBackend.** Copy the whole root, including `.records-v1/` and the legacy
  flat files, while no process writes to it. `.staging/` need not be copied.
- **DurableBackend.** Durable Object point-in-time recovery restores the SQLite
  rows but not R2. A restored row can point at an R2 object that was deleted
  after the restore point, and reading it fails. A restore drill must cover this
  before anyone relies on it. Local workerd cannot run one, so it is still owed;
  [backend-recovery.md](backend-recovery.md#the-production-gate) says where.

### Observability

This change adds no metrics or logs. A caller that adopts `putIf` should record,
per kind of record:

- how many `putIf` calls conflict, and how many retries a write took;
- how often a retry loop gave up;
- how often an unknown outcome was resolved by reading, and which way.

A conflict rate that keeps rising on one key family points to a hot record that
needs splitting. A loop that gives up often points to too low a retry bound or a
writer that holds versions too long.

### Operator recovery

- **A killed `FileBackend` writer** leaves the key at its old or its new value.
  It can also leave a temporary file in `<root>/.staging/`; the 80 kills above
  left 8. Nothing reads them. Delete them while no process uses the root.
- **A `DurableBackend` write that died after its upload** leaves an R2 object
  that no row points at. `moonx hub:usage-check` counts these as orphans.
- **A writer that keeps getting `conflict`** is losing to others or holds a
  stale version. Check that it reads again after each conflict and that no
  writer of the same record uses `put`.
- **Two processes over one `FileBackend` root** are outside the `process`
  domain. Stop one. Do not rely on conditional writes between them.
  `thaddeus serve` refuses to start beside a running server on the same root
  ([node-guard.md](node-guard.md)), but other tools that open the root do not
  check.

### Production gate

This change switches no backend. The CLI server keeps `FileBackend` on one node
and ThadHub keeps `DurableBackend`. Before any production backend switch, to S3,
SQLite or more than one node, there must be, observed and recorded on that
platform:

- a backup restored into a clean environment, with the restored service reading
  its records;
- a rollback to the previous backend, with the service reading its records
  again.

Until both are recorded, no production backend changes.
[backend-recovery.md](backend-recovery.md) has the drill that records them
(THA-18), the runs so far, and what each deployment still needs.
