# THA-152 verification — December 10, 2026

Implementation: [THA-152](https://linear.app/thaddeus-run/issue/THA-152) /
[GitHub #221](https://github.com/thaddeus-run/thaddeus/issues/221). Design:
[the THA-152 spec](superpowers/specs/2026-12-10-tha-152-remote-workspace-api-design.md).
Branch `core-remote-workspace-api`, based on `468af60`. Toolchain: the
repository's pinned Bun 1.3.14 and moon, with `AGENT=1`. Machine:
`kvm-epyc-rome-4vcpu` (4 vCPU AMD EPYC Rome, 7 GB RAM, ext4 disk).

The user here is an external agent: a process with its own key that reaches the
trusted service only over HTTP. Everything below was observed in this session.

## What was not done

Two parts of the issue's last criterion were not met as written.

- **Separate machines.** The two agents ran as separate processes on one
  machine, each with its own key and directory, and called the service on the
  machine's Tailscale address, not on loopback. The second machine on that
  network refuses SSH, so no agent could be started there. No call depends on
  which machine an agent runs on: an agent holds a key and sends HTTP requests.
  Two clocks that disagree are the one thing a second machine would add, and the
  proof window that covers it is the authority's, checked by its own tests.
- **A workspace page in ThadHub.** ThadHub answers an organization's admins the
  state of every workspace as JSON. It has no page for it. A page needs a
  design, and THA-154 owns that view.

## The suites

```bash
export AGENT=1
moon run :build
moonx workspace:test   # 90 pass, 0 fail (new package)
moonx migrate:test     # 146 pass, 0 fail (145 before this change)
moonx authority:test   # 185 pass, 0 fail
moonx cache:test       # 40 pass, 0 fail
moonx bench:test       # 225 pass, 0 fail
cd ee/hub && bun --smol test test/workspaces.test.ts    # 8 pass, 0 fail
cd ee/hub && bun --smol test test/conformance.test.ts   # 29 pass, 0 fail
moonx workspace:typecheck migrate:typecheck authority:typecheck bench:typecheck hub:typecheck   # clean
moon run root:format root:lint   # 0 errors
```

## Real user path: agents as processes

`packages/workspace/test/walkthrough.sh` starts the service as one process over
a `FileBackend` directory, with a repository of four files that was published to
a keyless server and migrated in. A member's machine and two agents are
processes of their own. Each agent makes its key in its own directory, and the
member opens a session for each over HTTP. The run below had the service on the
machine's Tailscale address, shown here as `<address>`, so no call went over
loopback.

```text
$ bash packages/workspace/test/walkthrough.sh <address>
URL=http://<address>:34617/acme
agent one did:key:z6Mknq6W9X3w2FERj7NnXTXvmxDbECjiLuBxcnSJpW6b23xc
agent two did:key:z6MkrJs9rt7D8PFWibh3r1ZAFad87DiPEvXafAnSXkZxrqxs
```

| Step                                                           | Observed                                                                               |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Agent one asks what its session may do                         | `kind: agent`, its own DID as `subject`, the member's as `principal`                   |
| Agent one creates a workspace                                  | Base `main` version 3, `seq` 0, `changed` 0                                            |
| It writes `src/one.rs`, then patches one line of `src/main.rs` | `seq` 1, then `seq` 2; each answer names the one path it changed                       |
| It reads `src/main.rs` and lists its changes                   | `fn main() { run(); one(); }`; changes `src/main.rs`, `src/one.rs`                     |
| It queries for `one()`                                         | Two matches, with path, line and column                                                |
| Agent two creates its own workspace and reads `src/main.rs`    | `fn main() { run(); }`, the base's content; `src/one.rs` holds no file there           |
| Agent two asks for agent one's workspace, reads it, writes it  | `404 not_found` three times                                                            |
| Agent two lists its workspaces                                 | Its own one only                                                                       |
| Agent two signs with agent one's token                         | `403 bad_proof`                                                                        |
| Agent one shares its workspace with agent two over `src/**`    | Membership version 1                                                                   |
| Agent two writes `src/main.rs` expecting the base content      | `409 stale_write`, `seq` 2, with the content id it expected and the one the path holds |
| Agent two writes it with no expectation                        | `428 expectation_required`                                                             |
| Agent two patches it expecting what it read                    | `seq` 3                                                                                |
| Agent two reads `docs/guide.md` in the shared workspace        | `403 scope_denied`, `path: docs/guide.md`                                              |

## Failure and restart

The same run went on:

| Step                                                                               | Observed                                                                           |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| The service is killed with `SIGKILL`; agent one asks for its workspace             | No answer                                                                          |
| The service starts again on the same directory; agent one asks again               | `seq` 3, `changed` 2, and `src/main.rs` reads `fn main() { run(); one(); two(); }` |
| Agent one sends its first write again with the same retry id                       | `seq` 1, `retried: true`, the entry it committed before the restart                |
| The service is set to die right after it creates a journal entry; agent two writes | No answer, and the service process is gone                                         |
| The service starts again; agent two sends the same write with the same retry id    | `seq` 1, `retried: true`; the workspace is at `seq` 1 and the file reads back      |
| A session that lasts 2 seconds; agent one calls, waits 2.5 seconds, calls again    | The first call answers, the second gets `403 expired`                              |
| The member opens a new session for the same key; agent one calls                   | Its workspace, at `seq` 3                                                          |

`test/real-path.test.ts` asserts these steps with the same three fixtures, so a
change that breaks one fails the suite. `test/process.test.ts` covers the
service alone across processes over one directory:

- What one process acknowledged, the next process read, and a third went on from
  it.
- A process killed right after a journal entry's create left that write whole.
  Sent again with the same retry ids, writes 1 to 3 answered `retried`, and 4
  and 5 committed.
- A process killed after sealing a file and before the journal entry left the
  workspace at the sequence before it.
- A running process that had the workspace cached read two writes another
  process made, and its own write at the older sequence got `stale_write`.

`test/coordination.test.ts` runs several services over one backend, which is
what separate processes look like to it. Of two processes writing one path at
once, one committed and the other got `stale_write`. Six processes writing
different paths at once all committed, at 24 sequences with no gap, each entry
naming the one before it. A member removed in one process was refused by another
on its next call. A journal create whose answer was lost had committed, and the
retry answered from it. One that never happened left the workspace as it was. A
write that lost the append 32 times in a row was refused with `conflict` and
went through when sent again.

## Second identity

- A key that neither owns a workspace nor is a member got `not_found` from
  `get`, `read`, `files`, `changes`, `query`, `members`, `write` and `share`,
  with the message a workspace that does not exist gets. The tenant's admin got
  the same.
- Two agent sessions of one member did not reach each other's workspaces, and
  the member's own key did not reach either.
- A member with `read` over `docs/**` read `docs/` files, got `scope_denied` for
  `src/`, saw one of two changed paths with the other counted as hidden, and
  could not write.
- A member over `**` whose credential covers `docs/**` reached `docs/` only.
- A revoked credential was refused with `revoked` on its next call, an expired
  one with `expired`, and a member taken out of the policy with `policy_denied`.
- Over HTTP, a body changed after signing and a proof sent to another
  workspace's path got `bad_proof`, and a proof sent twice got `replayed`.

## ThadHub

`ee/hub/test/workspaces.test.ts` runs against `alchemy dev` with a real tenant
object, Postgres and R2. Alice is an admin who moved a repository in, Bob is a
member with read and edit on it. Each links a machine key, and each machine
opens a session for an agent key that is linked to nobody. 8 pass, 0 fail.

- Each agent created a workspace, wrote, patched, read and queried in it. The
  other got `404 not_found` for it, and the repository's own file page did not
  show the new file.
- In a shared workspace the stale write got `409 stale_write` with the conflict,
  a write with no expectation `428`, and a path outside the member's patterns
  `403 scope_denied`.
- After the tenant object was evicted, and again after `alchemy dev` was stopped
  and started, the workspace was at the same sequence with the same head entry,
  and the first write sent again answered `retried`.
- `GET /api/workspaces/:org/app` answered Alice both agents' workspaces with
  their names, base version, owner key and the member key behind it, sequence
  and changed-path count, and no path. Bob, a member who is not an admin,
  got 404. A caller with no session got 401.
- A closed session got `403 revoked`. A credential signed by another key got
  `403 bad_proof`. A request with no signature got 401.
- When Bob lost his grant on the repository, his agent's next call was refused.
- A session, a create, a write and a read counted as four `machine` requests for
  Alice in her organization's meter.
- With the storage limit set to what the organization held, a write and a create
  got `403 storage_limit`, a read still answered, and a caller without the key
  got `bad_proof` and learned nothing of the limit.

`ee/hub/test/conformance.test.ts` lists every file under `src/routes/api` and
fails when one is missing. It now holds the three new ones. With neither a
session nor a signature, a workspace call got 401, `/api/trusted/:org/revoke`
got 400 for a body that is no signed revocation, and
`/api/workspaces/:org/:repo` got 401.

## What each call costs

`bench workspaces` publishes a repository to a keyless server, migrates it into
a trusted service and serves the workspace API on a local port. One agent, with
its own key and a session, makes every call through `WorkspaceClient`. The bench
counts each call's request and response bytes and its reads from and writes to
the backend, and times it from the client. The repository has two versions: one
that adds every file, each 2,048 bytes, and one that changes one file.

```bash
CI= moonx bench:workspaces -- --files 1000,10000 --size 2048
CI= moonx bench:workspaces -- --files 1000,10000 --size 2048 \
  --s3 s3://bench/tha-152/ --s3-endpoint http://127.0.0.1:9123
```

Results, at `01e7750`:
[`tha-152-workspaces-2026-12-10-filebackend.json`](../bench/results/kvm-epyc-rome-4vcpu/tha-152-workspaces-2026-12-10-filebackend.json)
and
[`tha-152-workspaces-2026-12-10-minio.json`](../bench/results/kvm-epyc-rome-4vcpu/tha-152-workspaces-2026-12-10-minio.json).
MinIO is the release CI pins, on loopback. The 1,000-file repository holds 4,008
records and 4.1 MB in the trusted format, the 10,000-file one 40,008 records and
41.3 MB.

**Warm**, on a service that has used the base and the workspace before, 30 calls
each and 5 for the query. Latency is the median. The bytes and the backend
counts are the same in all four runs, to the byte, so they are listed once.

| Call                  | Request, response bytes | Backend reads  | Backend writes | File, 1,000 | File, 10,000 | MinIO, 1,000 | MinIO, 10,000 |
| --------------------- | ----------------------- | -------------- | -------------- | ----------- | ------------ | ------------ | ------------- |
| `create`              | 66, 630                 | 7, 662 B       | 3, 792 B       | 6.0 ms      | 5.5 ms       | 13.4 ms      | 15.9 ms       |
| `get`                 | 20, 636                 | 7, 0 B         | 0              | 3.3 ms      | 3.6 ms       | 6.6 ms       | 9.5 ms        |
| `read` 1 base file    | 61, 2,939               | 10, 3,005 B    | 1, 473 B       | 4.2 ms      | 4.9 ms       | 10.9 ms      | 14.9 ms       |
| `read` 1 changed file | 51, 2,930               | 10, 2,997 B    | 1, 463 B       | 4.9 ms      | 4.4 ms       | 9.7 ms       | 14.9 ms       |
| `write` 1 file        | 2,864, 352              | 10, 0 B        | 4, 4,351 B     | 7.4 ms      | 11.7 ms      | 15.3 ms      | 20.1 ms       |
| `write` 3 files       | 8,439, 775              | 14, 0 B        | 10, 11,820 B   | 8.6 ms      | 9.8 ms       | 17.8 ms      | 23.2 ms       |
| `patch` 1 line        | 351, 435                | 19, 3,177 B    | 5, 4,935 B     | 10.6 ms     | 14.7 ms      | 25.0 ms      | 38.1 ms       |
| `files`, 100 a page   | 31, 11,628              | 7, 0 B         | 0              | 3.7 ms      | 3.9 ms       | 8.2 ms       | 12.8 ms       |
| `changes`             | 20, 19,020              | 7, 0 B         | 0              | 3.4 ms      | 5.0 ms       | 8.4 ms       | 10.9 ms       |
| `query`, 100 files    | 63, 8,507               | 307, 300,572 B | 100, 47,300 B  | 117.1 ms    | 121.8 ms     | 379.6 ms     | 466.7 ms      |

- Opening a workspace wrote three records, 792 bytes, in a repository of 41 MB
  as in one of 4 MB. It read no revision and no file.
- A write of one 2,048-byte file stored 4,351 bytes in four records: its facts,
  its sealed content, the audit record of the seal and the journal entry. Three
  files stored three of each and one entry.
- A read stored one record, the audit record of the plaintext access.
- A patch of one line sent 351 bytes for a 2,048-byte file. Its request does not
  grow with the file.
- The seven reads of a call that opens no file all found no key. They are the
  "nothing changed" reads of the policy and revocation logs, twice, the
  migration state log, and the workspace's membership and journal.
- The highest 95th percentile outside the query was 15 ms and 19 ms on the file
  backend and 33 ms and 50 ms on MinIO, at 1,000 and 10,000 files.
- The query opens its files one after another, and each open reads the
  authorization logs and writes an audit record. That is what its 0.4 s on MinIO
  is made of.

**Cold**, as the first call a fresh service process takes, 5 processes each. The
workspace a cold read or write uses was made by an earlier process and holds one
to five transactions.

| Call               | Files  | Backend reads | Listings | File p50 | MinIO p50 |
| ------------------ | ------ | ------------- | -------- | -------- | --------- |
| `create`           | 1,000  | 9, 1,749 B    | 2        | 134 ms   | 39 ms     |
| `create`           | 10,000 | 9, 1,749 B    | 2        | 918 ms   | 163 ms    |
| `read` 1 base file | 1,000  | 15, 96,938 B  | 1        | 64 ms    | 33 ms     |
| `read` 1 base file | 10,000 | 15, 924,938 B | 1        | 508 ms   | 124 ms    |
| `write` 1 file     | 1,000  | 18, 95,393 B  | 1        | 69 ms    | 39 ms     |
| `write` 1 file     | 10,000 | 18, 923,393 B | 1        | 505 ms   | 148 ms    |

- A cold `create` reads the same 1,749 bytes at both sizes. Its time on the file
  backend is its two listings: `FileBackend` answers a listing by prefix by
  walking every key, 40,008 of them here.
- A cold read or write loads the base revision, one record that lists every
  path: 92 KB for 1,000 files and 920 KB for 10,000. That is the cost that grows
  with the repository, and a process pays it once per base.
- The first numbers this bench gave were worse, and two of them were faults in
  this change that it found. Every call listed the migration state log to learn
  whether the repository was served, so on the file backend a warm call took 30
  to 50 ms and grew with the repository. `Migrator.served` now reads that log
  forward, and the warm calls above do no listing. And a process that met a
  workspace for the first time read 32 journal keys whatever its length; it now
  reads two for a journal of one entry.

The result files are from before the review fixes. Those put the cutover in the
workspace's record, which is 15 bytes larger for it: a `create` now writes 807
bytes where the table says 792. A run of the 1,000-file case on the file backend
at the final code gave the same number of reads, writes and listings for every
call, and no other difference in bytes.

These numbers describe one 4-vCPU machine with the client, the service and the
backend on it. They are measurements of this build, not targets and not capacity
claims.

## Each guard is needed

A script removed one guard at a time from `packages/workspace/src/workspaces.ts`
and ran the suite. Over three passes it removed 40 guards, and in the end every
one of them failed at least one test.

- The first pass removed 23 and left two alive. Nothing checked that an opened
  file hashes to the content id it is filed under; a test now files another
  version's sealed record under that id and gets `invalid_record`. The other was
  the early check of a membership change's version, which looked redundant with
  the atomic create behind it.
- The second pass removed 33 and left six alive: that check again, the hash of a
  base revision, the restart of a write whose checks predate an entry another
  process wrote, the check that a journal entry starts from content the
  workspace holds, a patching member's read scope, and the filter that keeps a
  stale index entry out of a listing. A test was added for each.
- The third pass removed those six and the seven guards the review added. Twelve
  failed a test. The membership check survived again.
- That check was not redundant. Without it, a change that names a version ahead
  of the log creates a record past the log's end. A test now asks for version 5
  on a log at version 1 and gets `stale_members` with one record stored, and the
  script's fourth run failed it.

The guards cover who reaches a workspace, member scopes and paths, credential
paths, each kind of expectation, retry ids and their digests, journal, meta,
base and content verification, the recheck, scope and served checks on entry,
the bounds, the lost-append restart, and the cutover in the cache key, the
record and the id.

## Review findings fixed

Sol was not reachable: the Codex provider is disabled in T3. An independent
Claude Opus 5.5 reviewer, given the diff and not this document, found no
blocker, two bugs and four smaller points in its first round. All six are fixed.
Its second round, on the fixes, marked each resolved, found nothing new and
approved.

- **Workspaces outlived a rollback in a running process.** The reviewer
  reproduced it: after a repository's trusted records were deleted, the process
  that had a workspace cached still answered `get` at sequence 1, a create with
  the same retry id returned that state, and a write was acknowledged at
  sequence 2 that a fresh process could not see. A workspace now belongs to the
  cutover it was opened under, and the cutover is in its id, its record and its
  cache key. `test/faults.test.ts` rolls a repository back and moves it in
  again: the old workspace is `not_found` in the same process, the same create
  opens an empty one under another id, and a second process reads the same
  state. Records put back after the rollback, as a write racing it would leave
  them, are not listed and not reachable.
- **A damaged record was answered as a refusal.** `invalid_record` came back as
  403 and reached no log. It now answers 500, the handler passes it to
  `onError`, and ThadHub's tenant object logs it. A test swaps a sealed file and
  sees the 500 and one reported fault, and sees none for a `stale_write`.
- A key that cannot reach a workspace made the service load its base. The access
  check now comes first, and a test counts no revision read for four refused
  calls.
- A patch of a file with no facts record decrypted it before learning its size.
  The content record states the size, and the file is refused before it is
  opened. A test deletes the facts record and sees no plaintext read.
- `Migrator.served` listed the state log on every call for a repository with no
  state. It now remembers that it found none.
- `files` named a next page after a page that ended with the last file, which
  cost one empty round trip. `query` did the same at its bounds.

## Not run

- A second machine, and a ThadHub page (see the top).
- AWS S3, R2 and Cloudflare's Durable Objects. MinIO on loopback and
  `alchemy dev` stood in for them.
- The rest of ThadHub's suite locally. CI runs it.
- A session against production ThadHub.
