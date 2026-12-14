# THA-36 incremental semantic model verification

On 2026-12-13 and 2026-12-14 I ran the change on the 4-vCPU KVM host (Linux
x86-64, Bun 1.3.14, TypeScript 5.9.2). Everything below was observed in that
session. Nothing here ran against hub.thaddeus.run or any other deployment.

## On this repository's own code

I opened a model on `packages/` at `cbe52dc` (400 files, 280 of them TypeScript)
with the default library and then applied one-file entries:

- Analysis from nothing took 5.7 s and about 580 MB of resident memory. It found
  5,492 declarations, 32,615 references, 13,769 calls and 5,491 symbols, and
  every TypeScript file analyzed.
- An entry that touched `packages/workspace/src/limits.ts` parsed one file,
  re-resolved the 21 files that import it, directly or not, kept 259, and took
  0.77 s. One that touched `packages/identity/src/index.ts` re-resolved 4 files
  in 0.15 s.
- Without the compiler's library declarations, 18,741 member accesses were
  ambiguous, because `xs.map` and `console.log` resolve to nothing; with them,
  6,708. Most of the rest come from `@thaddeus.run/*` packages, which an
  analyzer that reads only the revision cannot resolve.

## Service: a workspace's graph through `Workspaces.graph`

`packages/workspace/test/graph.test.ts` runs the real authority, key custody and
backend. It checks:

- The graph at a workspace's base is `ready` at entry 0 and its revision equals
  the base revision. After a save it describes that entry, and the save's
  checkpoint names the same revision.
- A save that edits a body parses 2 files, re-resolves 3 and keeps 1, and every
  id stays. A rename by hand through a patch ends `refresh` and starts `rotate`.
  A half-typed save keeps `login`'s id, marked unverified.
- A second identity with read over every file gets the same answer. A second
  workspace on the same base gets the base's ids. A new process over the same
  backend rebuilds from the base and three entries and gives every symbol the id
  it had.
- A reader whose share leaves out one file gets `scope_denied` with `hidden: 1`.
  A file the reader may not read, written and deleted again, is refused without
  its path being named, and holds up nobody once the graph is past it.
- A service with no analyzer answers `unavailable`. A base over the bounds
  answers `unavailable`. With one entry per call the graph goes `behind 1`,
  `behind 2`, `ready 3`. An analyzer that throws leaves the graph `failed` at
  the entry before, and it goes on once the analyzer works. Past the bounds
  after the base, the graph is `unavailable` at the head with every id held.
- A journal record changed in the store after a graph was built to it, or after
  the process folded the journal, is `invalid_record`, and the graph builds
  again from the base once the record is repaired. A record stored under another
  sequence is `invalid_record` instead of an endless read.
- Entry 2 rewritten with an id that matches its new body folds in a new process,
  and the damage shows at entry 3 as `invalid_record`. Once the store holds the
  original again, the same process answers `ready` at entry 4.

I also ran the reviewer's third-round service probes, which swap one record
while the service reads it: `actor: null` or `unchanged: {}` during replay, a
different correctly hashed entry between fold and replay, bytes that stop
decoding, a wrong `before`, a rewritten actor, and a record that changes one
file twice. Each answered `invalid_record` while the store held the damaged
record, never a graph built on it, and `behind` or `ready` once it held the
original again. A backend that threw `TypeError('fetch failed')` reached the
caller as that error.

The full workspace suite passed 63 tests and the graph suite 14. The `mcp` (20),
`migrate` (35), `query` (4) and `watch` (6) suites passed.

## ThadHub through its signed routes

`ee/hub/test/tenant-trusted.test.ts` (11 of 11 passed) has an agent write two
TypeScript files through the hub's signed workspace routes and share the
workspace with a web key. The inspector API with `graph=1` answered `ready` at
save 1 with the analyzer version, coverage and `src/use.ts#login`'s id. After a
half-typed save it answered `ready` at save 2 with the file unanalyzed and the
same id, unverified. A web key shared everything but `README.md` got
`{ state: 'partial', hidden: 1 }`. After the file's `dev.restart()` the tenant
object rebuilt the graph from the base and 2 entries and every id was the same.

