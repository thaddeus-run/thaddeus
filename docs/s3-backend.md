# S3-compatible backend

`S3Backend` in `@thaddeus.run/persist` keeps a server's store in a bucket on AWS
S3, Cloudflare R2 or MinIO instead of a data directory. `thaddeus serve` uses it
when started with `--s3`. Without that flag nothing changes: the server keeps
`FileBackend` on `--data`. This is THA-16.

It implements the conditional-write contract in
[backend-conditional-writes.md](backend-conditional-writes.md), which this page
does not repeat. It says what S3 adds to that contract and how to run, move,
back up and recover a server on a bucket.

## Running a server on a bucket

```sh
AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... \
  thaddeus serve --s3 s3://my-bucket/thaddeus/ --s3-region eu-central-1
```

| Flag              | Meaning                                                                                                                                 |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `--s3 URL`        | `s3://bucket/prefix`. The prefix may be empty. Cannot be combined with `--data`                                                         |
| `--s3-endpoint`   | A store other than AWS, such as `http://127.0.0.1:9000` or `https://<account>.r2.cloudflarestorage.com`                                 |
| `--s3-region`     | Signing region. Default `AWS_REGION`, then `AWS_DEFAULT_REGION`, then `us-east-1`. R2 takes `auto`                                      |
| `--s3-path-style` | Put the bucket in the URL path. On by default with `--s3-endpoint` or a bucket name with a dot. Otherwise AWS uses `bucket.s3.<region>` |

`--s3-endpoint` falls back to `AWS_ENDPOINT_URL_S3`, then `AWS_ENDPOINT_URL`.
Credentials come from the standard AWS chain: `AWS_ACCESS_KEY_ID` and
`AWS_SECRET_ACCESS_KEY` (with `AWS_SESSION_TOKEN` for temporary ones), a shared
config or SSO profile, web identity, or an ECS or EC2 role. Temporary
credentials are loaded again a minute before they expire.

The Docker image reads `THADDEUS_S3`, `THADDEUS_S3_ENDPOINT`,
`THADDEUS_S3_REGION` and `THADDEUS_S3_PATH_STYLE=1` and passes them as these
flags. With `THADDEUS_S3` set it does not pass `--data`.

At startup the server lists one key. A wrong bucket, endpoint or credential
stops it with exit code 1 and the store's answer, for example
`cannot reach s3://thaddeus-verify/a/: S3 list a/kv/ failed: HTTP 403 SignatureDoesNotMatch`.

The identity needs `s3:ListBucket` on the bucket and `s3:GetObject`,
`s3:PutObject` and `s3:DeleteObject` on `<prefix>*`.

### One server per prefix

Run exactly one `thaddeus serve` per bucket prefix. Each server orders the
writes to a repository with a lock in its own process
(`packages/server/src/server.ts`, `withRepoLock`), and views are still written
with a plain `put`. Two servers on one prefix would overwrite each other's view
updates, and nonce cleanup in one could delete a record the other wrote.
`S3Backend`'s conditional writes are atomic across nodes, but the server is not,
and no item in the build queue changes that. The trusted service, which this
keyless server does not use, can run several processes on one `shared` prefix
since THA-68
([design](superpowers/specs/2026-12-10-tha-68-multi-node-coordination-design.md));
that does not lift this rule for `thaddeus serve`.

Since THA-69 the server enforces the rule itself. Each server keeps a node
record under `server/node/` in the prefix and rewrites it every 2 s. A second
`serve` on the same prefix watches the first one's record for 10 s, sees it
change, and exits 1 with
`error: another thaddeus server is running on this store`.
[node-guard.md](node-guard.md) has the protocol, its timing, and the cases it
does not cover, such as an older server that writes no record.

Several servers can share a bucket under different prefixes. Prefixes end in
`/`, so `s3://b/team` and `s3://b/team2` never see each other's keys. A prefix
must leave room for a 64-character nonce key, so it can be at most 954 bytes.

## Layout

```text
<prefix>kv/<encoded key>     one object per backend key
<prefix>nonce/<64 hex>       one object per live replay nonce
```

