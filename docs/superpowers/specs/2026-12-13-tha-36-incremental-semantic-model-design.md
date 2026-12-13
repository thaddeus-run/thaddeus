# THA-36 incremental semantic model with stable symbol identity

Status: built by [THA-36](https://linear.app/thaddeus-run/issue/THA-36),
mirrored on GitHub as [#89](https://github.com/thaddeus-run/thaddeus/issues/89).
The rules come from the
[semantic authority design](2026-10-18-thaddeus-semantic-authority-design.md)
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
declarations, `lib.esnext.full.d.ts` and the files it references (ES next and
the DOM). They ship inside the pinned `typescript` package, and the adapter
hashes their text into its version string, for example
`typescript@5.9.2+thaddeus.1+lib.5b1f0c2e9d4a`. Nothing is installed:
`node_modules`, `@types/*`, `tsconfig.json` and `package.json` are not read. An
import of a package therefore does not resolve. When the imported name matches
an exported declaration in the workspace, the graph reports an
`unresolved-import` ambiguity at the import, with those declarations as
candidates. That is the honest answer in a monorepo whose packages import each
other by name: the analyzer cannot tell `@acme/store`'s `Box` from the
workspace's `Box`. Reading a revision's own `tsconfig.json` paths and workspace
`package.json` files would resolve most of them. It is the next step, and it
stays a function of the revision.

**Sharing between workspaces.** Parsed files are cached by tenant, path and
content id, so workspaces on one base parse each base file once per process.
Programs and identity maps are per workspace. The cache never crosses tenants,
as section 6 of the THA-70 design requires for derived results.

**Memory and latency.** No targets are set here; THA-117 owns them. One
measurement, not a target: on the 4-vCPU KVM host, analyzing this repository's
`packages/` (280 TypeScript files) from nothing took 5.7 s and about 580 MB of
resident memory in Bun, and an entry that touched one widely imported file
re-analyzed 21 files in 0.77 s. ThadHub bounds a graph at 300 supported files
and 4 MiB, and answers `unavailable` past that.

## The model

A model starts at a workspace's base and applies journal entries in order.
`apply` reads only the supported files an entry changed, asks the analyzer for
the new structure and derives the identity map. It changes nothing when it
throws, so the same entry can be applied again.

### Incremental analysis

The adapter keeps each analyzed file's references, calls and imports until a
change can affect them. After an entry it works them out again for:

- the files the entry changed, and files that started or stopped analyzing;
- files whose imports now resolve to another path, which happens when a path is
  added or removed;
- every file that imports any of those, directly or through other imports;
- every file that declares into the global scope or augments a module, since
  such a file can merge with declarations anywhere.

When a changed file declares into the global scope, every file is analyzed
again. Name-matched candidates for unresolved members and imports are filled in
again on every run, from the current declarations, because a new declaration
anywhere can become a candidate. A test checks that a model brought forward
through several entries holds exactly the structure a model built from nothing
holds.

### Coverage

Every answer says how complete it is:

- `unsupported`: files outside the family, counted and not named;
- `unanalyzed`: a supported file with a syntax diagnostic, bytes that are not
  UTF-8, or more than the per-file bound, with its diagnostics as byte ranges;
- `excluded`: paths the root `.gitattributes` marks `-thaddeus-analyze`;
- `generated`: paths `.gitattributes` marks `linguist-generated`, and files
  whose first 2 KiB carry `@generated` or Go's `Code generated … DO NOT EDIT.`.
  They are analyzed, so references from them count;
- ambiguities: `computed-access` (`obj[key]`, with the receiver type's members
  as candidates when the type is known), `unresolved-member` (a property the
  checker cannot resolve, with same-named members as candidates),
  `unresolved-import`, `unanalyzed-target` (an import of a file that does not
  analyze), `eval`, `with`, `computed-require` and `computed-import`;
- ambiguous locators: two declarations at one locator that do not merge, such as
  two function bodies, two classes or two `let`s. They get no id.

### Identity

`nextIdentity` applies the rules of section 6 in order. Declared changes come
first (renames by id or by birth locator, container renames carrying their
members, file moves carrying every symbol in the file). Then a locator present
before and after keeps its id. A symbol whose locators now fall into two symbols
splits: its id ends and each part is new. Two symbols that merge both end, since
nothing says which continues. A symbol whose locator turns ambiguous ends for
the same reason. Everything else is minted as
`blake3(domain, entry id, birth locator)`. A file that stops analyzing keeps its
last analyzed declarations, flagged unverified, until it analyzes again.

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
- Each call applies at most `graphEntries` journal entries (256 by default) and
  answers `behind` when more remain, so a long journal never makes one call
  unbounded.
- Each entry is read from the backend and checked: its id hashes its fields, it
  follows the entry before it, and every change starts from what the model
  holds. A damaged entry is `invalid_record`, never a graph.
- A workspace over the model's bounds answers `unavailable` with the bound, and
  is not read again until its journal moves. An analyzer that throws leaves the
  model at the last entry it analyzed and answers `failed` with the message; the
  next call tries again.
- The answer carries `head` (where the journal stands), `at` (the entry and
  revision the graph describes), the analyzer version, coverage, counts, what
  the call did (`rebuilt`, entries applied, files parsed, resolved and reused,
  milliseconds), the identity changes of the latest entries, and, for `path`,
  that file's symbols, imports and ambiguities with candidate ids.

Nothing is persisted. A restarted process rebuilds the model from the base and
the journal and computes the same ids, which the tests check.

## ThadHub

The workspace inspector shows the graph's state and freshness, what it describes
against the journal head, the analyzer version, coverage, what the last refresh
analyzed, recent identity changes, and the selected file's symbols with their
ids. ThadHub is development surface for this: the Vite build defines
`__HUB_ANALYZER__` false when `HUB_STATE=cloudflare`, which only
`moonx hub:deploy` sets, so a deployed Worker contains neither the analyzer nor
the compiler, and its inspector answers `unavailable` as before.

## What this does not do

- No structured edits. The journal records no `rename-symbol`, `edit-function`
  or `move` yet, so on the real path a symbol keeps its id only while its
  locator survives, and a rename by hand ends one identity and starts another.
  The model already takes declared changes, and its tests apply them, mixed with
  file edits, in one entry. THA-145 records them in the journal.
- No query API or subscriptions (THA-42, THA-148), no semantic diff (THA-37), no
  symbol-scoped authority (THA-115).
- No identity across landings (THA-12, THA-155), and no analyzer migration that
  maps old ids to new ones when the analyzer version changes.
- Locals and parameters have no id. Object literal properties and CommonJS-style
  `module.exports = {…}` objects are not declarations; top-level `exports.x = …`
  assignments are.
