# @thaddeus.run/graph

The semantic graph for **Thaddeus** (working name) — Pillar 08.

`SymbolGraph` projects a graph of symbols, definitions, references, and call
edges from the plaintext a `@thaddeus.run/fs` `Workspace` materializes — so code
is something you _query_, and files are one rendered view. It addresses code by
a stable `Symbol.id` (minted once at birth, retained across renames by a
`SymbolLedger`) and makes **rename a first-class operation**: one signed
`SymbolOp` rendered across the definition and every reference, not a
thousand-line find-and-replace. The graph is **decryption-bounded** — you only
see the meaning of code your identity can decrypt.

> **Status: spike.** In-memory, single process. One heuristic language behind
> the `Extractor` seam (a real tree-sitter/LSP parser drops in there); type
> edges, structural ops beyond rename, per-symbol capability scope, and
> durability are deferred (see the design spec).

## The semantic model (THA-36)

`SemanticModel` is the graph the trusted service keeps for a workspace: the
workspace's files, the structure an analyzer found in them and a stable id for
every declared symbol, at one position in the workspace's journal. It follows
the
[semantic authority design](../../docs/specs/2026-10-18-thaddeus-semantic-authority-design.md):
file content and the journal are the authority, and the graph is a projection
anyone can rebuild from them.

```ts
import { SemanticModel } from '@thaddeus.run/graph';
import { TypeScriptAnalyzer } from '@thaddeus.run/graph/typescript';

const model = await SemanticModel.open(
  {
    analyzer: new TypeScriptAnalyzer(),
    partition: tenant,
    load: (path, contentId, maxBytes) => readFile(path, contentId, maxBytes),
  },
  { head: base.head, files: base.files } // path -> content id
);
await model.apply({ seq: 1, id: entry.id, changes: entry.changes });
model.symbolsIn('src/auth.ts'); // ids, locators, references, callers
model.coverage(); // unanalyzed, excluded and generated files, ambiguities
```

- `TypeScriptAnalyzer`, from the `./typescript` entry, reads `.ts`, `.tsx`,
  `.mts`, `.cts`, `.js`, `.jsx`, `.mjs` and `.cjs` files through the TypeScript
  compiler, which is an optional peer dependency. It reads a revision's own
  files and the compiler's library declarations, nothing else, and puts both
  versions in `analyzer.version`.
- `apply` reads the files an entry changed (and, when it changes the
  `.gitattributes` or brings the workspace back within the bounds, that file or
  the files whose text was dropped) and works out references again only for
  files the change can affect: the changed files, files that start or stop
  analyzing (a `.gitattributes` exclusion added or removed, a syntax error made
  or fixed), files that import them, directly or not, and everything when a file
  that declares into the global scope, or changes the library every file sees,
  changed. The design note lists every case.
- `nextIdentity` derives ids with the rules in section 6 of the design: a symbol
  keeps its id while its locator survives or an entry declares where it went,
  and a rename by hand ends one identity and starts another. Ids are
  `blake3(domain, entry id, birth locator)`, so a rebuild from the same journal
  gives the same ids.

The
[THA-36 design note](../../docs/superpowers/specs/2026-12-13-tha-36-incremental-semantic-model-design.md)
has the decisions and limits. `SymbolGraph` below is the older spike, which the
CLI still uses.