A key is encoded with `encodeURIComponent`, and `.`, `!`, `'`, `(`, `)` and `*`
are also escaped. An encoded key therefore has no `/` and no `.`, so S3's `/`
delimiter, MinIO's path rules and `..` segments never apply to it, and no key
can reach `nonce/` or another prefix. Each character encodes on its own, so a
key starts with `p` exactly when its encoding starts with the encoding of `p`,
and prefix listing stays exact. `repo/acme/web/obj/1` is stored as
`<prefix>kv/repo%2Facme%2Fweb%2Fobj%2F1`.

S3 limits an object key to 1,024 bytes. A key whose encoding with the prefix is
longer is refused with a `RangeError` before any request. `FileBackend` stores a
key as a file name of at most 255 bytes, which encodes to at most 765 bytes
here, so with a prefix under 250 bytes any store `FileBackend` holds fits.

The server scopes each repository as `repo/<name>/`, and a repository name may
contain `/`. So `repo/a/` is also a prefix of every key of repository `a/b`.
This is the same on every backend and the server already handles it when it
deletes a repository. This change keeps the layout.

## What S3 adds to the contract

### Linearization

`conditionalWrites` is `'shared'`. `putIf` sends one `PutObject` with
`If-Match: "<version>"`, or `If-None-Match: *` for `{ absent: true }`. The store
checks and writes in one step for every client of the bucket. AWS S3, R2 and
MinIO all read their own writes at once, so `getVersioned` after a write returns
that write.

A `409 ConditionalRequestConflict` means another conditional write to the same
key was in flight and this one did not happen. `putIf` retries it up to five
times with a short backoff, then throws `unavailable`.

### Versions

A version is the object's ETag without quotes. For a single `PutObject` without
SSE-KMS, that is the MD5 of the bytes, so it is a content version like
`FileBackend`'s: two writes of the same bytes share one, and it survives a
restart. With SSE-KMS the ETag differs per write. Either way, a version is
opaque, and the contract's guarantee holds: a `putIf` that succeeds replaced
exactly the bytes the writer read.

A version that could not be an ETag (empty, with a quote or space, over 256
characters) is a `conflict` without a request. `If-Match` on a key with no
object answers `404 NoSuchKey`, which is also a `conflict`.

### Writes that arrive short

Every `PUT` carries `x-amz-content-sha256` with the SHA-256 of the body, and the
signature covers it. A body cut off in transit does not match, and the store
refuses it with `400 XAmzContentSHA256Mismatch` without storing anything. The
conformance suite's `breakWrites` hook does exactly this: it sends half of each
body. A plain upload is all or nothing, so no reader sees a torn object.

### Errors

| What happened                                                                         | `putIf` throws or returns  | Written? |
| ------------------------------------------------------------------------------------- | -------------------------- | -------- |
| `200`                                                                                 | `written` with the ETag    | Yes      |
| `412 PreconditionFailed`, or `404 NoSuchKey` under `If-Match`                         | `conflict`                 | No       |
| `409 ConditionalRequestConflict` five times in a row                                  | `BackendError unavailable` | No       |
| Any other `4xx` (`403`, `400`, `404 NoSuchBucket`), `429` or `503 SlowDown`           | `BackendError unavailable` | No       |
| Credentials could not load, or the connection was refused or the host did not resolve | `BackendError unavailable` | No       |
| `500`, `502`, `504`, a reset or timed-out connection, or a `200` without an ETag      | a plain `Error`            | Unknown  |

`put`, `get`, `delete` and `list` throw a plain `Error` for anything other than
success, as the contract allows. Each request times out after 60 seconds.
Requests are never retried on their own except for the `409` above: retrying a
conditional write after a `500` could report a conflict for a write that landed.

### Replay nonces

`consumeNonce` creates `<prefix>nonce/<key>` with `If-None-Match: *`, so two
processes that both see a nonce as new cannot both consume it. The capacity
bound and the cleanup of expired nonces use an index held in the server process,
as `FileBackend`'s does. Cleanup deletes expired records without a condition, so
with two processes on one prefix one could delete a record the other just wrote.
That is one more reason the server stays one per prefix. After a restart, the
first signed request lists `nonce/` and reads each record, 16 at a time. A store
nested under `nonce/` is skipped, not read as a malformed record.

## Conformance and the scenarios this issue asked for

All of these ran on 2026-12-06 against MinIO `RELEASE.2025-09-07T16-13-09Z` on
loopback, on one Linux machine.

