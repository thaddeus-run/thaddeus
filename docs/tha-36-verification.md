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
- After the eighth review round made the adapter bind each file as it parses it,
  both versions gave the same declarations, references, calls and symbols on the
  same tree (287 TypeScript files), and took 6.2 s from nothing either way.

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
  backend rebuilds from the base and three entries and gives every symbol of the
  workspace's four TypeScript files the id it had.
- A reader whose share leaves out one file gets `scope_denied` with `hidden: 1`.
  A file the reader may not read, written and deleted again, is refused without
  its path being named, and holds up nobody once the graph is past it.
- A service with no analyzer answers `unavailable`. A base over the bounds
  answers `unavailable`. With one entry per call the graph goes `behind 1`,
  `behind 2`, `ready 3`. An analyzer that throws leaves the graph `failed` at
  the entry before, and it goes on once the analyzer works. Past the bounds
  after the base, the graph is `unavailable` at the head, and every symbol of
  the workspace's four TypeScript files keeps its id.
- A journal record changed in the store after a graph was built to it, or after
  the process folded the journal, is `invalid_record`. That process then refuses
  the workspace, a graph read and a write alike, also once the record is
  repaired; a restarted process answers `ready` at the head.
- Entry 2 rewritten with an id that matches its new body folds in a new process,
  and the damage shows at entry 3 as `invalid_record`. That process keeps
  answering `invalid_record` after the original is back; a restarted process
  answers `ready` at entry 4 with every id the same.
- A record stored under another sequence, bytes that decode to no record, and a
  record whose change names a path outside the workspace (with an id that
  matches its body) are `invalid_record` instead of an endless read, the end of
  the journal or a folded path; after the last, the same process reads the
  journal once the original is back.
- A graph call held mid-read while its workspace's state was evicted, entry 2
  written and the graph advanced by another call answers `ready` at entry 2
  without a rebuild.

I also ran the reviewers' service probes, which swap one record while the
service reads it.

- The fold rejects what does not fit before applying any of it: a wrong
  `before`, a file changed twice, a numeric or missing path, a path outside the
  workspace, a numeric content id, bytes of `{}` or an envelope with no record.
  Each was `invalid_record` while the store held it, and the same process read
  on once the original was back.
- A record changed after the graph or the fold read it (a different correctly
  hashed entry, `actor: null` or `unchanged: {}` during replay, a rehashed
  head): `invalid_record`, then every call refused in that process, after an
  eviction of its state and once the original was back too.
- With a write paused after it folded a swapped entry 2 and the graph then
  seeing the change, the write was refused when it resumed. A write paused
  inside the store's append completed when it resumed, as the design note says.
- Content the store could not give was `invalid_record` once; the same process
  answered `ready`, wrote, and listed workspaces once the content was back.
- A rewritten actor in the only entry was not detectable: the graph answered
  `ready` on it until the original came back, as the design note says.
- With five entries swapped for another consistent history and one entry per
  call, the graph answered `behind` on the other history up to entry 4 and was
  refused at the head, as the design note says.
- A backend that threw `TypeError` or `SyntaxError` reached the caller as that
  error.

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
object rebuilt the graph from the base and 2 entries, and every symbol of the
selected file, `src/use.ts`, had the id it had before.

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
  `typescript@5.9.2+thaddeus.1+lib.615527a6b439` (before the library root joined
  the digest; it is `…lib.42711ebc99c8` now), 18 of 19 files analyzed,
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
stopped on its provider's cybersecurity filter before reviewing. Seventeen
rounds completed. The first found a blocker (ids that depended on the parse
cache) and ten other confirmed problems; the second found two blockers (a held
merged id lost after another save, calls left stale through global declarations)
and six more. Each fix has a test that failed before it.

