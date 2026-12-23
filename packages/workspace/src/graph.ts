import {
  type Ambiguity,
  type AnalyzerVersion,
  type Coverage,
  type Diagnostic,
  type FileStatus,
  type IdentityChange,
  type Import,
  type Locator,
  type SemanticModel,
  type SymbolView,
  type UnanalyzedReason,
} from '@thaddeus.run/graph';
import { address } from '@thaddeus.run/store';

import { denied, resolvedSymbols, type SymbolAccess } from './symbol-access';
import type { TransactionRecord } from './transaction';

// What `Workspaces.graph` answers: a workspace's symbol graph bound to the
// journal entry, content revision and analyzer version it describes, with
// how far that is from the workspace's head and how complete it is (THA-36).
// The service builds the graph from the journal and never from a caller's
// view, so every reader at one position sees the same ids.

/** A journal position: its sequence and entry id, null for the base. */
export interface GraphPosition {
  readonly seq: number;
  readonly entry: string | null;
}

/**
 * `ready` describes the head. `behind` describes an earlier entry: the call
 * applied as many entries as its bound allows, or the head moved while it
 * worked; the next call goes on from there. `unavailable` means the service
 * analyzes nothing for this workspace (no analyzer, or the workspace is over
 * the analyzer's bounds); `failed` means the analyzer failed on the next
 * entry, and the answer describes the last entry it analyzed.
 */
export type GraphState = 'ready' | 'behind' | 'unavailable' | 'failed';

/** One symbol of the selected file, as `GraphFile` lists it. */
export interface GraphSymbol {
  readonly id: string | null;
  readonly locator: Locator;
  // Hash of the complete declaration, including the body, at this position.
  readonly declaration: string | null;
  // Overload signatures share their implementation's id and locator.
  readonly implementation: boolean;
  readonly display: string;
  readonly line: number;
  readonly exported: boolean;
  readonly unverified: boolean;
  readonly ambiguous: boolean;
  readonly references: number;
  readonly callers: number;
  readonly ambiguities: number;
  // Where the symbol was born: the base, or a journal entry of this
  // workspace.
  readonly born: GraphPosition | null;
}

/** An ambiguity in the selected file, with the ids it may refer to. */
export interface GraphAmbiguity {
  readonly reason: Ambiguity['reason'];
  readonly name: string | null;
  readonly line: number;
  readonly start: number;
  readonly end: number;
  // The first GRAPH_CANDIDATES ids it may refer to, and how many more.
  readonly candidates: readonly string[];
  readonly more: number;
}

/** The graph of one file. */
export interface GraphFile {
  readonly path: string;
  // `unsupported` for a file outside the analyzer's language family.
  readonly status: FileStatus | 'unsupported';
  readonly reason: UnanalyzedReason | null;
  readonly generated: boolean;
  readonly diagnostics: readonly Diagnostic[];
  readonly symbols: readonly GraphSymbol[];
  readonly imports: readonly Import[];
  // The first GRAPH_AMBIGUITIES ambiguities, in the order they occur, and how
  // many more the file has.
  readonly ambiguities: readonly GraphAmbiguity[];
  readonly omitted: number;
}

// How much of a file's ambiguities one answer lists. Every `eval` of a file
// may use every declaration in it, so a file of thousands of each would
// otherwise answer with millions of ids.
export const GRAPH_AMBIGUITIES = 500;
export const GRAPH_CANDIDATES = 20;

/** What one `graph` call did to bring the graph forward. */
export interface GraphUpdate {
  // Journal entries applied, and the base when the graph was built anew.
  readonly entries: number;
  readonly rebuilt: boolean;
  // Files parsed, files whose references were worked out again, and
  // analyzed files whose results were kept, summed over those entries.
  readonly parsed: number;
  readonly resolved: number;
  readonly reused: number;
  readonly ms: number;
}

