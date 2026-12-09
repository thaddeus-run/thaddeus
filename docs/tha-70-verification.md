# THA-70 verification — December 9, 2026

Implementation: [THA-70](https://linear.app/thaddeus-run/issue/THA-70) /
[GitHub #124](https://github.com/thaddeus-run/thaddeus/issues/124). Design:
[the THA-70 spec](superpowers/specs/2026-12-09-tha-70-shared-object-caches-design.md).
Branch `tha-70-shared-object-caches`, based on `3cd22e8`. Toolchain: the
repository's pinned Bun 1.3.14 and moon, with `AGENT=1`. Machine:
`kvm-epyc-rome-4vcpu` (4 vCPU AMD EPYC Rome, 7 GB RAM, ext4 disk).

`ObjectCache` and the migrator's `contentCache` are library APIs with no route
yet, as `Authority.land` was. The user path here is a host process that runs the
trusted service (`Authority`, `KeyCustody`, `Migrator`) over a real backend and
serves agents' reads of a cut-over repository, as ThadHub's Durable Object or a
future server route would. Everything below was observed in this session.

## The suites

```bash
export AGENT=1
moonx cache:test       # 40 pass, 0 fail (new package)
moonx migrate:test     # 145 pass, 0 fail (136 before this change)
moonx authority:test   # 144 pass, 0 fail
moonx bench:test       # 147 pass, 0 fail
moonx cache:typecheck migrate:typecheck bench:typecheck hub:typecheck authority:typecheck   # clean
moon run root:format root:lint   # 0 errors after `moon run :build`
```

ThadHub's own tests run in workerd and were left to CI. ThadHub builds its
`Migrator` without a `contentCache`, so its reads take the path they took
before, and the 136 migrate tests that predate this change pass unchanged.

`migrate:test` failed once in this session before `moon run :build`:
`test/real-path.test.ts` compiles the CLI, which imports `@thaddeus.run/trust`,
and `migrate`'s `moon.yml` does not list `trust:build`. After building `trust`
it passed. That gap predates this branch and is left alone.

## Real user path: many agents, one revision

`packages/migrate/test/cache.test.ts` migrates a real keyless repository (24
files, published through the shipped client and server) into a trusted service
and has six agents read every file at the head through `Migrator.readAt`.

- Without a cache the backend served 144 content gets and 144 revision gets, two
  per read.
- With one shared `ObjectCache` and the agents reading at once, the backend
  served 24 content gets and 1 revision get, through the cache. The migrator
  itself asked the backend for no content or revision. Every other lookup was a
  memory hit or joined a fill in flight, and every agent read the right bytes.
- The migration state was still read from the backend on every read, at least
  144 times. Mutable records do not go through the cache.

## Restart recovery and disk failures

| Scenario                                                                                          | Observed                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Service and cache reopened in the same process over a `FileBackend` and cache dir, same cache key | The reopened service read all 24 files and the revision from disk: 0 origin fetches, 48 disk hits with memory off. The separate-process case is the `SIGKILL` row below.                                                                                                                                                             |
| One byte of one entry flipped on disk, then a restart                                             | `corrupt` 1, one origin fetch, every read correct.                                                                                                                                                                                                                                                                                   |
| A flipped byte, a cut-short file, one entry's file over another                                   | `corrupt` 3, three origin fetches, all three objects right, and on the next restart all three read from disk again.                                                                                                                                                                                                                  |
| A new cache key                                                                                   | The old entry is deleted as `stale` and fetched again.                                                                                                                                                                                                                                                                               |
| The cache's `v1` directory deleted while running                                                  | Every read answered from the origin; `errors` counted the failed disk work.                                                                                                                                                                                                                                                          |
| Staging directory made read-only                                                                  | The read answered from the origin, `errors` 1.                                                                                                                                                                                                                                                                                       |
| A process killed with `SIGKILL` mid-write                                                         | `test/process.test.ts` runs a filling process, stops it with `SIGSTOP` while a write sits in staging, then kills it. Three runs, each leaving one unfinished staging file. A new process took over the dead lock, deleted the staging file, served every finished entry from disk and fetched the rest from the origin, `corrupt` 0. |
| A second open of a live cache directory                                                           | Refused with `locked`. A lock naming a dead process was taken over, and so was a lock naming this process's own id that this process did not hold, as a restarted container leaves.                                                                                                                                                  |
| Twelve misses at once against a 4-entry disk budget                                               | Bytes on disk stayed within the budget; writes the running ones left no room for were dropped.                                                                                                                                                                                                                                       |
| 24 misses of 4 MiB at once                                                                        | 16 were written: `WRITE_QUEUE_BYTES` (64 MiB) bounds what waits to be written.                                                                                                                                                                                                                                                       |
| An entry evicted while its first write was held mid-seal                                          | The next miss wrote it again; the cancelled write did not block it.                                                                                                                                                                                                                                                                  |
| A disk budget of 4 entries, 10 objects read                                                       | 4 entries on disk, 6 evictions, bytes on disk within the budget; on reopen with a budget of 2, the two oldest by file time went.                                                                                                                                                                                                     |

## Second identity and second tenant

- Tenants `acme` and `beta` each migrated a repository named `web` holding the
  same `config/app.env` with the same bytes. With one shared cache, acme's read
  fetched only `trusted/acme/...` names and beta's read then missed and fetched
  only `trusted/beta/...` names: four origin fetches, no entry shared.
- A beta credential asking for an acme-only path got `not_in_evidence`, and the
  cache was never asked for an acme name during beta's reads.
- The bytes the cache returned for acme's file contain neither `acme`, `beta`,
  the file's plaintext nor the service's root key bytes, raw, hex or base64.
- No cache directory file name or file content contains the tenant, the path or
  the plaintext (`disk.test.ts`, `derived-cache.test.ts`).

## Revocation and rollback

- An agent read a file, warming the cache, then revoked its own DID. Its next
  read was refused with `revoked` before the cache was asked (the cache's hit
  and miss counts did not move). Another agent's read of the same file was then
  a memory hit.
- A fake cache that revokes the credential while it answers: key custody refused
  with `revoked`, and the migrator evicted nothing and did not read again.
- After `rollback`, `readAt` and `readContent` got `wrong_state` with a warm
  cache, and the cache was not asked.
- With the cache warm, a content record deleted from the backend made `export`
  fail with `incomplete`. Steps that prove what the backend holds do not read
  the cache.

## Bad cache answers

A fake cache handed the migrator bad records. Ciphertext with one bit flipped:
the migrator evicted it and read the backend, and the caller got the right
bytes. Another file's record under this name: the same. A cache whose `get`
throws: the read went to the backend.

`verifyTrustedObject` was run over every key one migration wrote. It accepted
exactly the keys of the form
`trusted/acme/<repo digest>/content/<path digest>/<content id>` and
`trusted/acme/<repo digest>/revision/<revision>`, and refused `authority/head`,
`authority/policy`, `authority/key`, `migrate/acme` and every other key. A
content record edited to name another path, and a revision with one entry
removed, were refused under their names.

## Each guard is needed

A script broke one guard at a time in `packages/cache/src` and
`packages/migrate/src` and ran the suites. All 27 mutations failed at least one
test: the served-only cache, evict-and-retry, retry only on record failures, the
verifier's key match, path digest and revision hash, the snapshot reading
through the cache, verification of origin bytes and of disk bytes, one fill per
name, copies on a memory hit, `evict` stopping a fill in flight, the fingerprint
check, the header bound into the seal, staging cleanup, disk eviction, the lock,
disk read errors as misses, least-recently-used order, derived inputs as content
addresses, the partition in the derived id, and the six review fixes below. The
first pass left four alive (unserved reads using the cache, retry on any
authority error, uncopied memory hits, unverified disk bytes) and missed one
whose pattern did not match the source; a test was added for each survivor, and
the second pass, with the pattern fixed, failed all five.

## Review findings fixed

Sol was not reachable: the Codex provider is disabled in T3. An independent
Claude reviewer, given the diff and not this document, found no blocker and two
bugs in the disk tier, both reproduced with its own script:

- Writes running at the same time could put the disk well past its budget: 12
  misses at once against a 4-entry budget left 12 entries. A write the running
  ones leave no room for is now dropped.
- A stale lock naming this process's own id counted as live, so a container
  restarted with the same id after a crash could not open its cache. Such a lock
  is now taken over unless this process has the directory open.

From its smaller points: a write cancelled by `evict` no longer keeps the next
write of that entry from starting; a shard directory deleted while running is
created again on the next write; what waits to be written is capped at 64 MiB;
and the design now states that `readContent` can open content a rollback deleted
from a warm cache for a caller that supplies its id, and that a cached record
that fails to open leaves a deny in the audit log before the served read's
allow. A second round approved those fixes and raised three more small points,
all addressed: the own-id lock check now keys on the directory's real path, so a
symlink cannot open a directory this process holds a second time; one entry
larger than the write queue is still written when nothing else waits; and the
design says the lock does not guard two containers that share a volume and both
run as pid 1.

Macroscope then reviewed the pull request and raised seven points, all fixed.
`ObjectCache` and `DerivedCache` copied results with `slice`, which on a Node
`Buffer` returns a view, so a source or deriver that returns a `Buffer` would
have let a caller edit the cached bytes; both now copy into a plain
`Uint8Array`. Two opens of one directory at once in one process could both
succeed, and another process could read a lock before its id was written; a
directory is now claimed in this process before the first await, and the lock is
linked into place whole. Two `close` calls now share one close, so the lock is
removed once. A disk entry over a smaller `maxObjectBytes` is returned and
dropped. A write of an entry now waits for a cancelled write of the same entry
to end, so the cancelled one can never delete the newer file; Macroscope's
follow-up showed a first, narrower guard still left that race open. In the
bench, a `--size` below the first line's length and an `--s3` prefix without a
trailing slash both work now: a run with `--size 8` against
`s3://thaddeus-test/tha70check` completed, and every key it wrote was under
`tha70check/cache-.../`.

Each code fix in the cache has a test that failed without it, except two timing
races (two `close` calls, a lock read while being written) that the tests cannot
line up; those fixes were checked by reading. The measurements below were taken
at `64ac0ac`, before these fixes; no run reached the disk budget or the write
queue cap, and the sources return plain `Uint8Array`s, so the fixes do not
change those runs.

CodeRabbit then raised twelve points. Two were already fixed: the `Buffer`
copies, and the cancelled-write race, closed by chaining a write behind a
cancelled one. Fixed now: an evicted entry whose file cannot be removed goes
back into the index and the budget, and the write that needed its room is
dropped; a zero memory budget keeps nothing, not even an empty result;
`DerivedCache` drops a disk result over a smaller `maxEntryBytes` as
`ObjectCache` does; a disk payload is copied out of whatever the cipher
returned; the migrator reads the backend even when the cache's `evict` rejects;
the bench passes `AWS_SESSION_TOKEN`; and this document's wording on the
in-process reopen, the accepted key shapes and the warm disk pass. Each of the
four code fixes with a test failed it without the fix. Declined: closing the
bench's caches when a pass throws, since the bench is one process that exits on
the error.

## Origin traffic and latency

`bench cache` (`CI= moonx bench:cache`), at commit `64ac0ac`: 8 agents read
every file of a 200-file revision, each file 4,096 bytes, through
`Migrator.read`, 1,600 reads per pass. The agents run at once; each agent's
reads run one after another. Passes ran in the order listed, over one store.
Results:
[`FileBackend`](../bench/results/kvm-epyc-rome-4vcpu/tha-70-cache-2026-12-09-filebackend.json)
on the ext4 disk, and
[MinIO](../bench/results/kvm-epyc-rome-4vcpu/tha-70-cache-2026-12-09-minio.json)
(the release CI uses, `RELEASE.2025-09-07T16-13-09Z`) on loopback with its data
on tmpfs. The disk tier was on the ext4 disk in both.

Through the trusted service:

| Pass        | Backend     | Origin gets | Content and revision gets | Origin bytes | Read p50 | Read p95 |
| ----------- | ----------- | ----------- | ------------------------- | ------------ | -------- | -------- |
| none        | FileBackend | 6,400       | 3,200                     | 37,512,000   | 109.6 ms | 163.5 ms |
| cold        | FileBackend | 3,401       | 201                       | 2,132,709    | 130.0 ms | 164.5 ms |
| warm memory | FileBackend | 3,200       | 0                         | 969,600      | 143.5 ms | 181.6 ms |
| warm disk   | FileBackend | 3,200       | 0                         | 969,600      | 159.5 ms | 203.1 ms |
| none again  | FileBackend | 6,400       | 3,200                     | 37,512,000   | 183.6 ms | 219.7 ms |
| none        | MinIO       | 6,400       | 3,200                     | 37,512,000   | 32.6 ms  | 47.6 ms  |
| cold        | MinIO       | 3,401       | 201                       | 2,132,709    | 33.9 ms  | 49.2 ms  |
| warm memory | MinIO       | 3,200       | 0                         | 969,600      | 42.6 ms  | 64.8 ms  |
| warm disk   | MinIO       | 3,200       | 0                         | 969,600      | 55.0 ms  | 73.2 ms  |
| none again  | MinIO       | 6,400       | 3,200                     | 37,512,000   | 67.9 ms  | 86.2 ms  |

The cold pass fetched each of the 200 files and the revision once: 201 misses,
with 68 (FileBackend) and 86 (MinIO) lookups joining a fill already running. The
warm disk pass reopened the cache in the same process with an empty memory tier:
201 lookups read from disk, and the rest were memory hits (2,790 on FileBackend,
2,999 on MinIO) or joined a disk read already running (209 on FileBackend, none
on MinIO). Origin bytes fell from 37.5 MB to 2.1 MB cold and to 0.97 MB warm;
what remains is the migration state, read twice per read.

These end-to-end latencies do not show the cache's effect. The no-cache pass run
last was slower than every cached pass on both backends, with the same origin
counts as the first. Something grows with the store between passes: each read
writes an audit record. On `FileBackend` a CPU profile of a one-agent run showed
`readdir` at 3.2 s of 8.0 s sampled: `Migrator.status` lists the repository's
state prefix twice per read, and `FileBackend.list` walks every key in the
store. On MinIO the drift is the same shape; I did not profile it. That listing
is now most of a served read's cost, and is mutable-state work outside this
change (spec section 9).

The object fetch alone isolates the cache: each agent gets all 202 content and
revision records, 1,616 gets per pass, with no authorization, state lookup or
decryption.

| Pass        | Backend     | Origin gets | Get p50  | Get p95  |
| ----------- | ----------- | ----------- | -------- | -------- |
| origin      | FileBackend | 1,616       | 0.144 ms | 0.205 ms |
| cold        | FileBackend | 202         | 0.228 ms | 0.416 ms |
| warm memory | FileBackend | 0           | 0.022 ms | 0.057 ms |
| warm disk   | FileBackend | 0           | 0.152 ms | 0.210 ms |
| origin      | MinIO       | 1,616       | 3.034 ms | 5.700 ms |
| cold        | MinIO       | 202         | 1.917 ms | 4.700 ms |
| warm memory | MinIO       | 0           | 0.022 ms | 0.057 ms |
| warm disk   | MinIO       | 0           | 0.172 ms | 0.588 ms |

The warm disk pass keeps the memory tier on, so its median is a figure for the
pass, not the cost of one disk hit: each object's first get reads disk, and the
other agents' gets of it join that read or hit memory. On MinIO that pass's
median was 0.172 ms against 3.03 ms from the origin, and the warm memory pass,
all memory hits, 0.022 ms. On `FileBackend` the warm disk pass was about as fast
as the origin (0.152 ms against 0.144 ms): a disk hit reads a file, as
`FileBackend` does, and also opens a seal. A first run earlier in the session,
from the same code before lint fixes in the bench script, gave the same origin
counts and medians of the same order: on MinIO 2.93 ms from the origin, 1.63 ms
cold, 0.029 ms from memory and 0.184 ms from disk.

## Not verified here

- ThadHub. No hosted path uses the cache yet, and its workerd tests were left to
  CI.
- AWS S3 or R2. MinIO ran on loopback, so its round trip is far shorter than a
  real bucket's.
- Two processes sharing one cache directory at the same instant. The lock
  refuses a second live owner on one host; a simultaneous takeover of a stale
  lock, and two containers sharing a volume as the same pid, are documented
  gaps.
- `DerivedCache` on a real path. Nothing derives at read time yet; its tests are
  unit and restart tests.
- Long-running eviction under a shared budget with many tenants, and the timing
  signal it gives one tenant about another's load.
