# THA-68 verification

What was run for [THA-68](https://linear.app/thaddeus-run/issue/THA-68) (GitHub
[#122](https://github.com/thaddeus-run/thaddeus/issues/122)) and what came out.
The
[design](superpowers/specs/2026-12-10-tha-68-multi-node-coordination-design.md)
holds the contract. Everything ran on 2026-12-10 on the benchmark host
`kvm-epyc-rome-4vcpu` (4 vCPUs, Linux, Bun 1.3.14), with `AGENT=1`. The S3 runs
used MinIO `RELEASE.2025-09-07T16-13-09Z` on loopback, the release CI pins.

## Suites

```sh
moon run authority:test migrate:test bench:test cache:test
moon run authority:typecheck migrate:typecheck bench:typecheck hub:typecheck
moon run root:format
moon run :build && moon run root:lint
```

| Check            | Result                                                                     |
| ---------------- | -------------------------------------------------------------------------- |
| `authority:test` | 185 pass, 0 fail (144 before). Before review: 179, four full runs in a row |
| `migrate:test`   | 145 pass, 0 fail                                                           |
| `bench:test`     | 153 pass, 0 fail (147 before)                                              |
| `cache:test`     | 40 pass, 0 fail                                                            |
| Typecheck        | clean for authority, migrate, bench and hub                                |
| `root:lint`      | 0 errors; none of its 116 warnings is in a file this change touches        |

`migrate:test` changed in one test. `bounded.test.ts` counted every backend read
a part of evidence makes; it now counts the migrator's own reads as before and
the authority's two reads of the tenant's logs separately, each with a bound.
Its `real-path.test.ts` needs `trust:build`, which `migrate/moon.yml` does not
list; it passed after `moon run :build`, as THA-70 recorded.

## Each guard is needed

Each guard below was broken on its own in a copy of `authority.ts`, and the
coordination tests were run against it. Every one failed at least one test. The
file was restored after each and checked against the original.

| Guard broken                                              | Tests that failed |
| --------------------------------------------------------- | ----------------- |
| Reading the tenant's logs forward before deciding         | 17                |
| Reading the gates again after signing                     | 4                 |
| A lock per view, instead of one per tenant                | 1                 |
| A veto id derived from the attempt                        | 1                 |
| Returning the version a lost policy change wrote          | 1                 |
| `through` reaching past the revoker's clock               | 1                 |
| Dating a credential past a DID revocation it has seen     | 1                 |
| `head()` reading past its cache                           | 1                 |
| Reading the view's veto log forward                       | 5                 |
| Noting the gate positions in the tick of the reads        | 1                 |
| Writing the old-release copy of a veto on a retry         | 1                 |
| Writing the old-release copy of a withdrawal on a retry   | 1                 |
| Repository and view in a veto's attempt id                | 1                 |
| Checking a revocation log entry's tenant and sequence     | 1                 |
| `clockSkewMs` under half the proof window                 | 2                 |
| Checking revocation log entries when an authority opens   | 1                 |
| A DID revocation reaching past earlier ones in the tenant | 1                 |
| A retried policy change by an admin it removed            | 1                 |

## Across authorities over one backend

`packages/authority/test/coordination.test.ts` opens several authorities over
one `MemoryBackend`. Each has its own caches and locks, as separate processes
would.

- **A change one authority acknowledges, another sees at its next call.** A
  revoked credential was refused by the second authority's `authorize`,
  `recheck` and `land`, with no restart. A DID revocation stopped `open` and
  `seal` through the second authority's key custody. A policy change removing a
  grant refused the second authority's next landing with `policy_denied`. A
  member added through one got a credential through the other; before THA-68
  that answered `not_a_member`. An admin changed the policy through an authority
  that had missed the last change; before, that got `conflict` until a restart.
  A tenant created through one was usable through the other. A veto through one
  refused the other's landing until it was withdrawn. A landing through one was
  the other's `head()` at once. A fresh authority and a warm one gave the same
  answers.
- **A gate change while a landing is in flight on another authority.** The
  landing's signer was held after its first read of the gates. A DID revocation,
  a veto over `src/**` and a policy change were each acknowledged by another
  authority meanwhile. On release the landing read the gates again and was
  refused with `revoked`, `vetoed` and `stale_evidence`; no record or
  reservation was written. With the hold placed after the last read, at the
  attempt reservation, the landing committed after the revocation. Its audit
  entry named `{ policy: 0, revocations: 0, vetoes: 0 }`, before the
  revocation's entry, and the next landing was refused. A signer that had
  another authority revoke something on every signature made the landing start
  over 8 times, then refuse with `conflict`.
- **Lost answers.** A backend that performs a create and then throws stood in
  for a connection lost after the write. A revocation whose answer was lost was
  in force on the other authority before any retry. A lost policy change,
  retried through the other authority, got its version back; another change
  against that version got `conflict`. A lost veto with an attempt, retried,
  returned the same veto and left one log entry; the same attempt asking for
  another veto got `attempt_reused`. A lost withdrawal, retried a minute later,
  kept the first time. A lost landing, retried through the other authority,
  returned the record. A lost redemption could not be redeemed again
  (`ticket_used`), as the design says.
- **One hot view, separate views and tenants.** Eight authorities each landed 5
  times on one view, rebuilding on `stale_head`: 40 records in one chain,
  versions 0 to 39 each naming the one before, 40 distinct attempts, and
  `stale_head` more than once. In one process, landings on four views were all
  signing at once; four landings on one view never overlapped, and one of them
  won. A revocation in tenant `beta` finished while a landing in tenant `acme`
  was held in its signer.
- **Clocks.** A process whose clock ran 500 ms ahead issued a credential; a
  process 500 ms behind then revoked the DID. The credential was refused by
  both. With `clockSkewMs: 0` the same credential was accepted, which is the
  case `through` covers. A credential issued after a DID revocation, by a
  process whose clock ran 200 ms behind, worked at once on both processes.

## Between real processes

`packages/authority/test/coordination-process.test.ts` runs each step in its own
OS process over one `FileBackend` directory. A warm process authorized an
integrator and landed once, then waited.

| Between its two landings, another process               | The warm process's next landing |
| ------------------------------------------------------- | ------------------------------- |
| did nothing                                             | landed                          |
| revoked the integrator's DID                            | `revoked`                       |
| vetoed `src/**` on the view                             | `vetoed`                        |
| revoked the DID and was SIGKILLed right after the write | `revoked`                       |

After the SIGKILL the store held one revocation log entry and no audit record of
the revocation.

## Measured runs

`bench coordination` (`CI= moonx bench:coordination -- --s3 … --s3-endpoint …`)
starts each service process as a child process with its own `Authority` over one
MinIO prefix. Four processes ran four agents each, and each agent landed 10
times, rebuilding on `stale_head` and retrying a lost answer with the same
request. After each run it read every view and checked that each record
verifies, versions have no gap, each names the one before, no attempt landed
twice, every landing the agents' journals acknowledged is there with the same
id, and every landing there was acknowledged. Both runs are at commit `dbb0c3d`,
with the machine's load average at 2.2 when they started:
`bench/results/kvm-epyc-rome-4vcpu/tha-68-coordination-2026-12-10-minio.json`
and `…-minio-faults.json`.

| Run                             | Landed | Land calls | `stale_head` | Retry rate | p50 ms | p95 ms | p99 ms | max ms | Landings/s | History         |
| ------------------------------- | ------ | ---------- | ------------ | ---------- | ------ | ------ | ------ | ------ | ---------- | --------------- |
| hot: 16 agents, one view        | 160    | 1046       | 886          | 0.847      | 40.1   | 2626.5 | 4998.0 | 6008.6 | 25.3       | 160, 0 problems |
| spread: a view per agent        | 160    | 160        | 0            | 0          | 64.6   | 110.8  | 174.7  | 191.9  | 203.6      | 160, 0 problems |
| tenants: acme, one view         | 80     | 273        | 193          | 0.707      | 28.3   | 1231.2 | 2133.1 | 2330.2 | 31.5       | 160, 0 problems |
| tenants: beta, a view per agent | 80     | 80         | 0            | 0          | 48.8   | 94.6   | 105.7  | 108.6  | 133.2      | (same run)      |
| gates: hot, gates changing      | 155    | 928        | 768          | 0.833      | 37.2   | 2897.7 | 4961.0 | 5555.5 | 25.1       | 155, 0 problems |

Latency runs from an agent's first land call for a landing until it was
acknowledged, across every retry. One land call alone took p50 58.2 ms and p99
108.8 ms in the hot run, and p50 55.8 ms in the spread run. An earlier recording
at `0aa86bd`, before review, gave the same picture with the machine quieter: hot
p50 35.0 ms and p99 4949.2 ms at 29.2 landings/s, spread p99 112.5 ms.

In the tenants run, half the processes crowded `acme`'s one view while the other
half landed in `beta` on views of their own. `beta`'s p99 was 105.7 ms, against
174.7 ms in the spread run with no hot tenant beside it, so the busy tenant did
not slow the quiet one.

In the gates run, a separate process revoked a fresh credential and recorded and
withdrew a veto over `docs/**` on the hot view every 100 ms: 112 changes, none
of which refuses a landing on `src/a.ts`. Halfway through its landings, agent 0
of process 0 waited until that process had revoked its DID and written that the
revocation was acknowledged. All 5 of its later landings were refused with
`revoked`; none landed.

### With faults

The same runs with `--lose 0.1 --kill`: a head record's create lost its answer
after writing one time in ten, and process 0 was SIGKILLed once a third of all
landings were acknowledged, then restarted. The restarted process retried each
attempt its journal showed started and not acknowledged, with the base it last
asked for.

| Run    | Answers lost | Landings in the history | Problems | Revoked agent's landings after the revocation |
| ------ | ------------ | ----------------------- | -------- | --------------------------------------------- |
| hot    | 16           | 160                     | 0        | -                                             |
| spread | 12           | 160                     | 0        | -                                             |
| gates  | 18           | 155                     | 0        | 5 refused, 0 landed                           |

The killed process was the revoked agent's own in the gates run. Latency stayed
in the same range as without faults: p99 5158.0 ms in the hot run, 126.5 ms in
the spread run and 6059.5 ms in the gates run. The killed process's first life
returned no samples, so the latency figures in the result file count 146 to 154
landings per run, while the history check counts all 160 or 155.

### One hot view

Sixteen agents on one view land 25 to 29 times a second, and 85% of their land
calls lose to another landing. The p99 near 5 s comes from agents that lose many
rounds in a row: landing is optimistic, and nothing orders the agents that lost.
That is how THA-67's landing behaves under contention, also within one process.
THA-68 adds no queue; ordering contenders for a hot view is THA-98's.

### What the extra reads cost

An uncommitted script ran 50 landings in a row by one integrator on one view,
over a `MemoryBackend` that waits a fixed time on every call and counts each
call, once with the authority source at `6f784c9` and once with this one.

| Wait per call | Before THA-68: reads, writes, p50 | Now: reads, writes, p50 |
| ------------- | --------------------------------- | ----------------------- |
| 2 ms          | 2, 3, 13.2 ms                     | 8, 3, 14.7 ms           |
| 0 ms          | 2, 3, 0.5 ms                      | 8, 3, 0.6 ms            |

The first version of this change read the gates one after another and took 19.1
ms at 2 ms per call; reading them while the reservation and head are read
brought it to 14.7 ms. The remaining round trip is the second read of the gates
just before the reservation.

## Review

Sol was not reachable: the Codex provider is disabled in T3, so no route runs
it. A separate Claude Opus 5.5 reviewer took the sol-loop brief instead (not
Sol).

- **Round 1** found one bug. `land` noted its gate positions after it had read
  evidence. Another call in the same process that read the tenant meanwhile,
  such as `refresh` or `authorize`, could apply a revocation another process had
  written; the landing's last read then saw no movement and it committed, with
  an audit entry naming the revocation's position. The reviewer's reproduction
  landed (`gates: {"policy":0,"revocations":1,"vetoes":0}`); it is now the test
  "a revocation another call in the same process reads while the landing reads
  evidence: refused", and the positions are noted in the same tick as the reads.
  `advance` got the same change, though no await sat in its window.
- Its five nits were all taken: the copies older releases read are written on
  retries too, a veto's attempt id includes the repository and view, revocation
  log entries are checked against their tenant and sequence, `GatePositions` and
  `CLOCK_SKEW_MS` are exported, and `clockSkewMs` stays under half the proof
  window, since a re-dated credential could otherwise be refused as
  `not_yet_valid` with a short proof window.
- Its checks found the sync coalescing, the logs, the locks, the restart loop's
  attempt guarantees and the callers sound.
- **Round 2** approved, with every round 1 item resolved, and raised two nits.
  Taken: opening an authority now checks each revocation log entry against its
  key, as reading forward does, so a process that opens later cannot accept an
  entry a running one refuses. Declined: in a rare race, a landing that waits on
  I/O after its snapshot can be refused `vetoed` for a veto a policy change
  lapsed meanwhile; the refusal is safe and a retry lands.
- **Macroscope**, on the pull request, raised four points.
  - A real bug in DID revocation, and the most serious finding of any review. A
    credential issued after one DID revocation is dated just past it, possibly
    past the issuing process's clock. A second revocation by a process whose
    clock read earlier than the first one's got a smaller `through` and missed
    that credential. The test "a second DID revocation by a process whose clock
    reads earlier still catches credentials dated past the first" failed before
    the fix: such a revocation now also reaches one past the latest earlier
    `through` in the tenant.
  - Fixed: an admin whose own change removed them was refused `not_a_member`
    when retrying that change after a lost answer, before the retry could be
    recognised. The test fails without the fix once the retrying authority has
    read the new policy.
  - Fixed: `bench coordination --kill` left a service process that failed before
    a third of the landings as an unhandled rejection, with the other processes
    still running. It now stops waiting, stops the others and fails with the
    process's error; a test covers it.
  - Declined: after `--kill`, the latency summary leaves out the samples of the
    killed process's first life. That is stated below with the fault runs, and
    the history check, which reads the journals, still covers every landing.

## Not run

- AWS S3 and R2. MinIO ran on loopback, so round trips were a few milliseconds.
- ThadHub's workerd tests. CI runs them. ThadHub opens one `Authority` per
  Durable Object and calls `advance` through the migrator, which now takes a
  view lock and reads the tenant's logs; its typecheck is clean.
- `thaddeus serve`. This change does not touch the keyless server, which still
  refuses a second server on its store ([node-guard.md](node-guard.md)).
- An older and a newer release side by side on one backend. The design says not
  to; nothing detects it.
- A real HTTP route. No route in core calls the authority yet.
