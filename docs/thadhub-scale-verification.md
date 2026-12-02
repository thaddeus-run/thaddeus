# ThadHub at scale: verification record

What was run and observed for the
[design](superpowers/specs/2026-12-01-thadhub-scale-design.md) and the
[plan](plans/2026-12-01-thadhub-scale.html). Each section names the machine, the
commit and the command, and says what the run showed and what it did not.

## Stall at 15,000 files

Machine: the KVM host, 7.7 GB of RAM and no swap, 4 cores. Other sessions held
about 4 GB during these runs (a ClickHouse server, two Hermes processes, the T3
server and another project's Playwright tests). Code: `main` at `34168db`, in a
separate checkout, with no changes.

Command, from `ee/hub`, with workerd, `alchemy dev` and the perf script sampled
every 10 s by `ps` and `free`:

```bash
PERF_FILES=<n> timeout 2700 bun test/perf/measure.ts
```

| Run | Files  | What happened                                                                                                                                                                                                                     |
| --- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 15,000 | The source built in 77 s. `alchemy dev` did not answer its health check within 240 s: the checkout's Vite cache was cold. `test/health.test.ts` then warmed it in 49 s.                                                           |
| 2   | 15,000 | The perf script was killed with exit 137 while building the source, at 1.7 GB of resident memory with 754 MB available on the host.                                                                                               |
| 3   | 10,000 | The source built and was read in 38 s. `begin` then answered 502, "Failed to reach the worker". workerd was at about 230 MB ten seconds before and was gone at the next sample; available memory had dropped to 265 MB meanwhile. |

Not shown: the upload stall itself, and why workerd went away in run 3. This
account cannot read the kernel log, so an out-of-memory kill is likely but not
confirmed. No profiler was attached: Alchemy's local runtime has no inspector
option that I found.

What the runs do show is that on this host, today, memory decides whether a
migration of this size runs at all. That matches the design's reasoning: `begin`
decodes and checks the whole evidence in one request, and the tenant object
keeps all of it afterwards.

In process, without workerd (`packages/migrate` with a `MemoryBackend`, a recon
script not committed), uploads did not slow down: 1.15 s per 500 files at 2,000
files, and 1.6 to 1.7 s per 500 at 8,000. An uncached load of the stored
evidence at 2,000 files took 3.5 s and kept about 7 MB.

## Bounded migration at 15,000 files

Machine: the same KVM host (AMD EPYC-Rome, 4 cores, 7.7 GB of RAM, no swap).
Other sessions held about 4 GB, and through most of this work one of them ran
the hub's test files one at a time, each with its own `alchemy dev`.

Code: `feature/thadhub-scale`, committed, with the CLI compiled from the same
tree by `CI= moon run cli:compile`. Runs 1 and 2 used `f618171`. Run 3 used
`4f0a923`, which adds three fixes after them: `Source.latest()` reads only the
source's view heads before the cutover instead of pulling the source again, an
evidence part holds at most 4,000 records, and the CLI prints a refusal whose
error is an object.

Source: the repository task 8 built, `acme/perf`, 15,000 files over 6 versions,
on disk under `.agents/ignore/task8/disk15k` and served by the compiled
`thaddeus serve`. Every file is about 25 bytes. The page cache was not evicted
first.

Command, from the repository root, with `ps` and `free` sampled every 10 s:

```bash
bun --smol .agents/ignore/task9/run.ts <out-dir> both
```

The script is gitignored and not committed. It starts `thaddeus serve` on that
data and a hub under `alchemy dev` with `startDev` from
`ee/hub/test/support/dev.ts`. It signs Alice in, creates the organization
`perf`, links the source owner's key with `/__test/link-key`, and gives the
compiled CLI a HOME whose identity is that key. Then it runs
`thaddeus hub migrate <keyless> acme/perf --to perf/perf` and stamps each line
the CLI prints with the time. The CLI reaches the hub through a proxy in the
script that logs each request's body size, status and time. With `both`, the
script then migrates the same source into `perf/perf2`, kills the CLI halfway
through patches or verify, whichever took longer, and runs it again. For run 3
it also handles a hub that dies. When a `hub migrate` run fails and
`/api/health` does not answer, it restarts the hub with `dev.restart()`, which
keeps the stage and its Durable Object storage, and runs the same command again,
at most twice.

This is the dev server, not the production build section 5 of the design asks
for. No harness runs the production build in workerd on this branch yet.

### Runs

Before each run I waited until `free -m` showed at least 2,500 MB available,
which took 18 minutes before run 1 and 17 before run 3. Available memory moved
between 230 and 2,821 MB as the other session's hub tests started and stopped.

| Run | Code      | Started (UTC) | Available at start | What happened                                                                                                                                                                                                                                                                 |
| --- | --------- | ------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `f618171` | 00:54:49      | 2,677 MB           | The hub never started. At 00:55:11, 16 s after `alchemy dev` began creating the app, its Vite process got SIGKILL. The other session's test processes held 1.1 to 1.3 GB then, and available memory was 909 MB at the last sample before the kill.                            |
| 2   | `f618171` | 01:01:37      | 2,704 MB           | Every step through verify finished. The cutover request got 502 in 28 ms. Vite had gone between the samples at 01:07:29 and 01:07:42, when 237 and 234 MB were available, and workerd stayed up. No other hub was running. The CLI exited 1, so the resume run did not start. |
| 3   | `4f0a923` | 02:29:31      | 2,768 MB           | Finished, with one restart of the hub. The interrupted migration finished too. Details below.                                                                                                                                                                                 |

Run 3, in order:

1. 02:29:48. The CLI started reading the source. About 14 s after the run
   started, the other session started a hub test of its own, whose processes
   grew to 1.6 GB. Available memory stayed between 221 and 264 MB until
   02:32:34. The keyless server closed the CLI's first read 8 times while it
   loaded the repository, and the CLI sent it again each time.
2. Between 02:32:34 and 02:32:47, my hub's Vite process (1,005 MB) was gone.
3. 02:33:40. The CLI had read the source. Its first hub request, `prepare`, got
   `refused: Failed to reach the worker (upstream address: http://127.0.0.1:44657/) (ProxyError)`,
   and it exited 1 after 231.4 s. It had not signed a consent yet.
4. The hub did not answer `/api/health`. `dev.restart()` on the same stage took
   15.6 s, until 02:33:55.
5. 02:33:55 to 02:35:45. The same command ran from the start, since the first
   run had stopped before `open`. It printed
   `migrated 15000 files, cut over at version 6` after 109.9 s and exited 0.
6. Alice read `src/pkg000/file0.ts` and `src/pkg149/file99.ts` from `perf/perf`
   through `/api/raw`. Both matched the source.

### Steps

Times come from the lines the CLI printed, and request counts and times from the
proxy. The source reads go to the keyless server and are not in the proxy log.
Run 3 is the completed run after the restart. Run 2 is the earlier run on
`f618171`.

| Step                    | Run 3   | Run 2       | Run 3 requests       | Run 3 slowest | Notes for run 3                                                                                       |
| ----------------------- | ------- | ----------- | -------------------- | ------------- | ----------------------------------------------------------------------------------------------------- |
| Read the source         | 49.5 s  | 75.3 s      |                      |               | The keyless server already held the repository from the failed first run; in run 2 it loaded it first |
| prepare, issue, open    | 0.4 s   | 0.6 s       | 3                    | 230 ms        |                                                                                                       |
| evidence                | 17.6 s  | 26.1 s      | 12                   | 2.0 s         | 24,732,069 bytes, parts of 670,307 to 2,660,729 bytes, each 457 ms to 2.0 s, median 1.7 s             |
| finish                  | 3.8 s   | 87.9 s      | 1                    | 3.8 s         | The final check over every operation, in one request                                                  |
| missing and upload      | 22.2 s  | 40.0 s      | 4 missing, 75 upload | 375 ms        | Uploads median 115 ms, slowest 204 ms                                                                 |
| patches                 | 9.3 s   | 54.6 s      | 75                   | 228 ms        | Median 120 ms                                                                                         |
| verify                  | 6.3 s   | 17.5 s      | 30                   | 1.3 s         | Median 173 ms. The slowest is the last, which checks the history                                      |
| Read the source's heads | 19 ms   | 69.1 s      |                      |               | `Source.latest()`: from the last verify answer to the cutover request                                 |
| cutover                 | 0.7 s   | 502         | 1                    | 699 ms        |                                                                                                       |
| Start to cutover        | 109.9 s | not reached | 201 to the hub       |               | 1 min 50 s                                                                                            |

Against the 10-minute target: the completed run took 1 min 50 s from start to
cutover. Counted from the first run's start, with its failure, the health check
and the restart, the migration took 5 min 57 s, from 02:29:48.7 to 02:35:45.5.
Both are under 10 minutes on this host, under `alchemy dev`.

Every step was faster in run 3 than in run 2. Two of the fixes explain part of
that: smaller evidence parts, and reading only the heads before the cutover.
Nothing changed in `finish`, the uploads, the patches or verify, yet they were
1.8 to 23 times faster; `finish` took 3.8 s against 87.9 s. During run 2's
`finish`, available memory was 236 to 256 MB, so the host had almost no page
cache; during run 3's it was 480 to 503 MB. I think memory pressure slowed run
2, but these runs do not prove it.

### Request bodies

What the code allows, as of the final fix wave (the line numbers are from that
commit; runs 1 to 3 used earlier ones):

- Any step's body is at most 32 MiB (`BODY_LIMIT`,
  `ee/hub/src/server/machine.ts:52`). The route reads `evidence` and `upload`
  bodies to at most `UPLOAD_LIMIT`, `PUT_LIMIT` plus 1 MiB, which is 17 MiB
  (`ee/hub/src/trusted/client.ts:6` and `:13`, `bodyLimit` at `machine.ts:335`).
