import {
  type AnalysisWork,
  type Analyzer,
  type AnalyzerVersion,
  byLocator,
  type Declaration,
  type Diagnostic,
  type FileAnalysis,
  formatLocator,
  hasGeneratedMarker,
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
  declaredLocators,
  EMPTY_IDENTITY,
  type IdentityChange,
  type IdentityMap,
  type IdentityPosition,
  nextIdentity,
  relocations,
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
  // Bytes of the supported files the model reads, together. A file over
  // `fileBytes` is not read and counts nothing.
  readonly bytes: number;
  // Bytes of one file; a larger file is unanalyzed, reason `too-large`, and
  // a larger `.gitattributes` puts the model over its bounds.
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

  // `atLeast`: reading stopped once the total passed the bound, so `value`
  // counts only the files read so far.
  constructor(
    limit: keyof ModelLimits,
    value: number,
    max: number,
    atLeast = false
  ) {
    super(
      limit === 'files'
        ? `the workspace holds ${value} supported files, over the analyzer's bound of ${max}`
        : limit === 'fileBytes'
          ? `the repository's ${RULES_PATH} holds more than ${max} bytes, over the analyzer's bound for one file`
          : `the workspace's supported files hold ${atLeast ? 'at least ' : ''}${value} bytes, over the analyzer's bound of ${max}`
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
  // Sites that resolve to nothing and name no declared symbol (see
  // FileAnalysis.unresolved).
  readonly unresolved: number;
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
  let failed = false;
  const run = async (): Promise<void> => {
    for (;;) {
      const index = next++;
      if (failed || index >= items.length) return;
      try {
        out[index] = await work(items[index]);
      } catch (error) {
        // The other workers take no new items once one has failed.
        failed = true;
        throw error;
      }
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
  // Why nothing is analyzed at this position, when the workspace is over the
  // model's bounds; null otherwise.
  #bounds: string | null = null;
  // Why the repository's rules file could not be read, which keeps the
  // model over its bounds until another entry changes it; null otherwise.
  #rulesBound: string | null = null;
  #applying = false;
  // Paths whose text was dropped while the workspace was over the bounds,
  // read again once it is back within them.
  #unloaded = new Set<string>();
  // Each loaded file's generated marker, kept while its text is dropped.
  #markers = new Map<string, boolean>();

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
      markers: Map<string, boolean>;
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
    this.#markers = state.markers;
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
      // A partial model may follow imports through this revision's path index.
      readonly dependency?: (path: string) => string | undefined;
    }
  ): Promise<SemanticModel> {
    const limits = { ...DEFAULT_LIMITS, ...options.limits };
    const files = new Map(base.files);
    const wanted = [...files].filter(([path]) =>
      options.analyzer.supports(path)
    );
    checkCount(wanted.length, limits);
    const rulesId = files.get(RULES_PATH);
    const rules =
      rulesId === undefined
        ? repositoryRules(null)
        : await loadRules(options.load, limits, rulesId);
    if (rules === null) {
      throw new ModelLimitError(
        'fileBytes',
        limits.fileBytes,
        limits.fileBytes,
        true
      );
    }
    // A base over the byte bound is final, so reading stops at the first
    // file that takes the running total past it.
    let total = 0;
    const read = async ([path, contentId]: [string, string]) => {
      const input = await loadSource(options.load, limits, path, contentId);
      total += input.bytes;
      if (total > limits.bytes) {
        throw new ModelLimitError('bytes', total, limits.bytes, true);
      }
      return input;
    };
    const loaded = await pooled(wanted, read);
    const { dependency } = base;
    if (
      dependency !== undefined &&
      options.analyzer.dependencies !== undefined
    ) {
      // Iterate the growing list once. Cycles stop at the first visit.
      for (const input of loaded) {
        if (input.text === null || rules.excluded(input.path)) continue;
        for (const path of options.analyzer.dependencies(
          options.partition,
          input,
          (name) => files.has(name) || dependency(name) !== undefined
        )) {
          if (files.has(path)) continue;
          const id = dependency(path);
          if (id === undefined) continue;
          checkCount(loaded.length + 1, limits);
          files.set(path, id);
          loaded.push(await read([path, id]));
        }
      }
    }
    const markers = markersOf(loaded);
    const sources = new Map<string, SourceInput>();
    for (const input of loaded) sources.set(input.path, input);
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
      shapesOf(structure, frozen, new Map()),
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
      markers,
    });
  }

  // A transaction previews each step on a private copy. Applying an entry
  // replaces the maps as a unit, so only the mutable history needs copying.
  fork(): SemanticModel {
    const copy = new SemanticModel(this.#options, {
      files: this.#files,
      sources: this.#sources,
      rules: this.#rules,
      structure: this.#structure,
      frozen: this.#frozen,
      identity: this.#identity,
      change: this.#history[0],
      markers: this.#markers,
    });
    copy.#history = [...this.#history];
    copy.#bounds = this.#bounds;
    copy.#rulesBound = this.#rulesBound;
    copy.#unloaded = this.#unloaded;
    return copy;
  }

  /** Exact source bytes, including any BOM, for this revision only. */
  source(path: string): Uint8Array | null {
    const text = this.#sources.get(path)?.text;
    return text == null ? null : new TextEncoder().encode(text);
  }

  mentions(
    name: string,
    limit: number
  ): readonly (import('./analysis').Span & { path: string })[] {
    return (
      this.#options.analyzer.mentions?.(this.#structure, name, limit) ?? []
    );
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
   * Why no file is analyzed at this position: the workspace went over the
   * model's bounds after its base. Null while it is within them.
   */
  get bounds(): string | null {
    return this.#bounds;
  }

  /**
   * Moves the model forward by one journal entry. Only supported files the
   * entry changed are read, through `load`, the options' loader when left
   * out, and two more: a `.gitattributes` the entry changes, and, when the
   * entry brings the workspace back within the bounds, the files whose text
   * was dropped while it was over them. `load` must serve those too.
   * Nothing changes when this throws, so the same entry can be applied
   * again.
   */
  async apply(
    entry: ModelEntry,
    load: Loader = this.#options.load
  ): Promise<EntryUpdate> {
    if (this.#applying) {
      throw new Error('another entry is being applied to this model');
    }
    if (entry.seq !== this.at.seq + 1) {
      throw new RangeError(
        `entry ${entry.seq} does not follow position ${this.at.seq}`
      );
    }
    this.#applying = true;
    try {
      return await this.#apply(entry, load);
    } finally {
      this.#applying = false;
    }
  }

  async #apply(entry: ModelEntry, load: Loader): Promise<EntryUpdate> {
    const { analyzer } = this.#options;
    const files = new Map(this.#files);
    const sources = new Map(this.#sources);
    let rules = this.#rules;
    let rulesBound = this.#rulesBound;
    // The rules file's content id after this entry, when the entry changes
    // it: null when it removes the file.
    let rulesAfter: string | null | undefined;
    const changed = new Set<string>();
    const reads: { path: string; contentId: string }[] = [];
    // A path an entry changes twice ends as its last change says; only that
    // one is read and counted.
    const finals = new Map<string, string | null>();
    for (const { path, after } of entry.changes) {
      finals.delete(path);
      finals.set(path, after);
    }
    for (const [path, after] of finals) {
      if (after === null) files.delete(path);
      else files.set(path, after);
      if (path === RULES_PATH) rulesAfter = after;
      if (!analyzer.supports(path)) continue;
      if (after === null) {
        sources.delete(path);
        changed.add(path);
      } else {
        reads.push({ path, contentId: after });
      }
    }
    // Text is kept only while the files stay within the bounds; past them,
    // each file is still read for its size and generated marker, so the
    // entry can be applied and the bound reported, but its text is dropped.
    const markers = new Map(this.#markers);
    for (const [path, after] of finals) {
      if (after === null) markers.delete(path);
    }
    const rereading = new Set(reads.map((r) => r.path));
    let total = 0;
    for (const [path, input] of sources) {
      if (!rereading.has(path) && analyzer.supports(path)) total += input.bytes;
    }
    let over =
      [...files.keys()].filter((p) => analyzer.supports(p)).length >
      this.#limits.files;
    const dropped = new Set<string>();
    const loaded = await pooled(reads, async ({ path, contentId }) => {
      const input = await loadSource(load, this.#limits, path, contentId);
      if (input.text !== null) {
        markers.set(path, hasGeneratedMarker(input.text));
      } else {
        markers.delete(path);
      }
      if (analyzer.supports(path)) total += input.bytes;
      over ||= total > this.#limits.bytes;
      if (!over || input.text === null) return input;
      dropped.add(path);
      return { ...input, text: null };
    });
    for (const input of loaded) {
      sources.set(input.path, input);
      changed.add(input.path);
    }
    if (rulesAfter !== undefined) {
      const read =
        rulesAfter === null
          ? repositoryRules(null)
          : await loadRules(load, this.#limits, rulesAfter);
      rules = read ?? repositoryRules(null);
      rulesBound =
        read === null
          ? new ModelLimitError(
              'fileBytes',
              this.#limits.fileBytes,
              this.#limits.fileBytes,
              true
            ).message
          : null;
    }
    // Over the bounds, the entry is applied with no file analyzed: rule 7
    // holds every symbol at its last analyzed state, so identity goes on
    // through the entries the model cannot analyze.
    let bounds: string | null = null;
    try {
      checkCount(
        [...files.keys()].filter((p) => analyzer.supports(p)).length,
        this.#limits
      );
      checkBytes(sources, this.#limits);
    } catch (error) {
      if (!(error instanceof ModelLimitError)) throw error;
      bounds = error.message;
    }
    bounds ??= rulesBound;
    const unloaded = new Set<string>();
    if (bounds === null) {
      // Back within the bounds: read again what was dropped meanwhile.
      const again = [...this.#unloaded].filter((path) => {
        const input = sources.get(path);
        return input !== undefined && input.text === null;
      });
      const reread = await pooled(again, (path) =>
        loadSource(
          load,
          this.#limits,
          path,
          (sources.get(path) as SourceInput).contentId
        )
      );
      for (const input of reread) {
        sources.set(input.path, input);
        changed.add(input.path);
        if (input.text !== null) {
          markers.set(input.path, hasGeneratedMarker(input.text));
        }
      }
    }
    if (rules !== this.#rules) {
      // Which files are generated or excluded may have changed anywhere.
      for (const path of sources.keys()) changed.add(path);
    }
    // Declared renames and moves apply to the declarations held for files
    // that do not analyze too, group keys included.
    const declared = entry.declared ?? [];
    const { moved, displaced } = relocations(this.#identity, declared);
    const frozenBefore = relocate(this.#frozen, moved, declared, displaced);
    const structure =
      bounds === null
        ? analyzer.analyze({
            partition: this.#options.partition,
            files: sources,
            rules,
            // A position over the bounds left no analysis to go on from.
            previous: this.#bounds === null ? this.#structure : null,
            changed,
          })
        : unanalyzed(analyzer.version, sources, rules, markers);
    if (bounds !== null) {
      // Nothing is analyzed while over the bounds, so no text is kept.
      for (const path of dropped) unloaded.add(path);
      for (const [path, input] of sources) {
        if (input.text === null) continue;
        sources.set(path, { ...input, text: null });
        unloaded.add(path);
      }
      for (const path of this.#unloaded) {
        if (sources.has(path)) unloaded.add(path);
      }
    }
    const frozen = freeze(frozenBefore, structure);
    // Which locators shared an id before this entry, where its declared
    // changes put them: a held declaration stays with them (rule 7).
    const sharedBefore = new Map<string, readonly string[]>();
    for (const locators of declaredLocators(
      this.#identity,
      declared
    ).values()) {
      const keys = locators.map(locatorKey);
      for (const key of keys) sharedBefore.set(key, keys);
    }
    const { map, change } = nextIdentity(
      this.#identity,
      shapesOf(structure, frozen, sharedBefore),
      declared,
      { seq: entry.seq, entry: entry.id }
    );
    this.#files = files;
    this.#sources = sources;
    this.#rules = rules;
    this.#rulesBound = rulesBound;
    this.#structure = structure;
    this.#frozen = frozen;
    this.#identity = map;
    this.#work = structure.work;
    this.#bounds = bounds;
    this.#unloaded = unloaded;
    this.#markers = markers;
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

  /** Declarations in source order. Restrict usage counts to visible sites
   * without changing which declaration a reference resolves to. */
  symbolsIn(
    path: string,
    countSitesIn?: (path: string) => boolean
  ): readonly SymbolView[] {
    const file = this.#structure.files.get(path);
    if (file === undefined) return [];
    const unverified = file.status !== 'analyzed';
    const declarations =
      file.status === 'analyzed'
        ? file.declarations
        : file.status === 'unanalyzed'
          ? (this.#frozen.get(path) ?? [])
          : [];
    const usage = this.#usageIndex(countSitesIn);
    return declarations.map((d) => {
      const id = d.ambiguous
        ? null
        : (this.#identity.byLocator.get(locatorKey(d.locator)) ?? null);
      // Uses are counted per id, so a held declaration shows the uses its
      // symbol has under the group key of a file that still analyzes.
      const key = id ?? d.symbol;
      return {
        id,
        locator: d.locator,
        display: formatLocator(d.locator),
        line: d.name.line,
        exported: d.exported,
        generated: file.generated,
        unverified,
        ambiguous: d.ambiguous,
        references: usage.references.get(key) ?? 0,
        callers: usage.callers.get(key)?.size ?? 0,
        ambiguities: usage.ambiguities.get(key) ?? 0,
      };
    });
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
    let unresolved = 0;
    for (const file of this.#structure.files.values()) {
      if (file.generated) generated.push(file.path);
      if (file.status === 'analyzed') {
        analyzed += 1;
        ambiguities += file.ambiguities.length;
        unresolved += file.unresolved;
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
      unresolved,
      ambiguousLocators: [...ambiguousLocators].sort(),
      unverified,
    };
  }

  #usageIndex(countSitesIn?: (path: string) => boolean): Usage {
    if (countSitesIn === undefined && this.#usage !== null) return this.#usage;
    const usage: Usage = {
      references: new Map(),
      callers: new Map(),
      ambiguities: new Map(),
    };
    // The id a group key carries, or the key itself when it carries none.
    const key = (group: string): string => this.idOf(group) ?? group;
    for (const file of this.#structure.files.values()) {
      if (countSitesIn !== undefined && !countSitesIn(file.path)) continue;
      for (const r of file.references) {
        const k = key(r.symbol);
        usage.references.set(k, (usage.references.get(k) ?? 0) + 1);
      }
      for (const c of file.calls) {
        const k = key(c.to);
        const set = usage.callers.get(k) ?? new Set();
        set.add(c.from === null ? null : key(c.from));
        usage.callers.set(k, set);
      }
      // Sites that share one candidate list, such as every `eval` of a
      // file, are counted once per list, times the sites.
      const sites = new Map<readonly string[], number>();
      for (const a of file.ambiguities) {
        sites.set(a.candidates, (sites.get(a.candidates) ?? 0) + 1);
      }
      for (const [candidates, count] of sites) {
        for (const k of new Set(candidates.map(key))) {
          usage.ambiguities.set(k, (usage.ambiguities.get(k) ?? 0) + count);
        }
      }
    }
    if (countSitesIn === undefined) this.#usage = usage;
    return usage;
  }
}

// The generated marker of each file read with its text.
function markersOf(inputs: readonly SourceInput[]): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const input of inputs) {
    if (input.text !== null)
      out.set(input.path, hasGeneratedMarker(input.text));
  }
  return out;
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

// The repository's rules, read as bytes, or null when the file is over the
// bound for one file. Without them the model cannot tell which files are
// generated or excluded, so a caller treats that as being over its bounds.
async function loadRules(
  load: Loader,
  limits: ModelLimits,
  contentId: string
): Promise<RepositoryRules | null> {
  const bytes = await load(RULES_PATH, contentId, limits.fileBytes);
  return bytes === null ? null : repositoryRules(bytes);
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
// the held declarations of files that do not analyze, marked unverified. A
// symbol merged across files stays one while any of its files does not
// analyze: a held declaration joins the declarations, analyzed or held, that
// shared its id at the previous position and are still there (rule 7).
function shapesOf(
  structure: Structure,
  frozen: ReadonlyMap<string, readonly Declaration[]>,
  sharedBefore: ReadonlyMap<string, readonly string[]>
): SymbolShape[] {
  const parent = new Map<string, string>();
  const find = (key: string): string => {
    let at = key;
    for (;;) {
      const up = parent.get(at) ?? at;
      if (up === at) return at;
      at = up;
    }
  };
  const union = (a: string, b: string): void => {
    const x = find(a);
    const y = find(b);
    if (x !== y) parent.set(x < y ? y : x, x < y ? x : y);
  };
  // A held declaration is grouped by its own locator, not by the group key
  // it had when its file last analyzed: that key may since name another
  // symbol, analyzed or held. Held declarations join others only through
  // `sharedBefore`, by the ids they had at the previous position.
  const groupOf = (d: Declaration, unverified: boolean): string =>
    unverified ? `\0held\0${locatorKey(d.locator)}` : d.symbol;
  const members: { d: Declaration; unverified: boolean }[] = [];
  const groupsAt = new Map<string, string[]>();
  for (const file of structure.files.values()) {
    const declarations =
      file.status === 'analyzed'
        ? file.declarations
        : file.status === 'unanalyzed'
          ? (frozen.get(file.path) ?? [])
          : [];
    for (const d of declarations) {
      const unverified = file.status !== 'analyzed';
      members.push({ d, unverified });
      const key = locatorKey(d.locator);
      const list = groupsAt.get(key) ?? [];
      list.push(groupOf(d, unverified));
      groupsAt.set(key, list);
    }
  }
  for (const { d, unverified } of members) {
    if (!unverified) continue;
    for (const key of sharedBefore.get(locatorKey(d.locator)) ?? []) {
      for (const group of groupsAt.get(key) ?? []) {
        union(groupOf(d, true), group);
      }
    }
  }
  const groups = new Map<
    string,
    { locators: Map<string, Locator>; ambiguous: boolean; unverified: boolean }
  >();
  for (const { d, unverified } of members) {
    const root = find(groupOf(d, unverified));
    const group = groups.get(root) ?? {
      locators: new Map<string, Locator>(),
      ambiguous: false,
      unverified: false,
    };
    group.locators.set(locatorKey(d.locator), d.locator);
    group.ambiguous ||= d.ambiguous;
    group.unverified ||= unverified;
    groups.set(root, group);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, g]) => ({
      locators: [...g.locators.values()].sort(byLocator),
      ambiguous: g.ambiguous,
      unverified: g.unverified,
    }));
}

// Held declarations after an entry's declared renames and moves: each
// locator and group key the changes moved, and each file a move moved.
// A locator key after an entry's declared changes: where a declared rename
// or move put it.
function keyMover(
  moved: ReadonlyMap<string, Locator>,
  declared: readonly DeclaredChange[]
): (key: string) => string {
  const fileMoves = declared.filter(
    (c): c is Extract<DeclaredChange, { kind: 'move' }> => c.kind === 'move'
  );
  return (key) => {
    const to = moved.get(key);
    if (to !== undefined) return locatorKey(to);
    let at = key;
    for (const m of fileMoves) at = movedKey(at, m.from, m.to);
    return at;
  };
}

function relocate(
  frozen: ReadonlyMap<string, readonly Declaration[]>,
  moved: ReadonlyMap<string, Locator>,
  declared: readonly DeclaredChange[],
  displaced: ReadonlySet<string>
): Map<string, readonly Declaration[]> {
  const moveKey = keyMover(moved, declared);
  const out = new Map<string, Declaration[]>();
  for (const declarations of frozen.values()) {
    for (const d of declarations) {
      // A declaration a newborn or a moved file replaced is gone; the held
      // file no longer has it to stand for anything.
      if (displaced.has(locatorKey(d.locator))) continue;
      const key = moveKey(locatorKey(d.locator));
      const locator =
        key === locatorKey(d.locator) ? d.locator : parseKey(key, d.locator);
      const list = out.get(locator.path) ?? [];
      list.push({ ...d, locator, symbol: moveKey(d.symbol) });
      out.set(locator.path, list);
    }
  }
  return out;
}

// The locator a key names.
function parseKey(key: string, like: Locator): Locator {
  const [path, container, name, kind] = JSON.parse(key) as [
    string,
    string[],
    string,
    Locator['kind'],
  ];
  return { ...like, path, container, name, kind };
}

// A structure in which no file is analyzed: the workspace is over the
// model's bounds at this position.
function unanalyzed(
  version: AnalyzerVersion,
  sources: ReadonlyMap<string, SourceInput>,
  rules: RepositoryRules,
  markers: ReadonlyMap<string, boolean>
): Structure {
  const files = new Map<string, FileAnalysis>();
  for (const path of [...sources.keys()].sort()) {
    const input = sources.get(path) as SourceInput;
    files.set(path, {
      path,
      contentId: input.contentId,
      status: rules.excluded(path) ? 'excluded' : 'unanalyzed',
      reason: rules.excluded(path) ? null : 'bounds',
      // The rules as they are now, and the marker the file's text carried
      // when it was last read; an excluded file is never read for one, as
      // the analyzer reads it.
      generated:
        rules.generated(path) ||
        (!rules.excluded(path) && markers.get(path) === true),
      diagnostics: [],
      declarations: [],
      references: [],
      calls: [],
      imports: [],
      ambiguities: [],
      unresolved: 0,
    });
  }
  return {
    analyzer: version,
    files,
    work: { parsed: [], resolved: [], reused: 0 },
  };
}

// A group key, which is a locator key, with its path moved.
function movedKey(key: string, from: string, to: string): string {
  const [path, container, name, kind] = JSON.parse(key) as [
    string,
    string[],
    string,
    string,
  ];
  return path === from ? JSON.stringify([to, container, name, kind]) : key;
}