The third round found two blockers: a merged id split when its files stopped
analyzing on successive saves, and calls left stale through an assignment to
`globalThis`, a JSX import source and a `no-default-lib` directive. It also
found five major problems: a bounded replay could answer from another history, a
process could not read a repaired journal again, record and backend errors were
classified the wrong way round, held partners did not follow moves and
deletions, and declared births lost their origin or their claim. Three minor
ones, one suspected (the 2-second wait cannot interrupt the compiler's
synchronous work) and a nit (the inspector said there was no graph before one
was asked for) completed it.

The fourth round found that one of those fixes went too far. Forgetting a
workspace's folded journal after damage let a later read accept another history,
and graph reads said `ready` while a paused write held the forgotten state. The
service now fails closed: it drops only the graph and keeps what it folded until
it restarts. The round's other two blockers were a held declaration's old group
key handing a new, unrelated declaration the merged id, and stale calls through
`Object.defineProperty(globalThis, …)`, nested writes such as
`globalThis.a.b = …`, and JSX pragmas in another case or repeated. The major
ones were the bounded replay again, records that decode to nothing, births that
lost their origin through a file move or their claim through a container rename,
the library root missing from the analyzer version, and CommonJS files counted
as scripts, so that every save of one re-resolved everything. The minor ones
were displaced locators paired by index, nested destructuring, `var` in `for`
heads, a generated flag kept after a rules change over the bounds, and the
design note promising a 2-second bound.

The fourth round's held key, births, library root and CommonJS fixes have tests
that failed on the commit before them. Its stale-call and minor fixes were first
checked by the reviewer's probes; the fifth round showed those were not in the
suite, and tests for them were added then. The decoding is checked by the
reviewer's probes and two service test lines. A rewritten head entry whose id
matches its body still cannot be told from the original until another entry
follows, and the design note says so.

The fifth round found that failing closed relied on the folded state staying
cached: an eviction let the replacement history through, and a write after the
refusal appended to it. The process now refuses the workspace for its lifetime
once it sees the journal change, writes that have not yet asked the store to
append included. The round also found a regression of the fourth round's
CommonJS fix (a script that only reads `module.exports` counted as a module,
leaving its callers stale), JSX pragmas on one line read differently from the
compiler, ids handed back by a later move or a container rename, a held partner
taking an export moved onto its old file, births that lost their place in swaps,
replaced containers and repeated names, a numeric path that reached the file
walker, and members of a CommonJS class export left undeclared. Each reported
case is fixed, with a test that failed on the previous commit or a reviewer
probe that now passes; the sixth round found related cases. Its minor points
(`.gitattributes` patterns that still differed from Git, now a port of Git's
`wildmatch` that agreed with `git check-attr` on 31 paths; generated flags of
excluded files over the bounds; the import-ambiguity wording) are fixed too. Two
points are documented instead of changed: answers while `behind` can come from
another consistent history until the graph reaches the head, and the byte bound
counts only files the model reads.

The sixth round sorted its findings by where they bite: ordinary use, declared
changes that no producer records yet (THA-145), and a store that rewrites
history. In ordinary use it found CommonJS detection still differing from the
compiler (an export of `void 0` and prototype assignments are no CommonJS signs
to the binder, and calls into such scripts went stale), `new A()` of a class
assigned to an export recording no reference, a JSX pragma argument ending in
`*/` read differently, the generated marker window counted in UTF-16 units, and
`.gitattributes` lines Git parses differently (a no-break space in a name,
macros, a line with an invalid token). All are fixed with tests that failed
before; 416 patterns against 1,317 paths in its Git comparison, and macros and
invalid tokens in mine, agreed with `git check-attr`. For a store that rewrites
history, it found the lifetime refusal missing a chain conflict found during the
fold, set off by content the store could not give, and skipped by a graph call
already waiting for the lock; replay also accepted records the fold rejects. The
refusal now follows only evidence that the journal changed, during the fold or
the replay, a waiting call checks it, and replay and fold share their checks. An
append already with the store when the change is seen still completes, which the
design note now says. For declared changes it found more combinations of several
steps in one entry that hand ids to the wrong symbols; the design note lists
them for THA-145 instead of claiming them.