`ee/hub/test/prod-repo.test.ts` (11 of 11 passed) runs a production build. Its
THA-154 browser test timed out waiting for a diff while the inspection built the
graph on every request: evaluating the compiler held the tenant object. It
passed when the inspection skipped the graph, and passes now that the graph is
built only with `graph=1`.

## ThadHub in a browser

I served a local production build of the hub with an organization, a migrated
repository holding `packages/graph/src` and `packages/workspace/src` at
`cbe52dc`, and an agent workspace with a small `src/demo/`, and drove it with
headless Chromium.

- Without `graph=1` the inspector shows **Show symbol graph** and nothing else
  new.
- With it, at save 3: `Current`, `Describes save #3`, analyzer
  `typescript@5.9.2+thaddeus.1+lib.615527a6b439`, 18 of 19 files analyzed,
  `src/demo/gen.ts` generated, `src/demo/fixtures/broken.ts` excluded by
  `.gitattributes`, the hand rename as `new src/demo/auth.ts#rotate` and
  `ended src/demo/auth.ts#refresh (removed)`, and a first refresh of 985 ms.
- After a half-typed save of `src/demo/use.ts`, the panel described save 4,
  listed the file as not analyzed with its syntax error at line 4, and
  `src/demo/use.ts#login` kept its id, marked unverified. The refresh parsed 1
  file in 9 ms.
- After restarting the hub, the panel said it rebuilt from the base and 4 saves,
  and `login` had the same id.

Without `graph=1`, the selected file's panel says "No structured-edit intent is
recorded yet." under **Show symbol graph**. Before the third review round it
said the workspace had no indexed symbol graph, which contradicted the button.

With the default library the local hub lost its Worker on this workspace; the
analyzer held 55 MB of heap for these 15 files in Bun, against 34 MB with the
ES5 library, and a tenant object's isolate is bounded at 128 MB. The hub now
uses ES5 and smaller bounds.

A build made with `HUB_STATE=cloudflare`, as `moonx hub:deploy` makes it, held
no compiler code (no `createSourceFile` in any server chunk). Its server and
client chunks held the inspector's old sentence and no **Show symbol graph**
link; those appear only in the source maps, which carry the original source. Its
server bundle was 61 MB, against 82 MB for a local build.

## Review

Codex `gpt-6.3-astra` at high reasoning effort reviewed the change. Two attempts
stopped on its provider's cybersecurity filter before reviewing. Three rounds
completed. The first found a blocker (ids that depended on the parse cache) and
ten other confirmed problems; the second found two blockers (a held merged id
lost after another save, calls left stale through global declarations) and six
more. Each fix has a test that failed before it.

The third round found two blockers: a merged id split when its files stopped
analyzing on successive saves, and calls left stale through an assignment to
`globalThis`, a JSX import source and a `no-default-lib` directive. It also
found five major problems. A bounded replay could answer from another history. A
process could not read a repaired journal again. Record errors and backend
errors were classified the wrong way round. Held partners did not follow moves
and deletions. Declared births lost their origin or their claim. Three minor
ones were missed assignment destructuring, computed literal member names with
block `var`s, and generated files dropped while over the bounds. There was one
suspected problem and one nit (the inspector said there was no graph before one
was asked for).

All but the suspected one are fixed. The tests that cover them failed on the
previous commit, except the bounded-replay check and the error classification,
which only the reviewer's probes exercise. The suspected one is that the
2-second wait cannot interrupt the compiler's synchronous work. That is true and
not changed; the design note now says the wait does not bound it, and the graph
stays opt-in for that reason.

## Not verified

- Nothing ran on a deployed hub, and nothing here deploys the analyzer.
- Structured edits are not on the real path: the journal records no declared
  rename or move yet (THA-145), so the declared-identity rules ran only in model
  tests.
- Several service processes over one backend were not run against the graph; the
  graph is per process and rebuilt from the journal.