- An evidence part of several records is at most 8 MiB (`EVIDENCE_PART_BYTES`,
  `packages/migrate/src/migrator.ts:376`) and 4,000 records
  (`EVIDENCE_PART_RECORDS`, `migrator.ts:383`, refused above that at
  `ee/hub/src/trusted/tenant-object.ts:818`). Only a part of one record may go
  up to 17 MiB.
- An upload of several files holds at most 200 files (`BATCH_FILES`,
  `migrator.ts:356`) and 8 MiB of plaintext (`BATCH_BYTES`, `migrator.ts:362`),
  with a header of at most 1 MiB (`UPLOAD_HEADER_LIMIT`,
  `tenant-object.ts:697`). One file alone may be up to 16 MiB (`PUT_LIMIT`).
- A `missing` answer lists at most 5,000 files (`MISSING_LIMIT`,
  `migrator.ts:368`). A `patches` slice builds at most 200 pairs, reads at most
  64 MiB, and diffs no further pair once the pairs it diffed reach 200,000,000
  units of work, each pair's lines times its edit cap (`PATCH_FILES`,
  `PATCH_BYTES`, `migrator.ts:398` and `:405`; `PATCH_EDIT_BUDGET` and
  `patchWork` in `packages/migrate/src/patch.ts`). It always builds at least one
  pair. Runs 1 to 3 ran under an earlier rule that started no new pair after
  1,000 ms. The fix wave replaced it, because a Worker's clock moves only on I/O
  and diffing does none.
- A `verify` slice opens at most 500 files or 64 MiB (`VERIFY_FILES`,
  `VERIFY_BYTES`, `migrator.ts:386` and `:392`).
- `begin` and `put` from older CLIs are read to at most 64 MiB and dropped, then
  answered with 410 (`RETIRED_BODY_LIMIT`, `machine.ts:74`).

Observed in run 3: the 45,007 evidence records went in 12 parts, and the largest
request body was 2,660,729 bytes (2.5 MiB), an evidence part. In run 2, before
the record cap, the same records went in 4 parts of up to 8,179,105 bytes.
Upload bodies were at most 29,603 bytes, because this repository's files are
tiny, so neither run came near the 8 MiB batch bound. `patches` bodies were 338
bytes and the cutover's 811. The largest answer was 554,542 bytes, a `missing`
list of 5,000 files, and the cutover answered with 58,047 bytes.

### Memory

workerd's resident memory in run 3 was 213 to 221 MB during the first CLI run.
After the restart it was 228 to 442 MB during the full migration, highest at
02:35:38 during patches and verify, then 478 to 518 MB during the interrupted
migration, with both repositories stored. Its peak was 518 MB at 02:38:18. That
is the whole workerd process: the Worker, every Durable Object and the local
storage, not the tenant object's heap alone. In run 2 workerd peaked at 550 MB
during the patches.

The other processes of run 3 at their peaks: Vite under `alchemy dev` 1,127 MB
after the restart (about 550 to 600 MB from 02:36:28), alchemy's bun processes
360 to 470 MB together, the CLI 346 MB, and the keyless server 212 MB. In run 2
the CLI peaked at 529 MB, while it pulled the source a second time. After the
restart, available memory was at least 378 MB.

### Interrupted and resumed

In run 3, after the full migration, the script migrated the same source into
`perf/perf2` and sent SIGKILL during the patches:

- The killed run read the source in 49.5 s, sent 12 evidence parts, finished the
  evidence, uploaded all 15,000 files and made 38 `patches` requests. It got
  SIGKILL right after `built 7600 of 15000 patches`, 95.0 s after it started.
- The rerun printed
  `continuing under the consent signed at 2026-12-02T02:36:35.694Z`, which is
  the killed run's consent, then
  `the hub already has 45007 of 45007 evidence records` and
  `resuming: 15000 of 15000 files are already on the hub`. It printed no
  `sent evidence part` line.
- The proxy log shows what the rerun sent: `prepare`, `issue`, `status`, `open`,
  `finish` (374 ms), one `missing`, no evidence and no uploads, 37 `patches`
  requests, 30 `verify` requests and the cutover. 38 and 37 `patches` requests
  make the 75 of the full run, so the patches went on from the stored cursor.
- The rerun took 60.9 s, 49.1 s of it reading the source. It cut over at version
  6, and Alice read both files from `perf/perf2` with the source's contents.

The 600-file rehearsal of the same script on `f618171` showed the same, with a
kill after `built 400 of 600 patches`.

### Not shown

