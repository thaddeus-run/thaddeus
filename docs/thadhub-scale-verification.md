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

In process, without workerd (`packages/migrate` with a `MemoryBackend`, a
recon script not committed), uploads did not slow down: 1.15 s per 500 files at
2,000 files, and 1.6 to 1.7 s per 500 at 8,000. An uncached load of the stored
evidence at 2,000 files took 3.5 s and kept about 7 MB.
