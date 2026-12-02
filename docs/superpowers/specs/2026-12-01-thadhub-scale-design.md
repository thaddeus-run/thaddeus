# ThadHub at scale: an exact sign-in limit, large migrations, and fast file and change pages

Design from a planning conversation on 2026-12-01. It closes the four gaps that
PR #253 left open and raises the change page to the scale of
[DiffsHub](https://diffshub.com/torvalds/linux/compare/v6.0...v7.0). Terms in
bold on first use are defined in [CONTEXT.md](../../../CONTEXT.md). No Linear
issue exists yet.

## Why

PR #253 shipped ThadHub to production and recorded four gaps:

| Gap                    | What was observed                                                                                                 |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Sign-in limit          | 40 quick sign-in-link requests from one address: 32 answered 200, 8 answered 429. Better Auth counts per isolate. |
| Migration of 15k files | `begin` passed in 47 s, then the first upload batch held workerd at 100% CPU for over 1 h 45 min, in two runs.    |
| 100,000-line file      | About 3.7 s to highlighted and scrollable, against 3 s.                                                           |
| Large change page      | 8.8 s on a 200-file, 100,000-line change (66 s before #253), against 3 s.                                         |

The owner also wants change pages that behave like DiffsHub on the Linux
v6.0...v7.0 compare: the first screen in about 1.5 s, then the rest of tens of
millions of lines loading quickly as they scroll to the end.

## What ships

1. A sign-in limit that every Worker isolate and every Cloudflare location
   counts against together.
2. Migration in **bounded steps**: no request to the hub does work or holds
   memory that grows with the size of the repository. A 15,000-file repository
   moves in through `thaddeus hub migrate`.
3. A file page that shows a 100,000-line file highlighted within 1.5 s.
4. A change page that reads a **patch** (changed lines plus 3 lines of context
   per hunk) instead of both full versions of every file, built once per version
   during migration and stored sealed per file, then streamed in parts and
   highlighted off the main thread.
5. Measurements of all of the above on a production build, recorded in
   `docs/thadhub-scale-verification.md`.

## Goals

| Case                                        | Target                                                                               |
| ------------------------------------------- | ------------------------------------------------------------------------------------ |
| Sign-in requests from one address           | Exactly Better Auth's rules (section 1) across all isolates                          |
| Migration of 15,000 files over 6 versions   | Finishes start to cutover through `thaddeus hub migrate` in under 10 minutes         |
| Any migration request                       | Under 32 MiB of body, under 64 MiB of Durable Object heap, and bounded CPU (see 2.4) |
| File of 100,000 lines                       | First lines highlighted on screen within 1.5 s of navigation                         |
| Scrolling that file                         | After a 400,000 px scroll, the lines on screen are highlighted within 200 ms         |
| Change whose patch holds 1M lines, then 10M | First changed line highlighted on screen within 1.5 s of navigation                  |
| Scrolling that change                       | Reaching the end of what is loaded shows the next part, highlighted, within 1 s      |
| The whole 10M-line change                   | Can be scrolled to its last file without the tab running out of memory               |

Time runs from navigation start in Chromium at 1440×900, against a production
build (section 5). The 1.5 s and the 10M lines were agreed in conversation; the
200 ms, 1 s, 10 minutes and the memory and size bounds are my calls.

## Non-goals

- Importing real Linux history. It needs a git import path and a migration
  several times larger than the one that stalls today.
- Lifting the keyless server's push limit (about 20,000 files, a fixed 64 MiB
  batch, `quota_batch_too_large`).
- Moving the link start and approve limits off Cloudflare's rate-limit binding.
  They have the same per-location gap; the limiter built here could take them
  later.
- Comparing two arbitrary versions. The change page still compares a version
  with the one before it.
- A Cloudflare perf stage. Its Hyperdrive needs at least 5 PlanetScale
  connections and the shared cluster has 2 free.

## Anti-goals

Any of these makes the work a failure even if the numbers pass:

- A patch, a part or the hidden-file count reveals anything about a path the
  viewer may not read.
- Plaintext reaches anyone without custody recording it, or patches are stored
  unsealed.
- A migration reaches cutover without the checks it has today: evidence verified
  against the consent, every file hashed to its content id, and the trusted copy
  compared with the source.
- Numbers taken from Vite's development build, or from a run during which files
  under `ee/hub` changed.
- A text file whose patch is stored as text shown as "too large" on a version
  that has stored patches. Whole patches over 8 MiB are the one exception (see
  "Settled during implementation").

## Approaches considered

**Sign-in limit.** (a) A Durable Object per rate-limit key behind Better Auth's
`customStorage`. (b) Cloudflare's rate-limit binding, which counts per location
and only converges over time, and which Cloudflare's docs say not to use for a
strict limit. (c) Better Auth's database storage in Postgres, which costs
connections the shared PlanetScale cluster does not have. Chosen: (a).

**Change page data.** (a) Today's design: both full versions of every changed
file, diffed in the browser. It cannot reach millions of lines because the
browser downloads everything. (b) Patches built on every view. Simple, but the
first screen of a large change waits on decrypting and diffing, and the work
runs in the organization's single-threaded tenant object. (c) Patches built once
per version during migration, stored sealed per file, with (b) as the fallback
for versions that have none. Chosen: (c).

**Change page rendering.** (a) Keep one `MultiFileDiff` per file in a React
`Virtualizer`. (b) Pierre's `CodeView`: one virtualized scroller for every file,
fed with `addItems` as files arrive, with a worker pool for highlighting.
DiffsHub's loading screen says "Fetching the patch from GitHub", and (b) is the
part of `@pierre/diffs` 1.6.4 built for that shape. Chosen: (b).

## 1. Sign-in limit

- A new `RateLimiter` Durable Object class, SQLite-backed, one object per Better
  Auth rate-limit key (`idFromName(key)`; the key is Better Auth's address and
  path). One object per key follows Cloudflare's advice against a single global
  object.
- Better Auth 1.7.27's `rateLimit.customStorage` takes
  `consume(key, rule) → { allowed, retryAfter }`. It calls the object for the
  key, which decides and records in one step with the same fixed-window rule as
  Better Auth's memory store (`decideConsume`). The count lives in the object's
  storage, so an eviction does not reset it.
- Better Auth's rules stay as they are: its magic-link plugin's 5 per 60 s on
  `/sign-in/magic-link`, and 3 per 10 s on the other `/sign-in*` paths.
- The address comes from `cf-connecting-ip`, as today.
- If the object cannot be reached, the request fails and the error is logged.
  There is no silent fallback to per-isolate counts.
- Test stages keep the limit off by default, because tests sign in many times a
  minute. One test turns it on and proves exact counts under concurrent
  requests. Production is checked after deploy with #253's probe: 40 quick
  sign-in-link requests for an address outside the allowlist.

## 2. Migration in bounded steps

### 2.1 What recon found

Run in process with the migrator, authority and custody on a `MemoryBackend` (no
workerd), the upload does not stall:

| Files (versions) | `begin` | Upload per 500 files             | Load and re-verify stored evidence, uncached |
| ---------------- | ------- | -------------------------------- | -------------------------------------------- |
| 2,000 (1)        | 6.8 s   | 1.15 s, flat                     | 3.5 s, about 7 MB retained                   |
| 8,000 (3)        | 26.7 s  | 1.6 s at first, 1.7 s at the end | not measured                                 |

So the migrator's own code is not what stalls. In the hub, the tenant object
keeps the whole evidence of a migration in memory (`Migrator.#load`, cached per
object) and reloads and re-verifies all of it when the object starts. At 15,000
files over 6 versions the encoded evidence alone is 37 MB, and a Durable Object
isolate gets 128 MB. My hypothesis: the object runs out of memory, restarts, and
every request reloads the evidence, which would hold workerd at 100% CPU without
progress. This is not confirmed. The first task of the plan confirms or refutes
it with a workerd heap and CPU profile at 15,000 files.

The fixes below are needed whatever the profile shows. 37 MB of evidence is
already close to the 64 MiB body limit of `begin`, and `verify` reads every file
in one request, which grows with the repository.

### 2.2 The rule

Every migration step does a bounded amount of work per request and keeps its
progress in storage, and the CLI repeats a step until it reports done. This is
how `put` already works; it extends to every step.

### 2.3 Changes

- **Evidence goes up in parts.** `begin` takes the consent and then evidence in
  parts of bounded size. The tenant object checks each part as it arrives and
  stores what later steps need: a compact index of the files every migrated
  version holds (path and content id) and the head chains. Checks that need the
  whole chain run once over stored records, in slices.
- **No step loads the whole evidence.** `missing` and `put` look up the index.
  The object no longer caches all evidence in memory.
- **Uploads go in batches.** One `put` request carries many files, up to a byte
  bound, under one signed authorization.
- **`verify` runs in slices** with a stored cursor, comparing a bounded number
  of files per request.
- **`cutover`** stays one request when its work does not grow with file count.
  If the profile shows otherwise it is sliced like `verify`.
- **The CLI drives every step in a loop** and reports progress for each. A
  migration interrupted at any step resumes, as it does today for uploads.
- **The keyless server's 10 s idle timeout.** `thaddeus hub migrate` of the
  15,000-file source failed with "The socket connection was closed unexpectedly"
  while reading it. The likely cause is one source request that sends nothing
  for over 10 s. The plan reproduces it before fixing it. The fix goes in the
  client, for example by reading the source in smaller requests, so keyless
  servers already running, including the one on Fly, need no upgrade.
  `thaddeus serve` keeps its 10 s timeout, which guards against slow request
  bodies. The server changes only if no client-side fix works. This is my call.

### 2.4 Bounds

Each migration request stays under 32 MiB of body, under 64 MiB of tenant object
heap, and under 5 s of CPU on the KVM host. The 5 s leaves room under
Cloudflare's 30 s default CPU limit per Durable Object request for a slower
runtime. These are my calls.

### 2.5 The released CLI

The hub's step protocol changes, so CLI 0.1.12-alpha cannot migrate into a hub
running this. The hub answers old-protocol steps with a clear error that names
the CLI version needed. ThadHub is alpha and has one organization in production.
This is my call.

### 2.6 Migrations already in production

- A repository already cut over stays readable. Reads check only the migration
  state and the service head (`#served` calls `#require` without the owner
  check), not the evidence, so the new storage layout does not touch them.
- Rolling one back keeps working. The owner check needs only the stored consent,
  so rollback reads the consent and not the whole evidence.
- A migration that 0.1.12-alpha left unfinished is not resumed. The hub answers
  with an error that says to roll it back and start again with the new CLI.
- These are my calls, made without knowing exactly what production holds beyond
  the `mtkl` organization and the repository migrated into it.

## 3. File page

- Measure the production build first. The THA-54 runs used Vite's development
  build.
- One Pierre worker pool for the app (`WorkerPoolContextProvider`), created in
  the browser only, shared with the change page. Highlighting leaves the main
  thread.
- A file over 256 KiB starts loading from the raw route before hydration
  finishes, instead of after it.
- Files up to 256 KiB stay inline in the page data, as today.

## 4. Change page

### 4.1 Patches

- A patch is one file's change in one version: unified hunks with 3 lines of
  context, in git's patch format so Pierre's `processFile` reads it. It is
  computed with `diff` 9 (`structuredPatch`, already in the tree through
  `@pierre/diffs`) with an edit-length cap. A file past the cap is shown as a
  whole-file deletion and addition, so a pathological file cannot stall a step.
- Patches are built during migration, in a new step after the uploads and before
  `verify`. The step runs in slices like the others. For every version and every
  changed text file, it opens both sides, computes the patch and seals it under
  that file's path. Binary files and their kind are recorded without a patch.
- Custody records every plaintext read and write the step makes, as it does
  today. Opening needs a `read` authorization and sealing an `edit` one, so the
  step carries both, signed by the migrating owner's key.

### 4.2 Change from the conversation

Q5 said a version without patches would get them built and stored on first view.
That cannot work: custody seals only under an `edit` authorization, and a viewer
holds `read`. So:

- Patches are built during migration (4.1).
- A version that has none, such as a repository migrated before this ships, gets
  its patches computed per part on each view, from the two versions as today,
  and they are not stored. Large changes in such repositories stay slow until
  they are migrated again.

### 4.3 Serving

- The page data carries the changed paths with their kinds and the count of
  hidden files, as today, and no file text.
- Parts come from the existing change route, which now returns patches instead
  of full texts. A part holds whole files in order until a byte bound, at most
  16 MiB, and the first part is small so the first screen arrives fast. A file
  whose patch alone is over the bound goes in a part by itself. Bytes go out as
  a stream as they are read, never as one RPC value, so a part is not held to
  Workers RPC's 32 MiB and the browser can parse a file before its part ends.
- Every text file whose patch is stored as text shows it. A whole patch (an
  added or deleted file, or a change past the patch bounds) is built from both
  sides in the tenant object, so one whose two sides together exceed 8 MiB
  (`READ_AT_BUDGET`) shows as too large; building it risks the object's 128 MB
  isolate. This replaces my earlier call that every file up to 16 MiB shows its
  patch. The fallback in 4.2 keeps the same 8 MiB budget.
- Each part is authorized for exactly the paths in it, as pages are today.
  Unreadable paths are never named.

### 4.4 Rendering

- One `CodeView` holds every file. The browser parses each file as its bytes
  arrive (`processFile`) and appends it with `addItems`.
- Highlighting runs in the shared worker pool (section 3).
- The next part is requested when the viewer comes within two screens of the end
  of what is loaded, and one part is prefetched ahead.
- Expanding context around a hunk loads both full versions of that one file
  through `loadDiffFiles`, from the existing authorized read.
- The split and stacked toggle stays. The changed-file tree stays, and opening a
  file that is not loaded yet loads the parts up to it.

## 5. Measuring

- A production build of the Worker and the client, run locally in workerd with
  the local Postgres and local Durable Object and R2 storage.
- Test data is built in process, as `ee/hub/test/perf/measure.ts` does now: a
  15,000-file repository over 6 versions for migration, a 100,000-line file, and
  changes whose patches hold 1M and then 10M lines.
- Runs follow the rules in the perf notes: start a run only after edits are
  committed, run nothing heavy beside it, and stop leftover processes by PID.
- `docs/thadhub-scale-verification.md` records each target, what each run
  measured, and what stopped any target that was not shown.

## 6. Delivery

- Order: the sign-in limit, then migration, then the file page, then the change
  page.
- Two pull requests from `feature/thadhub-scale`: one for the server (the limit,
  bounded migration and the patch step), then one for the viewer (the file page
  and the change page). The patch step goes in the first because it is part of
  the migration protocol, so the protocol changes once and a CLI built after the
  first merge has everything. `verify` refuses until every patch is built, so
  each repository migrated with the new CLI has them. This is my call.
- The second starts after the first merges.
- Merging to `main` deploys to hub.thaddeus.run.

## Settled after review

The owner answered "full send", which hands the remaining calls to me. Each
follows the recommendation I gave.

- **Q7, the 10M-line test data.** The 1M-line change goes through the real
  migration. The 10M-line change is written into the hub's storage through
  custody with the same patch code the migration step runs, skipping only the
  keyless source and the upload. The verification record says which run took
  which path.
- **Q8, the CLI release.** Publishing a release is outside what full send
  covers, so this work does not publish one. The hub's refusal of old steps
  names "thaddeus 0.1.13-alpha or newer". The release is a follow-up for the
  owner.
- **The final evidence check.** It holds every operation's metadata (no
  ciphertext) to check the graph, about 1 KB per operation, so it is the one
  step whose memory grows with the repository. Operation signatures are checked
  once, as each part arrives; the graph check does not check them again.

