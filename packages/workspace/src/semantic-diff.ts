import {
  type LandingRule,
  reaches,
  type ReviewAssessment,
  type ReviewFinding,
} from '@thaddeus.run/authority';
import {
  type Analyzer,
  type AnalyzerVersion,
  type Locator,
  locatorKey,
  ModelLimitError,
  type ModelLimits,
  type ModelOptions,
  repositoryRules,
  RULES_PATH,
  SemanticModel,
  type Span,
  type UnanalyzedReason,
} from '@thaddeus.run/graph';
import type { FilePatch } from '@thaddeus.run/migrate';

import type { GraphPosition } from './graph';
import type { QueryCoverage } from './indexed';
import { CALL_FILES } from './limits';
import type { CheckpointRef } from './protocol';
import type {
  CheckpointRecord,
  JournalEntry,
  PathChange,
  WorkspaceBase,
} from './records';

export interface SemanticDiffQuery {
  readonly kind: 'semantic-diff';
  readonly from?: CheckpointRef;
  readonly to: CheckpointRef;
}

interface Endpoint {
  readonly checkpoint: string | null;
  readonly journal: GraphPosition;
  readonly revision: string;
}

export interface DiffBinding {
  readonly workspace: string;
  readonly base: WorkspaceBase;
  readonly from: Endpoint;
  readonly to: Endpoint;
  readonly analyzer: AnalyzerVersion | null;
  readonly limits: ModelLimits;
  readonly policyVersion: number;
  readonly classifier: 1;
}

type Classification =
  | { readonly classification: 'logical' | 'comment-only' | 'formatting' }
  | {
      readonly classification: 'unavailable';
      readonly reason:
        | UnanalyzedReason
        | 'unsupported'
        | 'excluded'
        | 'analyzer';
    };

type SiteEvidence = 'changed-symbol' | 'changed-edge' | 'edited-range';

type Intent = {
  readonly kind: 'intent';
  readonly journal: GraphPosition;
  readonly analyzer: AnalyzerVersion;
} & (
  | {
      readonly operation: 'rename-symbol';
      readonly locator: Locator;
      readonly to: string;
    }
  | {
      readonly operation: 'edit-function';
      readonly locator: Locator;
      readonly part: 'body' | 'declaration';
    }
  | { readonly operation: 'move'; readonly from: string; readonly to: string }
  | { readonly operation: 'write' | 'delete'; readonly path: string }
);

type SymbolChange = {
  readonly kind: 'symbol';
  readonly id: string;
  readonly change:
    | 'added'
    | 'removed'
    | 'renamed'
    | 'moved'
    | 'modified'
    | 'unverified';
  readonly before: readonly Locator[];
  readonly after: readonly Locator[];
};

export type SemanticDiffRow =
  | Intent
  | (PathChange &
      Classification & {
        readonly kind: 'file';
        readonly patch: FilePatch | null;
      })
  | SymbolChange
  | (Span & {
      readonly side: 'before' | 'after';
      readonly target: string;
      readonly evidence: SiteEvidence;
      readonly path: string;
    } & (
        | { readonly kind: 'reference' }
        | { readonly kind: 'call'; readonly caller: string | null }
      ));

export interface SemanticDiff {
  readonly kind: 'semantic-diff';
  readonly binding: DiffBinding;
  readonly analysis: 'verified' | 'heuristic' | 'unavailable';
  // This evidence describes direct sites only. It never grants an exemption.
  readonly review: 'preserve';
  readonly beforeCoverage: QueryCoverage | null;
  readonly rows: readonly SemanticDiffRow[];
  readonly truncated: boolean;
}