The seventh round found no false refusal on healthy storage: two services over
one backend, two identities, concurrent writes and graph calls, retries, batches
and a restart all reached `ready`. In ordinary use it found a prototype assigned
from `X.prototype || {}` still read differently from the binder (stale callers
again), a macro cancelled on a later `.gitattributes` line still excluding
files, `export default A` after the declaration missing from import candidates,
and a named class expression in a CommonJS export recording a reference at its
own name. The review bots added exponential macro expansion and CommonJS
declarations made for a module's local `exports`. All are fixed. Tests that
failed before cover the prototype, macro cancellation, default import, byte
order mark, named class expression and local `exports` cases; exponential macro
expansion, private names, a NUL byte and prefixed attributes with values were
checked with the reviewer's probes only. `.gitattributes` now evaluates
attributes in Git's order, and the reviewer's comparison probes agreed with
`git check-attr`. For a store that rewrites history it found a missing entry not
counted as a change, and the refusal depending on the replay width; the replay
then treated an entry that no longer decodes, is no longer sound, or no longer
follows the one before it as a changed journal, checked first, and probes with
one and with 32 entries per call agreed. Batch sequences are not checked again
on replay, which the design note says. One more declared-change case, a file
that does not analyze moved over another, joined the design note's list for
THA-145.

