import {
  type AnalysisWork,
  type Analyzer,
  type AnalyzerVersion,
  byLocator,
  type Declaration,
  type Diagnostic,
  formatLocator,
  type Locator,
  locatorKey,
  type Reference,
  repositoryRules,
  type RepositoryRules,
  RULES_PATH,
  type SourceInput,
  type Structure,
  type UnanalyzedReason,
} from './analysis';
import {
  type DeclaredChange,
  EMPTY_IDENTITY,
  type IdentityChange,
  type IdentityMap,
  type IdentityPosition,
  nextIdentity,
  type SymbolShape,
} from './identity';

// The semantic model of one workspace: its files, the structure an analyzer
// found in them and the identity map, all at one position in the
// workspace's journal. `open` builds it for the base; `apply` moves it one
// journal entry forward. It holds nothing that cannot be rebuilt from the
// base and the journal, so a restarted service that replays the same
// entries computes the same ids.

/** How much a model reads. A workspace over a bound is refused, not cut short. */
export interface ModelLimits {
  // Supported files in the workspace.
  readonly files: number;
  // Bytes of all supported files together.
  readonly bytes: number;
  // Bytes of one file; a larger file is unanalyzed, reason `too-large`.
  readonly fileBytes: number;
}

export const DEFAULT_LIMITS: ModelLimits = {
  files: 20_000,
  bytes: 256 * 1024 * 1024,
  fileBytes: 2 * 1024 * 1024,
};

/** Thrown when a workspace holds more than a model's limits allow. */
export class ModelLimitError extends Error {
  readonly limit: keyof ModelLimits;
  readonly value: number;

  constructor(limit: keyof ModelLimits, value: number, max: number) {
    super(
      limit === 'files'
        ? `the workspace holds ${value} supported files, over the analyzer's bound of ${max}`
        : `the workspace's supported files hold ${value} bytes, over the analyzer's bound of ${max}`
    );
    this.name = 'ModelLimitError';
    this.limit = limit;
    this.value = value;
  }
}

/**
 * Reads one file. Null when it holds more than `maxBytes`, which the model
 * then reports as too large without reading it. A host passes the loader of
 * the caller it reads for, so every read is that caller's.
 */
export type Loader = (
  path: string,
  contentId: string,
  maxBytes: number
) => Promise<Uint8Array | null>;

export interface ModelOptions {
  readonly analyzer: Analyzer;
  // Whose data this is: parsed files are only shared within one partition.
  readonly partition: string;
  // Reads the base's files for `open`, and an entry's for an `apply` that
  // is given no loader of its own.
  readonly load: Loader;
  readonly limits?: Partial<ModelLimits>;
  // How many entries' identity changes `history` keeps.
  readonly history?: number;
}

/** One journal entry as the model takes it. */
export interface ModelEntry {
  readonly seq: number;
  readonly id: string;
  // The paths the entry changed and what they hold after it, null for none.
  readonly changes: readonly {
    readonly path: string;
    readonly after: string | null;
  }[];
  // Identity changes the entry's structured steps and moves declare.
  readonly declared?: readonly DeclaredChange[];
}

/** What applying one entry did. */
export interface EntryUpdate {
  readonly change: IdentityChange;
  readonly work: AnalysisWork;
}

/** One symbol declared in a file, with its identity. */
export interface SymbolView {
  // Null for a locator two declarations claim, which has no identity.
  readonly id: string | null;
  readonly locator: Locator;
  readonly display: string;
  readonly line: number;
  readonly exported: boolean;
  readonly generated: boolean;
  // Carried from the file's last analyzed state while it does not analyze.
  readonly unverified: boolean;
  readonly ambiguous: boolean;
  // References and distinct calling symbols across the workspace.
  readonly references: number;
  readonly callers: number;
  // Places that may refer to it but cannot be resolved statically.
  readonly ambiguities: number;
}

/** How complete the model's view of the workspace is. */
export interface Coverage {
  readonly supported: number;
  readonly analyzed: number;
  // Files outside the language family: their paths stay out of answers.
  readonly unsupported: number;
  readonly unanalyzed: readonly {
    readonly path: string;
    readonly reason: UnanalyzedReason;
    readonly diagnostics: readonly Diagnostic[];
  }[];
  readonly excluded: readonly string[];
  readonly generated: readonly string[];
  // Sites that may refer to declared symbols but do not resolve statically.
  readonly ambiguities: number;
  // Locators two declarations claim without merging; they have no id.
  readonly ambiguousLocators: readonly string[];
  // Symbols held from a file's last analyzed state.
  readonly unverified: number;
}

const strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const LOAD_POOL = 8;

