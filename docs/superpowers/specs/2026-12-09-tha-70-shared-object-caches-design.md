# THA-70 shared object caches and versioned derived caches

**Date:** 2026-12-09 **Status:** Implemented in `@thaddeus.run/cache` and
`@thaddeus.run/migrate` **Issue:**
[THA-70](https://linear.app/thaddeus-run/issue/THA-70) (GitHub
[#124](https://github.com/thaddeus-run/thaddeus/issues/124)) **Verification:**
[`docs/tha-70-verification.md`](../../tha-70-verification.md)

## Intent

A workspace points at an immutable base revision and stores only what it
changed, so a thousand workspaces over one base read the same files. Today each
of those reads goes to the durable backend, and on S3 each read is a round trip
([cold reads are the cost](../../s3-backend.md#cold-reads-are-the-cost)).

THA-70 adds a cache a host puts in front of its backend for immutable objects
only. Every workspace, agent and credential on one node reads through it, so a
file one of them fetched is served to the next from memory or local disk. It
also adds a cache for results computed from immutable content, keyed by the
version of the code that computed them.

| Criterion                                                                                                | Where                                                                                     |
| -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Separate immutable objects from mutable heads, policies and semantic projections                         | Section 1: the object cache keeps only what its verifier binds to a name; derived keys    |
| Encrypted storage and authorized plaintext processing; no tenant scope or keys in shared cache responses | Sections 6 and 7: sealed disk entries, per-tenant names, authorization before and after   |
| Bound disk and memory, deduplicate fetches, recover incomplete objects safely                            | Section 4: byte budgets, one fill per name, staging cleanup and checks on every disk read |
| Corruption, eviction, cache failure, revocation, second tenant; origin traffic and warm and cold latency | Section 5 and the [verification document](../../tha-70-verification.md)                   |

## Non-goals

- ThadHub wiring. The hosted product is separate work. A Durable Object has no
  local disk, but it can use the memory tier.
- CDN delivery (THA-122) and authorized object delivery to clients (THA-119 to
  THA-121). This design covers what one node caches for itself.
- The keyless server. Its `MemoryStore` loads every object at open, and its
  `Store` interface reads objects synchronously. Making those reads lazy changes
  `store`, `log`, `platform` and `server`, and is its own change.
- Two processes sharing one cache directory. A directory has one owner process,
  as a `FileBackend` root has.
- Sharing cache entries between tenants. Section 6 says why.
- A caller for `DerivedCache`. No core read path computes anything from content
  yet. The semantic model (THA-36) and indexed queries (THA-42) are its first
  users.
- Caching mutable records. Section 8 shows they are now the larger part of a
  served read's cost; that is THA-68's coordination work, not a cache's.

## 1. Three kinds of stored data

| Kind             | What it is                                                                    | In the shipped layout                                                                                                                                                                                                        | Cached by      |
| ---------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| Immutable object | Bytes whose name fixes them: a content address, or a record that names itself | trusted `content/<path digest>/<content id>`, `revision/<revision>`; keyless `obj/<id>`, `op/<id>`; migration `evidence/`                                                                                                    | `ObjectCache`  |
| Mutable record   | A record a later write replaces, or whose absence means something             | keyless `view/`, `head/`, `current/`, `cap/`, `pending/`, `recall/`, `grant/`, `revoked/`, `meter/`; `authority/policy/`, `revocation/`, `head/`, `attempt/`, `veto/`, `key/`; migration `state/`, cursors, consents; nonces | nothing        |
| Derived result   | Output of a versioned function of immutable inputs                            | file facts, patches, a symbol graph, a search index                                                                                                                                                                          | `DerivedCache` |

Two rules keep the kinds apart in code rather than by convention.

1. `ObjectCache` fills only from the origin and keeps only bytes its `verify`
   function accepts for the name. A verifier binds bytes to a name, so it
   refuses a mutable record, and the cache throws `unverified` instead of
   keeping it. No method puts bytes in. `verifyTrustedObject` in
   `@thaddeus.run/migrate` accepts the two trusted-format kinds above and
   refuses every other key; a test runs it over every key a migration writes.
2. A `DerivedCache` key names its inputs only as 64-character content addresses.
   A head, a view or a policy cannot be an input. A caller that wants a
   projection of a head reads the head from the origin, resolves it to a
   revision, and derives from that.

Deletion is not mutation. Garbage collection, rollback or tenant deletion can
delete an immutable object. Section 5 covers what a cache does then.

`get` answers "what are this object's bytes", never "does it exist now". Code
that needs the second answer, such as `Migrator.putMany` skipping a file already
sealed, reads the origin.

## 2. The object cache

```ts
const objects = await ObjectCache.open({
  source: (name) => backend.get(name),
  verify: verifyTrustedObject,
  memoryBytes: 256 * 1024 * 1024,
  disk: { dir: '/var/cache/thaddeus/objects', maxBytes: 8 * 1024 ** 3, cipher },
});
const migrator = new Migrator({
  authority,
  custody,
  backend,
  contentCache: objects,
});
```

`get(name)` looks in memory, then joins a fill already running for the name,
then starts one. A fill reads the disk tier and, on a miss, calls `source`. It
runs `verify` on what either returns. Bytes from the source that fail are not
kept, and `get` throws `CacheError` `unverified`. A disk entry that fails is
deleted and the fill goes to the source. `undefined` from the source is returned
and not kept, because the object can be written later.

Every caller gets its own copy. A caller that edits its copy cannot change what
the next caller reads.

An object larger than `maxObjectBytes` (default 64 MiB) is returned and not
kept.

`evict(name)` drops a name from both tiers and keeps a fill already running for
it from storing its result. The migrator calls it when cached bytes turn out
unusable (section 7).

## 3. The derived cache

```ts
const facts = await derived.get(
  {
    partition: tenant,
    deriver: { name: 'file-facts', version: 2 },
    inputs: [contentId],
  },
  async () => encode(fileFacts(await read(contentId)))
);
```

A key names its partition, the deriver and its version, the inputs as content
addresses, and optional parameters as a string. The cache hashes them, with a
domain prefix, into one entry id. The inputs never change and the version fixes
the code, so a result never needs invalidating. Raising `version` when the
derivation changes gives every key a new id. Entries under the old version are
never read again and age out under the byte budget.

`compute` runs once per key at a time. A failure is not kept; every waiter gets
the error, and the next `get` computes again.

The partition is whose data this is, normally the tenant. It is part of the
entry id and never part of a response.

## 4. Tiers, bounds and recovery

**Memory** is a least-recently-used map with a byte budget. A hit moves the
entry to the young end. A fill that would pass the budget evicts from the old
end first. `memoryBytes: 0` turns it off.

**Disk** holds one file per entry at `<dir>/v1/<first two hex>/<entry id>`. The
entry id is a blake3 hash, so no tenant, repository or path appears in a file
name. A disk tier needs a `CacheCipher`, and every payload on disk is sealed by
it. A file is a 64-byte header and the sealed payload:

| Bytes  | Field                                   |
| ------ | --------------------------------------- |
| 0..4   | `THC1`                                  |
| 4      | kind: 1 object, 2 derived               |
| 5..8   | zero                                    |
| 8..24  | the cipher's fingerprint                |
| 24..56 | the entry id                            |
| 56..64 | the sealed payload's length, big-endian |

Bytes 0 to 56 are bound into the seal, so a file moved under another entry's
name, or relabelled as the other kind, does not open.

A write goes to `<dir>/v1/staging/` and is renamed into place, so a reader sees
a whole file or none. A process killed mid-write leaves a staging file. `open`
deletes every staging file, indexes the entry files by modification time, and
evicts the oldest until the directory is within `maxBytes`. A disk hit updates
the file's modification time in the background, so recency survives a restart
roughly.

A read checks magic, kind, entry id and length before it opens the payload, and
the seal authenticates the rest. A file that fails is deleted and counted as
`corrupt`. A file sealed under another fingerprint is deleted and counted as
`stale`, which is what a directory looks like after the host changes its cache
key. The cache writes no `fsync`: a file a crash cut short fails its length
check or its seal, and is read again from the origin.

The disk budget counts header and payload. A write reserves its space and evicts
before it starts, and a write that the reservations of writes already running
leave no room for is dropped, so writes in flight together cannot pass the
budget. At most `WRITE_QUEUE_BYTES` (64 MiB) of payload waits to be written at
once, outside the memory budget; a write past that is dropped too, except that
one entry larger than the cap is written when nothing else waits. A dropped
entry is written on a later miss. An entry larger than the budget is not
written.

`open` writes its process id to a staging file and links it into place as
`<dir>/lock`, so a lock is never seen empty, and refuses a directory this
process already has open, under any path to it. A lock naming a live process
refuses with `CacheError` `locked`. A dead process's lock is taken over, and so
is one naming this process's own id while this process does not have the
directory open, as after a container restart that reuses the id. Two processes
taking over one stale lock at the same instant can both succeed, and process ids
belong to a pid namespace, so two containers that share one cache volume and
both run as pid 1 take over each other's lock. The lock guards against a second
server started by mistake on one host; give each container its own cache
directory. `close` waits for writes in flight and removes the lock.

## 5. Failures

| Event                                                   | What happens                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A disk entry's bytes rot or are cut short               | The length check or the seal fails. The file is deleted, `corrupt` counts it, and the fill reads the origin.                                                                                                                                                                                                                                                                                              |
| A disk entry is replaced by another entry's file        | The entry id in the header, bound into the seal, fails. Same as above.                                                                                                                                                                                                                                                                                                                                    |
| The cache key changes                                   | Every entry's fingerprint differs. Each is deleted as `stale` when read.                                                                                                                                                                                                                                                                                                                                  |
| The origin returns bytes that fail `verify`             | Nothing is kept. `get` throws `unverified`, and the next `get` asks the origin again. The migrator then reads the backend itself and refuses as it would without a cache.                                                                                                                                                                                                                                 |
| The disk tier fails (full disk, I/O error, removed dir) | The read or write is counted in `errors` and skipped. `get` answers from the origin.                                                                                                                                                                                                                                                                                                                      |
| The origin fails                                        | `get` rejects with the origin's error for every waiter of that fill. Nothing is kept.                                                                                                                                                                                                                                                                                                                     |
| The process dies mid-write                              | A staging file remains. The next `open` deletes it and counts it in `recovered`.                                                                                                                                                                                                                                                                                                                          |
| Memory or disk budget reached                           | The least recently used entries go first. `evictions` counts them.                                                                                                                                                                                                                                                                                                                                        |
| The origin deletes an object the cache holds            | The cache can serve it until eviction. Callers reach objects through mutable records read from the origin, so a rolled-back repository is refused first. `readContent` is the exception: it takes a content id the caller holds, so after a rollback and a new cutover a warm cache can open content the rollback deleted for a caller that supplies its id. ThadHub takes those ids only from `changes`. |
| A credential is revoked while its files are warm        | The migrator checks the authorization before it asks the cache, and key custody checks it again before plaintext leaves. The revoked caller gets nothing.                                                                                                                                                                                                                                                 |

## 6. Tenants, keys and what a response holds

A response from either cache is the bytes of one object or one derived result.
It holds no tenant, grant, credential or key. The caches never see a data key:
trusted content stays sealed in the object cache, and key custody opens it after
the cache answers.

No caller can write into the object cache, so no tenant can plant bytes another
tenant reads. Bytes enter only from the origin and only past the verifier.

Entries are not shared between tenants. The trusted format files content under
`trusted/<tenant>/...` and seals it under that tenant's data key and path, so
two tenants holding the same file have different names and different bytes. The
derived cache puts the partition in every entry id. Sharing would save memory,
but a tenant could then learn from a fast answer that another tenant holds a
given file. For a small file with guessable contents, such as a configuration
file with a short secret, that is a disclosure. Not sharing costs one copy per
tenant.

Tenants on one node still share the byte budget. One tenant's reads can evict
another's entries, and a tenant could notice that from a slower answer. That
tells it the node was busy, not what another tenant holds. Per-tenant budgets
are future work.

Memory holds entries as the origin returned them. For trusted content that is
sealed ciphertext; a derived result may be plaintext-derived, as any authorized
plaintext processing is in memory. Disk always holds them sealed by the cache
key. `LocalCacheKey` seals with XChaCha20-Poly1305 under 32 bytes the host keeps
outside the cache directory. A hosted deployment backs `CacheCipher` with its
KMS, as it does the root key.

## 7. The trusted service reads through the cache

`MigratorOptions.contentCache` takes any object with `get(name)` and
`evict(name)` (`TrustedObjectCache`), normally an `ObjectCache` over the
migrator's own backend with `verifyTrustedObject` as its verifier. It accepts:

- `trusted/<tenant>/<repo digest>/content/<path digest>/<content id>` holding a
  version 1 content record whose path hashes to the name's path digest and whose
  content id is the name's;
- `trusted/<tenant>/<repo digest>/revision/<revision>` holding a version 1
  revision record whose entries hash to the revision id.

Reads that serve a caller go through it: `read`, `readAt`, `snapshot`, `treeAt`,
`readContent`, `changes`, and `facts` when it opens a file uploaded without
facts. Steps that check the origin do not: `putMany`'s existence check,
`verify`, `export`, `cutover` and the patch steps. A migration must prove the
backend holds every file, and a cache that still held a deleted file would hide
its loss.

The order of a served read:

1. The authorization is checked to be live. A revoked credential stops here,
   before the cache is asked.
2. The repository's migration state is read from the backend. A repository not
   cut over is refused.
3. The revision and the sealed record come from the cache.
4. Key custody checks the authorization again, writes the audit record, opens
   the record under the tenant's data key for this path, and checks once more.
5. The plaintext must hash to the content id the revision names.

If step 4 or 5 fails because of the record (it does not decrypt, its seal is
malformed, or it names other content), the migrator evicts it and repeats steps
3 to 5 once from the backend. A second failure is the backend's and is thrown. A
cache that fails outright, such as one whose `get` throws, is skipped, and the
read goes to the backend. Key custody audits the failed first open, so the audit
log shows a `plaintext.read` deny with `decrypt_failed` before the `allow` of
the read the backend served.

## 8. Measurements

`bench cache` (`CI= moonx bench:cache`) builds a migrated repository and has N
agents read every file of its head through the trusted service: with no cache,
with a cold cache, with a warm memory tier, after a restart with a warm disk
tier, and with no cache again. It counts origin gets and bytes, and times every
read. It then times the object fetch alone in the same four states. The
[verification document](../../tha-70-verification.md) has the runs on
`FileBackend` and MinIO. No figure there is a target.

## 9. Limits

- One process per cache directory. Two server nodes each have their own cache.
- No negative caching. A name the origin lacks costs an origin read every time.
- Recency after a restart is approximate, from modification times.
- A shared budget makes eviction visible to tenants as timing (section 6).
- A deleted object stays served by the cache, until evicted, to callers that
  already hold its name and pass authorization.
- A served read still lists and reads the repository's migration state from the
  backend, twice. On `FileBackend` a list walks every key in the store, so that
  cost grows with the store. Section 8's runs show it is now most of a read.
