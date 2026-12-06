# @thaddeus.run/persist

Durable backends for **Thaddeus** — the cold tier behind the in-memory hot
cache.

A `Backend` is a tiny async key→bytes store (`@thaddeus.run/store`).
`FileBackend` writes each key to a percent-encoded file (atomic temp+rename);
`MemoryBackend` is a `Map` for fast deterministic tests;
`scoped(backend, prefix)` namespaces a backend so one store can hold many repos.
Give one to a `Store`/`OpLog` (or `Platform.createDurable`/`openDurable`) and a
repo survives a restart.

`MemoryBackend` scans advance a map iterator without copying the remaining
keyspace. `FileBackend` scans use `opendir()` and close directory handles on
completion or explicit cleanup. Compatibility `list()` calls drain the scan.

Both backends also implement the atomic `ReplayNonceBackend` contract.
`MemoryBackend` uses a bounded map/min-heap. `FileBackend` stores versioned
expiry records below the dedicated `.replay-nonces-v1/` directory, which normal
`Backend.list()` never enumerates. The server derives each filename as a
domain-separated BLAKE3 digest of the signer/nonce tuple, so raw identities and
nonces never reach persistence.

`FileBackend` lazily rebuilds its bounded nonce index with streaming directory
iteration after restart. Malformed records and stores beyond the 1,000,000 hard
maximum fail closed. New records are written through staging and atomically
hard-linked into place before the signed request may mutate application state;
expired records are removed from the min-heap only after their exact expiry
boundary.

Both backends also implement `ConditionalBackend`: `getVersioned` reads a value
with its version, and `putIf` writes only when the key is still absent or still
has the version the caller read. `MemoryBackend` gives every write a new
version. `FileBackend` uses the SHA-256 of the bytes and orders the writes to
each key through a queue shared by every `FileBackend` over the same root in one
process. Both declare `conditionalWrites: 'process'`.
[docs/backend-conditional-writes.md](../../docs/backend-conditional-writes.md)
is the contract, and `test/conformance.ts` is the shared suite every backend
runs.

`S3Backend` keeps every key as one object in an S3-compatible bucket (AWS S3,
Cloudflare R2, MinIO), signed with SigV4 through `aws4fetch`. `putIf` uses the
store's own `If-Match` and `If-None-Match` checks, so its conditional writes are
`shared` between every client of the bucket, and the version is the object's
ETag. `copyBackend` copies every key of one backend into an empty one and
compares them, which is how a server moves between a directory and a bucket.
[docs/s3-backend.md](../../docs/s3-backend.md) is the operator's guide.

`inventoryBackend` lists every key of a store with its size and SHA-256 and one
digest over them, and `compareInventories` names the keys two inventories
disagree on. `thaddeus store-inventory` and `thaddeus store-verify` use them to
check a backup, a restore or a migration. Every backend passes two shared suites
in `test/conformance.ts`: `backendConformance` for the plain methods and
`conditionalWriteConformance` for `putIf`.
[docs/backend-recovery.md](../../docs/backend-recovery.md) is the contract for
the plain methods and the recovery runbooks.

> **Status: spike.** `FileBackend` coordinates replay consumption and
> conditional writes in one server process. Cross-node linearizability and the
> SQLite and S3 backends remain deferred to P14.
