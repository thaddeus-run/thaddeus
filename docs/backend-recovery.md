# Backend conformance and recovery

THA-18 makes every storage backend pass one contract, and gives an operator the
tools and steps to back up, restore, migrate and roll back a server's store. It
also records a drill that ran all of those steps through the real CLI.

Two documents come before this one.
[backend-conditional-writes.md](backend-conditional-writes.md) is the contract
for `getVersioned` and `putIf`: linearization, versions, stale writers,
idempotency and errors (THA-15). [s3-backend.md](s3-backend.md) says what the S3
backend adds (THA-16). This page adds the contract for the plain `Backend`
methods, the second conformance suite, the inventory tools, the runbooks and the
drill.

## The plain backend contract

`Backend` in `packages/store/src/backend.ts` has `get`, `put`, `putIfAbsent`,
`delete`, `list` and `openScan`. Every backend must do the following.

- `get` returns a copy of the stored bytes, or `undefined` for an absent key.
  Changing the returned array changes nothing stored.
- `put` replaces the whole value. It copies its input, so changing the array
  afterwards changes nothing stored. An empty value is a value, not a delete.
- `putIfAbsent` creates a key only if it does not exist, and returns `false`
  otherwise, whatever the stored value is. After a `delete` it can create the
  key again.
- `delete` removes a key. Deleting an absent key is not an error.
- `list(prefix)` returns every key that starts with `prefix` as a string, not as
  a path, so `list('a')` includes `ab`. Order is not defined. Replay nonces are
  never listed.
- `openScan(prefix)` returns a scan. Each `read(n)` inspects at most `n` entries
  and may return an empty page that is not the last. A key present for the whole
  scan comes back exactly once. A key written or deleted during the scan may or
  may not appear. A `read` after the last page returns
  `{ keys: [], done: true }`, and `close` may be called twice.

**Linearization.** Writes to one key happen in one order, as in the
conditional-write contract. When `put` calls race on one key, the key ends with
one writer's value, whole. When `putIfAbsent` calls race, exactly one returns
`true` and the key holds its bytes. A reader never sees part of a value. Nothing
is atomic across two keys.

**Durability.** On every backend except `MemoryBackend`, a write that resolved
is there after a restart, and so is a delete.

**Keys.** Any key the server builds must round-trip, including `/` at the end or
twice in a row, `.` and `..` segments, `%`, spaces and characters outside ASCII.
Backends limit length. `FileBackend` stores a key as a file name of at most 255
bytes, and S3 allows 1,024 bytes for the prefix and the encoded key together.

**Errors and unknown outcomes.** The plain methods throw a plain `Error` on
failure. They do not use `BackendError` yet. A throw from `put`, `putIfAbsent`
or `delete` is an unknown outcome. The write may or may not have happened, but
the key holds either the old value or the new one, never part of one. The caller
finds out by reading:

- After `put` failed, read the key. For a content-addressed key, writing the
  same bytes again is safe. A record that more than one writer updates must use
  `putIf` instead, as the conditional-write contract requires.
- After `putIfAbsent` failed, retry it. A `false` then means either another
  writer created the key or the first attempt landed. Compare the stored bytes
  with your own to tell which, as `HeadStore` already does.
- After `delete` failed, delete again.

| Outcome                                   | How the caller sees it   | What the caller does           |
| ----------------------------------------- | ------------------------ | ------------------------------ |
| The write happened                        | the call resolves        | Go on                          |
| `putIfAbsent` found the key               | resolves `false`         | Read the key and compare bytes |
| A write failed before changing anything   | throws                   | Read, then retry as above      |
| A write failed after the new value landed | throws                   | Read, then retry as above      |
| The key is too long for the backend       | throws `RangeError` (S3) | Fix the caller                 |

The caller cannot tell the third and fourth rows apart, which is why it reads.

## Conformance suites

`packages/persist/test/conformance.ts` holds two suites. Every backend runs
both, and a new backend adds one call of each and passes them before anything
uses it.