/** One entry's identity changes, as `GraphResult.identity` lists them. */
export interface GraphIdentityChange {
  readonly at: GraphPosition;
  readonly born: readonly { readonly id: string; readonly display: string }[];
  readonly ended: readonly {
    readonly id: string;
    readonly display: string;
    readonly reason: IdentityChange['ended'][number]['reason'];
  }[];
  readonly declared: readonly {
    readonly id: string;
    readonly from: string;
    readonly to: string;
  }[];
  readonly kept: number;
  // Births and ends left out of the lists above, which hold at most
  // IDENTITY_LIST each.
  readonly omitted: number;
}

// The most births and the most ends one entry's change lists.
const IDENTITY_LIST = 20;

export interface GraphResult {
  // What the actor asked for at this graph position. The inspector pairs
  // these with the last-save diff when the entry ids agree.
  readonly intent?: readonly {
    kind: 'rename-symbol' | 'edit-function';
    locator: Locator;
    to?: string;
    part?: 'body' | 'declaration';
  }[];
  readonly workspace: string;
  readonly state: GraphState;
  // Why the graph is unavailable or failed; null otherwise.
  readonly reason: string | null;
  // Where the workspace's journal stands.
  readonly head: GraphPosition;
  // What the graph describes, null when there is no graph.
  readonly at: (GraphPosition & { readonly revision: string }) | null;
  readonly analyzer: AnalyzerVersion | null;
  readonly coverage: Coverage | null;
  readonly counts: {
    readonly symbols: number;
    readonly references: number;
    readonly calls: number;
    readonly imports: number;
    readonly unresolvedImports: number;
  } | null;
  // What the last refresh of this graph did: the call that built it or
  // brought it forward, which may be an earlier call than this one.
  readonly update: GraphUpdate | null;
  // The identity changes of the latest journal entries, oldest first. The
  // base, where every symbol is born, is not one of them.
  readonly identity: readonly GraphIdentityChange[];
  readonly file: GraphFile | null;
}

export interface GraphInput {
  // A file whose symbols, imports and ambiguities to include.
  readonly path?: string;
}

const display = (l: Locator): string =>
  `${l.path}#${[...l.container, l.name].join('.')}`;

// The base's position: the model gives it the base head record's id, which
// is no journal entry.
function position(seq: number, entry: string): GraphPosition {
  return { seq, entry: seq === 0 ? null : entry };
}