- A run of 15,000 files from start to cutover without a restart. Every attempt
  on this host lost the hub's Vite process to memory pressure at some point. In
  run 3 the hub died before the first hub request, so the rerun started over. No
  migration was resumed across a hub restart.
- The interruption during verify. Only the patches were interrupted.
- The production build. These are `alchemy dev` numbers.
- The tenant object's heap against 64 MiB. Local workerd does not enforce the
  128 MB isolate limit and reports no heap per object. The resident memory above
  covers the whole process.
- CPU per request against 5 s. Local workerd does not enforce CPU limits, and
  the times above are wall times through the dev server, not CPU time. In run 3
  every request took under 4 s, the slowest being `finish` at 3.8 s. In run 2
  `finish` took 87.9 s and one `patches` request 5.3 s, and I cannot say how
  much of that was CPU.
- Upload batches near their byte bound. Every file here is about 25 bytes.
- Why Vite died. An out-of-memory kill is likely, but this account cannot read
  the kernel log (`dmesg` is not permitted).
- `PERF_FILES=15000 PERF_ONLY=migrate bun test/perf/measure.ts`. It builds the
  source in process, which was killed at 15,000 files on this host before, so I
  did not run it.

## Rollback at 15,000 files

Machine: the KVM host, with 2,928 MB available at the start. Code:
`feature/thadhub-scale` at `aecc1f0`, after the final fix wave, with the CLI
compiled from it by `CI= moon run cli:compile`. Source: the same `acme/perf`,
15,000 files over 6 versions, from `.agents/ignore/task8/disk15k`.

Command, from the repository root, with `ps` and `free` sampled every 10 s:

```bash
bun --smol .agents/ignore/task9/run-rollback.ts <out-dir> rollback
```

`run-rollback.ts` is the task 9 script with one more mode, gitignored like it.
It migrates `acme/perf` into `perf/perf` through the compiled CLI and the
logging proxy, reads two files back, then runs
`thaddeus hub rollback perf/perf --yes` through the same proxy.

What it showed on 2026-12-02, from 04:05:25 UTC:

- The migration finished without a restart:
  `migrated 15000 files, cut over at version 6` after 133.8 s, 74.1 s of it
  reading the source. The 75 `patches` requests took at most 275 ms each under
  the work budget, and Alice read `src/pkg000/file0.ts` and
  `src/pkg149/file99.ts` back with the source's contents.
- The rollback ran as one request. The proxy logged
  `POST /api/trusted/perf/perf/migrate/rollback` answered 200 in 1,697 ms. The
  CLI, with its resolve and issue requests, exited 0 after 2,051 ms and printed
  `withdrew perf/perf from …; the keyless source is the only copy again`. A read
  of `src/pkg000/file0.ts` afterwards answered 404.
- The request deleted every key under the repository's `trusted/` prefix: one
  sealed record and one facts record per file and one patch per changed pair,
  15,000 each here, plus the revisions, so about 45,000 keys.

Not shown: workerd's memory during the rollback, which ended between two
samples; workerd peaked at 514 MB during verify. CPU time against Cloudflare's
limit, since local workerd reports none. A repository whose files are larger
than 32 KiB, whose records live in R2 and would each need an R2 delete.

## Sign-in limit

Machine: the KVM host. Code: `feature/thadhub-scale` at `b5da772`, rebased on
`main` with #257. Command, from `ee/hub`:

```bash
bun --smol test test/sign-in-limit.test.ts
```

The test starts `alchemy dev` with `HUB_RATE_LIMIT=1`, which turns the limit on
for that test stage; other test stages keep it off. Every request names its
address in `cf-connecting-ip`. On 2026-12-02 its three tests passed:

- 10 concurrent requests for a magic link from one address: 5 answered 200 and 5
  answered 429, the magic-link plugin's 5 per 60 s. A request from another
  address right after answered 200.
- From a third address, 5 requests answered 200. The test then evicted the
  limiter object for that address and path through `/__test/ratelimit/evict`,
  and the next request answered 429: the count survived the eviction in the
  object's storage.
- 6 concurrent requests to `/sign-in/social` from one address: 3 answered 429,
  Better Auth's 3 per 10 s on the other sign-in paths. The test counts the 429s
  and does not check what the other three answered.

Not shown:

- More than one isolate or location. Local workerd runs one isolate. What the
  test shows is that the count lives in one Durable Object per address and path,
  which is what every isolate would share.
- Production. #253's probe, 40 quick sign-in-link requests for an address
  outside the allowlist, runs against hub.thaddeus.run after this merges and
  deploys. It has not run yet.

## Pages on a production build

Machine: the KVM host (AMD EPYC-Rome, 4 cores, 7.7 GB of RAM, no swap). Other
sessions held about 4.7 GB, and `free -m` showed 2,980 to 3,011 MB available
when each run started. Code: `feature/thadhub-viewer` at `251eb2f`, committed.
Nothing under `ee/hub` changed during the runs except `ee/hub/dist`, which a
production run builds before it starts the hub.

Command, from `ee/hub`, on 2026-12-02, with `ps` and `free` sampled every 10 s:

```bash
PERF_FILES=1000 PERF_BUILD=prod bun test/perf/measure.ts
PERF_FILES=1000 PERF_BUILD=dev bun test/perf/measure.ts
```

`PERF_BUILD=prod` is `startProd` in `ee/hub/test/support/prod.ts`. It builds
`dist/` with the Vite build Alchemy runs for `moonx hub:deploy`, then starts
`alchemy dev` with `HUB_SERVE_BUILD=1`. With that set, `alchemy.run.ts` declares
the Website as a prebuilt Worker: workerd runs `dist/server` unchanged and
serves `dist/client` as static assets, with the local Postgres, Durable Object
and R2 storage and the test hooks. No Vite process runs.

Before it times anything, the script opens the sign-in page in a browser context
of its own and checks what the hub serves. On the production build the page's
only module script was `/assets/index-R9sU3vcz.js`, byte for byte the file in
`dist/client`, and React DOM reported `bundleType` 0 to a stand-in DevTools
hook, which means a production build. With `PERF_BUILD=dev` the same check saw
`/@id/virtual:tanstack-start-dev-client-entry` and `bundleType` 1. A production
run stops when the check fails, and it checks each timed page's scripts again.

The repository has #253's shape: 1,000 files, one of them `big.ts` with 100,000
lines, and a version that rewrites all 500 lines of 200 files, a patch of
200,000 lines. The file check waits for the first line on screen, scrolls
400,000 px and waits for a line past `f1000`. The change check waits for the
first file's first changed line, scrolls 200,000 px and waits for a line of a
later file. Each time therefore covers the first screen and one scroll. The tree
and the file get a warm-up load and then five timed loads; the change is loaded
once.

| Page                    | Production build, `251eb2f`                                    | Development build, #253 |
| ----------------------- | -------------------------------------------------------------- | ----------------------- |
| Tree of 1,000 files     | median 232 ms; loads 239, 244, 177, 232 and 184 ms             | median 330 ms           |
| File of 100,000 lines   | median 1,531 ms; loads 1,559, 1,510, 1,520, 1,531 and 1,709 ms | about 3.7 s             |
| Change of 200 files     | 5,180 ms, one load                                             | 8.8 s                   |
| Warm-up, tree then file | 292 ms and 1,651 ms                                            |                         |

