import type { ServiceHeadRecord } from '@thaddeus.run/authority';
import {
  type AnalyzerVersion,
  type Call,
  type Declaration,
  type Locator,
  locatorKey,
  type SemanticModel,
  type SemanticReference,
  type Span,
} from '@thaddeus.run/graph';
import type { FilePatch } from '@thaddeus.run/migrate';

import { WorkspaceError } from './errors';
import type { GraphPosition } from './graph';
import { CALL_BYTES, QUERY_MATCHES } from './limits';
import type { FileEntry } from './protocol';
import {
  byCodeUnit,
  digest,
  type JournalEntry,
  type PathChange,
} from './records';
import type { SemanticDiff, SemanticDiffQuery } from './semantic-diff';
import { denied, resolvedSymbols, type SymbolAccess } from './symbol-access';

export type HistoryQuery =
  | {
      readonly kind: 'history';
      readonly path?: string;
      readonly author?: string;
      /** Inclusive service timestamps in milliseconds. */
      readonly from?: number;
      readonly to?: number;
    }
  | {
      readonly kind: 'ancestor';
      readonly ancestor: string;
      readonly descendant?: string;
    };

export type SymbolQuery =
  | { readonly kind: 'symbols'; readonly name?: string; readonly path?: string }
  | { readonly kind: 'references' | 'callers'; readonly symbol: string };

export type RepositoryQuery =
  | SemanticDiffQuery
  | HistoryQuery
  | SymbolQuery
  | { readonly kind: 'changed-paths'; readonly fromHead?: string }
  | {
      readonly kind: 'diff';
      readonly path: string;
      readonly fromHead?: string;
    };

export type IndexedQuery =
  | { readonly kind: 'files'; readonly prefix?: string }
  | HistoryQuery
  | SymbolQuery;

export interface QueryOptions {
  readonly limit?: number;
  readonly version?: string;
  readonly after?: { readonly offset: number; readonly binding: string };
  readonly signal?: AbortSignal;
}

export interface QueryWindow {
  readonly limit: number;
  readonly offset: number;
  readonly signal?: AbortSignal;
}

// Stop between storage reads. An interrupted read leaves no acknowledged cursor.
export function checkCancelled(signal?: AbortSignal): void {
  if (signal?.aborted === true)
    throw new WorkspaceError('cancelled', 'query cancelled');
}

/** A path the service recorded a key changing or advancing, never a signature. */
export interface HistoryRow {
  readonly id: string;
  readonly kind: 'head' | JournalEntry['kind'];
  readonly author: string;
  readonly at: number;
  readonly path: string;
}

export interface SymbolRow extends Span {
  readonly id: string | null;
  readonly path: string;
  readonly locator: Locator;
  readonly exported: boolean;
  readonly ambiguous: boolean;
}

interface Page<T> {
  readonly rows: readonly T[];
  readonly truncated: boolean;
}

export type IndexedAnswer =
  | SemanticDiff
  | ({ readonly kind: 'files' } & Page<FileEntry>)
  | ({ readonly kind: 'history' } & Page<HistoryRow>)
  | ({ readonly kind: 'changed-paths' } & Page<PathChange>)
  | ({ readonly kind: 'diff' } & Page<FilePatch>)
  | ({ readonly kind: 'ancestor' } & Page<boolean>)
  | ({ readonly kind: 'symbols' } & Page<SymbolRow>)
  | ({ readonly kind: 'callers' } & Page<
      Span & { readonly path: string; readonly caller: string | null }
    >)
  | ({ readonly kind: 'references' } & Page<
      Omit<SemanticReference, 'symbol'> & { readonly path: string }
    >);

/** Counts for the readable projection, without copying every diagnostic into every answer. */
export interface QueryCoverage {
  readonly supported: number;
  readonly analyzed: number;
  readonly unsupported: number;
  readonly unanalyzed: number;
  readonly excluded: number;
  readonly generated: number;
  readonly ambiguities: number;
  readonly unresolved: number;
  readonly ambiguousLocators: number;
  readonly unverified: number;
}