- `backendConformance(target)` checks the plain contract above.
- `conditionalWriteConformance(target)` checks `getVersioned` and `putIf`, as
  [backend-conditional-writes.md](backend-conditional-writes.md#conformance-suite)
  describes.

The plain suite checks absent keys, every byte value in a 256 KiB value, empty
values, copying in and out, replacement and delete, `putIfAbsent` before and
after a delete, awkward keys, exact prefix matching in `list` and `openScan`,
and a 60-key scan read 7 entries at a time. Under concurrency it runs 20 writers
racing `putIfAbsent` on one key (exactly one wins), 20 `put` calls racing on one
key (one value is left, whole), and concurrent puts and deletes of 40 keys (each
one takes effect). The racing values are 40 KB, so `DurableBackend` takes its R2
path.

A target lists the hooks its stores have. A test that needs a missing hook is
skipped, so a run shows what it left out.

- `restart` opens the same store again. The suite checks that every put,
  replacement, delete and `putIfAbsent` survives it.
- `breakWrites` makes `put` and `putIfAbsent` fail partway. The suite checks
  that both throw, the old value is still there whole, nothing was created, and
  the same writes succeed once repaired.
- `killDuringPut` runs one `put` of a 4 MiB value in a child process and sends
  it SIGKILL a few milliseconds after it starts, eight times. After each kill
  the key must hold the old value or the new one, whole.

| Target                | Plain suite hooks                         | Conditional suite hooks                     | Command                                                    |
| --------------------- | ----------------------------------------- | ------------------------------------------- | ---------------------------------------------------------- |
| `MemoryBackend`       | none                                      | none                                        | `moonx persist:test`                                       |
| `FileBackend`         | `restart`, `breakWrites`, `killDuringPut` | `restart`, `breakWrites`, `killDuringPutIf` | `moonx persist:test`                                       |
| `scoped(FileBackend)` | `restart`                                 | `restart`                                   | `moonx persist:test`                                       |
| `S3Backend`           | `restart`, `breakWrites`, `killDuringPut` | `restart`, `breakWrites`, `killDuringPutIf` | `moonx persist:test` with `THADDEUS_TEST_S3_*` set         |
| `DurableBackend`      | `restart`, `breakWrites`                  | `restart`, `breakWrites`                    | `bun --smol test test/durable-backend.test.ts` in `ee/hub` |

How each target breaks a write:

- `FileBackend` puts a regular file where its `.staging/` directory belongs, so
  every write fails before it publishes a file.
- `S3Backend` sends half of each PUT body. The signed payload hash no longer
  matches, and the store refuses the upload with
  `400 XAmzContentSHA256Mismatch`.
- `DurableBackend` sets a test flag. `put`, `putIfAbsent` and `putIf` upload a
  large value to R2, then throw before the SQLite row changes and remove the
  upload. Its scans run inside the Durable Object through the `scan` operation
  of the `/__test/backend` hook. The hub has no kill hook.

CI runs both suites on `MemoryBackend`, `FileBackend`, `scoped(FileBackend)` and
`S3Backend` (against MinIO) in the `check` job, and on `DurableBackend` in the
hub jobs.

On 2026-12-06, on one Linux machine with MinIO `RELEASE.2025-09-07T16-13-09Z` on
loopback, `moonx persist:test` passed 183 tests and skipped 10, the tests whose
hooks `MemoryBackend` and `scoped(FileBackend)` lack. The hub file passed 36
tests and skipped the 2 kill tests.

## Tools

All three commands read a stopped server's store: a data directory or an
`s3://bucket/prefix`. The `--s3-*` flags and credentials work as for `serve`.

| Command                                           | What it does                                                                                                                                            |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `thaddeus store-copy --from A --to B`             | Copies every key into an empty store, then reads both and compares every key (THA-16)                                                                   |
| `thaddeus store-inventory --store A [--out FILE]` | Reads every key and prints the count, the bytes and one digest. With `--out`, also writes each key with its size and SHA-256 to a new file              |
| `thaddeus store-verify --store A --against B`     | Reads both stores now (a dual read) and compares them key by key. Exits 0 on a match, or 1 naming up to 20 missing, extra and changed keys of each kind |
| `thaddeus store-verify --store A --against FILE`  | The same, against an inventory file instead of a second store                                                                                           |

Two stores hold the same records exactly when their digests are equal. The
digest is the SHA-256 of one line per key, in key order:
`<key as JSON>\t<size>\t<sha256>\n`. An inventory file that was cut short or
edited no longer adds up to its own digest, and `store-verify` refuses it.

`store-inventory` and `store-verify` refuse a directory that does not exist, so
a mistyped path cannot pass as an empty store. `store-inventory --out` refuses
to overwrite a file. Replay nonces are not listed, just as `store-copy` does not
copy them.

`inventoryBackend`, `compareInventories`, `parseInventory` and
`serializeInventory` in `@thaddeus.run/persist` do the work.

## Runbooks

These steps apply to a self-hosted server on `FileBackend` or `S3Backend`. Every
step that reads or copies a store needs the server stopped. After each copy,
wait 10 minutes before a server starts on it, because replay nonces are not
copied; [s3-backend.md](s3-backend.md#migration-directory-to-bucket) says why.

### Backup

1. Stop the server.
2. `thaddeus store-inventory --store /data --out backup-2026-12-06.inventory.json`
3. `thaddeus store-copy --from /data --to /backups/2026-12-06`, or use the
   platform's snapshot tools, or `aws s3 sync` for a bucket.
4. `thaddeus store-verify --store /backups/2026-12-06 --against backup-2026-12-06.inventory.json`
   must print `match`.
5. Start the server again. Keep the inventory with the backup.

A copy of a running server is not consistent, because a land writes several keys
one after another. Bucket versioning or replication keeps old versions of each
object, but not a consistent copy of the whole store.

### Restore into a clean environment

1. On the new machine,
   `thaddeus store-copy --from <backup> --to <empty dir or prefix>`.
2. `thaddeus store-verify --store <restored> --against <backup inventory>` must
   print `match`.
3. Wait until 10 minutes have passed since the last server on that store
   stopped.
4. Start `thaddeus serve` on the restored store.
5. As a user, clone a repository into an empty directory and compare
   `thaddeus log` with what users saw before. A second identity that had been
   granted access must be able to clone too.

Everything the server keeps is in the store. A server started with `--host` also
reads a development signing key from its `HOME`. Production uses KMS.

### Migration to another backend

1. Stop the server.
2. `thaddeus store-inventory --store /data --out before-migration.inventory.json`
3. `thaddeus store-copy --from /data --to s3://bucket/prefix/`
4. `thaddeus store-verify --store s3://bucket/prefix/ --against before-migration.inventory.json`
5. Wait 10 minutes, then start `thaddeus serve --s3 s3://bucket/prefix/`.
6. Clone a repository and compare its log. Keep `/data` untouched. It is the
   rollback.

### Rollback

There are two cases, and they are not equal.

**Copy the writes back.** Stop the server, run
`thaddeus store-copy --from s3://bucket/prefix/ --to /data-rolled-back` into an
empty directory, then
`thaddeus store-verify --store /data-rolled-back --against s3://bucket/prefix/`.
Wait 10 minutes and serve from `/data-rolled-back`. Nothing is lost.

**Start on the old store.** Every write made on the new backend is gone. Clients
notice: a checkout that saw a newer head refuses the older one with
`rollback: remote head chain is older than the local pin`. Do this only when
nothing was written after the migration.

### Observability

No backend emits metrics. An operator has these signals:

- `serve` exits at startup with the store's answer when it cannot reach a
  bucket.
- A failed request throws an error that names the operation and the key, and on
  S3 the HTTP status and S3 error code. The server logs errors from background
  work.
- A client that sees a rewound store fails with the rollback error above. That
  error means a restore or a rollback lost writes users had seen.
- `store-verify` after every copy gives a digest to record. A store's digest
  changes on every write, so compare digests only between copies of a stopped
  store.
- On S3, the bucket's own request, `4xx`, `5xx` and latency metrics. On ThadHub,
  `moonx hub:usage-check` counts R2 objects no row points at.

### Operator recovery

- **`store-verify` reports a mismatch.** Do not start a server on that copy.
  `missing` keys were not copied. `extra` keys came from somewhere else, such as
  a destination that was not empty or a server that was not stopped. `changed`
  keys differ in bytes. Copy again from the source into an empty destination
  with every writer stopped.
- **`store-copy` stops partway.** The destination holds part of the store.
  Delete it, or pick a new empty destination, and copy again. `store-copy`
  refuses a destination that already holds keys.
- **A client reports the rollback error.** The server serves an older store than
  that client saw. Find the newer store, the backend from before the rollback,
  and copy its writes back as above.
- **A killed writer.** Every backend leaves the old value or the new one.
  `FileBackend` can leave temporary files in `.staging/`. Delete them while no
  process uses the root.

## The drill

`bench drill` runs every runbook above against real `thaddeus serve` processes
and the compiled CLI, and checks what a user sees after each step:

```sh
CI= moonx bench:drill
CI= moonx bench:drill -- --s3 s3://bucket/drills/ --s3-endpoint http://127.0.0.1:9000
```

With `--s3` the migration goes to a fresh sub-prefix of that bucket, with
credentials from `AWS_*`. The bucket must exist. The result goes to `--out`, or
to `bench/out/drill-<date>-<commit>-<target>.json`, with each step's command
output. The command exits 1 if a step failed, and a failed run keeps its work
directory. `moonx bench:test-slow` also runs it, from source.

The drill has five phases. All its servers use one port, so checkouts keep their
server URL as they would keep a real hostname.

1. **Seed.** A server on a data directory. An owner creates `acme/web` and
   pushes twice, then grants a second identity, which pushes, and the owner
   lands it. A fresh clone's log and files become the reference.
2. **Backup.** Stop, inventory, copy, and verify the copy against the inventory.
3. **Restore.** Copy the backup into an empty directory, verify it against the
   backup's inventory, and start a new server on it. Both users, on new HOMEs
   with only their keys, clone and see the reference log and files. The owner
   pushes once more.
4. **Migrate.** Inventory, copy to a second directory or the bucket, verify,
   serve from it and compare a fresh clone. Then pull and push from the existing
   checkout.
5. **Rollback.** Copy the new backend back to an empty directory, compare both
   stores by reading them, serve it, check that the writes from phase 4 are
   there, and push again. Then serve the store from before the migration. Check
   that a fresh clone shows the older history, and that the checkout which saw
   the newer writes refuses it with the rollback error.

### Recorded runs

Both runs were on 2026-12-06 on one Linux machine, client and server on
loopback, from the working tree of the change that added this page.

| Migration target                                     | Steps passed | Time   | Keys backed up | Keys rolled back | Rollback error seen |
| ---------------------------------------------------- | ------------ | ------ | -------------- | ---------------- | ------------------- |
| A second data directory                              | 32 of 32     | 11.7 s | 25             | 37               | Yes                 |
| MinIO `RELEASE.2025-09-07T16-13-09Z`, a fresh prefix | 32 of 32     | 11.2 s | 25             | 37               | Yes                 |

In both runs the restored store matched the digest of the backup's inventory,
every fresh clone matched the expected log and files, and the server on the old
store answered the newer checkout with
`error: rollback: remote head chain is older than the local pin`.

## The production gate

No production backend switches until a clean restore and a rollback have been
observed and recorded on the platform being switched to. For each deployment:

- **A self-hosted server moving to S3.** Run `moonx bench:drill -- --s3` against
  a prefix of the production bucket, then follow the runbooks with the real
  store. The recorded runs above used MinIO on loopback, not AWS S3 or R2, so
  they do not clear a switch to either.
- **ThadHub's DurableBackend.** Not covered here. Its backup is Durable Object
  point-in-time recovery, which restores SQLite rows but not R2, so a restored
  row can point at an R2 object deleted after the restore point
  ([backend-conditional-writes.md](backend-conditional-writes.md#backup-and-restore)).
  Local workerd cannot run that drill. Its storage answers "This Durable
  Object's storage back-end does not implement point-in-time recovery." The
  drill needs a Cloudflare account and belongs to THA-129 (clean-environment
  restore and disaster recovery) and THA-108 (the move to AWS with a verified
  rollback). Until it is recorded, ThadHub keeps its current backend.
- **SQLite (THA-17) or more than one trusted-service process (THA-68).** Each
  passes both conformance suites first, then the drill. `thaddeus serve` still
  refuses to start beside another running server on its store
  ([node-guard.md](node-guard.md)).
