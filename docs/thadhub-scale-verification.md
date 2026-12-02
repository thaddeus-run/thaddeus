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
Other sessions held about 4 GB, and for part of this work one of them ran the
hub's test files one at a time, each with its own `alchemy dev`. Code:
`feature/thadhub-scale` at `f618171`, committed, with the CLI compiled from it
by `CI= moon run cli:compile`.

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
through patches or verify, whichever took longer, and runs it again.

This is the dev server, not the production build section 5 of the design asks
for. No harness runs the production build in workerd on this branch yet.

### Runs

Before each run I waited until `free -m` showed at least 2,500 MB available. The
first wait took 18 minutes, with available memory moving between 250 and 2,796
MB as the other session's hub tests started and stopped. Before run 2 I also
waited until no other `alchemy dev` was running.

| Run | Started (UTC) | Available at start | What happened                                                                                                                                                                                                                                                                 |
| --- | ------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 00:54:49      | 2,677 MB           | The hub never started. At 00:55:11, 16 s after `alchemy dev` began creating the app, its Vite process got SIGKILL. The other session's test processes held 1.1 to 1.3 GB then, and available memory was 909 MB at the last sample before the kill.                            |
| 2   | 01:01:37      | 2,704 MB           | Every step through verify finished. The cutover request got 502 in 28 ms. Vite had gone between the samples at 01:07:29 and 01:07:42, when 237 and 234 MB were available, and workerd stayed up. No other hub was running. The CLI exited 1, so the resume run did not start. |

I did not try a third time: run 2 failed with only this run's processes using
the memory, so another try would likely fail the same way.

### Steps of run 2

Times come from the lines the CLI printed, and request counts and times from the
proxy. The source reads go to the keyless server and are not in the proxy log.

| Step                      | Time    | Requests             | Slowest request | Notes                                                                                                                                  |
| ------------------------- | ------- | -------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Read the source           | 75.3 s  |                      |                 | The keyless server closed the first read after 12 s while it loaded the repository. The CLI sent it again, and that read was answered. |
| prepare, issue, open      | 0.6 s   | 3                    | 340 ms          |                                                                                                                                        |
| evidence                  | 26.1 s  | 4                    | 7.3 s           | 24,731,885 bytes in parts of 8,155,049, 8,073,577, 8,179,105 and 324,154                                                               |
| finish                    | 87.9 s  | 1                    | 87.9 s          | The final check over every operation, in one request                                                                                   |
| missing and upload        | 40.0 s  | 4 missing, 75 upload | 691 ms          | Uploads took 24.5 s in all, the slowest 665 ms                                                                                         |
| patches                   | 54.6 s  | 76                   | 5.3 s           | Median 278 ms. The first 46 took 150 to 381 ms; after them, 500 ms to 3.4 s, plus the one of 5.3 s                                     |
| verify                    | 17.5 s  | 30                   | 1.5 s           | The slowest is the last, which checks the history                                                                                      |
| Read the source's heads   | 69.1 s  |                      |                 | `Source.latest()` pulls every pinned view from the keyless server again for the cutover                                                |
| cutover                   |         | 1                    |                 | 502 after 28 ms; the hub's Vite process was gone                                                                                       |
| Up to the cutover request | 371.4 s |                      |                 | 6 min 11 s                                                                                                                             |

Against the 10-minute target: everything before the cutover took 6 min 11 s,
which left 3 min 49 s for it. The cutover never ran, so the total is not shown.
From the first evidence part on, available memory stayed between 234 and 490 MB,
so the page cache was nearly empty and storage reads may have been slower than
on an idle host.

### Request bodies

What the code allows:

- Any step's body is at most 32 MiB (`BODY_LIMIT`,
  `ee/hub/src/server/machine.ts:42`). The route reads `evidence` and `upload`
  bodies to at most `UPLOAD_LIMIT`, `PUT_LIMIT` plus 1 MiB, which is 17 MiB
  (`ee/hub/src/trusted/client.ts:6` and `:13`, `bodyLimit` at `machine.ts:180`).
- An evidence part of several records is at most 8 MiB (`EVIDENCE_PART_BYTES`,
  `packages/migrate/src/migrator.ts:359`). Only a part of one record may go up
  to 17 MiB.