export function coverageOf(model: SemanticModel): QueryCoverage {
  const c = model.coverage();
  return {
    ...c,
    unanalyzed: c.unanalyzed.length,
    excluded: c.excluded.length,
    generated: c.generated.length,
    ambiguousLocators: c.ambiguousLocators.length,
  };
}

export interface QueryVersion extends GraphPosition {
  readonly id: string;
  readonly workspace: string;
  readonly base: string;
  readonly revision: string;
  readonly access: string;
  readonly analyzer: AnalyzerVersion | null;
}

export interface IndexedResult {
  readonly version: QueryVersion;
  readonly coverage: QueryCoverage | null;
  readonly answer: IndexedAnswer;
  /** Work this call performed, including catch-up since the previous read. */
  readonly work: {
    readonly records: number;
    readonly indexedFiles: number;
    readonly parsed: number;
    readonly resolved: number;
  };
}

/** Only the full-read semantic diff exposes checkpoint positions and revisions. */
export interface QueryPage {
  readonly version: string;
  readonly analyzer: AnalyzerVersion | null;
  readonly coverage: QueryCoverage | null;
  readonly completeness: 'unproven';
  readonly answer:
    | Exclude<IndexedAnswer, { kind: 'files' | 'history' }>
    | ({ readonly kind: 'history' } & Page<
        HistoryRow & {
          readonly verification: 'service-signature' | 'journal-hash';
        }
      >);
  readonly next: NonNullable<QueryOptions['after']> | null;
}

export interface QuerySubscription {
  /** The latest snapshot, with a null answer if the visible result is unchanged. */
  poll(): Promise<
    Omit<IndexedResult, 'answer'> & { readonly answer: IndexedAnswer | null }
  >;
}

// Keep one digest per subscriber. A failed poll never acknowledges a change.
export function subscription(
  read: () => Promise<IndexedResult>
): QuerySubscription {
  let last: string | undefined;
  let ready = Promise.resolve();
  async function poll() {
    const current = await read();
    const { version, answer } = current;
    const next = digest(
      'thaddeus.subscription.v1',
      JSON.stringify([version.access, version.analyzer, answer])
    );
    if (next === last) return { ...current, answer: null };
    last = next;
    return current;
  }
  // Serialize reads before they take the replay cursor, including retries
  // after a failed poll. Keep only the completion signal between calls.
  return {
    poll() {
      const result = ready.then(poll);
      ready = result.then(
        () => undefined,
        () => undefined
      );
      return result;
    },
  };
}

const encoder = new TextEncoder();

// A result is bounded even when a single symbol has thousands of calls.
export function page<T>(items: Iterable<T>, window?: QueryWindow): Page<T> {
  const rows: T[] = [];
  let skip = window?.offset ?? 0;
  let bytes = 0;
  for (const item of items) {
    if (skip > 0) {
      skip--;
      continue;
    }
    if (rows.length === (window?.limit ?? QUERY_MATCHES))
      return { rows, truncated: true };
    if (window !== undefined) {
      bytes += encoder.encode(JSON.stringify(item)).length;
      if (bytes > CALL_BYTES) {
        if (rows.length === 0)
          throw new WorkspaceError(
            'too_large',
            'one query row exceeds the byte limit'
          );
        return { rows, truncated: true };
      }
    }
    rows.push(item);
  }
  return { rows, truncated: false };
}

function bucket<K, T>(map: Map<K, T[]>, key: K): T[] {
  let items = map.get(key);
  if (items === undefined) {
    items = [];
    map.set(key, items);
  }
  return items;
}

