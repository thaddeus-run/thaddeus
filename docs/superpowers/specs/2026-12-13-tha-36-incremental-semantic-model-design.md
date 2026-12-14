# THA-36 incremental semantic model with stable symbol identity

Status: built by [THA-36](https://linear.app/thaddeus-run/issue/THA-36),
mirrored on GitHub as [#89](https://github.com/thaddeus-run/thaddeus/issues/89).
The rules come from the
[semantic authority design](../../specs/2026-10-18-thaddeus-semantic-authority-design.md)
(THA-113,
[ADR 0005](../../adr/0005-content-journal-is-the-semantic-authority.md)), which
stays the authority. This note records what section 9 of that design left to
THA-36, what was built, and what it does not do yet.

## What exists now

- `@thaddeus.run/graph/typescript` exports `TypeScriptAnalyzer`, the adapter for
  `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs` and `.cjs` files, `.d.ts`
  included. It finds declarations, references, calls and imports.
- `@thaddeus.run/graph` exports `SemanticModel`, which holds one workspace's
  files, structure and identity map at one journal position and moves forward
  one entry at a time, and `nextIdentity`, the identity rules of section 6.
- `Workspaces.graph` in `@thaddeus.run/workspace` keeps a model per workspace in
  the trusted service, brings it forward from the journal and answers with the
  entry, revision and analyzer version it describes.
- ThadHub's workspace inspector shows that answer on local stages.

The pillar 08 spike (`SymbolGraph`, `HeuristicExtractor`, `SymbolOp`) is
unchanged, and the CLI's `rename` and `query` still use it. THA-145 moves
`rename` onto transactions.

## Decisions section 9 left open

**Which analyzer runs.** The TypeScript compiler's own parser, binder and
checker, from the `typescript` package, as a library. One program over every
analyzable file of a revision resolves names through types, so `s.refresh()`
with `s: AuthService` is a reference to `AuthService.refresh`, and so is
`AuthService.make().refresh()`. A single-file parser could not resolve either.
The language service was not used: its rename and find-references work one
symbol at a time, and the graph needs every reference in a file at once. The
adapter asks the checker about each identifier in the files it re-analyzes.

**Inputs from outside the revision.** Only one: the compiler's standard library
declarations. By default that is `lib.esnext.full.d.ts` and the files it
references (ES next and the DOM); a host may pass another set. They ship inside
the pinned `typescript` package, and the adapter hashes their text into its
version string, together with the file the program starts from:
`typescript@5.9.2+thaddeus.1+lib.9dd8fde84498` for the default set,
`…+lib.42711ebc99c8` for ThadHub's ES5 set. Nothing is installed, and
`tsconfig.json` and `package.json` are not read. An import of a package resolves
only to files the revision itself holds, such as a checked-in `node_modules`;
otherwise it does not resolve. When the imported name matches an exported
declaration in the workspace, the graph reports an `unresolved-import` ambiguity
at the import, with those declarations as candidates. That is the honest answer
in a monorepo whose packages import each other by name: the analyzer cannot tell
`@acme/store`'s `Box` from the workspace's `Box`. Reading a revision's own
`tsconfig.json` paths and workspace `package.json` files would resolve most of
them. It is the next step, and it stays a function of the revision.

**Sharing between workspaces.** Parsed files are cached by tenant, path and
content id, so workspaces on one base parse each base file once per process.
Programs and identity maps are per workspace. The cache never crosses tenants,
as section 6 of the THA-70 design requires for derived results.

**Memory and latency.** No targets are set here; THA-117 owns them. These are
measurements on the 4-vCPU KVM host, not targets. Analyzing this repository's
`packages/` (280 TypeScript files) from nothing took 5.7 s and about 580 MB of
resident memory in Bun, and an entry that touched one widely imported file
re-analyzed 21 files in 0.77 s. For the 15 files of `packages/graph/src` and
`packages/workspace/src` the analyzer held 55 MB of heap with the default
library, 45 MB with ES next alone, 34 MB with ES5 and 11 MB with none.

A tenant object's isolate is bounded at 128 MB, and with the default library the
local hub lost its Worker on those 15 files. ThadHub therefore analyzes against
the ES5 library, so built-ins of later editions resolve to nothing and more
member accesses are reported as ambiguous than with the default, never resolved
wrongly. It bounds a graph at 200 supported files and 1 MiB, and each file at
256 KiB.

## The model

A model starts at a workspace's base and applies journal entries in order.
`apply` reads the supported files an entry changed, through the loader the
caller passes, and two more: a `.gitattributes` the entry changes, and, when the
entry brings the workspace back within the bounds, the files whose text was
dropped while it was over them. It asks the analyzer for the new structure and
derives the identity map. It changes nothing when it throws, so the same entry
can be applied again, and it refuses a second `apply` while one runs.

A workspace whose base is over the model's bounds gets no model. One that goes
over them later has its entries applied with no file analyzed: every supported
file counts as unanalyzed with reason `bounds`, so its symbols keep their ids,
unverified, until the workspace is back within the bounds. Declared renames and
moves still apply to the symbols it holds. The model keeps no file text while
over the bounds: it reads each entry's changed files for their size and
generated marker, drops the text, and reads the files again when the workspace
is back within them. Text stops being kept at the first file that takes the
total past the bound, and reading a base stops there, since a base over the
bounds is final. The service checks a file's stored size before it fetches the
file's content. The byte bound counts the files the model reads: a file over the
per-file bound is not read, counts as unanalyzed (`too-large`) and adds nothing
to the total. The bounds are therefore part of what identity depends on: two
services with different bounds can disagree about a symbol renamed by hand while
a workspace was over one of them.

### Incremental analysis

The adapter keeps each analyzed file's references, calls and imports until a
change can affect them. After an entry it works them out again for:

- the files the entry changed, and files that started or stopped analyzing;
- files whose imports now resolve to another path, which happens when a path is
  added or removed;
- every file that imports any of those, directly or through other imports, where
  an import includes `import type`, `import("…")` with or without options, JSDoc
  `import("…")` types and `@import` tags, `/// <reference path>`, the module a
  `declare module './a'` augments, and the `jsx-runtime` and `jsx-dev-runtime`
  of a `@jsxImportSource` pragma, read as the compiler's parser reads pragmas:
  from the block comments that open the file, one per line (the first `@name` on
  it, in any case), the last one winning unless the last `@jsxRuntime` says
  `classic`;
- every file, when that set reaches a file that can declare into the global
  scope or change what every file sees: any script (a file with no import or
  export, whose `var` in a block, JSDoc typedef or function is global; whether a
  JavaScript file is a CommonJS module instead is the compiler's binder's
  decision, which the adapter reads from the binder itself), a JavaScript file
  whose assignments the binder adds to the globals (`Site.a = …` at the top of a
  file that does not declare `Site`), `declare global`, an ambient module, a
  module augmentation, `export as namespace`, a write through `globalThis`,
  `window`, `self` or `global` (an assignment to any property chain they start,
  or `Object.defineProperty`, `defineProperties` or `assign` and
  `Reflect.defineProperty` or `set` on them), and `no-default-lib`, `lib` and
  `types` reference directives. A local variable named `self` counts too, which
  costs a wider refresh and nothing else;
- every file with a declaration whose group key moved, and every file whose kept
  results name a group key that moved. Group keys are worked out for every
  declaration on every run, so a merge that changes anywhere, such as an
  augmentation that starts to target another file, is never left stale.

The adapter runs the binder on each file as soon as it parses it; the program
skips binding a file already bound, so the work is the same. Which assignments
declare CommonJS exports (`exports.x`, `module.exports['x']`, `ex.x` after
`const ex = module.exports`, not `exports.x = void 0`) and what a file adds to
the globals are read from the binder's results, not worked out again. The binder
is not in the compiler's public typings, so the analyzer refuses to start on a
compiler that does not expose it, and the version in every answer names the
compiler that ran.

Name-matched candidates for unresolved members and imports are filled in again
on every run, from the current declarations, because a new declaration anywhere
can become a candidate. An import's candidates are the declarations each module
exports under that name, as the checker reads the module's exports: own exports,
`export { a as b }`, `export default a` (in parentheses, or with `as` or
`satisfies`, too), re-exports and `export *`, and not a declaration exported
only as `default` under its own name. Resolved uses and candidates both take
what the checker resolves a name to when the revision declares it, so a call
through a re-export of `export default (A)` is a call of A. When only the
library declares it, or nothing does, such as `exports.B = Array` or an export
of a module the revision does not hold, a name stands for the first step on its
way there that the revision declares, the one closest to the name the code used:
an import of `B` calls `B`, and one of a module that forwards it under another
name calls that export. A CommonJS export assigned more than once
(`exports.X = first; exports.X = () => 2`) is that export, however it is
reached; one assigned once stands for what it is assigned, also when a property
is added to it. Names taken from a missing module by the global `require`
(destructured, `require('m').A`, or, in JavaScript, through
`const m = require('m')`), by `await import('m')` (destructured, or through a
variable it initializes that nothing assigns again), a JSDoc `@import` or an
`import('m').A.B` type (its first name) are reported as `unresolved-import` like
an import, once, where they are taken (a parameter or local named `require` is
not the loader there, though the import list and JavaScript's
`const m = require('m')` under that name still read it as one, as the compiler
does), and so are members of a namespace of a missing package that reaches a
file through `export * as ns` and an import of `ns`; a package that only
forwards a missing module is not the missing one. A `require` of a module the
revision analyzes leaves its names to the checker. A type imported under the
name of a local value (`import type { Fn }` beside `const Fn`) is one symbol to
the compiler: its type positions (an interface's `extends` included) and the
import or export of the name are the type, and its uses as a value (a class's
`extends` included) are the local value when that declaration has a value at run
time, destructured variables and namespaces with values included. An interface,
a type alias, a JSDoc typedef, a const enum or a namespace of types only beside
a value import leaves the value to the import. A namespace re-exported from a
relative module that does not analyze (`export * as api from './broken'`), used
through an import of `api` in another file, counts as an unresolved member
rather than an `unanalyzed-target`, since a file's resolution does not read
another file's module resolution. Two `export default` declarations in one file,
named or not, are an ambiguous locator; `export { f as default }` beside one is
not counted. Tests check that a model brought forward through entries holds
exactly the structure a model built from nothing holds, for plain imports, a
global declared from an import, a module augmentation, a JSDoc import type, a
JSDoc `@import`, a global JSDoc typedef, a UMD global, a script `var` in a
block, a dynamic import with options, an assignment to `globalThis`, a
`no-default-lib` directive and a JSX import source, and that a parse cache too
small to keep anything gives the same ids as one that keeps everything.

### Coverage

Every answer says how complete it is:

- `unsupported`: files outside the family, counted and not named;
- `unanalyzed`: a supported file with a syntax diagnostic, bytes that are not
  UTF-8, or more than the per-file bound, with its diagnostics as byte ranges;
- `excluded`: paths the root `.gitattributes` marks `-thaddeus-analyze`. Its
  bytes are read as Git reads them, whatever their encoding; its patterns go
  through a port of Git's `wildmatch`, and its lines are read as Git's `attr.c`
  reads a file, macros evaluated in Git's order with Git's own `binary` macro:
  `dir/**` covers a directory's files, `dir` matches only a file of that name,
  `dir/` matches no file, a pattern without a slash matches file names, and
  quoted patterns, bracket ranges, classes such as `[[:digit:]]`, macros and
  their cancellation work as in Git on every case compared with
  `git check-attr`. A `.gitattributes` over the bound for one file cannot be
  read, so the model is over its bounds (`unavailable`); it never goes on as if
  there were no rules. When an entry brought it, a later entry that makes it
  smaller brings the analysis back; when the base holds it, the workspace stays
  `unavailable`, as for any base over the bounds;
- `generated`: paths `.gitattributes` marks `linguist-generated`, and files
  whose first 2 KiB carry `@generated` or Go's `Code generated … DO NOT EDIT.`.
  They are analyzed, so references from them count;
- ambiguities: `computed-access` (`obj[key]`, or a computed key in a
  destructuring declaration or assignment, with the receiver type's members as
  candidates when the type is known), `unresolved-member` (a property the
  checker cannot resolve, with same-named members as candidates),
  `unresolved-import` (a name imported or re-exported from a module the revision
  does not hold), `unanalyzed-target` (a name imported or re-exported from a
  file that does not analyze, also through `require('./x').A`; side-effect
  imports, `export *` and a bare `require` of such a file are listed as imports
  only), `eval` (with the file's declarations and the values imported where it
  runs, worked out once per enclosing block, as candidates; not types it
  imports, and not another script's globals, which a script with thousands of
  them would list at every `eval`. The compiler binds a JavaScript
  `const { x } = require(…)` in a block to the whole function, so an `eval`
  outside that block lists `x` too), `with`, `computed-require` and
  `computed-import`;
- ambiguous locators: two declarations at one locator that do not merge, such as
  two function bodies, two classes, `let x` beside `var x`, or a non-exported
  interface in two blocks of one namespace. The checker's symbols decide. They
  get no id;
- `unresolved`: member accesses and imports that resolve to nothing and name no
  declared symbol of the workspace, such as `x.a()` on an untyped `x` when
  nothing declares `a`. They are counted, not listed, since no symbol of the
  workspace can be behind them.

### Identity

`nextIdentity` applies the rules of section 6 in order. Declared changes come
first:

- A rename names a symbol by id, or by the locator it was born at when an
  earlier step of the entry created it. A rename in place renames every
  declaration of a merged symbol, each in its own file and enclosing
  declarations: an interface declared in two files, its module augmentation, a
  function and the namespace merged with it. A rename takes the id off the
  locator it leaves, so in `f → a`, `a → z` a new `a` is another symbol.
- A container rename carries the members the container had when the entry began,
  and those an earlier step moved into it, not whatever merely sits under its
  name, so swapping two classes keeps each class's members. Members born earlier
  in the entry inside it move with it and keep the locators they were born at.
  The members of a container born in the entry were born under its birth
  locator, and take its turn among births at one locator.
- A file move carries every symbol in the file, and the birth locators of
  symbols born earlier in the entry move with it. What it lands on in the
  destination is replaced.
- The latest step that names a locator decides who holds it. Only a step that
  names a locator claims it: members carried by a container rename, and files
  moved, keep whatever claim they had, so a later step never hands a locator
  back to the symbol an earlier step replaced. A locator an entry declares a
  newborn at belongs to the newborn: a symbol deleted there, or renamed or moved
  onto it by an earlier step, ends instead of passing its id on, and so do the
  members of a container the newborn replaces.

Then a locator present before and after keeps its id. A symbol whose locators
now fall into two symbols splits: its id ends and each part is new. Two symbols
that merge both end, since nothing says which continues. A symbol whose locator
turns ambiguous ends for the same reason. Everything else is minted as
`blake3(domain, entry id, birth locator)`. Two symbols born at one locator in
one entry, one renamed away before the other was written, take ordinals in the
order they left it, so they never share an id.

A file that stops analyzing keeps its last analyzed declarations, flagged
unverified, until it analyzes again. Declared renames and moves apply to held
declarations and their group keys, in every file. A symbol merged across files
stays one while any of its files does not analyze, however many entries that
lasts and whether its files stop analyzing together or one after another: a held
declaration joins the declarations, analyzed or held, that shared its id at the
previous position and are still there after the entry's declared changes. A held
declaration is grouped by its own locator, not by the group key it had when its
file last analyzed, since that key may since name another symbol: a module
export written where a merged script interface was, or a file deleted and
written again while its partner is held. Held declarations join others only by
the ids they shared at the previous position. A partner that is deleted,
replaced by an unrelated declaration or displaced by a newborn leaves the group.

Symbols already in a workspace's base are born at the base's head record, so
every workspace on one base gives them the same ids. Carrying identity across
landed versions is integration work (THA-12, THA-155). A workspace opened on a
newer version of `main` mints its base symbols again.

## The service read

`Workspaces.graph(authorization, id, { path? })` is a host method, like
`overview`. It is no workspace protocol call, so agents cannot reach it over
HTTP or MCP yet; THA-42 and THA-148 own the query API.

- The caller needs `read` and must reach every file the workspace holds. The
  graph is built from every file, so a partial reader would see references from
  files it cannot read. Anyone else gets `scope_denied` with the count of files
  it cannot read.
- Each call applies at most `graphEntries` journal entries to the model (256 by
  default) and answers `behind` when more remain, so a long journal never makes
  one call's analysis unbounded. The workspace's journal fold, which every call
  of the service shares, still reads to the head.
- Each entry is read from the backend and checked: it decodes, its id hashes its
  fields, it follows the entry before it, and every change starts from what the
  model holds. A damaged entry is `invalid_record`, never a graph. A backend or
  key custody failure is the caller's error to see and retry, never reported as
  an analyzer failure.
- Files are read with the caller's authorization on every call, never with the
  one the model was opened with, and a file outside the caller's reach is
  refused without naming it. A graph that describes an earlier entry is answered
  only if the caller can read every file of that entry.
- The journal is append-only. When this process sees it change after reading it
  (the entry a model was built to changed in the store, the journal got shorter,
  or an entry does not follow the one this process read or replayed before it,
  during the fold or the replay), the answer is `invalid_record`, and the
  process refuses every call to the workspace, graph reads and writes alike,
  until it restarts and reads the store afresh. It cannot tell which of two
  histories is genuine, and what it folded may already have left its cache. A
  write that has not yet asked the store to append is refused too; one whose
  append is already with the store completes, since nothing can recall it. After
  the call that found the change, only the workspace's owner and members are
  told it is refused; anyone else gets `not_found`, as for any workspace they
  cannot reach, decided from its meta and membership records and never its
  journal. The call that found it answers `invalid_record` to whoever made it,
  as a damaged journal does, since the fold reads the journal before the access
  check. A list leaves the workspace out and keeps the rest of the page, the
  call that found the change included. A damaged record, or content the store
  cannot give, is `invalid_record` without that refusal: the graph is dropped
  and a later call reads again.
- The fold checks each entry before applying any of it, its changes before its
  link to the entry before it, so a record that names no valid change is damaged
  whatever it links to: records that do not decode, decode to no record, name a
  path that is not a valid workspace path or name one twice, or hold content ids
  of the wrong type are `invalid_record`, and the fold leaves its state as it
  was, so a process reads the journal on once the record is back. It checks a
  change's `before` against what earlier entries of the workspace changed.
- The replay reads again entries the fold accepted. One that fails a check the
  fold made shows the journal changed, and the workspace is refused as above: it
  is gone, does not decode, is no longer a sound entry of its place, no longer
  follows the entry replayed before it, names a path the fold would refuse, or
  starts a path an earlier entry changed from other content. A change that
  starts a path still as the base has it from other content is `invalid_record`
  without the refusal, since the fold does not read the base. Every change of
  the entry is looked at first, so one such change never hides another that
  shows the journal changed. The replay width decides none of this. A backend
  that fails, whatever it throws, is the caller's error.
- While the graph is `behind`, each replayed entry is checked against the one
  before it, and against the folded journal only once the graph reaches the
  head. A store that serves another consistent history between the fold and the
  replay can therefore show in `behind` answers, one per call, until the graph
  reaches the head; there it is refused as above, before it is `ready`. The
  replay does not check batch sequences again, so such a history passes that
  check while `behind` too.
- A base over the model's bounds answers `unavailable` with the bound. A
  workspace that goes over them later answers `unavailable` at the head, with
  every file unanalyzed and every id held. An analyzer that throws leaves the
  model at the last entry it analyzed and answers `failed` with the message; the
  next call tries again.
- The journal is read again before answering, so `ready` means the model
  describes the head entry, by sequence and id, also when another process
  committed meanwhile.
- The answer carries `head` (where the journal stands), `at` (the entry and
  revision the graph describes), the analyzer version, coverage, counts, what
  the last refresh did (`rebuilt`, entries applied, files parsed, resolved and
  reused, milliseconds), the identity changes of the latest entries (the base
  left out, at most 20 births and 20 ends each), and, for `path`, that file's
  symbols, imports and ambiguities with candidate ids: the first 500
  ambiguities, each with its first 20 ids and a count of the rest, and a count
  of the ambiguities left out. Every `eval` of a file may use every declaration
  in it, so a file of thousands of each would otherwise answer with millions of
  ids. A symbol's own count of ambiguities is not cut.

Nothing is persisted. A restarted process rebuilds the model from the base and
the journal and computes the same ids, which the tests check.

## ThadHub

The workspace inspector shows the graph's state and freshness, what it describes
against the journal head, the analyzer version, coverage, what the last refresh
analyzed, recent identity changes, and the selected file's symbols with their
ids. The graph is off until a reader asks for it with **Show symbol graph**
(`graph=1`). Evaluating the 8 MB compiler module holds a tenant object for
seconds, and with the graph built on every inspection the existing inspector's
browser test timed out waiting for a diff behind it; with the graph off by
default it passes again. An inspection with the graph waits for it on a 2-second
timer and otherwise answers `Building`. The timer is best effort: it cannot fire
while the compiler works synchronously, so loading the module and each analysis
run to completion first, bounded by 200 files and 1 MiB. Without the graph, a
selected file says that no structured-edit intent is recorded yet.

ThadHub is development surface for this: the Vite build defines
`__HUB_ANALYZER__` false when `HUB_STATE=cloudflare`, which only
`moonx hub:deploy` sets, so a deployed Worker contains neither the analyzer nor
the compiler, and its inspector shows what it showed before. A build made that
way had no compiler code in it, its server and client chunks held the
inspector's old sentence and no **Show symbol graph** link, and its server
bundle was 61 MB against 82 MB for a local build.

## What this does not do

- No structured edits. The journal records no `rename-symbol`, `edit-function`
  or `move` yet, so on the real path a symbol keeps its id only while its
  locator survives, and a rename by hand ends one identity and starts another.
  The model already takes declared changes, and its tests apply them, mixed with
  file edits, in one entry. THA-145 records them in the journal and decides
  which combinations it produces. Declared changes the model is known to get
  wrong today: renaming a variable that holds a class expression (its members
  end); and, among several declared steps in one entry, a container renamed over
  a deleted one whose nested containers have members of their own, two newborn
  members in two classes that are then swapped, a newborn member moved to
  another container that is then renamed, an existing declaration renamed onto a
  locator a held, merged declaration shares, and a newborn declaration renamed
  onto a locator two held declarations claim without ids, in a file that does
  not analyze, which keeps both. A single declared move of a file that does not
  analyze over another file goes wrong too: it keeps the declarations and ids
  held for the file it replaced. Moves also work out displacement once per
  arriving declaration, which a move of thousands of declarations would feel.
- No query API or subscriptions (THA-42, THA-148), no semantic diff (THA-37), no
  symbol-scoped authority (THA-115).
- No identity across landings (THA-12, THA-155), and no analyzer migration that
  maps old ids to new ones when the analyzer version changes.
- Locals and parameters have no id. Object literal properties and CommonJS-style
  `module.exports = {…}` objects are not declarations; top-level `exports.x = …`
  assignments are, and two assignments to one export are one symbol. A JSDoc
  `@typedef` or `@callback` in a JavaScript file is a type at the top of the
  file, as a type alias is, in source order; a qualified one such as `A.Item` is
  not. An arrow function, function expression or class expression exported by
  `export default` is the declaration `default`, as `export default function`
  is; one exported by `export =`, or assigned to `module.exports` (or
  `module['exports']`) at the top of a JavaScript file the compiler reads as
  CommonJS (also in a chain such as
  `exports = module.exports = function app() {}`), is the declaration `export=`,
  the compiler's name for the module's own value, so it never meets an
  `exports.default`. Another expression exported that way is not a declaration,
  and neither is `module.exports = …` in a `.cts` file, where the compiler reads
  `export =` instead. `module.exports` assigned twice is one symbol. When every
  assignment is a top-level statement, an import or `require` of the module
  reaches its last value: a name assigned last stands for what it names, a class
  or function the declaration `export=`. An assignment in a function or a
  branch, or a last value that is another expression such as
  `Object.assign(a, { b })`, leaves the answer to the checker, which takes the
  first declared value. A module that requires itself between two assignments
  reads the first value at run time; the graph gives it the last.
- The journal fold does not check fields the graph does not read, such as an
  entry's actor. A process that never read the original of a replaced record,
  one started after the replacement, takes the store's history as it finds it,
  and a rewritten head entry whose id matches its new body cannot be told from
  the original until another entry follows it.