**Conformance.** `packages/persist/test/s3.test.ts` runs the shared suite with
the `restart`, `breakWrites` and `killDuringPutIf` hooks. 20 writers racing on
one version, 20 racing to create one key, a `put` racing them, and a counter 20
writers increment all pass, as does the replay nonce contract in
`test/replay-nonce.test.ts`. The suite skips the S3 target unless
`THADDEUS_TEST_S3_ENDPOINT` is set; CI sets it and starts MinIO.

**Partial writes.** A body cut in half got `400 XAmzContentSHA256Mismatch` and
`putIf` threw `unavailable`, leaving the old value and version.

**Killed writers.** A child process ran `putIf` with a 4 MiB value and got
SIGKILL. Of 80 kills 0 to 20 ms after the upload began, all 80 left the old
value. Of 40 kills 20 to 150 ms after, 8 left the old value and 32 the new one.
None left a torn value.

**Stale writers.** The suite's stale-version, restart and counter tests cover a
writer that read, paused while others wrote, then wrote: it gets `conflict`. The
bench workload's `stale` fault has agents skip the pull that starts a round, so
they push and land from an old head against a live server.

**Restart and store outage, through the real CLI.** With `thaddeus serve --s3`,
an owner pushed, granted a second identity, which pushed, and the owner landed.
After a server restart a fresh clone showed the same history and `query why`.
With MinIO stopped, a push failed with
`could not read the repo's members (quota_storage_unavailable) ... nothing was uploaded, please retry`,
the server kept answering, and the same push succeeded once MinIO was back.

**Concurrent lands, under load.** The seeded workload in `bench`
(`moonx bench:workload -- --s3 ...`) drives agents that push, land, pull, clone
and query against one server, with the server killed and restarted, requests
duplicated and delayed by a proxy, and agents working from a stale head. Its
four checks are durability (every acknowledged write is in a fresh clone after a
final crash), authority, the revision bound on replayed requests, and tenant
isolation.

| Run                                  | Backend     | Duration | Violations | Save p50 / p95 | Land p50 / p95 | Clone p50 / p95 |
| ------------------------------------ | ----------- | -------- | ---------- | -------------- | -------------- | --------------- |
| 8 agents, one repository, 4 rounds   | FileBackend | 33.5 s   | 0          | 1453 / 3083 ms | 893 / 1628 ms  | 1194 / 2223 ms  |
| 8 agents, one repository, 4 rounds   | MinIO       | 46.2 s   | 0          | 1434 / 3568 ms | 857 / 3278 ms  | 1006 / 2196 ms  |
| 16 agents, 16 repositories, 4 rounds | FileBackend | 35.0 s   | 0          | 3026 / 5440 ms | none           | 765 / 1949 ms   |
| 16 agents, 16 repositories, 4 rounds | MinIO       | 33.5 s   | 0          | 4218 / 6122 ms | none           | 1290 / 2024 ms  |

The storage fault in that workload makes `FileBackend` shard directories
read-only, so it was skipped on MinIO and the result says so.

### Cold reads are the cost

A repository's first request after a restart loads it: the loaders in `store`,
`log`, `review` and others list a prefix and then read each key one request at a
time. On a disk that costs nothing. On S3 every read is a round trip.

| 5,000 keys of 1 KiB | List   | Read one at a time   | Read 16 at a time |
| ------------------- | ------ | -------------------- | ----------------- |
| FileBackend         | 23 ms  | 205 ms (0.04 ms/key) | 50 ms             |
| MinIO on loopback   | 196 ms | 13.6 s (2.73 ms/key) | 1.8 s             |

On AWS, where a read takes tens of milliseconds, a repository with 5,000 objects
could take minutes to open the first time. Reading in parallel inside those
loaders would cut this by about 7 times on MinIO, but it changes a dozen
packages and is left for its own change. Until then, expect the first request
for a large repository after each restart to be slow.

## Moving a server between a directory and a bucket

`thaddeus store-copy --from <dir|s3://...> --to <dir|s3://...>` copies every key
into an empty destination, then reads every key back from both sides and
compares them, and checks that both hold the number of keys it copied. It
refuses a destination that already holds a key. The `--s3-*` flags and
credentials work as for `serve`. `copyBackend` in `@thaddeus.run/persist` does
the work.

### Migration, directory to bucket

1. Stop the server.
2. `thaddeus store-copy --from /data --to s3://bucket/prefix/`. It prints
   `copied N keys (B bytes) ... and read every key back from both to compare`.