// Keep the ordered request separate from what survived in the net diff.
// Never include the intermediate edits, mentions or restoration records.
export function intents(entry: JournalEntry): Intent[] {
  if (entry.transaction === undefined) return [];
  const { analyzer, steps } = entry.transaction;
  const journal = { seq: entry.seq, entry: entry.id };
  return steps.map((step): Intent => {
    const common = { kind: 'intent' as const, journal, analyzer };
    const operation = step.kind;
    switch (operation) {
      case 'rename-symbol':
        return {
          ...common,
          operation,
          locator: step.expect.locator,
          to: step.to,
        };
      case 'edit-function':
        return {
          ...common,
          operation,
          locator: step.expect.locator,
          part: step.part,
        };
      case 'move':
        return { ...common, operation, from: step.from, to: step.to };
      default:
        return { ...common, operation, path: step.path };
    }
  });
}

function classify(
  analyzer: Analyzer | null,
  before: SemanticModel | null,
  after: SemanticModel | null,
  path: string,
  modified?: Set<string>
): Classification {
  if (analyzer === null || before === null || after === null)
    return { classification: 'unavailable', reason: 'analyzer' };
  for (const model of [before, after]) {
    if (!model.files.has(path)) continue;
    const file = model.structure.files.get(path);
    if (file === undefined)
      return { classification: 'unavailable', reason: 'unsupported' };
    if (file.status !== 'analyzed')
      return {
        classification: 'unavailable',
        reason: file.reason ?? 'excluded',
      };
  }
  if (!before.files.has(path) || !after.files.has(path))
    return { classification: 'logical' };
  try {
    const result = analyzer.classify?.(before.structure, after.structure, path);
    if (result != null) {
      if (modified !== undefined)
        for (const key of result.modified) modified.add(key);
      if (result.modified.length > 0) return { classification: 'logical' };
      if (
        result.classification === 'logical' ||
        result.classification === 'comment-only' ||
        result.classification === 'formatting'
      )
        return { classification: result.classification };
    }
  } catch {
    // The parser can fail independently of the stored bytes and patches.
  }
  return { classification: 'unavailable', reason: 'analyzer' };
}

// Compare the checkpoint with its own landing base, even after an update-base.
// Resolve imports against each side independently. Share the read budget and
// unchanged dependencies across the two models.
export async function assessReview(
  options: ModelOptions,
  checkpoint: CheckpointRecord,
  base: ReadonlyMap<string, string>,
  rule: NonNullable<LandingRule['semanticReview']>,
  policyVersion: number
): Promise<ReviewAssessment> {
  const { analyzer, load } = options;
  const { changes } = checkpoint;
  const changed = new Set(changes.map((c) => c.path));
  const shared = new Map<string, Uint8Array | null>();
  const open = (side: 'before' | 'after') => {
    const files = new Map<string, string>();
    for (const change of changes) {
      const id = change[side];
      if (id !== null) files.set(change.path, id);
    }
    const rules = base.get(RULES_PATH);
    if (rules !== undefined && !changed.has(RULES_PATH))
      files.set(RULES_PATH, rules);
    return SemanticModel.open(
      {
        ...options,
        load: async (path, id, max) => {
          if (changed.has(path)) return load(path, id, max);
          const cached = shared.get(path);
          if (cached !== undefined) return cached;
          if (shared.size + changed.size >= CALL_FILES)
            throw new ModelLimitError('files', CALL_FILES + 1, CALL_FILES);
          const bytes = await load(path, id, max);
          shared.set(path, bytes);
          return bytes;
        },
      },
      {
        head: side === 'before' ? checkpoint.base.head : checkpoint.id,
        files,
        dependency: (path) => (changed.has(path) ? undefined : base.get(path)),
      }
    );
  };
  const before = await open('before');
  const after = await open('after');
  const rules = repositoryRules(shared.get(RULES_PATH) ?? null);
  const rows = changes.map(({ path }) => ({
    path,
    ...classify(analyzer, before, after, path),
  }));
  const binding = {
    classifier: 1 as const,
    analyzer: analyzer.version,
    policyVersion,
  };
  for (const row of rows) {
    if (row.classification === 'unavailable') return { ...binding, ...row };
  }
  for (const model of [before, after]) {
    const coverage = model.coverage();
    if (
      coverage.unanalyzed.length > 0 ||
      coverage.excluded.length > 0 ||
      [...model.structure.files.values()].some((file) =>
        file.imports.some((i) => !i.external && i.resolved === null)
      ) ||
      coverage.ambiguities > 0 ||
      coverage.unresolved > 0 ||
      coverage.ambiguousLocators.length > 0 ||
      coverage.unverified > 0
    )
      return {
        ...binding,
        path: null,
        classification: 'uncertain',
        reason: 'resolution',
      };
  }
  // Keep the strongest reason, including a removal or either half of a move.
  // A marker in the submitted text is never a trusted generated-file rule.
  let strongest: ReviewFinding & { path: string | null } = {
    classification: 'formatting',
    path: changes[0].path,
  };
  for (const { path, classification } of rows) {
    if (classification === 'logical') {
      if (reaches(rule.paths, [], path))
        return { ...binding, path, classification, reason: 'sensitive_path' };
      // An assignment outside a declaration can change its value without
      // changing the declaration's signature. Protect the file on both sides.
      if (
        [before, after].some(
          (model) =>
            model.structure.files
              .get(path)
              ?.declarations.some(({ locator }) =>
                rule.symbols.includes(locator.name)
              ) === true
        )
      )
        return { ...binding, path, classification, reason: 'sensitive_symbol' };
      if (
        !rules.generated(path) ||
        !before.files.has(path) ||
        !after.files.has(path)
      )
        strongest = { path, classification, reason: 'ordinary' };
      else if (strongest.classification !== 'logical')
        strongest = { path, classification: 'generated' };
    } else if (
      classification === 'comment-only' &&
      strongest.classification === 'formatting'
    ) {
      strongest = { path, classification };
    }
  }
  return { ...binding, ...strongest };
}