The eighth round found one blocker: in a JavaScript file, `Site.a = new A()` at
the top level, with `Site` declared only by a script, adds to the global `Site`,
and an edit there left another file's call through `Site.a` stale; the
incremental graph, a restarted service and a second workspace disagreed at one
revision. It found import candidates that missed re-exports
(`export { A as B } from './a'`) and `export default (A)` and listed a
default-only declaration under its own name, CommonJS exports the binder
declares but the adapter did not (`exports['x']`, `ex.x` after
`const ex = module.exports`, a `.mjs` file) and one it declared that the binder
does not (`exports.x = void 0`), a `.gitattributes` that is too large or not
UTF-8 silently treated as absent, Git's built-in `binary` macro missing, and a
2047-byte line ending in CRLF ignored. The adapter now runs the compiler's
binder on each file when it parses it and reads from it which files are
CommonJS, what they export and what they add to the globals, instead of working
that out again; import candidates come from the checker's module exports;
`.gitattributes` is read as bytes, with Git's `binary` macro and Git's handling
of CR, escaped byte order marks and escaped NUL bytes, and one too large to read
puts the model over its bounds. Tests that failed on the previous commit cover
the global namespace (two cases in the incremental table), the import
candidates, the CommonJS forms, the attribute lines and the oversized rules
file; the reviewer's service probes now agree across the incremental graph, a
restarted service and a second workspace, and its attribute probe agrees with
`git check-attr` on every case. For a store that rewrites history it found the
replay accepting a rehashed entry with a path or a `before` the fold would have
refused, recovering once the record was restored; such an entry now counts as a
changed journal, and a service test checks that the workspace stays refused
after the repair (for an illegal path; a wrong `before` was checked with the
reviewer's probes). It also found a test that claimed a write refusal without
making one, which now writes.

The ninth round found no blocker. In ordinary use it found two regressions of
the eighth round's changes, a CommonJS export of a value the revision does not
declare (`exports.B = Array`) dropped from import candidates and the alias in
`ex.x = …` no longer counted as used, and older gaps: calls through a re-export
of `export default (A)` lost, `export default () => …` declaring nothing (which
a review bot also found), `(ns).x`, `ns!.x` and `ns[1]` on an unresolved
namespace import treated differently from `ns.x`, and two `.gitattributes` edges
(a CR at the end of the file without an LF, and a byte order mark inside a
character class name). All are fixed with assertions that failed before, and the
reviewer's candidate, export and attribute probes agree at the new head. For a
store that rewrites history it found the replay's answer depending on the order
of changes within one entry; every change is now looked at first, and its probes
with one and with 32 entries per call stay refused after the repair in either
order (probes only; no committed test covers the order). It also saw the long
service test pass its 5-second default timeout once under load; both service
tests now allow 30 seconds.

The tenth round found no blocker. In ordinary use it found a call through an
import of `exports.B = Array` still recording no caller (the alias was followed
past the declaration), `as` and `satisfies` around a default export dropping its
declaration and with it its id, a type named through a namespace import of a
missing module (`ns.X`) reporting nothing, `export default (X['run'])` standing
for nothing, a chain of nine `export default (D)` modules cut at a depth limit,
and an arrow and a class both exported as the default each taking an id. The
adapter now walks an alias chain one step at a time and takes the last step the
revision declares, follows default exports with a visited set instead of a
limit, reads `as`, `satisfies` and `!` around a default export, asks the checker
about a literal key, looks up qualified type names through the namespace, and
marks two default implementations of different kinds ambiguous. Assertions that
failed on the commit before cover each, except the nine-module chain, which the
reviewer's probe checked (nine callers and the ninth candidate), and `!` and
`<T>` around a default export, which only its probes checked (`as` and
`satisfies` have assertions). For a store that rewrites history it found the
call that discovers a changed journal answering a removed member with
`invalid_record` and failing a whole overview page; a list now leaves that row
out on that call too, and the design note says the discovering call answers
whoever made it.

The eleventh round found no blocker, but two regressions of the tenth round's
alias walk that put calls on the wrong declaration: through
`exports.X = first; exports.X = () => 2` the call went to `first`, and through a
module forwarding `require('./b').B` under another name it went to the
intermediate local. The walk now takes what the checker resolves a name to
whenever the revision declares it, and only otherwise the declared step closest
to the name the code used. It also found calls through `exports.B = Buffer` and
`exports.Array = Array` dropped (an early return for unresolved aliases ran
before the walk), `import('m').A` types and JSDoc `@import` from a missing
module reporting nothing, `export { C as D }` of an unresolved import reported
twice, and `export default class C {}` beside a default arrow escaping the
ambiguity check. A review bot added `const { refresh } = require('@acme/api')`
counted as naming nothing, and another the members of a namespace that reaches a
file through `export * as ns from 'pkg'` counted the same way. All are fixed
with assertions that failed on the commit before. The service retry and overview
changes of the previous commits are checked by the reviewer's probes, not by
committed tests.

The twelfth round, limited to the eleventh's findings and the commits since,
found no blocker. Calls through a namespace import of an export assigned a name
and then a value still went to the first value, and so did its import candidate:
that export is an alias and a property at once, and it now stands for itself
however it is reached. Destructuring a `require` of a module the revision
analyzes had stopped listing the member candidates the compiler leaves
unresolved (a regression of the eleventh round's fix); only a missing or
unanalyzed module takes the import path now. A namespace of a package
re-exported from another directory was checked against the importing file's own
resolution, and `require('pkg').A` and `import('pkg').A.B.C` missed their
candidates. Assertions that failed on 476a3f1 cover each except the
nested-package case, which a probe checked. A review bot's class expression in
parentheses declaring no members was fixed before this round with an assertion,
and another's `module.exports = class { … }` declaring nothing after it, also
with an assertion that failed before.

The thirteenth round found no blocker and two regressions of the twelfth round's
rule that an alias with a value of its own stands for itself: an
`import type { Fn }` beside a local `const Fn` gave the type's references to the
value, and `exports.X = first; exports.X.extra = 1` split callers between `X`
and `first`. The rule now holds only for a CommonJS export assigned more than
once, checked on every step of the alias chain, which is what the twelfth round
needed. It also found a package that forwards `node:fs` reported as a missing
package through a re-exported namespace (the last module taken as a namespace on
the way now counts), and a parameter named `require` read as the global one.
Assertions that failed on 9ecf48b cover each. The design note now says that
`const m = require('m')` is an import only in JavaScript, and that a type
imported under a local value's name is resolved together with it. A review bot
then found `export = class { … }` in a `.cts` file declaring nothing; it is the
declaration `default` now, with an assertion that failed before.

The fourteenth round found no blocker. `module.exports` assigned two functions
gave both declarations an implementation slot, so neither had an id; such
assignments are now one symbol, as `exports.x` assignments are. A checked-in
`declare var require` stopped the thirteenth round's global-`require` check from
treating it as the loader (a regression); global and ambient declarations count
now, and only parameters and locals shadow it. The new `module.exports`
declaration counted its own `module` and `exports` as references, and the
Express pattern `exports = module.exports = function app() {}` declared nothing;
both are fixed. Assertions that failed on 3a6f90d cover these. Two points are
documented instead: a `require` of a module whose `module.exports` was first a
name and then another value reaches the name, as the checker resolves it, and a
parameter named `require` still counts in the import list and for JavaScript's
`const m = require(…)`, as the compiler reads it. Review bots added names taken
from `await import('m')` of a missing module, and `eval` candidates that left
out imports and globals in scope; both are fixed with assertions that failed on
b770d70.

The fifteenth round, limited to regressions since 3a6f90d, found six. Counting
`module.exports` assignments as reassignments split an ES import (sent to the
first value) from a `require` (sent to the last); `module.exports` is left to
the checker again. Listing every global in scope at each `eval` turned 500 sites
in scripts with 2,000 globals into a 67 MB graph answer (1.5 s, from 43 KB and
290 ms); the candidates are now the file's declarations and the values it
imports, worked out once per file, which also drops type-only imports, and the
reviewer's probe is back to 43 KB in 279 ms. A top-level `function require` in a
CommonJS file and a loop binding named `require` passed for the global loader;
both are local now. A `let` reassigned after `await import` kept its import
origin; only a `const` counts. The Express chain's declaration shared the
locator `default` with an `exports.default`, so both lost their ids; the
module's own value is now the declaration `export=`. Assertions that failed on
247abce cover each. CodeRabbit's review of 247abce found three of the same, and
added a named export chained with `module.exports`
(`exports.A = module.exports = class { … }`) that declared only `A`, and a call
of a local value that shares a name with an imported type going to the type;
both are fixed with assertions that failed on 7f97f46. A namespace re-exported
from a relative module that does not analyze is a documented limit. Its
follow-up on the `eval` thread pointed out that a file with thousands of
declarations and thousands of `eval`s still answered with every candidate id at
every site; the file answer now lists the first 500 ambiguities with 20 ids each
and counts the rest, and the model counts a shared candidate list once per site
instead of walking it again. A service test with 600 `eval`s and 30 declarations
checks the bounds and the full per-symbol count, and failed on ce52b80. The
Codex reviewer then found an interface's `extends` of a name shared by an
imported type and a local value going to the value, and a JSDoc `@typedef` in
JavaScript declaring nothing, so references to it from other files were lost;
both are fixed with assertions that failed on 47cbbd2. A last bot finding, an
import-equals of a module that exports a class with `export =` recording no
reference to the class, is fixed with an assertion that failed on 574afd3.

The sixteenth round, limited to regressions since 247abce, found three in
ordinary code and four smaller ones. The local-value rule for a name shared by
an import and a local declaration took an interface or type alias as the value
(`import { Fn }` beside `interface Fn` gave `Fn()` to the interface); only a
variable, function, class or enum counts now. The bracketed
`module['exports'] = class { … }` declared nothing; it is the module's own value
too. A module assigning a name and then a function to `module.exports` sent its
importers to the name; a module's `module.exports` assigned more than once now
stands for its last value, from an import or a `require` alike. An unmodified
`let` from `await import` had lost its import origin; a variable nothing assigns
again counts. `eval` candidates, worked out per file, missed a `require` inside
the function and kept an import a parameter hides; they are worked out once per
enclosing function now, and the reviewer's 500-`eval` probe still answers in
47,940 bytes and 271 ms. A qualified JSDoc typedef (`A.Item`) became two
ambiguous `Item` declarations and is left out again, and typedefs are declared
in source order. Assertions that failed on f8328e4 cover each; this repository's
own code gives the same declarations, references and calls as before.

The seventeenth round reviewed e51a1d2 and found the round's own rules too broad
in four places. The local-value rule skipped a destructured local and a
namespace with values, so `const { Opt } = …` beside `import type { Opt }` sent
`Opt()` to the type; any declaration with a value at run time counts now, and
only interfaces, type aliases, JSDoc typedefs, const enums and namespaces of
types only defer to the import. "Last value" took a `module.exports` assigned in
a function that may never run, in a branch, or through `Object.assign(…)`; only
a module whose every assignment is a top-level statement gets its last value,
and the rest goes back to the checker. A variable from `await import` kept its
import origin after `for (mod of xs)` or a second `var mod = …`; both count as
reassignment now, and a destructuring assignment counts only when the variable
is one of its targets (Macroscope's finding on the same code). `eval`
candidates, worked out per function, missed a local in a block hiding an import;
they are worked out per block now. Assertions that failed on e51a1d2 cover each,
and the reviewer's own probes give the expected answer. Those probes also showed
`import { default as d }` and `export { default as f } from` of a module with
two `module.exports` values reaching the first while `import d` reached the
last; all three reach the last now, with an assertion that failed on 447e69c.
Two cases stay as limits: a module that requires itself between two assignments,
and an `eval` outside a block that holds a JavaScript
`const { x } = require(…)`, which lists `x` because the compiler binds it to the
whole function (its checker resolves `x` there too).

While this round ran, the full `tenant-trusted.test.ts` twice lost its local
Worker partway through (`write EPIPE`). A bisect of the commits found no commit
that failed on its own, and the same head passed 11 of 11 once nothing else ran
on the host: both failures ran beside the reviewer's probes, which load the
compiler many times over on a 4-vCPU, 7.6 GiB machine.

Review bots on the pull request found more in the same code, which this change
also fixes with tests: `.gitattributes` patterns matched directories
recursively, unlike Git (checked against `git check-attr` for 17 paths), held
declarations showed no uses, calls inside CommonJS export functions had no
caller and a reassigned export lost its id, a file evicted from the shared parse
cache counted as changed, and a member moved into another container did not
follow a later rename of it. Later, two held files that once shared a group key
merged again under it, a `.gitattributes` range such as `[z-a]` stopped the
whole analysis, and a root-level reference path that climbs out of the
repository resolved inside it. A graph call that waited while its workspace's
state was evicted reported `invalid_record` and threw the graph away; it now
folds the journal again first, which a service test checks with a call held
mid-read. A loader that throws before returning a promise now answers `failed`,
and the service checks a file's stored size before fetching it. After the eighth
round, the bots found `api['x']` and `const { x } = api` on an unresolved
namespace import counted as naming nothing while `api.x` listed the export,
`export default () => …` declaring nothing so its importers' calls were lost, a
held declaration keeping its old kind and losing its id after a declared rename
that changed the kind, the lifetime refusal answering a caller who is not a
member (who should get `not_found`) and failing a whole list page, and a new
record with an invalid path and a broken link locking the workspace instead of
counting as damaged. Each is fixed with a test that failed on the commit before
it; the list test shows the other workspace kept on the page. On da3e444 they
added a named re-export from a module the revision does not hold reporting
nothing, `import B = A.B` recording no reference to `A.B`, and a re-export of a
string-named export (`export { 'a-b' as c } from './a'`) skipped; all are fixed
with assertions that failed before.

## Not verified

- Nothing ran on a deployed hub, and nothing here deploys the analyzer.
- Structured edits are not on the real path: the journal records no declared
  rename or move yet (THA-145), so the declared-identity rules ran only in model
  tests.
- Several service processes over one backend were not run against the graph; the
  graph is per process and rebuilt from the journal.
