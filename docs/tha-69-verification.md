# THA-69 verification — December 10, 2026

Implementation: [THA-69](https://linear.app/thaddeus-run/issue/THA-69) /
[GitHub #123](https://github.com/thaddeus-run/thaddeus/issues/123). Contract:
[node-guard.md](node-guard.md). Branch `fail-closed-cas-startup-guard`, based on
`c98750d`. Toolchain: the repository's pinned Bun 1.3.14 and moon, with
`AGENT=1`, on one Linux machine (host `kvm`). The S3 runs used MinIO
`RELEASE.2025-09-07T16-13-09Z`, the build CI pins, on loopback.

Everything below was observed in this session.

## The suites

```bash
export AGENT=1
moon run server:test cli:test   # server 207 pass; cli 277 pass (with THADDEUS_TEST_S3_* set to MinIO)
moonx server:typecheck cli:typecheck   # clean
moon run root:format && moon run root:format-check && moon run root:lint   # 0 errors after `moon run :build`
```

With MinIO set through `THADDEUS_TEST_S3_*`, `bun test test/serve-node.test.ts`
in `packages/cli` passed 5 of 5, including the S3 test, against a bucket that
did not exist before the first run.

`packages/server/test/node-guard.test.ts` has 28 tests. Before the
delayed-heartbeat check below existed, 7 of 8 runs of the file passed and one
hung. After the fix, its paused-process test passed 60 runs in a row with a 100
ms heartbeat. After the review below raised the process tests' heartbeat to 200
ms, the paused-process and two-starter tests passed 20 runs in a row.

## Real processes over one directory

The guard tests start each server in its own `bun` process
(`test/fixtures/node-guard-child.ts`) over one `FileBackend` directory, with a
200 ms heartbeat. The fixture writes a probe key every 20 ms through the guarded
backend, as a busy server would.

| Scenario                          | Observed                                                                                                                                                   |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A second process while one serves | The second exits 3 with `refused another thaddeus server is running on this store (node …`. The first keeps running and its record is the only one.        |
| A process killed with SIGKILL     | A new guard in another process on the same kernel starts in under 1 s (five heartbeats) with no wait line, and the old record holds a tombstone naming it. |
| A process paused with SIGSTOP     | The new guard waits 1.0 s, retires the record and serves. Resumed, the old process exits 4 or 5. At most one probe write landed after the pause.           |
| Two processes started together    | In 3 rounds, never both serving. Each ended `serving` or exited 3.                                                                                         |

### A race the first version missed

In that one run, the paused-process test hung for 30 s. `FileBackend`'s `putIf`
is atomic only within one process: it reads the current version, then renames a
staging file into place. When the pause landed between the two, the resumed
process finished its rename on top of the new server's tombstone. Its heartbeat
looked successful, and both processes kept serving.

The fix: a heartbeat that lands more than four heartbeats after the previous one
lists the node records before the node trusts it, and the node stops if another
server's record is there. In the next 40 runs of that test the race came up
once. The resumed process stopped with
`lost this server's heartbeat took 0.7 s, long enough for another server to judge it stopped, and the store now holds node 75584e62 on kvm, pid 402024, serving since 2026-12-10T11:18:21.670Z`.
The test had only expected the tombstone wording; it now accepts either. The 60
runs after that passed.

## The real CLI

`CI= moon run cli:compile`, then the
[verify-thaddeus](../.agents/skills/verify-thaddeus/SKILL.md) walk with the
compiled binary. Owner `did:key:z6MkfPpV…KEgte`, guest `did:key:z6MkqSBY…LSsiT`,
each with its own `HOME`, and a server on its own `--data` and port.

**User path.** `init acme/web`, two pushes (`published to main (2 head(s))`),
`query why` printed `[verified] human: print a greeting`. The owner granted the
guest, the guest cloned and read `src/main.rs`, the guest's push exited 1 with
`owner signature required to publish`, `owner land` printed
`landed to main (3 head(s))`, and both pulled 3 heads.

**A second server on the same `--data`.** It printed

```text
waiting 10.0 s to see whether this store's other server is still running (node 7a9d2cc7 on kvm, pid 414680, thaddeus 0.1.14-alpha, serving since 2026-12-10T11:23:48.213Z)
error: another thaddeus server is running on this store (node 7a9d2cc7 on kvm, pid 414680, thaddeus 0.1.14-alpha, serving since 2026-12-10T11:23:48.213Z), and this server orders each repository's writes in its own process, so two servers on one store would overwrite each other's view updates. Stop it first, or give each server its own store
```

and exited 1 after 10.2 s. The first server still answered `GET /repos` with 200
and the guest's pull still worked.

**A paused server and a held push.** The first server got SIGSTOP. The owner
started a push against it, which hung. A second server on the same `--data`
waited 10.0 s and served. The first server got SIGCONT and exited with

```text
error: another thaddeus server (node e60d7a05 on kvm, pid 416290) found this server's node record unchanged, judged it stopped and took over the store. This server has stopped serving.
```

The held push exited 1 with `… nothing was uploaded, please retry`. A fresh
clone from the second server showed the same 3 operations as before the pause.
After SIGINT on the second server, an inventory showed one key under
`server/node/`: the first server's tombstone. A server restarted on the original
port took 0.23 s with no wait line, and the retried push published 4 heads,
which the guest pulled.

**Restart after SIGKILL.** On the same machine the restart took 0.23 s with no
wait line.

**A record left by a server on another machine.** A record with another boot id
was written into the store by hand, as a crashed container or host would leave
it. The binary printed
`waiting 10.0 s …(node ffffffff on other-machine, pid 1 …)`, started after 10.2
s, and the next push published 5 heads. A real container restart was not tried:
this machine allows neither `unshare` of a pid namespace nor Docker for this
user. The unit test "a record from another pid namespace is watched even when
its pid is free here" covers the decision.

**Two servers on one MinIO prefix.** The second exited 1 after 10.2 s with the
same refusal. The owner created `acme/s3web` and pushed through the first. It
stopped on SIGTERM, a restart took 0.24 s with no wait line, and the guest
cloned the repository.

## Regressions checked

The drill and the workload start, stop and kill real `thaddeus serve` processes,
and `bench/src/e2e/serve.ts` stops them with SIGTERM, which `serve` now handles.

| Run                                                                    | Observed                                                                                                               |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `moonx bench:drill` (second data directory)                            | 32 of 32 steps in 11.5 s; 25 keys backed up, 37 rolled back, as in the recorded run of 2026-12-06                      |
| `moonx bench:drill -- --s3 … --s3-endpoint` (MinIO)                    | 32 of 32 steps in 11.5 s; 25 keys backed up, 37 rolled back                                                            |
| `moonx bench:workload -- --agents 4 --rounds 3 --faults kill --seed 7` | Killed and restarted in 515 ms, of which 300 ms is the workload's fixed down time; durability 17 checked, 0 violations |

The key counts match the recorded run. They do not name the keys; the CLI test
"a second serve on the same --data exits 1 and the first keeps serving" checks
directly that a server stopped with SIGTERM leaves nothing under `server/node/`.

## Review

Sol was not reachable: the Codex provider is disabled in T3. A separate Claude
reviewer (Claude Opus 5.5, not Sol) read the diff with the sol-loop brief. Round
1 asked for changes: two shoulds and three nits, all fixed.

- **S1.** A heartbeat that lands but whose call throws, as an S3 PUT can when
  its answer is lost, left the node with an old version. The next heartbeat got
  `conflict` against its own record, and a healthy lone server exited 1. On
  `conflict` the node now reads the key, and if it holds its own record it takes
  that version and writes again.
- **S2.** A second `serve` stopped during its 10 s wait died without deleting
  its `starting` record, because the signal handlers came after startup. A later
  heartbeat more than four heartbeats late could then find that record and stop
  the healthy server. The handlers now come first and abort the wait, which
  deletes the record. The late-heartbeat check no longer runs on `shared`
  backends, whose conditional write rules out the case it looks for, and it
  skips records whose process is provably gone.
- **S3 to S5.** The gap since the last heartbeat is now the larger of the
  monotonic and wall-clock gaps; a second signal waits for the first stop; the
  process tests use a 200 ms heartbeat and accept either wording of a takeover.

Each of the three code fixes for S1 and S2 has a test. Removing the fix made
that test fail: S1's test, the `shared` backend test, and the
provably-gone-record test each failed with the fix taken out and passed with it
back. The CLI test "a second serve stopped while it waits exits 0 and deletes
its record" covers the handlers.

Round 2 approved and raised two nits, both taken. After the S1 path took an
earlier heartbeat's version, `serve()` could return although its own `serving`
write had not landed; it now counts landed heartbeats instead of comparing beat
numbers. And a heartbeat more than 8 s late on `FileBackend` while a live second
server is still in its startup watch stops both servers;
[node-guard.md](node-guard.md#where-a-second-server-could-still-slip-through)
now lists that case.

## Bot review on the PR

Macroscope found that a released guard still let writes through while its last
heartbeat was fresh; the fence now refuses them (31c43d3). CodeRabbit raised 15
points on the first commit, the same one among them. The code fixes:

- A create whose answer was lost deletes the record it may have written, so a
  failed start leaves nothing to wait out.
- A failed delete on release can be retried, and concurrent releases share one.
- An abort while the serving state is written ends the start.
- A watched record that another starting server retires during the watch, or
  that disappears, no longer counts as a running server.
- The fence re-checks for a release after it waits for a heartbeat.

Each of the first four has a test that failed with the fix taken out. The
two-starter test now fails if both children ever announce serving, not only if
both survive, and the two instant-restart tests run only where Linux exposes the
boot id and pid namespace. The rest were wording: the help text and this
contract now say the wait is five heartbeats, 10 s at the default, and say what
a store outage, several writes in flight, and a restored crashed record do.

## The acceptance criteria

| Criterion                                                                                    | Where it stands                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Correctness under concurrent writers, stale reads, retries, process death and storage faults | Concurrent starts, a paused writer, SIGKILL, and a store refusing heartbeats are tested. Stale reads stay possible on a paused server; its writes are refused. One write in flight during a pause can still land ([node-guard.md](node-guard.md#where-a-second-server-could-still-slip-through)). |
| Multi-node load, restart, partial-write, stale-writer, failover and rollback tests pass      | Restart, stale writer and failover (taking over from a stopped server) are the process tests and CLI runs above. The drill covers rollback with the guard in place. A second server is refused rather than load-tested, because the server cannot run on two nodes until THA-68.                  |
| The system refuses unsafe topology and backend combinations                                  | `topologyVerdict` allows more than one node only when the server's ordering and the backend's domain are both `shared`. The server's ordering is `process` until THA-68, so `serve` refuses a second server on every backend today.                                                               |
| Caches are disposable and cannot authorize or linearize writes                               | The guard reads node records from the store each time and caches nothing. The per-process repository cache and lock are why the verdict refuses a second server.                                                                                                                                  |
| Runbooks include observed evidence                                                           | [node-guard.md](node-guard.md#operations) and this document; [s3-backend.md](s3-backend.md#one-server-per-prefix) and [deploy.md](deploy.md) point to them.                                                                                                                                       |

## Not covered

- A container restart with a real new pid namespace, as above.
- AWS S3 and R2. The S3 runs used MinIO on loopback.
- A rolling upgrade from a server without the guard. An older server writes no
  record, so the two do not see each other; nothing here tests that.