3. Wait 10 minutes after the server stopped, plus any clock difference between
   the two machines. Replay nonces are not copied. The old server accepted a
   timestamp up to its skew window ahead of its clock, and the new one accepts a
   timestamp up to its own window behind, so a request accepted just before the
   stop stays valid for the sum of the two windows. The protocol caps
   `--request-skew-ms` at 5 minutes, so 10 minutes covers any setting.
4. Start `thaddeus serve --s3 s3://bucket/prefix/`.
5. Clone a repository as a user and compare `thaddeus log` with a checkout from
   before the move.

Keep `/data` untouched until you are sure. It is the rollback.

### Rollback, bucket to directory

If nothing was written on the bucket, stop the server and start it on the old
`/data` again.

If users wrote to the bucket, copy those writes back: stop the server,
`thaddeus store-copy --from s3://bucket/prefix/ --to /data-new` into an empty
directory, wait 10 minutes as above, and serve from `/data-new`. A directory
holds a key as a file name of at most 255 bytes, while a bucket takes up to
1,024. A key the directory cannot hold, such as one under a repository named
with 29 or more CJK characters, stops the copy with an error. Such a store can
only roll back to another bucket prefix. Starting on the old `/data` instead
loses those writes, and clients notice: a checkout that saw a newer head refuses
the older one with `rollback: remote head chain is older than the local pin`.

Both directions were run on 2026-12-06: bucket to directory, serve and clone,
directory to a new bucket prefix, serve, clone and push. Each copy moved 31 keys
and compared them.

## Backup and restore

Turn on bucket versioning, or replicate the prefix to another bucket. A copy of
a running server's prefix is not consistent: a land writes several keys one
after another.

For a consistent backup, stop the server and copy the prefix, with
`thaddeus store-copy` into an empty directory or prefix, or with the store's own
tools (`aws s3 sync`, `mc mirror`, `rclone`). Object keys are the encoded keys
described above, so a byte-for-byte copy of `<prefix>` is a valid store, replay
nonces included. To restore, copy into an empty prefix and point the server
there. The nonces in a backup are those from when it was made, and a backup made
with `thaddeus store-copy` has none. So start the restored server no sooner than
10 minutes after the last server on that store stopped, as for a migration. That
may be later than the backup, if the server ran on after it.

A restore rewinds versions with the records, which the contract covers. Stop
every writer before a restore and start it after, so each reads again. A client
whose checkout saw a later head than the restored one gets the rollback error
above, which is the signal that writes were lost.

`thaddeus store-inventory` records every key's checksum beside a backup, and
`thaddeus store-verify` checks a restore against it.
[backend-recovery.md](backend-recovery.md) has the runbooks and a drill that
backed up, restored into a clean environment, migrated to MinIO and rolled back.
That drill ran on loopback, so no restore has been recorded for a production
bucket, and no production backend switches before one is.

## Observability

`S3Backend` adds no metrics. What exists:

- startup fails with the store's HTTP status and S3 error code;
- each failed request throws `S3 <operation> <key> failed: HTTP <status> <code>`
  and the server logs errors from background work such as the reveal scan;
- the bucket's own metrics (request counts, `4xx`/`5xx` rates, latency) on AWS,
  R2 and MinIO.

Watch the store's `5xx` and `503 SlowDown` rates, and the `412` rate once
callers adopt `putIf`. A rising `412` rate on one key family points to a hot
record.

## Operator recovery

- **A server that will not start** prints `cannot reach s3://...` with the
  store's answer. `403 SignatureDoesNotMatch` or `InvalidAccessKeyId` is the
  credential, `404 NoSuchBucket` the bucket, `Unable to connect` the endpoint.
- **A store outage while serving** fails writes with an error and leaves the
  server running. Clients retry once the store is back; nothing needs repair.
- **A killed writer** leaves the old object or the whole new one. Nothing to
  clean up.
- **Two servers on one prefix** is outside what is supported. Stop one, then
  check each repository's history by cloning it. A lost view update shows as an
  operation missing from `thaddeus log`.
- **A malformed object under `nonce/`** stops replay protection with
  `replay nonce store contains a malformed record`, as on `FileBackend`. Delete
  that object while the server is stopped.
- **An object some other tool wrote under `kv/`** whose name is not an encoded
  key is ignored by listing.