## Settled during implementation

Task reviews measured what the patch step costs and these limits came out of it.
They replace the fixed 4,000-edit cap in 4.1.

- **Edit cap scales with size.** `maxEditLength` is the smaller of 4,000 and
  200,000,000 divided by the two sides' line count. One file took 20.6 s at a
  fixed 4,000 and takes under 1 s this way. The output does not depend on
  machine speed.
- **Patch text has a size bound.** Text is computed and stored only when both
  sides together are within 4 MiB and 200,000 lines; jsdiff used about 74 bytes
  of heap per line. Any other change is a whole-file patch.
- **Whole-file patches are not stored as text.** Added and deleted files, and
  changes past the cap or the bound, are stored as a small sealed record. The
  change route builds their text from the two versions when it serves them, with
  the same `wholeFilePatch` function the step uses.
- **Facts recorded at upload.** Each upload also stores the file's size, line
  count and whether it is binary, in a small record of its own. The patch step
  settles large and binary files from it without opening them, and `verify`
  checks the facts against the bytes.
- **Each sealed patch names its view, version and revision**, checked when it is
  read. A patch sealed for another revision of that version, left from an
  earlier consent, is treated as absent.
- **Whole patches over 8 MiB show as too large.** A whole patch whose two sides
  together pass 8 MiB of file size (`READ_AT_BUDGET`, the old page budget) is
  served with no patch, as too large to show. The tenant object builds a whole
  patch's text from both sides, and near 16 MiB a side that risks its 128 MB
  isolate. The part checks the size from the patch-size record and the sides'
  stored facts before it opens either side, and never opens a side it already
  knows is over. `wholeFilePatch` also writes into one buffer now, not a string
  per line. This replaces the rule in 4.3, and the failure criterion above, that
  every text file up to 16 MiB shows its patch.
- **Known limit.** Opening any 16 MiB sealed file in the tenant object costs
  about 75 to 115 MiB (the content record's JSON and base64, and libsodium's
  memory growth). `verify` and the raw file route pay it today, as before this
  work.

## Left to the builder

- Storage layout of the evidence index, the patch records and the step cursors.
- How `begin`'s parts are framed, and how the two-authorization patch step is
  encoded.
- The exact byte bounds for upload batches, parts and slices, inside section 2.4
  and 4.3.
- How the production build is run in workerd locally.
- The worker pool's size and how the raw fetch starts before hydration.

## Risks

- **The 10M-line run may not fit on the KVM host** (7.7 GB, no swap) with
  workerd, Postgres, the in-process keyless server and Chromium at once.
- **The stall's cause is unconfirmed.** If the profile shows something else, the
  plan adds that fix; the bounded steps stay.
- **Running the production build in workerd locally** is untried here.
- **The first view of a large change in a repository migrated before this
  ships** stays slow (4.2).