The design's 1.5 s targets time the first screen alone, so these times compare
with #253's and not with the targets. Neither check waited for colours, and
Pierre showed the 100,000-line file as plain text the whole time (see the next
section).

The migration on the production build took 30.0 s, 12.3 s of it in `patches`. In
the 10 s samples, workerd held at most 577 MB and Chromium's renderer 832 MB,
and the least memory available was 844 MB.

### Highlighting in a worker pool, `b1c9ac0`

Same machine and command (`PERF_FILES=1000 PERF_BUILD=prod`), at 06:18 UTC on
2026-12-02, with `ps` and `free` sampled every 10 s and 2,775 MB available at
the start. Code: `feature/thadhub-viewer` at `b1c9ac0`, committed. The check of
what the hub serves passed as before (`/assets/index-DMLif557.js`, React
`bundleType` 0).

What changed in the page: Pierre highlights in a pool of three workers (one
fewer than the host's four cores, at most four), which the browser creates as
the `_app` layout hydrates. A text file over 256 KiB starts downloading from an
inline script in the page's head, and FileView shows that download. FileView
highlights files of up to 200,000 lines.

The time above measured no highlighting at all. Pierre shows a file of more than
100,000 lines as plain text (its `tokenizeMaxLength` default), and it counts the
empty line after the final newline, so `big.ts` counted 100,001 lines and was
never highlighted, on the main thread or in a worker. A first run of the new
check, on the same code without the raised limit, waited 180 s for the first
line's colours and stopped there; its screenshot shows the file in plain text.

The file check now takes two times from each load, one for each target. The
first runs from navigation start until the first line is on screen with at least
two text colours. The second runs from a 400,000 px wheel scroll, taken from the
wheel event's own timestamp, until a line past `f1000` is on screen with
colours. The check also notes when the first line is on screen in any colour,
and when the scroll's lines are highlighted counted from navigation start. One
warm-up load, then five.

| File of 100,000 lines             | Median   | Worst    | Loads                                | Target                    |
| --------------------------------- | -------- | -------- | ------------------------------------ | ------------------------- |
| First lines highlighted           | 2,458 ms | 7,041 ms | 2,458, 2,427, 2,346, 2,657 and 7,041 | 1.5 s, not met            |
| Lines highlighted after a scroll  | 88 ms    | 677 ms   | 88, 40, 103, 677 and 59              | 200 ms, met at the median |
| First line on screen, any colour  | 1,415 ms | 5,968 ms | 1,349, 1,415, 1,316, 1,441 and 5,968 |                           |
| From navigation to scroll's lines | 2,559 ms | 7,126 ms | 2,559, 2,494, 2,502, 3,975 and 7,126 |                           |

The warm-up load took 2,548 ms to the first highlighted lines and 64 ms for the
scroll.

In the same run the tree took a median of 251 ms (loads 251, 251, 257, 253 and
228 ms) and the change of 200 files 4,087 ms in one load, against 5,180 ms at
`251eb2f`. The change page's diffs also highlight in the pool now. The migration
took 29.9 s, 12.4 s of it in `patches`.

Memory was tighter than in the run before. Available memory fell to 239 MB at
06:19:28, during the file loads, when Chromium's renderer, which also runs the
dedicated workers, held 1,294 MB; workerd held at most 564 MB. In the run at
`251eb2f` the renderer peaked at 832 MB. The slow fifth load fell in that
minute. In the fourth, 641 ms passed between the first highlighted lines and the
wheel event, and the scroll took 677 ms.

Where the time goes comes from a diagnostic run on the same commit, outside
`measure.ts`: a fresh hub with the same 1,000 files and `big.ts`, four loads of
the file page, and timestamps taken in the page. The second load, typical of the
four (2,349 to 2,551 ms to colours):

| Step                                     | ms from navigation start |
| ---------------------------------------- | ------------------------ |
| Page HTML arrives                        | 548                      |
| Head script starts the raw fetch         | 565                      |
| React hydrates the page                  | 615                      |
| Raw route's first byte, then its last    | 1,135 and 1,149          |
| The pool creates its three workers       | 1,176                    |
| All three workers ready                  | 1,239                    |
| File sent to a worker                    | 1,260                    |
| First line on screen, plain              | 1,276                    |
| Worker answers with the highlighted file | 2,337                    |
| First line on screen, highlighted        | 2,467                    |

- The HTML takes about 550 ms. The page's loader reads the whole 6.8 MB file to
  learn its size and whether it is binary, and the tree page, which reads no
  file, finishes in about 250 ms, so the read is likely most of it. The raw
  route then takes about 570 ms to read the file again.
- The raw request starts before hydration, as intended, but the pool creates its
  workers only at 1,176 ms, just after the download ends, though React creates
  the pool at hydration. The likely cause is that the chunks the pool loads
  first (the themes, the worker script) come from the same local workerd while
  the raw route keeps it busy. This was not confirmed.
- The worker takes about 1,080 ms, because Pierre's worker highlights the whole
  file in one request, not the lines on screen first.

### Sizes from stored facts and a streamed first screen, `f6e92ee`

Same machine and command, at 07:05 UTC on 2026-12-02, with 2,744 MB available at
the start. Code: `feature/thadhub-viewer` at `f6e92ee`, committed. The check of
what the hub serves passed (`/assets/index-CKrAp4dO.js`, React `bundleType` 0).

What changed in the page:

- The page's loader takes a file's size and type from the facts record stored at
  upload, through the tenant object and the same read authorization, and opens
  only a file it sends with the page.
- The page reads a large file's download as it arrives. Pierre's `FileStream`
  highlights the first 200 lines on the main thread from the first piece. Once
  all of the file is here, a worker highlights it into the pool's cache, and the
  virtualized file replaces those lines at the place the reader scrolled to.

Pierre 1.6.4 highlights progressively only in `FileStream`. `File` and the
worker highlight a file whole: `renderFileWithHighlighter` tokenizes all of
`contents`, and the worker takes one request per file. `FileStream` keeps every
line it draws and is not virtualized, so it gets the first screens only.

The scroll now starts once the whole file is in place (`fullView`), since before
that only the first 200 lines are on the page. The first number is unchanged:
navigation start to the first line on screen with colours.

| File of 100,000 lines             | Median   | Worst    | Loads                                | Target                     |
| --------------------------------- | -------- | -------- | ------------------------------------ | -------------------------- |
| First lines highlighted           | 800 ms   | 1,517 ms | 800, 766, 775, 1,036 and 1,517       | 1.5 s, met in four of five |
| Lines highlighted after a scroll  | 74 ms    | 115 ms   | 71, 50, 81, 115 and 74               | 200 ms, met in all five    |
| The whole file in place           | 1,942 ms | 2,677 ms | 1,924, 1,761, 1,942, 2,284 and 2,677 |                            |
| From navigation to scroll's lines | 2,093 ms | 2,799 ms | 2,039, 1,858, 2,093, 2,609 and 2,799 |                            |

The warm-up load took 707 ms to the first highlighted lines and 56 ms for the
scroll.

A run 13 minutes earlier, on the same code without the scroll carry-over, gave a
median of 965 ms and a worst of 2,039 ms for the first lines, and 106 ms and 403
ms for the scroll. Available memory fell to 383 MB during its file loads. The
two runs differ by about 160 ms at the median, so neither median is precise to
better than that.

In the same run the tree took a median of 224 ms (loads 213, 224, 243, 246 and
222 ms) and the change of 200 files 3,881 ms in one load. The migration took
29.8 s, 12.5 s of it in `patches`. Available memory fell to 488 MB at 07:06:29,
during the file loads, when Chromium's renderer held 1,169 MB; workerd held at
most 494 MB.

The same diagnostic as before, on `f6e92ee`, second of four loads (the four
reached the first highlighted line at 805, 786, 990 and 898 ms):

| Step                                  | ms from navigation start |
| ------------------------------------- | ------------------------ |
| Page HTML arrives                     | 50                       |
| Head script starts the raw fetch      | 69                       |
| React hydrates the page               | 125                      |
| The page mounts the first-lines view  | 186                      |
| Raw route's first byte, then its last | 651 and 671              |
| The pool creates its three workers    | 715                      |
| First line on screen, highlighted     | 786                      |

- The HTML arrives in 50 to 120 ms, against about 550 ms before.
- Most of the remaining time is the raw route: 580 to 670 ms from the request to
  its first byte, because it reads and decrypts the whole 6.8 MB file before it
  sends anything. Reading the response as it arrives helps only after that.
- The main thread's highlighter, which the first lines need, arrives with the
  pool's chunks just after the raw download ends, and the first line is drawn 30
  to 115 ms later. The likely cause is still local workerd answering those
  requests behind the raw route. This was not confirmed.

### The change page on one CodeView, `a259bc4`

Same machine. Code: `feature/thadhub-viewer` at `a259bc4`, committed. Two runs
on 2026-12-02, started at 09:00:52 and 09:02:28 UTC, with 2,873 and 2,882 MB
available at the start and `ps` and `free` sampled every 10 s. Nothing under
`ee/hub` changed during the runs except `ee/hub/dist`. The check of what the hub
serves passed in both (`/assets/index-BJa4echr.js`, React `bundleType` 0).

Command, from `ee/hub`:

```bash
PERF_FILES=1000 PERF_BUILD=prod PERF_ONLY=change bun test/perf/measure.ts
```

`PERF_ONLY=change` skips the tree and the file. The repository and the change
are the same as above: 1,000 files, and a version that rewrites all 500 lines of
200 files, a patch of 200,000 lines. The page data cut it into two parts: the
first 4 files (up to 256 KiB of patch text), then the other 196.

What changed in the page: one Pierre `CodeView` holds every file. Each file is
parsed and added as soon as its NDJSON line arrives, so the first diff shows
before its part ends. The next part shows when the reader comes within two
screens of the end of what is shown, and one part past that is read ahead.
Highlighting runs in the worker pool from `b1c9ac0`.

Each load takes two numbers. `firstLine` runs from navigation start until the
first changed line of `changing/c0.ts` is on screen with at least two text
colours. Then, once the status line shows the first part's 4 files, one wheel
scrolls the diff to the end of what is shown. `nextPart` runs from that wheel
event's own timestamp until the first line of the next part's first file (from
the page data) is on screen with its colours. One warm-up load, then five.

| Change of 200 files, run 1 | Median | Worst  | Loads                      | Target                 |
| -------------------------- | ------ | ------ | -------------------------- | ---------------------- |
| First changed line         | 475 ms | 707 ms | 667, 707, 422, 443 and 475 | 1.5 s, met in all five |
| Next part after the end    | 216 ms | 704 ms | 133, 134, 704, 216 and 217 | 1 s, met in all five   |

| Change of 200 files, run 2 | Median | Worst  | Loads                      | Target                 |
| -------------------------- | ------ | ------ | -------------------------- | ---------------------- |
| First changed line         | 480 ms | 811 ms | 463, 469, 789, 811 and 480 | 1.5 s, met in all five |
| Next part after the end    | 165 ms | 205 ms | 167, 205, 164, 158 and 165 | 1 s, met in all five   |

The warm-up loads took 794 and 731 ms to the first line, and 204 and 221 ms for
the next part.

In every timed load the wheel came 60 to 137 ms after the first line, before the
second part had finished downloading (`readAhead` false in all ten). So the
next-part times include waiting for that part's first file to arrive over the
stream, not only drawing a part already read ahead. A reader who stays on the
first screen longer than the download would see the read-ahead part at once.

The old page, at `f6e92ee`, took 3,881 ms in one load from navigation start
through its first screen and one scroll, and showed the second part only on a
click.

Each run took about 75 s, the migration 31.2 and 30.6 s of it. Available memory
was at least 1,279 MB in the first run and 1,293 MB in the second. The change
loads took about 10 s, so one sample per run caught Chromium's renderer, at 307
and 416 MiB. workerd held at most 457 MiB.

Not shown here:

- The 1M and 10M-line changes, and scrolling a change to its last file. They are
  in [Change page at 1M and 10M lines](#change-page-at-1m-and-10m-lines).
- A next part that was read ahead before the reader reached the end. The
  measurement scrolls at once, the harder case.

### The development build in the same session

Two runs with `PERF_BUILD=dev`, started at 05:17:07 and 05:21:59 UTC, migrated
the repository and timed the tree, with medians of 298 ms and 325 ms. Both then
lost Vite's dev server during the first load of the file. In each, Vite's node
process held 1.0 to 1.1 GB, available memory fell to 237 MB and then 212 MB, and
at the next sample the process was gone. The page showed
`Failed to reach the worker` with status 502, and the check timed out after 180
s. I stopped after the second run, so there is no development number for the
file or the change from this session.

What did run on both builds was the 1,000-file rehearsal, `PERF_SCALE=small`: a
2,000-line file and 20 files of 50 lines changed. Both ran at `251eb2f`, one
after the other, just before the full-size runs.

| Page                | Production build, median | Development build, median |
| ------------------- | ------------------------ | ------------------------- |
| Tree of 1,000 files | 222 ms                   | 310 ms                    |
| File of 2,000 lines | 332 ms                   | 464 ms                    |
| Change of 20 files  | 847 ms, one load         | 1,198 ms, one load        |

### Not shown

- A full-size development run beside the production one. Vite's dev server did
  not survive the file page on this host, twice.
- Cloudflare itself. Local workerd enforces no CPU or memory limit and serves
  assets from disk.
- Where the old change page's 5.2 s went. No profile was taken before the page
  was replaced at `a259bc4` (above).
- Spread across sessions. Each number above comes from one run.
- The first highlighted lines of the 100,000-line file within 1.5 s in every
  load at `f6e92ee`. There the median is 800 ms and the worst 1,517 ms, and the
  earlier run of the same code had a worst of 2,039 ms with 383 MB of memory
  available. The run after merging #267 met it in all five loads, worst 953 ms
  ([After merging #267](#after-merging-267)). That is one run, so it does not
  show the target holds in every load on a busier host. Most of what remains is
  the raw route reading and decrypting the whole file before its first byte.
- A scroll past the first 200 lines before the whole file is in place. The
  first-lines view holds only those lines, so such a scroll waits for the whole
  file, a median of 1,942 ms from navigation start.
- Whether the workers start late on Cloudflare too. Locally the pool's chunks
  wait for workerd while the raw route runs; Cloudflare serves assets apart from
  the Worker.

## Change page at 1M and 10M lines

Machine: the KVM host (AMD EPYC-Rome, 4 cores, 7.7 GB of RAM, no swap). Other
sessions used about 4 GB, and `free -m` showed 3,326, 3,464, 3,003 and 3,135 MB
available when the four runs below started. Runs on 2026-12-02 between 14:13 and
17:45 UTC.

Code: `feature/thadhub-viewer` at `e6a8fd5`, committed: the windowed change view
(`34851a0` and `e6a8fd5`, described below). The third 1M run is at `ac30be8`,
which keeps the window within its budget when the next part is asked for from
the top of the window; that check runs on every step, so the scroll to the end
was measured again. Nothing under `ee/hub` changed during a run except
`ee/hub/dist`, which a production run builds, and `ee/hub/.alchemy`.

Commands, from `ee/hub`, each wrapped by a script that wrote `free -m`, the
resident memory of every process under the run and the renderer's VmHWM every 5
s:

```bash
PERF_FILES=1000 PERF_BUILD=prod PERF_ONLY=change PERF_CHANGE_LINES=1000000 \
  bun test/perf/measure.ts
PERF_FILES=3000 PERF_BUILD=prod PERF_ONLY=change PERF_CHANGE_LINES=10000000 \
  PERF_SEED_LINES=2000 bun test/perf/measure.ts
```

The check of what the hub serves passed in every run
(`/assets/index-Bvedqntn.js`, React `bundleType` 0).

### The view these runs measured

- CodeView holds a window of consecutive files of the change, at most 300,000
  lines (`WINDOW_LINES`, a file's header counted as 3), apart from the files on
  screen and one file below them. At 20 px a line that is at most 6M px even in
  the stacked layout, half the 12M px past which Pierre's CodeView pages its
  scroller. It is not a bound on all the tab keeps of the change: files read
  ahead wait outside it, parsed, up to about one step and one part (a part is at
  most 16 MiB of patch text).
- Near the end of the window the next files show, at most 100,000 lines a step;
  files above the screen past the budget go in the same change, and what is on
  screen stays where it was. Near the top, the part before the window is read
  again and its files go above. A file opened from the tree outside the window
  starts a new window at that file.
- The status line names the window, for example `files 120 to 193 of 200`.
- A part that arrives while the reader is at the end is now drawn without a
  scroll. Pierre 1.6.4's `addItems` skipped drawing when new items started below
  the range it last drew, a range clamped to the height of the items it held
  even when the screen reached into the footer: in a probe on the old view the
  range ended at 40,092 px, the screen at 40,708 px, and the first added file
  started at 40,100 px. The view now asks CodeView to draw again after each add.

### Which run took which path

- **1M lines, the real path, 3 runs.** A 1,000-file repository whose version 2
  rewrites all 1,250 lines of 400 files: 1,000,000 patch lines. It went from the
  in-process keyless server through the calls `thaddeus hub migrate` makes,
  including the patches step, which diffed each file with jsdiff and stored its
  text. The migration took 144.5 s, 144.6 s and 152.6 s, 113.8 s, 113.4 s and
  120.4 s of it in `patches`. The page data cut the change into 4 parts: 3
  files, then 186, then two more for the other 211.
- **10M lines, seeded, 1 run.** A 3,000-file repository whose version 2 changes
  10 lines in each of 2,500 files went through the same real path (37.7 s). Then
  the test hook `/__test/seed-patches/:org` replaced each of the 2,500 stored
  patches with a rewrite of 2,000 generated lines on each side, every line
  changed: 4,000 patch lines a file, 10,000,000 in all. That is within the edit
  cap: the hook builds each patch with the patches step's own `storedPatchFor`
  and refuses one that step would store whole, so every seeded patch took the
  stored-text path. The hook sealed each patch under its path through key
  custody with its size record, in calls of at most 50 files, in 1,664 s. Only
  the keyless source and the upload of 10M lines of text were skipped. A seeded
  line reads `export const seed_17 = 2017; // changing/c42.ts`. The page data
  cut the change into 32 parts: 1 file, then 80, then 30 more.

### What each load measures

One warm-up load, then five, each from a fresh navigation:

- `firstLine`: navigation start until the first changed line of the first file
  is on screen with at least two text colours.
- `nextPart`: once the status line shows the first part's files, one wheel
  scrolls to the end of what is shown, and the time runs from that wheel event
  until the first line of the next part's first file is on screen with its
  colours. No load needed the 300 px nudge the script keeps for a part not on
  screen after 60 s.

Then one more load walks the whole change: a wheel to the end of what is shown
whenever no new file has shown for 2 s, until the view holds the last file, then
the last file's last line on screen with its colours. At each step it notes how
far into the change the view reaches, how many files it holds, the main thread's
JS heap (CDP `Performance.getMetrics`) and the renderer's resident memory from
`/proc`, which includes the highlighting workers.

### Against the targets

| Target                                                | 1M lines, real path, 3 runs                                                                                                                                 | 10M lines, seeded, 1 run                                                                                                                                        |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| First changed line highlighted within 1.5 s           | Met in all 15 timed loads. Medians 533, 622 and 683 ms, worst 972 ms                                                                                        | Met in all 5 timed loads. Median 859 ms, worst 898 ms                                                                                                           |
| Next part highlighted within 1 s of reaching the end  | Met in all 15 timed loads, 126 to 353 ms. Medians 259, 298 and 253 ms                                                                                       | Met in all 5 timed loads, 450 to 568 ms. Median 524 ms                                                                                                          |
| The whole change scrolled to its last file, tab alive | Met in all three runs. The last file's last line was highlighted 2,870, 3,024 and 3,450 ms after the first wheel, with at most 119 of 400 files in the view | Met. File 2,500 of 2,500, its last line highlighted 45,893 ms after the first wheel, after 125 wheels, with at most 74 files in the view. The tab did not crash |

The loads, in ms:

| Run                         | First changed line         | Next part after the end    | Warm-up       |
| --------------------------- | -------------------------- | -------------------------- | ------------- |
| 1M, run 1, 14:13            | 524, 533, 557, 972 and 462 | 331, 275, 259, 126 and 254 | 531 and 499   |
| 1M, run 2, 17:14            | 779, 541, 678, 622 and 609 | 298, 253, 258, 302 and 353 | 1,025 and 133 |
| 1M, run 3, `ac30be8`, 17:41 | 539, 566, 683, 875 and 865 | 298, 326, 253, 152 and 238 | 570 and 503   |
| 10M seeded, 16:43           | 898, 776, 794, 859 and 865 | 514, 526, 568, 524 and 450 | 874 and 560   |

In two 1M loads (126 and 152 ms) and one warm-up (133 ms) the next part had
finished downloading before the wheel; in the others the time includes waiting
for the next part's first file over the stream.

### Memory

The renderer's peak is its VmHWM from `/proc`, read at the end; one renderer
served every load of a run, so the peak covers all six loads and the walk.

| Run       | Files in the view at the most | Renderer peak | Renderer resident during the walk | Main thread JS heap, most | Least available with the browser up | workerd, most |
| --------- | ----------------------------- | ------------- | --------------------------------- | ------------------------- | ----------------------------------- | ------------- |
| 1M, run 1 | 119 of 400                    | 907 MiB       | 658 to 892 MiB                    | 96 MiB                    | 1,244 MB                            | 470 MiB       |
| 1M, run 2 | 119 of 400                    | 898 MiB       | 695 to 867 MiB                    | 84 MiB                    | 950 MB                              | 479 MiB       |
| 1M, run 3 | 119 of 400                    | 931 MiB       | 654 to 881 MiB                    | 77 MiB                    | 1,062 MB                            | 470 MiB       |
| 10M       | 74 of 2,500                   | 1,196 MiB     | 649 to 1,131 MiB                  | 126 MiB                   | 712 MB                              | 633 MiB       |

At 10M the renderer's resident memory did not grow with the files shown. Every
twelfth step of the walk, as files reached and MiB resident: 26 and 649, 260 and
1,056, 500 and 936, 746 and 1,050, 980 and 886, 1,220 and 1,017, 1,460 and 873,
1,701 and 1,008, 1,947 and 881, 2,193 and 1,030, 2,439 and 902. At `04c7d0a`,
before the window, it grew about 1.6 MiB a file and reached 2,511 MiB at 1,349
files.

In the 1M runs this script itself reached 1,911, 2,882 and 2,393 MiB while it
built the repository in its keyless server, before the hub or the browser
started; run 2's least available memory, 202 MB, came then.

### Runs that did not finish

- **10M at 14:17.** The host's disk filled while the patches were seeded:
  workerd logged `No space left on device (os error 28)` at 14:35:55, a seeding
  request then timed out, and no page loaded. The test runs had left each
  stage's local R2 data behind: `test/support/dev.ts` removes a stage's state
  and its Durable Object directories on stop, but not
  `ee/hub/.alchemy/local/r2`, where 186 bucket directories and the R2 object
  store held 7.1 GB. With no hub process running, those and 8 leftover Postgres
  data directories were deleted by hand, leaving 7.5 GB free.
- **10M at 16:41.** The production build was killed (exit `null`) with the host
  at 260 MB available. The run was repeated once at 16:43, with 3,464 MB
  available; that is the 10M run above.

### Before this change

At `04c7d0a` (one CodeView that kept every file): the next part was loaded but
not drawn until a further scroll in 9 of 10 timed loads at 10M and 2 of 18 at
1M; the wheel stopped at file 321 of 2,000 at 10M, where CodeView pages its
scroller past 12M px; and opening the last file from the tree reached 1,349
files with the renderer at 2,511 MiB before the host ran out of memory.

### Not shown

- A wheel that scrolls smoothly over several frames, as in a desktop browser.
  Headless Chromium scrolled each wheel in one step here, with or without
  `--enable-smooth-scrolling`: one `scroll` event per wheel when no file
  changed. Whether a running scroll animation keeps the screen in place when
  files above it go was not observed.
- The stacked layout at 10M. The runs used the default split layout; the 6M px
  bound for stacked comes from the arithmetic above.
- Scrolling back up through the 10M change, and opening a far file from the tree
  at 10M. Both are covered by browser tests on an 800,000-line change
  (`ee/hub/test/change-window.test.ts`), not timed here.
- More than one complete 10M run.
- Pressing `Show the next part` instead of wheeling, at 1M or 10M. A browser
  test presses it from the top of an 800,000-line change to its last file, with
  at most 76 files in the view; that is not timed.
- Where the renderer's memory sits: the main thread's JS heap stayed at or under
  126 MiB, and the workers were not measured apart.
- Cloudflare itself, as before.

## After merging #267

#267 moved the file and change pages from the `_app` layout to `_open`, so the
worker pool moved with them: each of the two pages now starts it, and no other
page does. The raw route's version parameter became `?at=`, and the file page
reads its large file and its stored facts at the version it shows. These runs
check that the pages did not slow down.

Machine: the KVM host, as above. Code: `def0128` (the merge is `d0b69c1`),
committed, nothing under `ee/hub` edited during the runs. 2026-12-02, from
`ee/hub`:

```bash
PERF_FILES=1000 PERF_BUILD=prod bun test/perf/measure.ts
PERF_FILES=1000 PERF_BUILD=prod PERF_ONLY=change PERF_CHANGE_LINES=1000000 \
  bun test/perf/measure.ts
```

The first file run, at 19:04 UTC with 2,915 MB available, was killed by the
kernel after the tree check (exit 137; 447 MB available and workerd gone in the
last sample). It was run again once at 19:06 with 2,976 MB available. The 1M run
started at 19:08 with 3,050 MB available.

| Page                                      | Before (median / worst) | After (median / worst) |
| ----------------------------------------- | ----------------------- | ---------------------- |
| File, first lines highlighted (`f6e92ee`) | 800 / 1,517 ms          | 813 / 953 ms           |
| File, lines after the scroll (`f6e92ee`)  | 74 / 115 ms             | 93 / 480 ms            |
| File, whole file in place (`f6e92ee`)     | 1,942 / 2,677 ms        | 1,962 / 2,233 ms       |
| Tree of 1,000 files (`f6e92ee`)           | 224 / 246 ms            | 221 / 258 ms           |
| 1M change, first changed line (`ac30be8`) | 683 / 875 ms            | 630 / 816 ms           |
| 1M change, next part (`ac30be8`)          | 253 / 326 ms            | 272 / 307 ms           |
| 1M change, to the last file (`ac30be8`)   | 3,450 ms, 12 wheels     | 2,946 ms, 12 wheels    |

Five timed loads each, after one warm-up. Raw runs:

```
file.firstLines {"warm":758,"runs":[831,741,745,813,953],"median":813,"worst":953}
file.fullView   {"warm":2231,"runs":[1981,1756,1962,1943,2233],"median":1962,"worst":2233}
file.scroll     {"warm":67,"runs":[96,62,93,61,480],"median":93,"worst":480}
tree            {"warm":263,"runs":[202,221,242,207,258],"median":221,"worst":258}
1M firstLine    {"warm":529,"runs":[754,816,504,630,557],"median":630,"worst":816}
1M nextPart     {"warm":432,"runs":[225,276,244,307,272],"median":272,"worst":307}
1M walk         {"reached":true,"parts":4,"files":400,"ms":2946,"wheels":12,"mostHeld":119,"crashed":false}
```

Against the targets, on the final code:

| Target                                                            | After merging #267, `def0128`                                                   |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| File of 100,000 lines, first lines highlighted within 1.5 s       | Met in all 5 timed loads. Median 813 ms, worst 953 ms                           |
| That file, lines highlighted within 200 ms of a 400,000 px scroll | Not met in 1 of 5 loads: the fifth took 480 ms. Met in the other 4, 61 to 96 ms |
| 1M-line change, first changed line highlighted within 1.5 s       | Met in all 5 timed loads. Median 630 ms, worst 816 ms                           |
| 1M-line change, next part highlighted within 1 s of the end       | Met in all 5 timed loads. Median 272 ms, worst 307 ms                           |
| The whole change scrolled to its last file, tab alive             | Met at 1M: the last file's last line 2,946 ms after the first wheel, no crash   |
| 10M-line change, all of the above                                 | Not run again after the merge. The last 10M run is at `e6a8fd5` (section above) |

The scroll target is the one this code missed. One load in five took 480 ms
against 200 ms, so the file page meets it at the median and not in every load.

- No regression shows at the medians. The one slow scroll, 480 ms, was the fifth
  load; the main thread dispatched its wheel 285 ms after the whole file was in
  place, against 34 to 101 ms in the other loads. The run's least available
  memory, 334 MB, came at 19:07:51, during the page loads; I did not tie the two
  together.
- The file run also timed the 200-file change: first line 634 / 835 ms, next
  part 167 / 204 ms. Its last record is from before the windowed view
  (`a259bc4`, medians 475 and 480 ms for the first line), so the two are not a
  like-for-like comparison.
- Memory: the renderer's VmHWM at the end of the file run was 1,517 MiB. That
  run ends with a walk to the last file of the 200-file change, which the run at
  `f6e92ee` (renderer 1,169 MB) did not have, so the two do not compare. At the
  end of the 1M run it was 981 MiB (931 at `ac30be8`). workerd peaked at 551 and
  485 MiB. measure.ts reached 2,626 MiB building the 1M repository, and the
  least available memory with the browser up was 334 MB (file run) and 1,375 MB
  (1M run).
- Not shown: the pages for a visitor. Both runs read as a signed-in member; a
  visitor's reads go through the public reader and the visitor limits, which add
  a rate-limiter call per request.

## A version that adds 3,000 files

Every migrated repository's version 1 adds all its files, and an added file's
patch is stored whole: the change route builds its text from the file when it
serves the part. Until `f53985e`, building it opened the file with
`Migrator.readAt`, which verified the head, walked the service head chain back
to the version and decoded the version's whole file list to find the one path. A
part of 1,000 added files did that 1,000 times in the organization's tenant
object. Now the part opens each side with `Migrator.readContent`, by the content
id `changes` already returned, through key custody with the same hash check. The
same goes for a deleted file, a change stored whole, and the fallback for
repositories migrated before patches.

Machine: the KVM host, as above. Commands, from `ee/hub`, on 2026-12-02, each
wrapped by the script that samples memory every 5 s:

```bash
PERF_ADDED=3000 PERF_BUILD=prod bun test/perf/measure.ts
```

`PERF_ADDED` (`6c15da6`) builds a repository whose version 1 adds 3,000 one-line
files, `src/pkgNNN/fileN.ts`, and whose version 2 adds one more file. It times
version 1's change page, one warm-up load and then five, and walks to its last
file, as the 1M runs do. The page data cut the change into 3 parts of 1,000
files, the most a part holds. The check of what the hub serves passed in both
runs (React `bundleType` 0, hashed assets from `dist/client`).

- Before: `6c15da6`, at 19:35 UTC with 3,018 MB available.
- After: `f53985e`, at 20:08 UTC with 3,540 MB available.

| Version 1 of 3,000 added files                        | Before, `6c15da6`                                    | After, `f53985e`                              |
| ----------------------------------------------------- | ---------------------------------------------------- | --------------------------------------------- |
| First changed line highlighted (target 1.5 s)         | Median 4,202 ms, worst 4,327 ms. Not met in any load | Median 1,071 ms, worst 1,199 ms. Met in all 5 |
| Loads, first changed line                             | 4,202, 4,327, 3,776, 4,262 and 3,810 ms              | 1,199, 1,030, 1,074, 1,052 and 1,071 ms       |
| First part's 1,000 files on the page, from navigation | 156.5 to 164.1 s                                     | 6.1 to 6.7 s                                  |
| Next part after the end (target 1 s)                  | Median 639 ms, worst 855 ms. Met in all 5            | Median 317 ms, worst 443 ms. Met in all 5     |
| Loads, next part                                      | 423, 639, 855, 491 and 655 ms                        | 317, 291, 298, 369 and 443 ms                 |
| Walk to the last file                                 | 472.7 s, 2,996 wheels                                | 18.0 s, 218 wheels                            |
| Warm-up, first line and next part                     | 2,262 and 775 ms                                     | 1,225 and 595 ms                              |

- The first part's time is the moment the measurement's wheel started: it waits
  until the status line names all 1,000 files of the first part. Before, the
  tenant object took about 160 ms per added file; after, about 6 ms.
- The next part met its target before as well, because it is timed from that
  wheel, 160 s in, and only waits for the next part's first file. A reader who
  scrolled sooner would likely have waited behind the rest of the first part.
- In the before run, the five timed loads took 3.8 to 4.3 s to the first line
  and the warm-up 2.3 s. I did not find out why the timed loads were slower.
- In every load of both runs the next part had not finished downloading before
  the wheel (`readAhead` false).
- Memory: the least available was 2,217 MB before and 2,176 MB after. workerd
  held at most 438 and 382 MiB, and Chromium's renderer peaked at 264 and 417
  MiB.
- The first line after the fix, about 1.1 s, is still slower than the 1M
  change's 630 ms. Each part request runs `changes` again and reads a size
  record for each of the 3,000 changed paths to cut the parts before it builds
  any line (review item M5). That was not timed apart.

`ee/hub/test/change-parts.test.ts` counts the records a part reads through the
`/__test/backend` hook's `watchReads` and `reads`. For a part of 61 added files
the old code read 65 revision records, and the new one reads at most 4.

Not shown: a version 1 of more than 3,000 files. The script publishes it in one
push, and the keyless server takes at most 4,096 operations in one request. On
the old path each file's cost also grew with the size of the version's file
list, so a larger repository was slower per file as well as having more files.

## Known limit: opening a 16 MiB file

Opening one 16 MiB sealed file in the tenant object costs about 75 to 115 MiB:
the content record is JSON with the ciphertext in base64, and libsodium's memory
grows to about 3.5 times the largest message it decrypts (the design's "Known
limit", from the task 6 review). `verify` and the raw file route pay it, as they
did before this work. A Cloudflare isolate gets 128 MB.

The change route paid it more often, and paid more on top. A change part builds
the text of each whole patch when it serves it, from the file itself. An added
or deleted file opens one side. A modified file stored whole, because both sides
together pass 4 MiB or 200,000 lines or the diff passes the edit cap, opens
both. `wholeFilePatch` also built a string per line before joining them. For a
16 MiB added file of 8.4 million one-byte lines, Node with a 128 MB heap ran out
of memory, and Bun's resident memory grew by 652 MiB.

So the change route no longer shows every text file up to 16 MiB. A whole patch
whose two sides pass 8 MiB together (`READ_AT_BUDGET`) is served as too large to
show. The part checks the patch-size record and then the sides' stored facts
first, so it never opens a file it already knows is over. `wholeFilePatch` now
writes both sides into one buffer and decodes it once. The same 16 MiB file then
built under a 128 MB Node heap with 28 MiB in use afterwards, and Bun grew by
101 MiB. The tests
`a 20 MiB whole patch is alone in its part and too large to show` and
`an added file over 8 MiB shows as too large without being opened, and one of 8 MiB shows its patch`
(`ee/hub/test/change-parts.test.ts`) count the part's content reads: none for a
file over the cap.

Nothing here measured a part at the cap inside a Cloudflare isolate. Local
workerd enforces no memory limit.