- An upload of several files holds at most 200 files (`BATCH_FILES`,
  `migrator.ts:341`) and 8 MiB of plaintext (`BATCH_BYTES`, `migrator.ts:347`),
  with a header of at most 1 MiB (`UPLOAD_HEADER_LIMIT`,
  `ee/hub/src/trusted/tenant-object.ts:608`). One file alone may be up to 16 MiB
  (`PUT_LIMIT`).
- A `missing` answer lists at most 5,000 files (`MISSING_LIMIT`,
  `migrator.ts:353`). A `patches` slice builds at most 200 pairs, reads at most
  64 MiB and stops after 1,000 ms (`PATCH_FILES`, `PATCH_BYTES`,
  `PATCH_SLICE_MS`, `migrator.ts:374` to `:388`), always building at least one
  pair. A `verify` slice opens at most 500 files or 64 MiB (`VERIFY_FILES`,
  `VERIFY_BYTES`, `migrator.ts:362` and `:368`).
- `begin` and `put` from older CLIs are read to at most 64 MiB and dropped, then
  answered with 410 (`RETIRED_BODY_LIMIT`, `machine.ts:64`).

Observed in run 2: the largest request body was 8,179,105 bytes (7.8 MiB),
evidence part 3. Upload bodies were at most 29,603 bytes, because this
repository's files are tiny, so this run did not come near the 8 MiB batch
bound. `patches` bodies were 338 bytes and the cutover's 811. The largest answer
was 554,542 bytes, a `missing` list of 5,000 files.

### Memory

workerd's resident memory was 215 to 258 MB after the hub started, 452 MB during
`finish`, 550 MB at its peak during the patches (01:06:37), and 454 to 462 MB at
the end. That is the whole workerd process: the Worker, every Durable Object and
the local storage, not the tenant object's heap alone.

The other processes of run 2 at their peaks: Vite under `alchemy dev` 1,106 MB
(down to about 550 MB after 01:05:16), alchemy's bun processes 320 to 470 MB
together, the CLI 529 MB while it read the heads again before cutover, and the
keyless server 224 MB. Together they held 1.9 to 2.4 GB from the time the hub
was up until Vite died.

### Interrupted and resumed

Not run at 15,000 files, because it needed run 2 to finish. What I have is the
rehearsal of the same script on the same commit and binary, with a 600-file
source over 3 versions:

- The first migration took 7.0 s.
- The second, into `perf/perf2`, got SIGKILL right after it printed
  `built 400 of 600 patches`.
- The rerun printed `continuing under the consent signed at` the killed run's
  time, `the hub already has 1804 of 1804 evidence records` and
  `resuming: 600 of 600 files are already on the hub`, then
  `built 600 of 600 patches` after one request. It finished in 5.2 s.
- The proxy log shows what the rerun sent: no evidence and no uploads, one
  `patches` request, two `verify` requests and the cutover.

So the rerun resumed under the same consent without sending evidence again, and
the patches went on from the stored cursor. That this holds at 15,000 files is
not shown.

### Not shown

- The 10-minute target. The cutover did not run, so the total is unknown.
- The resume at 15,000 files.
- The tenant object's heap against 64 MiB. Local workerd does not enforce the
  128 MB isolate limit and reports no heap per object. The resident memory above
  covers the whole process.
- CPU per request against 5 s. Local workerd does not enforce CPU limits, and
  the times above are wall times through the dev server, not CPU time. `finish`
  took 87.9 s in one request, and one `patches` request took 5.3 s. If most of
  `finish` is CPU, it is past Cloudflare's 30 s default per request at this
  size. The design allows the final evidence check more memory than the other
  steps. It does not say how long it may take.
- Why Vite died in both runs. An out-of-memory kill is likely, but this account
  cannot read the kernel log (`dmesg` is not permitted).
- `PERF_FILES=15000 PERF_ONLY=migrate bun test/perf/measure.ts`. It builds the
  source in process, which was killed at 15,000 files on this host before, so I
  did not run it.

When the hub's process went away, the CLI printed
`refused: [object Object] ([object Object])`. The 502 had a 138-byte JSON body
whose `error` field is not a string, and `refusal` in
`packages/cli/src/hub-client.ts` passes that field on as the code and the
message.