/** The answer for a built model, with the caller's view applied. */
export function graphOf(
  model: SemanticModel,
  options: {
    readonly access?: SymbolAccess | undefined;
    readonly steps: TransactionRecord['steps'];
    readonly workspace: string;
    readonly state: GraphState;
    readonly reason: string | null;
    readonly head: GraphPosition;
    readonly revision: string;
    readonly update: GraphUpdate | null;
    readonly path: string | null;
    // Whether the caller may read a path; identity history leaves out
    // locators of paths the caller cannot read.
    readonly allows: (path: string) => boolean;
  }
): GraphResult {
  const { access, state, head, workspace, revision, path } = options;
  if (access !== undefined) {
    // Even the last intent, imports and coverage can name other symbols.
    // Never return a partial graph while replay is catching up.
    const current = state === 'ready';
    const resolved = current ? resolvedSymbols(model, access) : undefined;
    let file: GraphFile | null = null;
    if (resolved !== undefined && path !== null) {
      const full = fileOf(model, path, access.allowsPath);
      const symbols = full?.symbols.filter(
        (s) => s.id !== null && resolved.allows(path, s.id)
      );
      if (full === null || symbols === undefined || symbols.length === 0)
        denied();
      file = {
        path,
        status: 'analyzed',
        reason: null,
        generated: full.generated,
        diagnostics: [],
        imports: [],
        ambiguities: [],
        omitted: 0,
        symbols,
      };
    }
    return structuredClone({
      workspace,
      state,
      head,
      reason: null,
      analyzer: model.analyzer,
      file,
      at: current ? { ...head, revision } : null,
      coverage: null,
      counts: null,
      update: null,
      identity: [],
    });
  }
  const { structure, identity } = model;
  let references = 0;
  let calls = 0;
  let imports = 0;
  let unresolvedImports = 0;
  for (const file of structure.files.values()) {
    references += file.references.length;
    calls += file.calls.length;
    imports += file.imports.length;
    unresolvedImports += file.imports.filter((i) => i.resolved === null).length;
  }
  const readable = (locators: readonly Locator[]): boolean =>
    locators.every((l) => options.allows(l.path));
  return {
    workspace: options.workspace,
    intent: options.steps
      .filter(
        (step) => step.kind === 'rename-symbol' || step.kind === 'edit-function'
      )
      .filter((step) => options.allows(step.expect.locator.path))
      .map((step) =>
        step.kind === 'rename-symbol'
          ? { kind: step.kind, locator: step.expect.locator, to: step.to }
          : { kind: step.kind, locator: step.expect.locator, part: step.part }
      ),
    state: options.state,
    reason: options.reason,
    head: options.head,
    at: {
      ...position(model.at.seq, model.at.entry),
      revision: options.revision,
    },
    analyzer: model.analyzer,
    coverage: model.coverage(),
    counts: {
      symbols: identity.symbols.size,
      references,
      calls,
      imports,
      unresolvedImports,
    },
    update: options.update,
    identity: model.history
      .filter((change) => change.at.seq > 0)
      .map((change) => {
        const born = change.born.filter((b) => readable([b.locator]));
        const ended = change.ended.filter((e) => readable(e.locators));
        return {
          at: position(change.at.seq, change.at.entry),
          born: born
            .slice(0, IDENTITY_LIST)
            .map((b) => ({ id: b.id, display: display(b.locator) })),
          ended: ended.slice(0, IDENTITY_LIST).map((e) => ({
            id: e.id,
            display: e.locators.map(display).join(', '),
            reason: e.reason,
          })),
          declared: change.declared
            .filter((d) => readable([d.from, d.to]))
            .map((d) => ({
              id: d.id,
              from: display(d.from),
              to: display(d.to),
            })),
          kept: change.kept,
          omitted:
            Math.max(0, born.length - IDENTITY_LIST) +
            Math.max(0, ended.length - IDENTITY_LIST),
        };
      }),
    file: options.path === null ? null : fileOf(model, options.path),
  };
}

function fileOf(
  model: SemanticModel,
  path: string,
  countSitesIn?: (path: string) => boolean
): GraphFile | null {
  const file = model.structure.files.get(path);
  if (file === undefined) {
    return model.files.has(path)
      ? {
          path,
          status: 'unsupported',
          reason: null,
          generated: false,
          diagnostics: [],
          symbols: [],
          imports: [],
          ambiguities: [],
          omitted: 0,
        }
      : null;
  }
  const source = model.source(path);
  const declarations = model.symbolsIn(path, countSitesIn);
  const symbols = declarations.map((s: SymbolView, i) => {
    const whole = file.declarations[i]?.whole;
    const born = s.id === null ? undefined : model.identity.symbols.get(s.id);
    return {
      id: s.id,
      locator: s.locator,
      implementation: file.declarations[i]?.body !== undefined,
      declaration:
        source !== null && whole !== undefined
          ? address(source.subarray(whole.start, whole.end))
          : null,
      display: s.display,
      line: s.line,
      exported: s.exported,
      unverified: s.unverified,
      ambiguous: s.ambiguous,
      references: s.references,
      callers: s.callers,
      ambiguities: s.ambiguities,
      born:
        born === undefined ? null : position(born.born.seq, born.born.entry),
    };
  });
  return {
    path,
    status: file.status,
    reason: file.reason,
    generated: file.generated,
    diagnostics: file.diagnostics,
    symbols,
    imports: file.imports,
    ambiguities: file.ambiguities.slice(0, GRAPH_AMBIGUITIES).map((a) => {
      const ids = a.candidates
        .map((group) => model.idOf(group))
        .filter((id): id is string => id !== null);
      return {
        reason: a.reason,
        name: a.name,
        line: a.line,
        start: a.start,
        end: a.end,
        candidates: ids.slice(0, GRAPH_CANDIDATES),
        more: Math.max(0, ids.length - GRAPH_CANDIDATES),
      };
    }),
    omitted: Math.max(0, file.ambiguities.length - GRAPH_AMBIGUITIES),
  };
}