// Runs `work` over `items`, a few at a time, keeping their order.
async function pooled<T, R>(
  items: readonly T[],
  work: (item: T) => Promise<R>
): Promise<R[]> {
  const out: R[] = [];
  let next = 0;
  const run = async (): Promise<void> => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      out[index] = await work(items[index]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(LOAD_POOL, items.length) }, () => run())
  );
  return out;
}

// Per-symbol counts over one structure, built when first asked.
interface Usage {
  readonly references: Map<string, number>;
  readonly callers: Map<string, Set<string | null>>;
  readonly ambiguities: Map<string, number>;
}

/** The semantic model of one workspace at one journal position. */
export class SemanticModel {
  readonly #options: ModelOptions;
  readonly #limits: ModelLimits;
  #files: Map<string, string>;
  #sources: Map<string, SourceInput>;
  #rules: RepositoryRules;
  #structure: Structure;
  // Each path's declarations as it last analyzed, for rule 7.
  #frozen: Map<string, readonly Declaration[]>;
  #identity: IdentityMap;
  #history: IdentityChange[];
  #work: AnalysisWork;
  #usage: Usage | null = null;

  private constructor(
    options: ModelOptions,
    state: {
      files: Map<string, string>;
      sources: Map<string, SourceInput>;
      rules: RepositoryRules;
      structure: Structure;
      frozen: Map<string, readonly Declaration[]>;
      identity: IdentityMap;
      change: IdentityChange;
    }
  ) {
    this.#options = options;
    this.#limits = { ...DEFAULT_LIMITS, ...options.limits };
    this.#files = state.files;
    this.#sources = state.sources;
    this.#rules = state.rules;
    this.#structure = state.structure;
    this.#frozen = state.frozen;
    this.#identity = state.identity;
    this.#history = [state.change];
    this.#work = state.structure.work;
  }

  /**
   * The model of a workspace's base: every file it holds, by content id.
   * Symbols already there are born at `head`, the record that names the
   * base version, so every workspace on that base gives them the same ids.
   */
  static async open(
    options: ModelOptions,
    base: {
      readonly head: string;
      readonly files: Iterable<readonly [string, string]>;
    }
  ): Promise<SemanticModel> {
    const limits = { ...DEFAULT_LIMITS, ...options.limits };
    const files = new Map(base.files);
    const wanted = [...files].filter(
      ([path]) => options.analyzer.supports(path) || path === RULES_PATH
    );
    checkCount(wanted.length, limits);
    const loaded = await pooled(wanted, ([path, contentId]) =>
      loadSource(options.load, limits, path, contentId)
    );
    const sources = new Map<string, SourceInput>();
    let rules = repositoryRules(null);
    for (const input of loaded) {
      if (input.path === RULES_PATH) {
        rules = repositoryRules(input.text);
        if (!options.analyzer.supports(input.path)) continue;
      }
      sources.set(input.path, input);
    }
    checkBytes(sources, limits);
    const structure = options.analyzer.analyze({
      partition: options.partition,
      files: sources,
      rules,
      previous: null,
      changed: new Set(sources.keys()),
    });
    const frozen = freeze(new Map(), structure);
    const { map, change } = nextIdentity(
      EMPTY_IDENTITY,
      shapesOf(structure, frozen),
      [],
      { seq: 0, entry: base.head }
    );
    return new SemanticModel(options, {
      files,
      sources,
      rules,
      structure,
      frozen,
      identity: map,
      change,
    });
  }

  /** The journal position the model describes. */
  get at(): IdentityPosition {
    return this.#identity.at;
  }

  get analyzer(): AnalyzerVersion {
    return this.#structure.analyzer;
  }

  /** Every path the workspace holds at this position, with its content id. */
  get files(): ReadonlyMap<string, string> {
    return this.#files;
  }

  get structure(): Structure {
    return this.#structure;
  }

  get identity(): IdentityMap {
    return this.#identity;
  }

  /** The identity changes of the latest entries, oldest first. */
  get history(): readonly IdentityChange[] {
    return this.#history;
  }

  /** What the last analyzer run did. */
  get work(): AnalysisWork {
    return this.#work;
  }