// Compare identities even when a delete and a fresh declaration leave the
// bytes unchanged. Only a surviving id can establish a rename or move.
function* symbols(
  before: SemanticModel,
  after: SemanticModel,
  modified: Set<string>,
  touched: Set<string>
): Generator<SymbolChange> {
  const ids = new Set([
    ...before.identity.symbols.keys(),
    ...after.identity.symbols.keys(),
  ]);
  for (const id of ids) {
    const a = before.identity.symbols.get(id);
    const b = after.identity.symbols.get(id);
    const from = a?.locators ?? [];
    const to = b?.locators ?? [];
    let change: SymbolChange['change'];
    if (a?.unverified === true || b?.unverified === true) {
      if (
        a?.unverified === true &&
        b?.unverified === true &&
        ![...from, ...to].some((l) => touched.has(l.path))
      )
        continue;
      change = 'unverified';
    } else if (a === undefined) change = 'added';
    else if (b === undefined) change = 'removed';
    else if (
      from.length === 1 &&
      to.length === 1 &&
      from[0].name !== to[0].name
    )
      change = 'renamed';
    else if (
      from.length === 1 &&
      to.length === 1 &&
      from[0].path !== to[0].path
    )
      change = 'moved';
    else if (
      JSON.stringify(from) !== JSON.stringify(to) ||
      to.some((l) => modified.has(locatorKey(l)))
    )
      change = 'modified';
    else continue;
    yield { kind: 'symbol', id, change, before: from, after: to };
  }
}

// Translate only spans in the identical prefix or suffix. Inside the edit
// keep both sides visible, even when the totals per target happen to match.
function unchangedSpan(a: Uint8Array | null, b: Uint8Array | null) {
  if (a === null || b === null) return () => null;
  let prefix = 0;
  let left = a.length;
  let right = b.length;
  while (prefix < left && prefix < right && a[prefix] === b[prefix]) prefix++;
  while (left > prefix && right > prefix && a[left - 1] === b[right - 1]) {
    left--;
    right--;
  }
  const shift = right - left;
  return ({ start, end }: Span) => {
    if (end <= prefix) return { start, end, boundary: end === prefix };
    if (start >= left)
      return {
        start: start + shift,
        end: end + shift,
        boundary: start === left,
      };
    return null;
  };
}