// Service clocks may go backwards. Keep equal times in chain order.
function lowerBound(rows: readonly HistoryRow[], time: number): number {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (rows[mid].at < time) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function insert(rows: HistoryRow[], row: HistoryRow): void {
  if (rows.length === 0 || rows[rows.length - 1].at <= row.at) rows.push(row);
  else rows.splice(lowerBound(rows, row.at + 1), 0, row);
}

/** A journal entry inherits its pinned shared history. A shared head never inherits private edits. */
export class HistoryIndex {
  readonly #times: HistoryRow[] = [];
  readonly #paths = new Map<string, HistoryRow[]>();
  readonly #authors = new Map<string, HistoryRow[]>();
  readonly #positions = new Map<string, { version: number; seq: number }>();
  readonly #revisions = new Map<string, string>();
  heads = 0;
  head: string | null = null;
  seq = 0;
  entry: string | null = null;

  append(
    record: ServiceHeadRecord | JournalEntry,
    allows: (path: string) => boolean,
    includePathless: boolean
  ): void {
    const { id, at } = record;
    const shared = 'requestedBy' in record;
    const author = shared ? record.requestedBy.subject : record.actor.subject;
    const kind = shared ? 'head' : record.kind;
    const paths = shared
      ? record.paths
      : record.baseUpdate?.state === 'advanced' &&
          record.integration !== undefined
        ? record.integration.files.map((f) => f.path)
        : record.changes.map((c) => c.path);
    let visible = includePathless && paths.length === 0;
    for (const path of paths) {
      if (!allows(path)) continue;
      visible = true;
      const row = { id, at, author, kind, path } satisfies HistoryRow;
      insert(this.#times, row);
      insert(bucket(this.#authors, author), row);
      insert(bucket(this.#paths, path), row);
    }
    if (visible)
      this.#positions.set(
        id,
        shared
          ? { version: record.version, seq: 0 }
          : { version: this.heads - 1, seq: record.seq }
      );
    if (shared) {
      if (visible) this.#revisions.set(id, record.revision);
      this.heads++;
      this.head = id;
    } else {
      this.seq = record.seq;
      this.entry = id;
    }
  }

  // Only a visible signed head on this chain can be a comparison base.
  revision(head: string): string {
    const revision = this.#revisions.get(head);
    if (revision === undefined)
      throw new WorkspaceError('unknown_base', 'no such visible head');
    return revision;
  }

  answer(query: HistoryQuery, window?: QueryWindow): IndexedAnswer {
    if (query.kind === 'ancestor') {
      const from = this.#positions.get(query.ancestor);
      const to =
        query.descendant === undefined
          ? { version: this.heads - 1, seq: this.seq }
          : this.#positions.get(query.descendant);
      return {
        kind: query.kind,
        rows: [
          from !== undefined &&
            to !== undefined &&
            from.version <= to.version &&
            from.seq <= to.seq,
        ],
        truncated: false,
      };
    }
    const { path, author, from, to } = query;
    if (
      (from !== undefined && !Number.isSafeInteger(from)) ||
      (to !== undefined && !Number.isSafeInteger(to)) ||
      (from !== undefined && to !== undefined && from > to)
    ) {
      throw new WorkspaceError(
        'malformed',
        'expected an inclusive time window in milliseconds'
      );
    }
    const rows =
      path !== undefined
        ? this.#paths.get(path)
        : author !== undefined
          ? this.#authors.get(author)
          : this.#times;
    function* matches() {
      if (rows === undefined) return;
      for (
        let i = from === undefined ? 0 : lowerBound(rows, from);
        i < rows.length;
        i++
      ) {
        const row = rows[i];
        if (to !== undefined && row.at > to) return;
        if (author === undefined || row.author === author) yield row;
      }
    }
    return { kind: query.kind, ...page(matches(), window) };
  }
}

// Each file owns its postings. Dropping it removes just its own references,
// including those to declarations in files that did not change.
class Postings<T> {
  readonly #keys = new Map<string, Map<string, T[]>>();
  readonly #files = new Map<string, Set<string>>();

  add(path: string, key: string, value: T): void {
    let keys = this.#files.get(path);
    if (keys === undefined) {
      keys = new Set();
      this.#files.set(path, keys);
    }
    keys.add(key);
    let paths = this.#keys.get(key);
    if (paths === undefined) {
      paths = new Map();
      this.#keys.set(key, paths);
    }
    bucket(paths, path).push(value);
  }

  remove(path: string): void {
    for (const key of this.#files.get(path) ?? []) {
      const paths = this.#keys.get(key);
      paths?.delete(path);
      if (paths?.size === 0) this.#keys.delete(key);
    }
    this.#files.delete(path);
  }

  *get(keys: readonly string[]): Generator<[string, T]> {
    for (const key of keys) {
      const paths = this.#keys.get(key);
      if (paths === undefined) continue;
      for (const path of [...paths.keys()].sort(byCodeUnit)) {
        for (const item of paths.get(path) ?? []) yield [path, item];
      }
    }
  }
}

/** Reverse indexes over analyzer group keys. Join to the current identity only at read time. */
export class SymbolIndex {
  readonly #names = new Postings<Declaration>();
  readonly #references = new Postings<SemanticReference>();
  readonly #calls = new Postings<Call>();
  #dirty: Set<string> | null = null;
  #coverage?: QueryCoverage;

  invalidate(paths: readonly string[], resolved: readonly string[]): void {
    this.#coverage = undefined;
    if (this.#dirty === null) return;
    for (const path of paths) this.#dirty.add(path);
    for (const path of resolved) this.#dirty.add(path);
  }

  refresh(model: SemanticModel): number {
    const dirty = this.#dirty ?? new Set(model.structure.files.keys());
    for (const path of dirty) {
      this.#names.remove(path);
      this.#references.remove(path);
      this.#calls.remove(path);
      const file = model.structure.files.get(path);
      if (file === undefined) continue;
      for (const d of file.declarations)
        this.#names.add(path, d.locator.name, d);
      for (const ref of file.references)
        this.#references.add(path, ref.symbol, ref);
      for (const call of file.calls) this.#calls.add(path, call.to, call);
    }
    this.#dirty = new Set();
    return dirty.size;
  }

  coverage(model: SemanticModel): QueryCoverage {
    return (this.#coverage ??= coverageOf(model));
  }

  answer(
    model: SemanticModel,
    query: SymbolQuery,
    grant?: SymbolAccess,
    window?: QueryWindow
  ): IndexedAnswer {
    const access =
      grant === undefined ? undefined : resolvedSymbols(model, grant);
    if (access !== undefined) {
      if ('symbol' in query && !access.scope.ids.includes(query.symbol))
        denied();
    }
    if (query.kind === 'symbols') {
      return {
        kind: query.kind,
        ...page(this.#symbols(model, query, access), window),
      };
    }
    const keys =
      model.identity.symbols.get(query.symbol)?.locators.map(locatorKey) ?? [];
    if (query.kind === 'references') {
      return {
        kind: query.kind,
        ...page(
          this.#sites(
            this.#references.get(keys),
            (r) => ({
              via: r.via,
              named: r.named,
            }),
            access,
            query.symbol
          ),
          window
        ),
      };
    }
    return {
      kind: query.kind,
      ...page(
        this.#sites(
          this.#calls.get(keys),
          (c) => ({
            caller:
              c.from === null || access !== undefined
                ? null
                : model.idOf(c.from),
          }),
          access,
          query.symbol
        ),
        window
      ),
    };
  }

  *#sites<T extends Span, U>(
    sites: Iterable<[string, T]>,
    fields: (site: T) => U,
    access: SymbolAccess | undefined,
    symbol: string
  ) {
    for (const [path, site] of sites) {
      if (access !== undefined && !access.allows(path, symbol)) continue;
      const { line, start, end } = site;
      yield { path, line, start, end, ...fields(site) };
    }
  }

  *#symbols(
    model: SemanticModel,
    query: Extract<SymbolQuery, { kind: 'symbols' }>,
    access?: SymbolAccess
  ): Generator<SymbolRow> {
    const { name, path } = query;
    const row = (d: Declaration): SymbolRow => ({
      ...d.name,
      path: d.locator.path,
      locator: d.locator,
      id: d.ambiguous ? null : model.idOf(locatorKey(d.locator)),
      exported: d.exported,
      ambiguous: d.ambiguous,
    });
    const visible = (d: Declaration) => {
      if (access === undefined) return true;
      const id = model.idOf(locatorKey(d.locator));
      return !d.ambiguous && id !== null && access.allows(d.locator.path, id);
    };
    if (path === undefined && name !== undefined) {
      for (const [, d] of this.#names.get([name])) if (visible(d)) yield row(d);
      return;
    }
    for (const file of path === undefined
      ? model.structure.files.values()
      : [model.structure.files.get(path)]) {
      for (const d of file?.declarations ?? []) {
        if ((name === undefined || d.locator.name === name) && visible(d))
          yield row(d);
      }
    }
  }
}