  /**
   * Moves the model forward by one journal entry. Only supported files the
   * entry changed are read, through `load`, the options' loader when left
   * out. Nothing changes when this throws, so the same entry can be applied
   * again.
   */
  async apply(
    entry: ModelEntry,
    load: Loader = this.#options.load
  ): Promise<EntryUpdate> {
    if (entry.seq !== this.at.seq + 1) {
      throw new RangeError(
        `entry ${entry.seq} does not follow position ${this.at.seq}`
      );
    }
    const { analyzer } = this.#options;
    const files = new Map(this.#files);
    const sources = new Map(this.#sources);
    let rules = this.#rules;
    const changed = new Set<string>();
    const reads: { path: string; contentId: string }[] = [];
    for (const { path, after } of entry.changes) {
      if (after === null) files.delete(path);
      else files.set(path, after);
      const rulesFile = path === RULES_PATH;
      if (!analyzer.supports(path) && !rulesFile) continue;
      if (after === null) {
        sources.delete(path);
        if (rulesFile) rules = repositoryRules(null);
        changed.add(path);
      } else {
        reads.push({ path, contentId: after });
      }
    }
    checkCount(
      [...files.keys()].filter((p) => analyzer.supports(p)).length,
      this.#limits
    );
    const loaded = await pooled(reads, ({ path, contentId }) =>
      loadSource(load, this.#limits, path, contentId)
    );
    for (const input of loaded) {
      if (input.path === RULES_PATH) {
        rules = repositoryRules(input.text);
        if (!analyzer.supports(input.path)) continue;
      }
      sources.set(input.path, input);
      changed.add(input.path);
    }
    checkBytes(sources, this.#limits);
    if (rules !== this.#rules) {
      // Which files are generated or excluded may have changed anywhere.
      for (const path of sources.keys()) changed.add(path);
    }
    // A declared file move carries the symbols of a file that does not
    // analyze, too.
    const frozenBefore = new Map(this.#frozen);
    for (const change of entry.declared ?? []) {
      if (change.kind !== 'move') continue;
      const held = frozenBefore.get(change.from);
      if (held === undefined) continue;
      frozenBefore.delete(change.from);
      frozenBefore.set(
        change.to,
        held.map((d) => ({ ...d, locator: { ...d.locator, path: change.to } }))
      );
    }
    const structure = analyzer.analyze({
      partition: this.#options.partition,
      files: sources,
      rules,
      previous: this.#structure,
      changed,
    });
    const frozen = freeze(frozenBefore, structure);
    const { map, change } = nextIdentity(
      this.#identity,
      shapesOf(structure, frozen),
      entry.declared ?? [],
      { seq: entry.seq, entry: entry.id }
    );
    this.#files = files;
    this.#sources = sources;
    this.#rules = rules;
    this.#structure = structure;
    this.#frozen = frozen;
    this.#identity = map;
    this.#work = structure.work;
    this.#usage = null;
    this.#history.push(change);
    const keep = Math.max(1, this.#options.history ?? 32);
    if (this.#history.length > keep) {
      this.#history.splice(0, this.#history.length - keep);
    }
    return { change, work: structure.work };
  }

  /** The id a structure's group key carries now, null when none does. */
  idOf(group: string): string | null {
    return this.#identity.byLocator.get(group) ?? null;
  }

  /** The symbols declared in one file, in source order. */
  symbolsIn(path: string): readonly SymbolView[] {
    const file = this.#structure.files.get(path);
    if (file === undefined) return [];
    const unverified = file.status !== 'analyzed';
    const declarations =
      file.status === 'analyzed'
        ? file.declarations
        : file.status === 'unanalyzed'
          ? (this.#frozen.get(path) ?? [])
          : [];
    const usage = this.#usageIndex();
    return declarations.map((d) => ({
      id: d.ambiguous ? null : this.idOf(d.symbol),
      locator: d.locator,
      display: formatLocator(d.locator),
      line: d.name.line,
      exported: d.exported,
      generated: file.generated,
      unverified,
      ambiguous: d.ambiguous,
      references: usage.references.get(d.symbol) ?? 0,
      callers: usage.callers.get(d.symbol)?.size ?? 0,
      ambiguities: usage.ambiguities.get(d.symbol) ?? 0,
    }));
  }

  /** Every reference to a symbol id, with the file it is in. */
  references(id: string): readonly (Reference & { readonly path: string })[] {
    const symbol = this.#identity.symbols.get(id);
    if (symbol === undefined) return [];
    const groups = new Set(symbol.locators.map(locatorKey));
    const out: (Reference & { path: string })[] = [];
    for (const file of this.#structure.files.values()) {
      for (const reference of file.references) {
        if (groups.has(reference.symbol))
          out.push({ ...reference, path: file.path });
      }
    }
    return out;
  }

  /** How complete this view of the workspace is. */
  coverage(): Coverage {
    const unanalyzed: Coverage['unanalyzed'][number][] = [];
    const excluded: string[] = [];
    const generated: string[] = [];
    const ambiguousLocators = new Set<string>();
    let analyzed = 0;
    let ambiguities = 0;
    for (const file of this.#structure.files.values()) {
      if (file.generated) generated.push(file.path);
      if (file.status === 'analyzed') {
        analyzed += 1;
        ambiguities += file.ambiguities.length;
        for (const d of file.declarations) {
          if (d.ambiguous) ambiguousLocators.add(formatLocator(d.locator));
        }
      } else if (file.status === 'excluded') {
        excluded.push(file.path);
      } else {
        unanalyzed.push({
          path: file.path,
          reason: file.reason ?? 'syntax',
          diagnostics: file.diagnostics,
        });
      }
    }
    let unverified = 0;
    for (const symbol of this.#identity.symbols.values()) {
      if (symbol.unverified) unverified += 1;
    }
    return {
      supported: this.#structure.files.size,
      analyzed,
      unsupported: this.#files.size - this.#structure.files.size,
      unanalyzed,
      excluded,
      generated,
      ambiguities,
      ambiguousLocators: [...ambiguousLocators].sort(),
      unverified,
    };
  }

  #usageIndex(): Usage {
    if (this.#usage !== null) return this.#usage;
    const usage: Usage = {
      references: new Map(),
      callers: new Map(),
      ambiguities: new Map(),
    };
    for (const file of this.#structure.files.values()) {
      for (const r of file.references) {
        usage.references.set(
          r.symbol,
          (usage.references.get(r.symbol) ?? 0) + 1
        );
      }
      for (const c of file.calls) {
        const set = usage.callers.get(c.to) ?? new Set();
        set.add(c.from);
        usage.callers.set(c.to, set);
      }
      for (const a of file.ambiguities) {
        for (const group of a.candidates) {
          usage.ambiguities.set(group, (usage.ambiguities.get(group) ?? 0) + 1);
        }
      }
    }
    this.#usage = usage;
    return usage;
  }
}

function checkCount(count: number, limits: ModelLimits): void {
  if (count > limits.files) {
    throw new ModelLimitError('files', count, limits.files);
  }
}

function checkBytes(
  sources: ReadonlyMap<string, SourceInput>,
  limits: ModelLimits
): void {
  let total = 0;
  for (const input of sources.values()) total += input.bytes;
  if (total > limits.bytes) {
    throw new ModelLimitError('bytes', total, limits.bytes);
  }
}

async function loadSource(
  load: Loader,
  limits: ModelLimits,
  path: string,
  contentId: string
): Promise<SourceInput> {
  const bytes = await load(path, contentId, limits.fileBytes);
  if (bytes === null) {
    return { path, contentId, text: null, unreadable: 'too-large', bytes: 0 };
  }
  try {
    return {
      path,
      contentId,
      text: strict.decode(bytes),
      unreadable: null,
      bytes: bytes.length,
    };
  } catch {
    return {
      path,
      contentId,
      text: null,
      unreadable: 'encoding',
      bytes: bytes.length,
    };
  }
}

// Each path's last analyzed declarations: analyzed files replace theirs,
// unanalyzed ones keep what they had, and paths gone or excluded drop out.
function freeze(
  before: ReadonlyMap<string, readonly Declaration[]>,
  structure: Structure
): Map<string, readonly Declaration[]> {
  const out = new Map<string, readonly Declaration[]>();
  for (const file of structure.files.values()) {
    if (file.status === 'analyzed') out.set(file.path, file.declarations);
    else if (file.status === 'unanalyzed') {
      const held = before.get(file.path);
      if (held !== undefined) out.set(file.path, held);
    }
  }
  return out;
}

// The merged symbols identity works on: analyzed files' declarations, and
// the held declarations of files that do not analyze, marked unverified.
function shapesOf(
  structure: Structure,
  frozen: ReadonlyMap<string, readonly Declaration[]>
): SymbolShape[] {
  const groups = new Map<
    string,
    { locators: Map<string, Locator>; ambiguous: boolean; unverified: boolean }
  >();
  const add = (declarations: readonly Declaration[], unverified: boolean) => {
    for (const d of declarations) {
      const group = groups.get(d.symbol) ?? {
        locators: new Map<string, Locator>(),
        ambiguous: false,
        unverified: false,
      };
      group.locators.set(locatorKey(d.locator), d.locator);
      group.ambiguous ||= d.ambiguous;
      group.unverified ||= unverified;
      groups.set(d.symbol, group);
    }
  };
  for (const file of structure.files.values()) {
    if (file.status === 'analyzed') add(file.declarations, false);
    else if (file.status === 'unanalyzed')
      add(frozen.get(file.path) ?? [], true);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, g]) => ({
      locators: [...g.locators.values()].sort(byLocator),
      ambiguous: g.ambiguous,
      unverified: g.unverified,
    }));
}