// A re-export can retarget an unchanged caller between two untouched functions.
// Compare the resolved target at each site, including its calling symbol.
function* sites(
  model: SemanticModel,
  other: SemanticModel,
  side: 'before' | 'after',
  changed: Set<string>
): Generator<SemanticDiffRow> {
  for (const [path, file] of model.structure.files) {
    if (file.references.length === 0 && file.calls.length === 0) continue;
    const peer = other.structure.files.get(path);
    const position =
      peer === undefined || file.contentId === peer.contentId
        ? ({ start, end }: Span) => ({ start, end, boundary: false })
        : unchangedSpan(model.source(path), other.source(path));
    function* affected<T extends Span>(
      sites: readonly T[],
      peers: readonly T[],
      edge: (site: T, graph: SemanticModel) => [string | null, string | null]
    ) {
      const keys = new Set(
        peers.map((s) => {
          const [target, source] = edge(s, other);
          return `${s.start}/${s.end}/${target}/${source}`;
        })
      );
      for (const site of sites) {
        const [target, source] = edge(site, model);
        if (target === null) continue;
        const at = position(site);
        let evidence: SiteEvidence;
        if (changed.has(target)) evidence = 'changed-symbol';
        else if (at === null) evidence = 'edited-range';
        else if (keys.has(`${at.start}/${at.end}/${target}/${source}`))
          continue;
        // An insertion can extend the identifier at either edge of a hunk.
        else evidence = at.boundary ? 'edited-range' : 'changed-edge';
        const { start, end, line } = site;
        yield {
          source,
          span: { target, side, path, start, end, line, evidence },
        };
      }
    }
    for (const { span } of affected(
      file.references,
      peer?.references ?? [],
      (r, g) => [g.idOf(r.symbol), r.via]
    ))
      yield { kind: 'reference', ...span };
    for (const { source, span } of affected(
      file.calls,
      peer?.calls ?? [],
      (c, g) => [g.idOf(c.to), c.from === null ? null : g.idOf(c.from)]
    ))
      yield { kind: 'call', caller: source, ...span };
  }
}

export function comparison(
  changes: readonly PathChange[],
  before: SemanticModel | null,
  after: SemanticModel | null,
  analyzer: Analyzer | null,
  coverage: readonly (QueryCoverage | null)[],
  intent: readonly Intent[],
  analyzerChanged: boolean
): Pick<SemanticDiff, 'analysis'> & { rows: Iterable<SemanticDiffRow> } {
  const modified = new Set<string>();
  const files = changes.map((change) => ({
    ...change,
    kind: 'file' as const,
    patch: null,
    ...classify(analyzer, before, after, change.path, modified),
  }));
  const missing =
    coverage.some(
      (c) =>
        c === null || c.unanalyzed > 0 || c.excluded > 0 || c.unverified > 0
    ) || files.some((f) => f.classification === 'unavailable');
  const uncertain =
    coverage.some(
      (c) =>
        c !== null &&
        (c.ambiguousLocators > 0 ||
          c.ambiguities > 0 ||
          c.unresolved > 0 ||
          c.unsupported > 0)
    ) ||
    files.some((f) => f.classification !== 'logical') ||
    analyzerChanged;
  function* rows(): Generator<SemanticDiffRow> {
    yield* files;
    yield* intent;
    if (before === null || after === null) return;
    const changed = new Set<string>();
    const touched = new Set(files.map((f) => f.path));
    for (const row of symbols(before, after, modified, touched)) {
      changed.add(row.id);
      yield row;
    }
    yield* sites(before, after, 'before', changed);
    yield* sites(after, before, 'after', changed);
  }
  return {
    analysis: missing ? 'unavailable' : uncertain ? 'heuristic' : 'verified',
    rows: rows(),
  };
}
