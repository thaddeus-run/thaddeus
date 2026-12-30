import {
  type Authority,
  AuthorityError,
  type Authorization,
  type EvidenceRecord,
  type KeyCustody,
  landingRule,
  patternCovers,
  reaches,
  type ReviewAssessment,
  type ReviewContext,
  type SealedContent,
  type ServiceHeadRecord,
  type ServiceHeadRecordV2,
} from '@thaddeus.run/authority';
import {
  type Analyzer,
  DEFAULT_LIMITS,
  type Loader,
  ModelLimitError,
  type ModelLimits,
  RULES_PATH,
  SemanticModel,
} from '@thaddeus.run/graph';
import {
  changedPaths,
  contentKey,
  factsKey,
  fileFacts,
  type Migrator,
  PATCH_TEXT_BYTES,
  patchFor,
  previousHead,
  revisionId,
  revisionKey,
  type StoredContent,
  type StoredFacts,
  type StoredRevision,
  type TrustedObjectCache,
  trustedPrefix,
} from '@thaddeus.run/migrate';
import {
  address,
  type Backend,
  decodeRecord,
  encodeRecord,
} from '@thaddeus.run/store';

import {
  type BisectResult,
  findings,
  historyPoints,
  type Observation,
} from './bisect';
import {
  type CheckClaim,
  landed,
  MAX_RESOLUTIONS,
  prepareOnce,
  type Resolution,
  resolvedHead,
} from './coordination';
import {
  type DeliveryPin,
  type DeliveryTarget,
  integer,
  invalid,
  malformed,
  type Manifest,
  manifestId,
  type ObjectRequest,
  selectionRevision,
} from './delivery';
import { DeliveryObjects } from './delivery-objects';
import { WorkspaceError } from './errors';
import {
  type GraphInput,
  graphOf,
  type GraphPosition,
  type GraphResult,
  type GraphState,
  type GraphUpdate,
} from './graph';
import {
  checkCancelled,
  coverageOf,
  HistoryIndex,
  type IndexedAnswer,
  type IndexedQuery,
  type IndexedResult,
  page,
  type QueryOptions,
  type QueryPage,
  type QuerySubscription,
  type QueryWindow,
  type RepositoryQuery,
  subscription,
  SymbolIndex,
  type SymbolQuery,
} from './indexed';
import {
  collisions,
  type ConflictInspection,
  integrate,
  type Integration,
  prepareResolution,
  resolved,
} from './integration';
import {
  follows,
  journalVersion,
  type LifecycleResult,
  nextLifecycle,
  requireActive,
  type WorkspaceWorkers,
} from './lifecycle';
import {
  APPEND_TRIES,
  CALL_BYTES,
  CALL_FILES,
  FILE_BYTES,
  PAGE_ENTRIES,
  PAGE_INSPECT,
  PAGE_WORKSPACES,
  QUERY_LINE,
  QUERY_MATCHES,
  QUEUE_PAGE,
} from './limits';
import {
  type BisectInput,
  type ChangesInput,
  type ChangesResult,
  type CheckpointInfo,
  type CheckpointInput,
  type CheckpointRef,
  type CheckpointResult,
  type CheckpointsInput,
  type CheckpointsResult,
  type ConflictsInput,
  type CoordinateInput,
  type CoordinationResult,
  type CreateInput,
  exactPath,
  type ExpectSeq,
  type FileContent,
  type FileEntry,
  type FileRequest,
  type FilesInput,
  type FilesResult,
  type GetInput,
  type IntegrationSource,
  isBatchSequence,
  type LandInput,
  type LandResult,
  type LifecycleInput,
  type ListInput,
  type ListResult,
  type MembersInput,
  type MembersResult,
  type OverviewResult,
  type PageCursor,
  parseBisect,
  parseChanges,
  parseCheckpoint,
  parseCheckpoints,
  parseConflicts,
  parseCoordinate,
  parseCovered,
  parseCreate,
  parseFiles,
  parseGet,
  parseLand,
  parseLifecycle,
  parseList,
  parsePatch,
  parseProjection,
  parsePropose,
  parseQuery,
  parseQueue,
  parseRead,
  parseRecordCheck,
  parseRepositoryQuery,
  parseRepositorySearch,
  parseRevert,
  parseShare,
  parseSnapshot,
  parseSync,
  parseTransaction,
  parseUpdateBase,
  parseWrite,
  type PatchInput,
  type Projection,
  type ProjectionInput,
  type ProposalInfo,
  type ProposeInput,
  type ProposeResult,
  type QueryCursor,
  type QueryInput,
  type QueryMatch,
  type QueryResult,
  type QueueInput,
  type QueueItem,
  type QueuePage,
  type ReadInput,
  type ReadResult,
  type RecordCheckInput,
  type RepositorySearch,
  type RepositorySearchPage,
  type RevertInput,
  type RevertResult,
  type SearchCursor,
  type ShareInput,
  type Snapshot,
  type SnapshotInput,
  type SnapshotLookupResult,
  type SyncEntry,
  type SyncInput,
  type SyncResult,
  type UpdateBaseInput,
  type UpdateBaseResult,
  type WorkspaceAccess,
  type WorkspaceInfo,
  type WorkspaceStatus,
  type WriteInput,
  type WriteResult,
} from './protocol';
import { publishReview, reviewPrefix, reviewState } from './queue';
import {
  type BaseUpdate,
  type BatchSequence,
  byCodeUnit,
  checkpointId,
  checkpointKey,
  type CheckpointRecord,
  digest,
  entryId,
  indexKey,
  indexPrefix,
  type JournalEntry,
  journalKey,
  type Lifecycle,
  membersKey,
  type MembersRecord,
  metaKey,
  type PathChange,
  proposalId,
  proposalKey,
  type ProposalRecord,
  WORKSPACE_ID,
  type WorkspaceActor,
  type WorkspaceBase,
  workspaceId,
  type WorkspaceMember,
  type WorkspaceMeta,
  workspacePrefix,
} from './records';
import {
  type CompactionReport,
  damaged,
  localGate,
  type ManagedWorkspaces,
  Retention,
  type RetentionPolicy,
  type WorkspaceGate,
} from './retention';
import {
  assessReview,
  comparison,
  type DiffBinding,
  intents,
  type SemanticDiffRow,
} from './semantic-diff';
import {
  checkAnalyzer,
  checkRecord,
  checkSteps,
  denied,
  resolvedSymbols,
  symbolAccess,
  type SymbolAccess,
} from './symbol-access';
import {
  declarations,
  prepare,
  type Prepared,
  revision,
  type TransactionInput,
  type TransactionRecord,
} from './transaction';

// Birth records can refer to historical paths outside today's grants.
// Return the edits and intent, keeping restoration metadata in the journal.
function receipt(
  {
    effects: _effects,
    ended: _ended,
    restored: _restored,
    ...record
  }: TransactionRecord,
  restricted: boolean
): TransactionRecord {
  if (!restricted) return record;
  return {
    ...record,
    steps: record.steps.map((step) =>
      step.kind === 'rename-symbol' ? { ...step, mentions: [] } : step
    ),
  };
}

export interface WorkspacesOptions {
  /** Share one supervisor across all handlers for this execution host. */
  readonly workers?: WorkspaceWorkers;
  readonly authority: Authority;
  readonly custody: KeyCustody;
  // The service's durable state, the backend the authority and the migrator
  // use. It needs atomic create.
  readonly backend: Backend;
  /**
   * The cutover the trusted service serves `repo` under right now, as a
   * number that differs after every rollback and new cutover, or null when
   * it does not serve the repository: one that was rolled back, or never
   * cut over, has no workspaces. A workspace belongs to the cutover it was
   * opened under, so the workspaces of a repository that was withdrawn and
   * moved in again are gone, also for a process that had them in memory.
   * `servedBy` builds this from a migrator.
   */
  readonly served: (tenant: string, repo: string) => Promise<number | null>;
  /**
   * Runs `work` while the repository stays served under `generation`, and
   * answers null without running it when it no longer is. A landing writes
   * the new version's records inside it, so a rollback, which takes the same
   * hold, cannot run between the check and the landing. `whileServedBy`
   * builds it from a migrator, whose per-repository lock it is; that lock is
   * the process's own, so a rollback in another process is not held off.
   * Without it a landing checks `served` once, when it starts.
   */
  readonly whileServed?: <T>(
    tenant: string,
    repo: string,
    generation: number,
    work: () => Promise<T>
  ) => Promise<T | null>;
  // Where reads find sealed content and base revisions before the backend:
  // an object cache over `backend` whose verifier is `verifyTrustedObject`,
  // the one a migrator takes.
  readonly contentCache?: TrustedObjectCache;
  readonly now?: () => number;
  // How many base revisions stay parsed in memory. A revision holds every
  // path of the repository, so this bounds memory, not correctness.
  readonly cachedBases?: number;
  // How many workspaces stay folded in memory.
  readonly cachedWorkspaces?: number;
  // How many paths one page of `files`, `changes` or `query` looks at
  // before it ends, PAGE_INSPECT when left out. A page for a caller who may
  // read few of the paths is short and names a next one. Changed-path
  // queries use the same budget but keep scan progress on the service.
  readonly pageInspect?: number;
  /**
   * The language analyzer `graph` builds symbol graphs with, such as
   * `TypeScriptAnalyzer` from `@thaddeus.run/graph/typescript`, or a
   * function that loads it for a graph or base update. Without one,
   * `graph` answers `unavailable` and integration uses file contents alone.
   */
  readonly analyzer?: Analyzer | (() => Promise<Analyzer>);
  // Disable while any process sharing the journal still needs a v1 reader.
  // Inspection and retries of committed decisions remain available.
  readonly integrationWrites?: boolean;
  // Bounds on what `graph` reads for one workspace (see ModelLimits).
  readonly graphLimits?: Partial<ModelLimits>;
  // Maximum cached projections across workspaces and scopes.
  readonly cachedGraphs?: number;
  // The most records one graph or history replay applies per call.
  readonly graphEntries?: number;
}

// A subscriber keeps a replay in progress across cache evictions. Once
// caught up it needs only the projection key and the last answer digest.
interface SubscriptionCursor {
  projection?: string;
  replay?: { key: string; state: State; slot: GraphSlot };
}

// One workspace's symbol graph as a process holds it. `stopped` says why
// the model could not go on past its position, and at which head that was
// found, so a workspace over the analyzer's bounds is not read again until
// it changes.
interface GraphSlot {
  published?: boolean;
  revision?: State['revision'];
  history?: HistoryIndex;
  comparisons?: {
    entry: string | null;
    from: string;
    paths: Iterator<string, void> | null;
    rows: PathChange[];
  }[];
  symbols?: SymbolIndex;
  review?: {
    state: State;
    before?: SemanticModel | null;
    intent: ReturnType<typeof intents>;
    analyzerChanged: boolean;
  };
  model: SemanticModel | null;
  // What the last call that did any work did, so a call that finds the
  // graph current still says how it got there.
  last: GraphUpdate | null;
  // Replay always starts on the opening revision. If it exceeds the model
  // limits we cannot start. An analyzer failure is retried on the next call.
  stopped: {
    readonly state: Extract<GraphState, 'unavailable' | 'failed'>;
    readonly reason: string;
  } | null;
}

// A failure to read a file for the graph: storage or custody, never the
// analyzer. Carries the error the read threw.
class ReadFailure extends Error {
  readonly error: unknown;

  constructor(error: unknown) {
    super('a read for the symbol graph failed');
    this.error = error;
  }
}

// A model loads files concurrently. Serialize reads so neither side of a
// comparison can spend plaintext bytes already opened by another file.
function budgetedLoader(load: Loader): Loader {
  let remaining = CALL_BYTES;
  let pending = Promise.resolve();
  return (path, id, max) => {
    const current = pending.then(async () => {
      const bytes = await load(path, id, Math.min(remaining, max));
      remaining -= bytes?.length ?? 0;
      return bytes;
    });
    pending = current.then(
      () => undefined,
      () => undefined
    );
    return current;
  };
}

/** What a call that stores something takes besides its input. */
export interface StoringOptions {
  /**
   * Called once the call is known to store something new, before it does.
   * A request sent again that is answered from what it committed does not
   * call it. A host puts its storage limit here; what it throws refuses the
   * call.
   */
  readonly storing?: () => void | Promise<void>;
}

/** A `whileServed` hold that takes a migrator's lock for the repository. */
export function whileServedBy(
  migrator: Pick<Migrator, 'whileServed'>
): NonNullable<WorkspacesOptions['whileServed']> {
  return (tenant, repo, generation, work) =>
    migrator.whileServed(tenant, repo, generation, work);
}

/** A `served` check that asks a migrator which cutover the repository is under. */
export function servedBy(
  migrator: Pick<Migrator, 'served'>
): (tenant: string, repo: string) => Promise<number | null> {
  return (tenant, repo) => migrator.served(tenant, repo);
}

// The repository a call acts on, and the cutover it is served under.
interface Served {
  readonly tenant: string;
  readonly repo: string;
  readonly generation: number;
  // Who the call is for, which decides whether a refused workspace is
  // shown to exist (see #open).
  readonly subject: string;
}

// Workers sharing a local store wait for the same preparation. A different
// process sees the durable claim and can retry after the worker stops.
const preparations = new WeakMap<object, Map<string, Promise<void>>>();

// Only services attached to the same worker supervisor need to order
// worker startup and cleanup. The journal orders edits on every backend.
const lifecycleLocks = new WeakMap<
  WorkspaceWorkers,
  Map<string, Promise<void>>
>();

// The name a workspace's state and lock are kept under in one process. It
// holds the cutover, so nothing cached for a repository outlives a rollback.
const stateKey = (at: Served, id: string): string =>
  `${at.tenant}\n${at.repo}\n${at.generation}\n${id}`;

// A workspace across cutovers, for the set of damaged ones.
const damagedKey = (tenant: string, repo: string, id: string): string =>
  `${tenant}\n${repo}\n${id}`;

// One changed path as a workspace holds it in memory: what the base holds
// there and what the workspace holds now. A path whose two sides are equal
// again is dropped, so the overlay lists exactly the paths that differ.
interface Tracked {
  readonly base: string | null;
  now: string | null;
}

// A workspace as one process has read it. Everything here can be rebuilt
// from the backend: the meta record, the membership log and the journal.
interface State {
  readonly meta: WorkspaceMeta;
  // Replay starts at meta.base. Live reads use the last accepted boundary.
  readonly base: WorkspaceBase;
  lifecycle?: Lifecycle;
  baseUpdate?: BaseUpdate;
  boundary?: number;
  revision?: { key: string; entry: string | null; id: string };
  membersVersion: number;
  members: readonly WorkspaceMember[];
  // The key that made the newest membership change, to answer its retry.
  membersBy: string | null;
  // False until the journal has been read from its start.
  folded: boolean;
  seq: number;
  head: string | null;
  updatedAt: number;
  // Keep the journal's writers even after a source path disappears. A move
  // can be a delete and a later write with different bytes at another path.
  authors: Set<string>;
  overlay: Map<string, Tracked>;
  // The overlay's paths in order, built when a listing first needs them and
  // dropped when an entry changes which paths the overlay holds.
  sorted: readonly string[] | null;
  // A key's retry id (see writerKey) to the sequence of the entry that
  // carries it.
  retries: Map<string, number>;
  // A key's autosave client (see writerKey) to the number of the last batch
  // it committed.
  batches: Map<string, number>;
  // The checkpoint and proposal logs as far as this process has read them,
  // each record at its sequence minus one. Only the calls that use them
  // read them forward.
  checkpoints: CheckpointRecord[];
  proposals: ProposalRecord[];
}

// A base revision as reads use it: every path in order, and its content id.
interface BaseTree {
  readonly revision: string;
  readonly paths: readonly string[];
  readonly ids: ReadonlyMap<string, string>;
}

// Snapshot dirty files on either the original or the proposed base.
function withOverlay(base: BaseTree, state: State) {
  const files = new Map(base.ids);
  for (const [path, { now }] of state.overlay) {
    if (now === null) files.delete(path);
    else files.set(path, now);
  }
  return files;
}

// What a caller may do in one workspace, from its membership and the
// authorization it came with.
interface Access {
  readonly owner: boolean;
  readonly member: WorkspaceMember | null;
  readonly symbols: SymbolAccess | undefined;
  allows(path: string): boolean;
}

// One existing file of a workspace during a walk in path order. `index` is
// the path's number among the base's paths, null for a path only the
// workspace holds.
interface Walked {
  readonly path: string;
  readonly contentId: string;
  readonly changed: boolean;
  readonly index: number | null;
}

// Merge the ordered trees so a short page doesn't copy and sort both.
// A path present on just one side is an addition or deletion.
function* comparisonPaths(
  before: readonly string[],
  current: Iterable<string>
): Generator<string> {
  let i = 0;
  for (const path of current) {
    while (i < before.length && before[i] < path) yield before[i++];
    if (before[i] === path) i++;
    yield path;
  }
  while (i < before.length) yield before[i++];
}

// Compare two snapshots. With a common base only the overlay paths can differ.
function treeChanges(
  a: BaseTree,
  b: BaseTree,
  editsA: readonly PathChange[] = [],
  editsB: readonly PathChange[] = []
): PathChange[] {
  const left = new Map(editsA.map((c) => [c.path, c]));
  const right = new Map(editsB.map((c) => [c.path, c]));
  const own = comparisonPaths([...left.keys()], right.keys());
  const paths =
    a.revision === b.revision
      ? own
      : comparisonPaths(a.paths, comparisonPaths(b.paths, own));
  const changes: PathChange[] = [];
  for (const path of paths) {
    const first = left.get(path);
    const last = right.get(path);
    const before =
      first === undefined ? (a.ids.get(path) ?? null) : first.after;
    const after = last === undefined ? (b.ids.get(path) ?? null) : last.after;
    if (before !== after) changes.push({ path, before, after });
  }
  return changes;
}

// A position in the original base has no version. Later bases may have
// different paths at the same position, so tag their cursors.
function cursorVersion(state?: State): number | undefined {
  return state === undefined || state.base.version === state.meta.base.version
    ? undefined
    : state.base.version;
}

// Where the page after one that ended at a path starts, without naming a
// path the caller may not read: the path when the caller reads it, and its
// number in the base when not. Null for a hidden path the base does not
// hold, which has no such number: the page goes on to the next path that
// has one or the other.
function endsAt(
  path: string,
  allowed: boolean,
  index: number | null,
  state?: State
): PageCursor | null {
  if (allowed) return path;
  if (index === null) return null;
  const version = cursorVersion(state);
  return version === undefined
    ? { position: index }
    : { position: index, version };
}

// A path's number among the base's paths, null when the base does not hold
// the path.
function placeIn(base: BaseTree, path: string): number | null {
  const index = seek(base.paths, path, true);
  return base.paths[index] === path ? index : null;
}

// The path a cursor stands for. A position is a path's number in the base.
function pathAt(base: BaseTree, cursor: PageCursor, state?: State): string {
  if (typeof cursor === 'string') return cursor;
  if (cursor.version !== cursorVersion(state)) throw stale();
  const path = base.paths[cursor.position];
  if (path === undefined) {
    throw new WorkspaceError(
      'malformed',
      'after names no place in this workspace’s base'
    );
  }
  return path;
}

// The most journal entries a first read fetches at a time.
const FOLD_WINDOW = 32;
// How many files one call seals or opens at the same time.
const FILE_POOL = 8;

// A text file as a patch edits it. The byte order mark, where a file has
// one, is kept as its first character, so a patch that does not touch it
// writes it back.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

// Retry ids and autosave client labels belong to the key that sent them.
// Two writers can use the same label without sharing a count or a retry.
const writerKey = (subject: string, label: string): string =>
  `${subject}\n${label}`;

function actorOf(authorization: Authorization): WorkspaceActor {
  return {
    principal: authorization.principal,
    subject: authorization.subject,
    kind: authorization.kind,
    credential: authorization.credential,
  };
}

// True when a member's patterns reach `path` and nothing it leaves out
// touches it. `path` is one exact file.
function within(member: WorkspaceMember, path: string): boolean {
  return (
    member.paths.some((pattern) => patternCovers(pattern, path)) &&
    !(member.except ?? []).some((left) => patternCovers(left, path))
  );
}

// Waits for every task to settle before rethrowing the first failure, so no
// concurrent backend write outlives the request gate.
async function settleAll<T>(tasks: readonly Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(tasks);
  const out: T[] = [];
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
    out.push(result.value);
  }
  return out;
}

// Runs `work` over `items`, at most `width` at a time, keeping their order.
async function pooled<T, R>(
  items: readonly T[],
  width: number,
  work: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const out: R[] = [];
  let next = 0;
  let failed = false;
  const run = async (): Promise<void> => {
    while (!failed) {
      const index = next++;
      if (index >= items.length) return;
      try {
        out[index] = await work(items[index], index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await settleAll(
    Array.from({ length: Math.min(width, items.length) }, () => run())
  );
  return out;
}

// The index of the first path that is at or after `from`, or after it when
// `inclusive` is false.
function seek(
  paths: readonly string[],
  from: string,
  inclusive: boolean
): number {
  let low = 0;
  let high = paths.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const at = paths[mid];
    if (at < from || (!inclusive && at === from)) low = mid + 1;
    else high = mid;
  }
  return low;
}

/**
 * Remote workspaces over one trusted-service backend. A workspace points at
 * one immutable revision of a cut-over repository, its base, and stores only
 * the paths an agent changed. Reads of everything else go to the base's own
 * sealed files, which every workspace on that base shares, so opening a
 * workspace copies nothing and costs the same whatever the repository holds.
 *
 * Every change is a transaction that commits as one journal entry, created
 * with an atomic create at the next sequence number. That create is the only
 * commit point: a transaction is acknowledged once its entry exists, and a
 * process that dies before it leaves the workspace as it was. An edit can
 * name the content it expects a path to hold, and is refused as stale when
 * the workspace holds something else. A workspace shared with other keys
 * takes no write that names no expectation, so the last writer never
 * silently wins.
 *
 * Only the key that created a workspace reaches it, until that key shares
 * it. Each member gets `read`, `edit` or both over the paths the owner
 * names, and every call is also bound by the caller's own credential: the
 * paths a call reaches are those both allow.
 *
 * Several processes may serve one backend whose conditional writes are
 * shared. Each reads a workspace's membership and journal forward from what
 * it has cached before it decides, as the authority reads its own logs
 * (THA-68), so its caches only save reads.
 */
export class Workspaces {
  readonly #authority: Authority;
  readonly #delivery = new DeliveryObjects();
  readonly #custody: KeyCustody;
  readonly #backend: Backend;
  readonly #served: (tenant: string, repo: string) => Promise<number | null>;
  readonly #hold: WorkspacesOptions['whileServed'];
  readonly #cache: TrustedObjectCache | undefined;
  readonly #now: () => number;
  readonly #maxBases: number;
  readonly #maxStates: number;
  readonly #inspect: number;
  readonly #states = new Map<string, State>();
  readonly #bases = new Map<string, Promise<BaseTree>>();
  readonly #deliveryAncestry = new Map<string, string[]>();
  // One live and one retained fold per cached workspace and cutover.
  readonly #liveFolds = new WeakMap<State, State>();
  readonly #checkpointFolds = new WeakMap<
    State,
    {
      readonly fold: State;
      readonly checkpointId: string;
      readonly baseRevision: string;
    }
  >();
  readonly #locks = new Map<string, Promise<void>>();
  readonly #workers: WorkspaceWorkers | undefined;
  readonly #lifecycleLocks: Map<string, Promise<void>>;
  readonly #preparations: Map<string, Promise<void>>;
  readonly #analyzerSource: WorkspacesOptions['analyzer'];
  readonly #integrationWrites: boolean;
  #analyzer: Promise<Analyzer> | undefined;
  readonly #graphLimits: Partial<ModelLimits>;
  readonly #maxGraphs: number;
  readonly #graphEntries: number;
  readonly #graphs = new Map<string, GraphSlot>();
  // Workspaces whose journal changed after this process
  // read it, by tenant, repository and id. This process refuses every call
  // to one, writes included, until it restarts and reads the store afresh:
  // it cannot tell which history is genuine, and what it folded may already
  // be gone from its cache.
  readonly #damaged = new Set<string>();

  constructor(options: WorkspacesOptions) {
    if (typeof options.backend.putIfAbsent !== 'function') {
      throw new TypeError('workspaces need a backend with atomic create');
    }
    this.#authority = options.authority;
    this.#custody = options.custody;
    this.#backend = options.backend;
    const domain = options.backend.coordinationDomain ?? options.backend;
    this.#workers = options.workers;
    this.#lifecycleLocks = this.#locks;
    if (options.workers !== undefined) {
      this.#lifecycleLocks = lifecycleLocks.get(options.workers) ?? new Map();
      lifecycleLocks.set(options.workers, this.#lifecycleLocks);
    }
    this.#preparations = preparations.get(domain) ?? new Map();
    preparations.set(domain, this.#preparations);
    this.#served = options.served;
    this.#hold = options.whileServed;
    this.#cache = options.contentCache;
    this.#now = options.now ?? Date.now;
    this.#maxBases = Math.max(1, options.cachedBases ?? 4);
    this.#maxStates = Math.max(1, options.cachedWorkspaces ?? 1024);
    this.#inspect = Math.max(1, options.pageInspect ?? PAGE_INSPECT);
    this.#analyzerSource = options.analyzer;
    this.#integrationWrites = options.integrationWrites ?? true;
    this.#graphLimits = options.graphLimits ?? {};
    this.#maxGraphs = Math.max(1, options.cachedGraphs ?? 8);
    this.#graphEntries = Math.max(1, options.graphEntries ?? 256);
  }

  /**
   * Opt in at the host boundary. Pass each complete request to run, so even
   * objects staged before a journal append are protected until it finishes.
   * For a multi-process store the host must supply a shared/exclusive gate.
   */
  static managed(
    options: WorkspacesOptions & {
      readonly whileServed: NonNullable<WorkspacesOptions['whileServed']>;
      readonly gate?: WorkspaceGate;
    }
  ): ManagedWorkspaces {
    const gate = options.gate ?? localGate(options.backend);
    const service = new Workspaces(options);
    return {
      run: (work) => gate.shared(() => work(service)),
      exclusive: (work) => gate.exclusive(work),
      compact: ({ tenant, repo, keepAutosaves }) =>
        gate.exclusive(() => service.#compact({ tenant, repo, keepAutosaves })),
    };
  }

  // Read authoritative records under the cutover hold. Cached folds can
  // predate a checkpoint, discard, backup restore or interrupted collection.
  async #compact(policy: RetentionPolicy): Promise<CompactionReport> {
    const { tenant, repo, keepAutosaves } = policy;
    if (
      typeof tenant !== 'string' ||
      !/^[a-z0-9][a-z0-9-]{0,62}$/.test(tenant) ||
      typeof repo !== 'string' ||
      repo.length === 0 ||
      !Number.isSafeInteger(keepAutosaves) ||
      keepAutosaves < 0
    )
      throw new WorkspaceError('malformed', 'invalid retention policy');
    const generation = await this.#served(tenant, repo);
    if (generation === null || this.#hold === undefined)
      throw new WorkspaceError(
        'wrong_state',
        'compaction needs a served repository'
      );
    const report = await this.#hold(tenant, repo, generation, async () => {
      // Recover a committed save before collecting its staged content.
      await this.#authority.refresh(tenant);
      const trace = new Retention(this.#backend, policy);
      await trace.scan(this.#authority.did);
      const analyzer =
        this.#analyzerSource === undefined
          ? undefined
          : await this.#loadAnalyzer(this.#analyzerSource);
      for (const [id, logs] of trace.logs) {
        this.#refuseDamaged(tenant, repo, id);
        const meta = await this.#read<WorkspaceMeta>(metaKey(tenant, repo, id));
        if (meta === undefined || !trace.revisions.has(meta.base.revision))
          damaged();
        this.#checkMeta(
          meta,
          { tenant, repo, generation, subject: meta.owner.subject },
          id
        );
        const state = newState(meta);
        const checkpoints: CheckpointRecord[] = [];
        const journalRefs = new Map<number, string>();
        let through = 0;
        for (let seq = 1; seq <= logs.checkpoint; seq++) {
          const point = await this.#readCheckpoint(meta, seq);
          if (point === undefined || !trace.revisions.has(point.base.revision))
            damaged();
          if (
            point.journal.seq === 0
              ? point.journal.entry !== null
              : point.journal.entry === null ||
                (journalRefs.has(point.journal.seq) &&
                  journalRefs.get(point.journal.seq) !== point.journal.entry)
          )
            damaged();
          if (point.journal.seq > 0 && point.journal.entry !== null)
            journalRefs.set(point.journal.seq, point.journal.entry);
          checkpoints.push(point);
          through = Math.max(through, point.journal.seq);
          for (const { path, after } of point.changes) trace.keep(path, after);
        }
        const proposed = new Set<string>();
        for (let seq = 1; seq <= logs.proposal; seq++) {
          const proposal = await this.#readProposal(meta, seq);
          const point =
            proposal === undefined
              ? undefined
              : checkpoints[proposal.checkpoint.seq - 1];
          if (proposal === undefined || point === undefined) damaged();
          this.#matchProposal(proposal, point);
          proposed.add(proposal.id);
        }
        for (const reviewProposal of logs.reviews)
          if (!proposed.has(reviewProposal)) damaged();
        const discarded =
          logs.journal > 0 &&
          (await this.#journalRecord(state, logs.journal)).lifecycle?.state ===
            'discarded';
        await this.#syncJournal(state, Infinity, (entry) => {
          if (
            entry.baseUpdate !== undefined &&
            !trace.revisions.has(entry.baseUpdate.to.revision)
          )
            damaged();
          if (
            journalRefs.has(entry.seq) &&
            journalRefs.get(entry.seq) !== entry.id
          )
            damaged();
          trace.history(entry, { analyzer, discarded, through });
        });
        if (
          state.seq !== logs.journal ||
          logs.parent > state.seq ||
          through > state.seq
        )
          damaged();
        if (discarded) continue;
        for (const [path, file] of state.overlay) trace.keep(path, file.now);
        // Rewind the tip to each retained batch. Every intervening edit may
        // have overwritten a file last saved before the retention window.
        let remaining = keepAutosaves;
        for (let seq = state.seq; seq > 0 && remaining > 0; seq--) {
          const entry = await this.#journalRecord(state, seq);
          if (entry.batch !== undefined && --remaining === 0) break;
          for (const { path, before } of entry.changes)
            trace.keep(path, before);
        }
      }
      return trace.sweep();
    });
    if (report === null)
      throw new WorkspaceError('wrong_state', 'the repository was withdrawn');
    return report;
  }

  /**
   * Opens a workspace on one version of a view, under an `edit`
   * authorization. It reads that version's head record and writes the
   * workspace's meta record and two index entries, whatever the repository
   * holds. The key behind the authorization owns the workspace. The same
   * request sent again with its retry id returns the workspace it created.
   */
  async create(
    authorization: Authorization,
    input: CreateInput,
    options: StoringOptions = {}
  ): Promise<WorkspaceStatus> {
    return this.#createWorkspace(authorization, parseCreate(input), options);
  }

  async #createWorkspace(
    authorization: Authorization,
    request: CreateInput,
    options: StoringOptions,
    resolution?: { id: string; authors: ReviewContext['authors'] }
  ): Promise<WorkspaceStatus> {
    const at = await this.#enter(authorization, 'edit', 'symbols');
    const { tenant, repo } = at;
    const view = request.base?.view ?? 'main';
    const wanted = request.base?.version;
    const id = workspaceId(
      tenant,
      repo,
      at.generation,
      authorization.subject,
      resolution === undefined ? request.retry : '\0' + resolution.id
    );
    const retry = {
      id: request.retry,
      digest: digest(
        'thaddeus.workspace.create.v1',
        JSON.stringify([view, wanted ?? null, request.name ?? null])
      ),
    };
    const head =
      wanted === undefined
        ? await this.#authority.head(tenant, repo, view)
        : await this.#authority.headAt(tenant, repo, view, wanted);
    if (head === null) {
      throw new WorkspaceError(
        'unknown_base',
        wanted === undefined
          ? `${repo} has no view ${view}`
          : `${view} has no version ${wanted}`
      );
    }
    const fresh: WorkspaceMeta = {
      ...(resolution === undefined
        ? {}
        : { resolution: resolution.id, sourceAuthors: resolution.authors }),
      v: 2,
      id,
      tenant,
      repo,
      generation: at.generation,
      name: request.name ?? null,
      base: {
        view,
        version: head.version,
        revision: head.revision,
        head: head.id,
      },
      owner: actorOf(authorization),
      createdAt: this.#now(),
      retry,
    };
    // A host's check comes before the workspace is stored, and only for a
    // create that stores one: a workspace this request created before is
    // found first and answered without the check. Answering it stores no
    // workspace; it writes the two index entries again, in case the first
    // attempt stopped before them. That lookup is one read, made only for a
    // host that checks.
    let existing: WorkspaceMeta | undefined;
    if (options.storing !== undefined) {
      existing = await this.#read<WorkspaceMeta>(metaKey(tenant, repo, id));
      if (existing === undefined) await options.storing();
    }
    // The meta record is the workspace. A second create of the same id,
    // from a retry, finds the first one's record and answers with it.
    const created =
      existing === undefined &&
      (await this.#publish(authorization, metaKey(tenant, repo, id), fresh));
    const meta = created
      ? fresh
      : (existing ??
        (await this.#read<WorkspaceMeta>(metaKey(tenant, repo, id))));
    if (meta === undefined) {
      throw new WorkspaceError(
        'invalid_record',
        `the record of workspace ${id} is gone right after it was created`
      );
    }
    this.#checkMeta(meta, at, id);
    if (meta.retry.digest !== retry.digest) {
      throw new WorkspaceError(
        'retry_reused',
        `retry id ${request.retry} already created a workspace from another request`,
        { workspace: id }
      );
    }
    // The index entries are written after the workspace exists, and again by
    // a retry, so a create that stopped between the two writes is healed by
    // sending it again.
    await settleAll([
      this.#backend.put(
        indexKey(tenant, repo, meta.owner.subject, id),
        encodeRecord({ v: 1, id })
      ),
      this.#backend.put(
        indexKey(tenant, repo, EVERY, id),
        encodeRecord({ v: 1, id })
      ),
    ]);
    const state = await this.#open(at, id);
    // A workspace this call created has no journal and no members to read.
    if (created) state.folded = true;
    else {
      await this.#sync(state, true);
      await this.#authority.recheck(authorization);
    }
    return this.#status(state, this.#access(authorization, state));
  }

  /**
   * The workspaces of the repository the caller's key owns or is a member
   * of, by id, a page at a time, with their current bases.
   */
  async list(
    authorization: Authorization,
    input: ListInput = {}
  ): Promise<ListResult> {
    const request = parseList(input);
    const at = await this.#enter(authorization, 'read');
    const { states, next } = await this.#listed(
      at,
      authorization.subject,
      request
    );
    return {
      workspaces: states
        .filter((state) => this.#reaches(authorization, state))
        .map(infoOf),
      next,
    };
  }

  /**
   * Every workspace of the repository, whoever owns it, with where its
   * journal stands, for a host that has itself decided the caller may see
   * them all, such as a hub showing an organization's admins what its
   * agents are working on. It names no path and holds no content. The HTTP
   * handler never calls it.
   */
  async overview(
    authorization: Authorization,
    input: ListInput = {}
  ): Promise<OverviewResult> {
    const request = parseList(input);
    const at = await this.#enter(authorization, 'read');
    const { states, next } = await this.#listed(at, EVERY, request);
    return {
      workspaces: states.map((state) => ({
        ...infoOf(state),
        seq: state.seq,
        head: state.head,
        changed: state.overlay.size,
        updatedAt: state.updatedAt,
        members: state.members.length,
      })),
      next,
    };
  }

  /** One workspace: its base, where its journal stands and what the caller may do. */
  async get(
    authorization: Authorization,
    id: string,
    input: GetInput = {}
  ): Promise<WorkspaceStatus> {
    const { after } = parseGet(input);
    const at = await this.#enter(authorization, 'read');
    const state = await this.#open(at, id);
    await this.#sync(state, true);
    const access = this.#access(authorization, state);
    if (after === undefined) return this.#status(state, access);
    await this.#acknowledged(state, after);
    const status = this.#status(state, this.#access(authorization, state));
    await this.#verifyBoundary(state, authorization, 'resume');
    return status;
  }

  // Lifecycle calls compete with edits for the same journal slot, including
  // on different service nodes. Only the winning position may start compute.
  async transition(
    edit: Authorization,
    id: string,
    input: LifecycleInput,
    options: StoringOptions = {},
    read?: Authorization,
    execute?: Authorization
  ): Promise<LifecycleResult> {
    const request = parseLifecycle(input.op, input);
    const at = await this.#enter(edit, 'edit');
    const { tenant, repo } = at;
    const key = stateKey(at, id);
    if (!edit.whole || (request.op !== 'discard' && read === undefined))
      denied();
    if (read !== undefined) {
      await this.#enter(read, 'read');
      if (
        !read.whole ||
        read.credential !== edit.credential ||
        read.tenant !== tenant ||
        read.repo !== repo
      )
        denied();
    }
    const workers = this.#workers;
    if (execute !== undefined) {
      await this.#enter(execute, 'execute');
      if (
        request.op !== 'resume' ||
        !execute.whole ||
        execute.credential !== edit.credential ||
        execute.tenant !== tenant ||
        execute.repo !== repo
      )
        denied();
      if (workers === undefined)
        throw new WorkspaceError(
          'wrong_state',
          'this service has no development workers'
        );
    }
    return this.#locked(
      key,
      async () => {
        const state = await this.#open(at, id);
        for (let tries = 0; tries < APPEND_TRIES; tries++) {
          await Promise.all([
            this.#syncMembers(state),
            this.#syncJournal(state),
          ]);
          if (!this.#access(edit, state).owner)
            throw new WorkspaceError(
              'not_owner',
              'only the workspace owner may suspend, resume or discard it'
            );
          await this.#acknowledged(state, request.expect, 'stale_write');
          const { seq, head: previous, lifecycle, membersVersion } = state;
          // An editor can save before the resume reply arrives. File access
          // can replay that reply, but a worker must still start at the tip.
          if (
            request.op === 'resume' &&
            lifecycle?.state === 'active' &&
            execute === undefined
          ) {
            const resumed = lifecycle.checkpoint.journal.seq + 2;
            if (
              request.expect.seq === resumed - 1 ||
              request.expect.seq === resumed
            ) {
              const record = await this.#journalRecord(state, resumed);
              await this.#verifyBoundary(state, edit, 'resume', read);
              if (state.lifecycle !== lifecycle) continue;
              return structuredClone({
                ...lifecycle,
                seq: resumed,
                entry: record.id,
              });
            }
          }
          const files =
            request.op === 'discard'
              ? new Map<string, string>()
              : withOverlay(await this.#base(state), state);
          if (seq !== state.seq) continue;
          const next = nextLifecycle(state, request, files);
          const retry = next === lifecycle;
          if (next.state === 'active') {
            const { environment, revision: expected } = next.checkpoint;
            if (
              revision(files) !== expected ||
              (environment !== null &&
                files.get(environment.path) !== environment.contentId)
            )
              throw new WorkspaceError(
                'invalid_record',
                'the workspace no longer matches the suspended revision'
              );
            // A previous suspend may have committed just before cleanup failed.
            if (!retry) await workers?.release(key);
          }
          if (!retry) await options.storing?.();
          await this.#verifyBoundary(
            state,
            edit,
            retry ? 'resume' : 'append',
            read
          );
          if (execute !== undefined) await this.#authority.recheck(execute);
          if (seq !== state.seq) continue;
          let entry = previous;
          if (!retry) {
            const body: Omit<JournalEntry, 'id'> = {
              v: 3,
              workspace: id,
              seq: seq + 1,
              previous,
              kind: 'lifecycle',
              lifecycle: next,
              changes: [],
              retry: {
                id: '\0lifecycle/' + seq,
                digest: digest(
                  'thaddeus.workspace.lifecycle.v1',
                  JSON.stringify(next)
                ),
              },
              actor: actorOf(edit),
              at: this.#now(),
            };
            entry = entryId(body);
            if (
              !(await this.#append(
                state,
                { ...body, id: entry },
                edit,
                membersVersion,
                read,
                execute
              ))
            )
              continue;
          }
          if (entry === null) throw stale();
          const result = { ...next, seq: retry ? seq : seq + 1, entry };
          if (next.state === 'active' && execute === undefined)
            return structuredClone(result);
          if (state.head !== entry) throw stale();
          if (next.state !== 'active') {
            await workers?.release(key);
          } else if (
            workers !== undefined &&
            execute !== undefined &&
            read !== undefined
          ) {
            const check = async () => {
              await this.#syncJournal(state);
              if (
                state.head !== entry ||
                (await this.#served(tenant, repo)) !== at.generation
              )
                throw stale();
              await Promise.all(
                [edit, read, execute].map((auth) =>
                  this.#authority.recheck(auth)
                )
              );
            };
            await check();
            await workers.restore(
              key,
              {
                tenant,
                repo,
                workspace: id,
                entry,
                expiresAt: execute.expiresAt,
              },
              async (worker) => {
                for (const [path, contentId] of files) {
                  const bytes = await this.#openFile(
                    read,
                    tenant,
                    repo,
                    path,
                    contentId
                  );
                  // The worker may have waited for allocation or file I/O.
                  await this.#authority.recheck(execute);
                  this.#authority.check(read);
                  await worker.write(path, bytes);
                }
                await check();
                await worker.start(
                  structuredClone(next.checkpoint.environment)
                );
                await check();
              }
            );
          }
          return structuredClone(result);
        }
        throw new WorkspaceError(
          'conflict',
          'the workspace moved during the transition'
        );
      },
      this.#lifecycleLocks
    );
  }

  // Older processes can append to v1 workspaces without recording a parent.
  // Only a scan can rule out a later key beyond an arbitrary gap there.
  async #laterEntry(meta: WorkspaceMeta, next: number): Promise<boolean> {
    const prefix =
      workspacePrefix(meta.tenant, meta.repo, meta.id) + 'journal/';
    const scan = await this.#backend.openScan(prefix);
    try {
      for (;;) {
        const page = await scan.read(PAGE_ENTRIES);
        if (page.keys.some((key) => Number(key.slice(prefix.length)) > next))
          return true;
        if (page.done) return false;
      }
    } finally {
      await scan.close();
    }
  }

  // A cached head can survive the loss of an earlier entry. Walk back from
  // that exact head in bounded groups, reading only this workspace's keys.
  async #verifyTail(
    state: State,
    kind: 'resume' | 'append' | 'checkpoint' | 'delivery' = 'resume'
  ): Promise<void> {
    const { seq, head, meta } = state;
    const { tenant, repo, id } = meta;
    let expected = head;
    // Delivery already verified the prefix for this exact pin. Recheck
    // its stored tip and the gap after it. Durable writes and resume still
    // require the entire journal to be present in authoritative storage.
    const through = kind === 'delivery' ? Math.max(0, seq - 1) : 0;
    for (let end = seq; end > through; end -= FOLD_WINDOW) {
      const entries = await Promise.all(
        Array.from({ length: Math.min(end - through, FOLD_WINDOW) }, (_, i) =>
          this.#journalRecord(state, end - i)
        )
      );
      for (const entry of entries) {
        if (entry.id !== expected)
          throw this.#changedJournal(
            state,
            'the stored workspace journal changed'
          );
        expected = entry.previous;
      }
    }

    // Before publishing a successor, record that its parent exists. A crash
    // between these creates only records an already existing fact. A lagging
    // writer can detect even several missing entries with a single lookup.
    const parent = workspacePrefix(tenant, repo, id) + 'journal-parent/';
    const next = seq + 1;
    const later =
      meta.v === 1
        ? await this.#laterEntry(meta, next)
        : (await this.#backend.get(parent + next)) !== undefined;
    if (
      later &&
      (await this.#journalRead(journalKey(tenant, repo, id, next))) ===
        undefined
    )
      throw this.#changedJournal(
        state,
        `missing journal entry ${next} before a later entry`
      );
    if (
      kind === 'append' &&
      meta.v === 2 &&
      seq > 0 &&
      !(await this.#create(parent + seq, { head }))
    ) {
      const saved = await this.#read<{ head: string }>(parent + seq);
      if (saved?.head !== head)
        throw this.#changedJournal(state, 'the journal parent changed');
    }
  }

  // A grant can change on another node while the journal is being checked.
  // Finish with fresh authority and membership before using this position.
  async #verifyBoundary(
    state: State,
    authorization: Authorization,
    kind: 'resume' | 'append' | 'checkpoint',
    read?: Authorization
  ): Promise<void> {
    const members = state.membersVersion;
    await this.#verifyTail(state, kind);
    await Promise.all([
      this.#confirmMembership(state, members),
      this.#authority.recheck(authorization),
      read === undefined ? undefined : this.#authority.recheck(read),
    ]);
  }

  // An acknowledgment names a particular history, even if a restored store
  // has since reached the same sequence. Never accept a cached tail alone.
  async #acknowledged(
    state: State,
    position: ExpectSeq,
    code: 'missing_state' | 'stale_write' = 'missing_state'
  ): Promise<void> {
    const { seq, entry } = position;
    if (entry === undefined || seq === 0) return;
    if (seq <= state.seq) {
      const record = await this.#journalRecord(state, seq);
      if (seq === state.seq && record.id !== state.head)
        throw this.#changedJournal(state, 'the stored workspace head changed');
      if (record.id === entry) return;
    }
    throw new WorkspaceError(
      code,
      'the workspace does not contain the acknowledged entry',
      {
        seq: state.seq,
        expected: seq,
      }
    );
  }

  /** Replay whole entries after the client's last durable acknowledgment. */
  async sync(
    authorization: Authorization,
    id: string,
    input: SyncInput
  ): Promise<SyncResult> {
    const { after, limit = PAGE_ENTRIES } = parseSync(input);
    const at = await this.#enter(authorization, 'read');
    const state = await this.#open(at, id);
    await this.#syncMembers(state);
    this.#access(authorization, state);
    await this.#syncLive(state);
    await this.#acknowledged(state, after);
    const { seq, head } = state;
    await this.#verifyTail(state);
    const entries: SyncEntry[] = [];
    let through = after;
    let remaining = PAGE_ENTRIES;
    while (through.seq < seq && entries.length < limit) {
      const record = await this.#journalRecord(state, through.seq + 1);
      if (record.previous !== through.entry)
        throw this.#changedJournal(
          state,
          'the replay no longer follows the acknowledged journal'
        );
      // An advance can replace the whole tree. Invalidate the listing instead
      // of reporting its empty overlay delta as a no-op.
      if (record.changes.length > remaining) break;
      const changes =
        record.baseUpdate?.state === 'advanced' ? null : record.changes;
      const position = { seq: record.seq, entry: record.id };
      entries.push({
        ...position,
        changes,
        ...(record.baseUpdate === undefined
          ? {}
          : { baseUpdate: record.baseUpdate }),
      });
      through = position;
      if (changes === null) break;
      remaining -= changes.length;
      if (remaining === 0) break;
    }
    const more = through.seq < seq;
    const next = more
      ? (await this.#journalRecord(state, through.seq + 1)).previous
      : head;
    if (next !== through.entry)
      throw this.#changedJournal(
        state,
        'the replay does not match the workspace'
      );
    await Promise.all([
      this.#syncMembers(state),
      this.#authority.recheck(authorization),
    ]);
    const access = this.#access(authorization, state);
    return {
      entries: entries.map((entry) => ({
        ...entry,
        changes: entry.changes?.filter((c) => access.allows(c.path)) ?? null,
      })),
      through,
      more,
    };
  }

  // Keep only verified ancestor IDs by version, scoped to this cutover and
  // view. Always reread the current tip and any requested historical record.
  async #deliveryHistory(at: Served, view: string) {
    const { tenant, repo } = at;
    const latest = await this.#authority.head(tenant, repo, view);
    if (latest === null) throw new WorkspaceError('not_found', 'not found');
    const stored = await this.#authority.headAt(
      tenant,
      repo,
      view,
      latest.version
    );
    if (stored?.id !== latest.id) invalid();
    const key = stateKey(at, view);
    const ids = this.#deliveryAncestry.get(key) ?? [];
    const suffix = [];
    let head = latest;
    for (;;) {
      if (ids[head.version] !== undefined) {
        if (ids[head.version] !== head.id) invalid();
        break;
      }
      suffix.push(head.id);
      if (head.version === 0) {
        if (head.previous !== null) invalid();
        break;
      }
      head = await previousHead(this.#authority, head);
    }
    // Publish only a complete chain. Another reader may have verified
    // some of the same suffix while we were reading its predecessors.
    for (let i = suffix.length - 1; i >= 0; i--) {
      const version = latest.version - i;
      if (ids[version] !== undefined && ids[version] !== suffix[i]) invalid();
      ids[version] = suffix[i];
    }
    this.#deliveryAncestry.delete(key);
    this.#deliveryAncestry.set(key, ids);
    for (const oldest of this.#deliveryAncestry.keys()) {
      if (this.#deliveryAncestry.size <= this.#maxBases) break;
      this.#deliveryAncestry.delete(oldest);
    }
    const resolve = async (version: number) => {
      if (version > latest.version) return;
      if (version === latest.version) return latest;
      const record = await this.#authority.headAt(tenant, repo, view, version);
      if (record === null || record.id !== ids[version]) invalid();
      return record;
    };
    return { resolve, latest };
  }

  // Replay into a private fold. A live overlay can advance during an await,
  // and a checkpoint may have been taken before the most recent base update.
  async #deliveryTree(at: Served, state: State, point?: CheckpointRecord) {
    const { meta } = state;
    const { resolve } = await this.#deliveryHistory(at, meta.base.view);
    const load = async (ref: WorkspaceBase) => {
      const head = await resolve(ref.version);
      if (
        head === undefined ||
        head.view !== ref.view ||
        head.id !== ref.head ||
        head.revision !== ref.revision
      )
        invalid();
      return this.#base(head);
    };
    const seq = point?.journal.seq ?? state.seq;
    const end = point === undefined ? state.head : point.journal.entry;
    if (!integer(seq)) invalid();
    const cachedEntry =
      point === undefined ? undefined : this.#checkpointFolds.get(state);
    const cached =
      point === undefined ? this.#liveFolds.get(state) : cachedEntry?.fold;
    let fold: State;
    if (cached === undefined || cached.seq > seq) {
      fold = newState(meta);
    } else {
      // Live reads recheck the selected tip at release. Check a retained
      // tip or the parent of a new suffix here before reusing its prefix.
      if (
        cached.seq > 0 &&
        (point !== undefined || cached.seq < seq) &&
        (await this.#journalRecord(state, cached.seq)).id !== cached.head
      )
        invalid();
      fold = cached.seq === seq ? cached : extendDeliveryFold(cached);
    }
    let base = await load(fold.base);
    for (let i = fold.seq + 1; i <= seq; i++) {
      const entry = await this.#journalRecord(state, i);
      for (const change of entry.changes)
        if (this.#current(fold, base, change.path) !== change.before) invalid();
      const update = entry.baseUpdate;
      if (update !== undefined) {
        const incoming = await load(update.to);
        for (const file of entry.integration?.files ?? [])
          if (
            file.base !== (base.ids.get(file.path) ?? null) ||
            file.theirs !== (incoming.ids.get(file.path) ?? null)
          )
            invalid();
        for (const file of entry.unchanged ?? [])
          if ((incoming.ids.get(file.path) ?? null) !== file.contentId)
            invalid();
        if (update.state === 'advanced') base = incoming;
      }
      this.#apply(fold, entry);
      if (update !== undefined)
        for (const [path, file] of fold.overlay)
          if (file.base !== (base.ids.get(path) ?? null)) invalid();
    }
    if (fold.head !== end) invalid();
    if (point !== undefined) {
      // Skip full-tree revision re-hashing on warm hits when this exact
      // checkpoint id and base revision were already verified against this fold.
      const verifiedHit =
        fold === cached &&
        cachedEntry !== undefined &&
        cachedEntry.checkpointId === point.id &&
        cachedEntry.baseRevision === base.revision &&
        base.revision === point.base.revision;
      if (!verifiedHit) {
        this.#verifyCheckpointState(fold, base, point);
        fold.retries.clear();
        this.#checkpointFolds.set(state, {
          fold,
          checkpointId: point.id,
          baseRevision: base.revision,
        });
      }
    } else if (fold !== cached) {
      // Only writers consult the retry index. Keep no per-write history.
      fold.retries.clear();
      this.#liveFolds.set(state, fold);
    }
    return { fold, base };
  }

  async #deliveryAccess(
    at: Served,
    read: Authorization,
    id: string,
    exact: boolean
  ) {
    const state = await this.#open(at, id);
    await this.#syncMembers(state);
    const access = this.#access(read, state);
    if (exact)
      for (const path of read.paths) this.#within(access, path, 'read');
    return { state, access, members: state.membersVersion };
  }

  // Re-read mutable inputs after buffering. Revocations acknowledged by
  // another node before the final recheck must stop even an all-hit read.
  async #release(at: Served, read: Authorization, pin: DeliveryPin) {
    const { tenant, repo } = at;
    if (pin[0] === 'workspace' || pin[0] === 'checkpoint') {
      const { state, members } = await this.#deliveryAccess(
        at,
        read,
        pin[1],
        false
      );
      if (pin[4] !== members) throw stale();
      if (pin[0] === 'workspace') {
        await this.#syncLive(state);
        if (state.seq !== pin[2] || state.head !== pin[3]) throw stale();
        await this.#verifyTail(state, 'delivery');
        await this.#syncLive(state);
        if (state.seq !== pin[2] || state.head !== pin[3]) throw stale();
      } else if (
        (await this.#readCheckpoint(state.meta, pin[2]))?.id !== pin[3]
      )
        throw stale();
      await this.#syncMembers(state);
      if (state.membersVersion !== members) throw stale();
    } else if (
      pin[0] === 'latest' &&
      (await this.#authority.head(tenant, repo, pin[1]))?.version !== pin[2]
    )
      throw stale();
    if ((await this.#served(tenant, repo)) !== at.generation) throw stale();
    await this.#authority.recheck(read);
    if (this.#authority.policy(tenant).version !== read.policyVersion)
      throw stale();
  }

  /** A readable listing with no cursor or revision derived from hidden files. */
  async project(
    read: Authorization,
    id: string,
    input: ProjectionInput
  ): Promise<Projection> {
    const {
      prefix = '',
      after,
      limit = CALL_FILES,
      at: requested,
      acknowledged,
    } = parseProjection(input);
    const at = await this.#enter(read, 'read');
    const { state, access, members } = await this.#deliveryAccess(
      at,
      read,
      id,
      false
    );
    await this.#syncLive(state);
    if (acknowledged !== undefined)
      await this.#acknowledged(state, acknowledged);
    const { fold, base } = await this.#deliveryTree(at, state);
    const snapshot = this.#snapshot(
      fold,
      base,
      read,
      access,
      requested === 'current'
        ? { seq: fold.seq, entry: fold.head, membersVersion: members }
        : requested,
      members
    );
    if (
      after !== undefined &&
      (!after.startsWith(prefix) ||
        !access.allows(after) ||
        this.#current(fold, base, after) === null)
    )
      malformed();
    const entries: [string, string][] = [];
    let next: string | null = null;
    for (const file of this.#walk(fold, base, { prefix, after })) {
      if (!access.allows(file.path)) continue;
      if (entries.length === limit) {
        next = entries[entries.length - 1][0];
        break;
      }
      entries.push([file.path, file.contentId]);
    }
    await this.#release(at, read, [
      'workspace',
      id,
      fold.seq,
      fold.head,
      members,
    ]);
    return { projection: 'delivery-v1', at: snapshot, entries, next };
  }

  async #selection(
    at: Served,
    read: Authorization,
    target: DeliveryTarget
  ): Promise<{ pin: DeliveryPin; files: ReadonlyMap<string, string> }> {
    if (target[0] === 'view' || target[0] === 'latest') {
      const [kind, view, version] = target;
      const { resolve, latest } = await this.#deliveryHistory(at, view);
      if (kind === 'latest' && version !== null && version !== latest.version)
        throw stale();
      const head = await resolve(version ?? latest.version);
      if (head === undefined)
        throw new WorkspaceError('not_found', 'not found');
      return {
        pin: [kind, view, head.version],
        files: (await this.#base(head)).ids,
      };
    }
    const [kind, id, seq, entry, version] = target;
    const { state, members } = await this.#deliveryAccess(at, read, id, true);
    if (version !== undefined && version !== members) throw stale();
    let point: CheckpointRecord | undefined;
    let pin: DeliveryPin;
    if (kind === 'workspace') {
      await this.#syncLive(state);
      if (seq !== state.seq || entry !== state.head) throw stale();
      pin = [kind, id, seq, entry, members];
    } else {
      point = await this.#readCheckpoint(state.meta, seq);
      if (point === undefined)
        throw new WorkspaceError('not_found', 'not found');
      if (entry !== undefined && point.id !== entry) throw stale();
      pin = ['checkpoint', id, seq, point.id, members];
    }
    const { fold, base } = await this.#deliveryTree(at, state, point);
    if (kind === 'workspace' && (fold.seq !== seq || fold.head !== entry))
      throw stale();
    // A manifest needs at most one batch, even on a large base.
    const files = new Map<string, string>();
    for (const path of read.paths) {
      const content = this.#current(fold, base, path);
      if (content !== null) files.set(path, content);
    }
    return { pin, files };
  }

  /** Serve only paths signed by this reader. A manifest never grants access. */
  async delivery(
    read: Authorization,
    target: DeliveryTarget,
    nonce: string,
    objects?: ObjectRequest
  ): Promise<Uint8Array> {
    const at = await this.#enter(read, 'read');
    const { pin, files } = await this.#selection(at, read, target);
    const rows = await this.#delivery.rows(
      this.#backend,
      read,
      at.generation,
      files
    );
    const manifest: Manifest = [
      1,
      this.#authority.did,
      at.tenant,
      at.repo,
      at.generation,
      read.principal,
      read.subject,
      read.policyVersion,
      pin,
      selectionRevision(rows),
      rows,
    ];
    const id = manifestId(manifest);
    if (objects !== undefined && objects.id !== id) throw stale();
    const result =
      objects === undefined
        ? {
            manifest,
            id,
            signature: await this.#authority.signDeliveryReceipt(
              read,
              id,
              nonce
            ),
          }
        : {
            id,
            parts: await this.#delivery.parts(
              this.#backend,
              this.#custody,
              read,
              at.generation,
              rows,
              objects
            ),
          };
    const reply = new TextEncoder().encode(JSON.stringify(result));
    await this.#release(at, read, pin);
    return reply;
  }

  // Every page and object must come from the same readable tree. A path
  // grant must never expose the revision hash of the hidden files.
  #snapshot(
    state: State,
    base: BaseTree,
    authorization: Authorization,
    access: Access,
    at: NonNullable<FilesInput['at']>,
    membersVersion = state.membersVersion
  ): Snapshot {
    const { seq, head: entry } = state;
    if (
      at.seq !== seq ||
      at.entry !== entry ||
      at.membersVersion !== membersVersion
    )
      throw stale();
    // Retain a revision for this visibility on the fold, never the reader's
    // membership or the decision to grant access. Each page rechecks both.
    const key = digest(
      'thaddeus.workspace.visibility.v1',
      JSON.stringify([
        authorization.paths,
        authorization.except,
        authorization.symbols,
        access.member,
        membersVersion,
      ])
    );
    if (state.revision?.key !== key || state.revision.entry !== entry) {
      const files = [...this.#walk(state, base, {})].filter((f) =>
        access.allows(f.path)
      );
      state.revision = { key, entry, id: revisionId(files) };
    }
    const revision = state.revision.id;
    if (at.revision !== undefined && at.revision !== revision) throw stale();
    return { seq, entry, membersVersion, revision };
  }

  // Verify a replayed workspace state against a checkpoint's journal position,
  // pinned base, complete change list and full-tree revision before reading bytes.
  #verifyCheckpointState(
    state: State,
    base: BaseTree,
    checkpoint: CheckpointRecord
  ): void {
    const paths = this.#changedPaths(state);
    const { changes } = checkpoint;
    if (
      state.seq !== checkpoint.journal.seq ||
      state.head !== checkpoint.journal.entry ||
      state.base.view !== checkpoint.base.view ||
      state.base.version !== checkpoint.base.version ||
      state.base.head !== checkpoint.base.head ||
      state.base.revision !== checkpoint.base.revision ||
      base.revision !== checkpoint.base.revision ||
      paths.length !== changes.length ||
      changes.some(({ path, before, after }, i) => {
        const file = state.overlay.get(path);
        return (
          paths[i] !== path ||
          (base.ids.get(path) ?? null) !== before ||
          file?.base !== before ||
          file.now !== after
        );
      }) ||
      revisionId(contentOf(base, changes)) !== checkpoint.revision
    ) {
      throw new WorkspaceError(
        'invalid_record',
        'the checkpoint revision does not match the journal'
      );
    }
  }

  /**
   * Read-only lookup, file reads, listings and literal text search pinned to an
   * immutable checkpoint. Verifies the checkpoint record, signed base and journal
   * replay before returning any metadata or file bytes, and rechecks current
   * access and membership before opening bytes and before returning a page.
   */
  async snapshot(
    authorization: Authorization,
    id: string,
    input: SnapshotInput
  ): Promise<SnapshotLookupResult | ReadResult | FilesResult | QueryResult> {
    const request = parseSnapshot(input);
    const at = await this.#enter(authorization, 'read');
    const { tenant, repo } = at;
    const policy = this.#authority.policy(tenant).version;
    const state = await this.#open(at, id);
    await this.#syncMembers(state);
    const members = state.membersVersion;
    const initialAccess = this.#access(authorization, state);
    if (request.op === 'read') {
      for (const file of request.files)
        this.#within(initialAccess, file.path, 'read');
    }
    let checkpoint: CheckpointRecord;
    if (typeof request.checkpoint === 'number') {
      const record = await this.#readCheckpoint(state.meta, request.checkpoint);
      if (record === undefined) {
        throw new WorkspaceError(
          'unknown_checkpoint',
          `this workspace has no checkpoint ${request.checkpoint}`
        );
      }
      checkpoint = record;
    } else {
      await this.#syncCheckpointsOnly(state);
      checkpoint = this.#checkpointOf(state, request.checkpoint);
    }
    const { fold, base } = await this.#deliveryTree(at, state, checkpoint);
    if (
      request.checkpointId !== undefined &&
      checkpoint.id !== request.checkpointId
    ) {
      throw stale();
    }
    const confirm = async (): Promise<Access> => {
      await this.#syncMembers(state);
      const currentAccess = this.#access(authorization, state);
      if (request.op === 'read') {
        for (const file of request.files)
          this.#within(currentAccess, file.path, 'read');
      }
      if (
        state.membersVersion !== members ||
        (await this.#served(tenant, repo)) !== at.generation
      )
        throw stale();
      if (
        (await this.#readCheckpoint(state.meta, checkpoint.seq))?.id !==
        checkpoint.id
      ) {
        throw new WorkspaceError(
          'invalid_record',
          'the stored checkpoint changed'
        );
      }
      await this.#authority.recheck(authorization);
      if (this.#authority.policy(tenant).version !== policy) throw stale();
      return currentAccess;
    };
    const checkedAccess = await confirm();
    switch (request.op) {
      case 'lookup':
        return structuredClone({
          workspace: id,
          base: checkpoint.base,
          at: checkpoint.journal,
          checkpoint: {
            seq: checkpoint.seq,
            id: checkpoint.id,
            name: checkpoint.name,
            revision: checkpoint.revision,
          },
        });
      case 'read': {
        const files = await this.#readFiles(
          authorization,
          tenant,
          repo,
          fold,
          base,
          request.files
        );
        await confirm();
        return { seq: checkpoint.journal.seq, files };
      }
      case 'list': {
        const { entries, next } = this.#listFiles(
          fold,
          base,
          checkedAccess,
          request
        );
        return { seq: checkpoint.journal.seq, entries, next };
      }
      case 'grep': {
        const result = await this.#scan(
          authorization,
          base,
          checkedAccess,
          request,
          fold
        );
        await confirm();
        return result;
      }
    }
  }

  #listFiles(
    state: State,
    base: BaseTree,
    access: Access,
    request: Pick<FilesInput, 'prefix' | 'after' | 'limit'>
  ): { entries: FileEntry[]; next: PageCursor | null } {
    const limit = request.limit ?? PAGE_ENTRIES;
    const entries: FileEntry[] = [];
    let next: PageCursor | null = null;
    let inspected = 0;
    const walk = this.#walk(state, base, {
      ...(request.prefix === undefined ? {} : { prefix: request.prefix }),
      ...(request.after === undefined
        ? {}
        : { after: pathAt(base, request.after, state) }),
    });
    for (const file of walk) {
      inspected += 1;
      const allowed = access.allows(file.path);
      if (allowed) {
        entries.push({
          path: file.path,
          contentId: file.contentId,
          changed: file.changed,
        });
      }
      if (entries.length < limit && inspected < this.#inspect) continue;
      // The page is full. It ends at the first path it can go on from
      // without naming one the caller may not read (see endsAt).
      const end = endsAt(file.path, allowed, file.index, state);
      if (end === null) continue;
      // Only when the walk has a file left: a page that ends with the last
      // file names no next page.
      if (walk.next().done !== true) next = end;
      break;
    }
    return { entries, next };
  }

  /**
   * The files of a workspace in path order, a page at a time: the base's
   * files with the workspace's own changes over them. Paths the caller may
   * not read are left out. A page looks at no more than PAGE_INSPECT paths,
   * so it can be short and still name a next page.
   */
  async files(
    authorization: Authorization,
    id: string,
    input: FilesInput = {}
  ): Promise<FilesResult> {
    const request = parseFiles(input);
    const at = await this.#enter(authorization, 'read');
    const state = await this.#open(at, id);
    await this.#sync(state, true);
    // The caller's access is settled before the base is loaded, so a key
    // that cannot reach the workspace costs the service no revision.
    this.#access(authorization, state);
    const base = await this.#base(state);
    const access = this.#access(authorization, state);
    const snapshot =
      request.at === undefined
        ? undefined
        : this.#snapshot(state, base, authorization, access, request.at);
    const { entries, next } = this.#listFiles(state, base, access, request);
    if (snapshot === undefined) return { seq: state.seq, entries, next };
    await this.#verifyBoundary(state, authorization, 'resume');
    return { seq: snapshot.seq, at: snapshot, entries, next };
  }

  /**
   * The paths a workspace changed against its base, in path order, with the
   * content id on each side. This is all a workspace stores of its own.
   * Changed paths the caller may not read are counted in `hidden`.
   */
  async changes(
    authorization: Authorization,
    id: string,
    input: ChangesInput = {}
  ): Promise<ChangesResult> {
    const request = parseChanges(input);
    const at = await this.#enter(authorization, 'read');
    const state = await this.#open(at, id);
    await this.#sync(state, true);
    this.#access(authorization, state);
    // A page that can reach its inspection bound may end at a path the
    // caller may not read, and then names that path's place in the base.
    // Only such a page, or one that starts from such a place, needs the
    // base; a workspace with fewer changes than the bound never loads it.
    const base =
      typeof request.after === 'object' || state.overlay.size > this.#inspect
        ? await this.#base(state)
        : null;
    if (base !== null && base.revision !== state.base.revision) throw stale();
    // Read again after the load, which awaits, so everything below decides
    // on one state.
    const access = this.#access(authorization, state);
    const limit = request.limit ?? PAGE_ENTRIES;
    const changes: PathChange[] = [];
    let hidden = 0;
    let next: PageCursor | null = null;
    let inspected = 0;
    const paths = this.#changedPaths(state);
    const after =
      request.after === undefined
        ? undefined
        : base === null
          ? (request.after as string)
          : pathAt(base, request.after, state);
    const start = after === undefined ? 0 : seek(paths, after, false);
    for (let i = start; i < paths.length; i += 1) {
      const path = paths[i];
      const tracked = state.overlay.get(path) as Tracked;
      inspected += 1;
      const allowed = access.allows(path);
      if (allowed) {
        changes.push({ path, before: tracked.base, after: tracked.now });
      } else {
        hidden += 1;
      }
      if (changes.length < limit && inspected < this.#inspect) continue;
      // The last changed path ends the listing, with no next page.
      if (i + 1 === paths.length) break;
      // The page is full. It ends at the first path it can go on from
      // without naming one the caller may not read (see endsAt).
      const end = endsAt(
        path,
        allowed,
        base === null ? null : placeIn(base, path),
        state
      );
      if (end === null) continue;
      next = end;
      break;
    }
    return { seq: state.seq, base: state.base, changes, hidden, next };
  }

  async #readFiles(
    authorization: Authorization,
    tenant: string,
    repo: string,
    state: State,
    base: BaseTree,
    requests: readonly FileRequest[]
  ): Promise<FileContent[]> {
    // Every content id is taken here, before the first file is opened, so a
    // write that commits meanwhile cannot make one answer mix two states.
    const wanted = requests.map((file) => ({
      ...file,
      contentId: this.#current(state, base, file.path),
    }));
    const files: FileContent[] = [];
    let left = CALL_BYTES;
    for (const file of wanted) {
      const offset = file.offset ?? 0;
      if (file.contentId === null) {
        files.push({
          path: file.path,
          contentId: null,
          size: null,
          offset,
          bytes: null,
          deferred: false,
        });
        continue;
      }
      if (left === 0) {
        files.push({
          path: file.path,
          contentId: file.contentId,
          size: null,
          offset,
          bytes: null,
          deferred: true,
        });
        continue;
      }
      const whole = await this.#openFile(
        authorization,
        tenant,
        repo,
        file.path,
        file.contentId
      );
      const end = Math.min(
        whole.length,
        offset + Math.min(file.length ?? whole.length, left)
      );
      const bytes = whole.slice(Math.min(offset, whole.length), end);
      left -= bytes.length;
      files.push({
        path: file.path,
        contentId: file.contentId,
        size: whole.length,
        offset,
        bytes,
        deferred: false,
      });
    }
    return files;
  }

  /**
   * Reads files of a workspace, each opened through key custody and checked
   * against its content id. A path the workspace did not change is read from
   * the base's sealed file. One call answers at most CALL_BYTES: a file is
   * cut short there, and the files after it come back `deferred`.
   */
  async read(
    authorization: Authorization,
    id: string,
    input: ReadInput
  ): Promise<ReadResult> {
    const request = parseRead(input);
    const at = await this.#enter(authorization, 'read');
    const { tenant, repo } = at;
    const state = await this.#open(at, id);
    await this.#sync(state, true);
    // The caller's access is settled before the base is loaded, so a key
    // that cannot reach the workspace costs the service no revision.
    this.#access(authorization, state);
    const base = await this.#base(state);
    const access = this.#access(authorization, state);
    const snapshot =
      request.at === undefined
        ? undefined
        : this.#snapshot(state, base, authorization, access, request.at);
    for (const file of request.files) this.#within(access, file.path, 'read');
    const seq = state.seq;
    const files = await this.#readFiles(
      authorization,
      tenant,
      repo,
      state,
      base,
      request.files
    );
    if (snapshot === undefined) return { seq, files };
    await this.#verifyBoundary(state, authorization, 'resume');
    if (snapshot.membersVersion !== state.membersVersion) throw stale();
    return { seq, at: snapshot, files };
  }

  /**
   * Commits file edits as one transaction under an `edit` authorization:
   * every edit applies or none does. New content is sealed under the
   * repository's content names first; the journal entry that refers to it is
   * created last, and the call returns once it exists. Sent again with the
   * same retry id, the request answers from the entry it committed. A write
   * sent as an autosave batch commits only as the next batch of its client,
   * and its entry records the batch.
   */
  async write(
    authorization: Authorization,
    id: string,
    input: WriteInput,
    options: StoringOptions = {}
  ): Promise<WriteResult> {
    const request = parseWrite(input);
    const at = await this.#enter(authorization, 'edit');
    const { tenant, repo } = at;
    let carried = 0;
    for (const edit of request.edits) {
      if (edit.kind === 'write') carried += edit.bytes.length;
    }
    if (carried > CALL_BYTES) {
      throw new WorkspaceError(
        'too_large',
        `a write carries at most ${CALL_BYTES} bytes of files`,
        { limit: CALL_BYTES }
      );
    }
    // The call keeps its own copy of the bytes it was given, so the bytes
    // it seals are the ones it hashed, whatever the caller does with its
    // array while the call awaits.
    const planned = request.edits.map((edit) => {
      const bytes = edit.kind === 'write' ? edit.bytes.slice() : null;
      return {
        edit,
        bytes,
        contentId: bytes === null ? null : address(bytes),
      };
    });
    // A batch is hashed only when the write carries one, so a write without
    // one keeps the digest it had before batches existed, and the retry of
    // a write committed then still matches.
    const requestDigest = digest(
      'thaddeus.workspace.write.v1',
      JSON.stringify([
        request.expect?.seq ?? null,
        planned.map(({ edit, contentId }) => [
          edit.kind,
          edit.path,
          contentId,
          edit.expect === undefined ? 'any' : edit.expect,
        ]),
        ...(request.batch === undefined
          ? []
          : [[request.batch.client, request.batch.seq]]),
      ])
    );
    const sealed = new Set<string>();
    // What each path holds once this write commits.
    const wanted = new Map<string, string | null>(
      planned.map(({ edit, contentId }) => [edit.path, contentId])
    );
    return this.#commit(
      authorization,
      at,
      id,
      'write',
      { id: request.retry, digest: requestDigest },
      request.batch,
      request.expect,
      request.edits.map((edit) => ({ path: edit.path, expect: edit.expect })),
      async (state, base) => {
        const fresh = planned.filter(
          ({ edit, contentId }) =>
            contentId !== null &&
            contentId !== this.#current(state, base, edit.path) &&
            !sealed.has(`${edit.path}\0${contentId}`)
        );
        await pooled(fresh, FILE_POOL, async ({ edit, bytes, contentId }) => {
          if (bytes === null || contentId === null) return;
          await this.#seal(
            authorization,
            tenant,
            repo,
            edit.path,
            contentId,
            bytes
          );
          sealed.add(`${edit.path}\0${contentId}`);
        });
        return wanted;
      },
      options.storing
    );
  }

  /**
   * Applies text edits to files the service reads itself, as one
   * transaction. Each file is opened under `read`, the caller's second
   * authorization, edited in memory and sealed under `authorization`, so
   * the request carries the change and never the file. An edit whose text
   * is not found, or found more than once without `all`, refuses the whole
   * transaction with `patch_failed`.
   */
  async patch(
    authorization: Authorization,
    read: Authorization,
    id: string,
    input: PatchInput,
    options: StoringOptions = {}
  ): Promise<WriteResult> {
    const request = parsePatch(input);
    const at = await this.#enter(authorization, 'edit');
    const { tenant, repo } = at;
    await this.#enter(read, 'read');
    if (
      read.tenant !== tenant ||
      read.repo !== repo ||
      read.credential !== authorization.credential
    ) {
      throw new WorkspaceError(
        'scope_denied',
        'the read proof of a patch must come from the same credential'
      );
    }
    const requestDigest = digest(
      'thaddeus.workspace.patch.v1',
      JSON.stringify([
        request.expect?.seq ?? null,
        request.files.map((file) => [
          file.path,
          file.expect ?? 'any',
          file.edits.map((e) => [e.find, e.replace, e.all === true]),
        ]),
      ])
    );
    // What each file became, by the content it was built from, so a
    // transaction that starts over only redoes the files that moved.
    const built = new Map<string, string>();
    return this.#commit(
      authorization,
      at,
      id,
      'patch',
      { id: request.retry, digest: requestDigest },
      undefined,
      request.expect,
      request.files.map((file) => ({ path: file.path, expect: file.expect })),
      async (state, base) => {
        const reader = this.#access(read, state);
        for (const file of request.files) {
          this.#within(reader, file.path, 'read');
        }
        const sources = request.files.map((file) => ({
          file,
          from: this.#current(state, base, file.path),
        }));
        const after = new Map<string, string | null>();
        // The bytes this attempt opens. One file is held at a time, so the
        // bound is on the work of an attempt, and an attempt that starts
        // over opens again only the files another transaction changed.
        let opened = 0;
        for (const { file, from } of sources) {
          if (from === null) {
            throw new WorkspaceError(
              'patch_failed',
              `${file.path} holds no file to edit`,
              { path: file.path, reason: 'missing' }
            );
          }
          const known = built.get(`${file.path}\0${from}`);
          if (known !== undefined) {
            after.set(file.path, known);
            continue;
          }
          // The size is read from the file's facts first, so a file over
          // the bound is refused without its content being read. A file
          // sealed before facts were recorded has none; its content record
          // states its size, and #openFile refuses it before decrypting.
          const facts = await this.#read<StoredFacts>(
            factsKey(tenant, repo, { path: file.path, contentId: from })
          );
          if (facts !== undefined && facts.size > FILE_BYTES) {
            throw new WorkspaceError(
              'too_large',
              `${file.path} is over ${FILE_BYTES} bytes, too large to patch`,
              { path: file.path, limit: FILE_BYTES }
            );
          }
          if (opened + (facts?.size ?? 0) > CALL_BYTES) {
            throw new WorkspaceError(
              'too_large',
              `a patch opens at most ${CALL_BYTES} bytes of files`,
              { limit: CALL_BYTES }
            );
          }
          const bytes = await this.#openFile(
            read,
            tenant,
            repo,
            file.path,
            from,
            Math.min(FILE_BYTES, CALL_BYTES - opened)
          );
          opened += bytes.length;
          const next = applyEdits(file.path, bytes, file.edits);
          const contentId = address(next);
          if (contentId !== from) {
            await this.#seal(
              authorization,
              tenant,
              repo,
              file.path,
              contentId,
              next
            );
          }
          built.set(`${file.path}\0${from}`, contentId);
          after.set(file.path, contentId);
        }
        return after;
      },
      options.storing,
      read
    );
  }

  /** Bind the first poll for a symbol id to the query that supplied it. */
  subscribe(
    authorization: Authorization,
    id: string,
    ...input:
      | [question: Exclude<IndexedQuery, { symbol: string }>]
      | [question: IndexedQuery, version: string]
  ): QuerySubscription {
    const query = { ...input[0] };
    let expect = input[1];
    if ('symbol' in query && expect === undefined)
      throw new WorkspaceError(
        'malformed',
        'a symbol subscription needs the version that supplied its id'
      );
    const cursor: SubscriptionCursor = {};
    return subscription(async () => {
      const result = await this.#indexed(
        authorization,
        id,
        query,
        expect,
        cursor
      );
      expect = undefined;
      return result;
    });
  }

  /**
   * Read the workspace at its current journal entry. Pass a previous version
   * id to refuse an answer from a different revision or permission set.
   */
  indexed(
    authorization: Authorization,
    id: string,
    question: IndexedQuery | RepositoryQuery,
    expect?: string
  ): Promise<IndexedResult> {
    return this.#indexed(authorization, id, { ...question }, expect);
  }

  /**
   * Search one published revision under a file read grant. Resolve the
   * signed head here so a caller cannot substitute an arbitrary revision
   * or a workspace with unlanded edits. No workspace records are written.
   */
  async searchRepository(
    authorization: Authorization,
    view: string,
    input: RepositorySearch
  ): Promise<RepositorySearchPage> {
    const {
      kind,
      text,
      at: version,
      limit = QUERY_MATCHES,
      after,
    } = parseRepositorySearch(input);
    const at = await this.#enter(authorization, 'read');
    const { tenant, repo } = at;
    const policy = this.#authority.policy(tenant).version;
    const latest = await this.#authority.head(tenant, repo, view);
    if (latest === null || (version !== undefined && version > latest.version))
      throw new WorkspaceError('unknown_base', 'unknown repository version');
    let record = latest;
    while (version !== undefined && record.version > version) {
      record = await previousHead(this.#authority, record);
    }
    const id = 'revision:' + record.id;
    const key =
      stateKey(at, id) +
      '\n' +
      JSON.stringify([authorization.paths, authorization.except]);
    // A cursor counts visible rows in one projection. A different analyzer
    // can change the order even when the revision and grant are unchanged.
    const continuation = (analyzer: QueryPage['analyzer']) => {
      const binding = (cursor: SearchCursor['cursor']) =>
        digest(
          'thaddeus.repository.search.v1',
          JSON.stringify([
            key,
            at.subject,
            policy,
            kind,
            text,
            analyzer,
            cursor,
          ])
        );
      if (after !== undefined && after.binding !== binding(after.cursor))
        throw stale();
      return (cursor: SearchCursor['cursor'] | null) =>
        cursor === null ? null : { cursor, binding: binding(cursor) };
    };
    const point = {
      view,
      version: record.version,
      revision: record.revision,
      head: latest.version,
    };
    const base = await this.#base(record);
    let result: RepositorySearchPage;
    if (kind === 'code') {
      const next = continuation(null);
      const page = await this.#scan(authorization, base, authorization, {
        text,
        limit,
        after:
          after !== undefined && !('offset' in after.cursor)
            ? after.cursor
            : undefined,
      });
      result = {
        ...point,
        kind,
        rows: page.matches,
        scanned: page.scanned,
        skipped: page.skipped ?? [],
        next: next(page.next),
      };
    } else {
      const offset =
        after !== undefined && 'offset' in after.cursor
          ? after.cursor.offset
          : 0;
      result = await this.#withIndex(at, id, key, async () => {
        const { answer, symbols, model } = await this.#querySymbols({
          authorization,
          at,
          source: record,
          base,
          access: {
            allows: (path) => authorization.allows(path),
            symbols: undefined,
          },
          slot: this.#slot(key, { published: true }),
          scoped: !authorization.whole,
          query: { kind, name: text },
          window: { limit, offset },
        });
        const next = continuation(model.analyzer);
        if (answer.kind !== 'symbols')
          throw new WorkspaceError('invalid_record', 'expected symbols');
        return structuredClone({
          ...point,
          kind,
          rows: answer.rows,
          coverage: symbols.coverage(model),
          analyzer: model.analyzer,
          completeness: 'unproven' as const,
          next: next(
            answer.truncated ? { offset: offset + answer.rows.length } : null
          ),
        });
      });
    }
    const current = await this.#enter(authorization, 'read');
    if (
      current.generation !== at.generation ||
      policy !== this.#authority.policy(tenant).version
    )
      throw stale();
    return result;
  }

  // The cursor counts only visible matches. It never authorizes a read:
  // #indexed rechecks the credential, membership and version on every page.
  async queryPage(
    authorization: Authorization,
    id: string,
    question: RepositoryQuery,
    input: QueryOptions = {}
  ): Promise<QueryPage> {
    const { query, options } = parseRepositoryQuery(question.kind, {
      ...question,
      ...input,
    });
    const { signal } = input;
    const { after, version: expect, limit = QUERY_MATCHES } = options;
    checkCancelled(signal);
    const binding = (version: string, offset: number) =>
      digest(
        'thaddeus.query.cursor.v1',
        JSON.stringify([authorization.credential, version, query, offset])
      );
    if (
      after !== undefined &&
      (expect === undefined || after.binding !== binding(expect, after.offset))
    )
      throw stale();
    const offset = after?.offset ?? 0;
    const { version, coverage, answer } = await this.#indexed(
      authorization,
      id,
      query,
      expect,
      undefined,
      { offset, limit, signal }
    ).catch((error: unknown) => {
      // The full model and journal can fail on a file this reader cannot see.
      if (
        (error instanceof WorkspaceError && error.code === 'invalid_record') ||
        (error instanceof AuthorityError && error.code === 'decrypt_failed')
      )
        throw new WorkspaceError(
          'invalid_record',
          'a repository record could not be verified'
        );
      throw error;
    });
    if (answer.kind === 'files')
      throw new WorkspaceError('malformed', 'unknown query');
    const end = offset + answer.rows.length;
    return {
      version: version.id,
      analyzer: version.analyzer,
      coverage,
      completeness: 'unproven',
      answer:
        answer.kind === 'history'
          ? {
              ...answer,
              rows: answer.rows.map((row) => ({
                ...row,
                verification:
                  row.kind === 'head'
                    ? ('service-signature' as const)
                    : ('journal-hash' as const),
              })),
            }
          : answer,
      next: answer.truncated
        ? { offset: end, binding: binding(version.id, end) }
        : null,
    };
  }

  async #indexed(
    authorization: Authorization,
    id: string,
    query: IndexedQuery | RepositoryQuery,
    expect?: string,
    cursor?: SubscriptionCursor,
    window?: QueryWindow
  ): Promise<IndexedResult> {
    const signal = window?.signal;
    const replay = cursor?.replay;
    if (cursor !== undefined) cursor.replay = undefined;
    const at = await this.#enter(authorization, 'read', 'symbols');
    const opened = await this.#open(at, id);
    const state =
      replay?.state.meta.generation === at.generation &&
      replay.state.seq > opened.seq
        ? replay.state
        : opened;
    await this.#syncMembers(state);
    const access = this.#access(authorization, state);
    const member = access.member;
    if (
      access.symbols !== undefined &&
      query.kind !== 'symbols' &&
      query.kind !== 'references' &&
      query.kind !== 'callers'
    )
      denied();
    const scoped =
      !authorization.whole ||
      (member !== null &&
        (!member.paths.includes('**') || (member.except?.length ?? 0) > 0));
    const key =
      stateKey(at, id) +
      (scoped
        ? '\n' +
          JSON.stringify([
            authorization.paths,
            authorization.except,
            member?.paths,
            member?.except,
            authorization.symbols,
          ])
        : '');
    // A different set of readable declarations can give a merged symbol
    // a different birth locator. Its old id would silently miss uses.
    if (cursor !== undefined && 'symbol' in query) {
      cursor.projection ??= key;
      if (cursor.projection !== key) throw stale();
    }
    const members = state.membersVersion;
    const policy = this.#authority.policy(at.tenant).version;
    const visibility = digest(
      'thaddeus.query.access.v1',
      JSON.stringify([key, authorization.subject, policy, members])
    );
    if (query.kind === 'semantic-diff' && scoped) denied();
    // Analysis and replay may have waited on storage or another reader.
    // Recheck the grant and membership before returning any projection.
    const confirm = async () => {
      await this.#syncMembers(state);
      const current = await this.#enter(authorization, 'read', 'symbols');
      this.#access(authorization, state);
      this.#refuseDamaged(at.tenant, at.repo, id);
      if (
        current.generation !== at.generation ||
        members !== state.membersVersion ||
        policy !== this.#authority.policy(at.tenant).version
      )
        throw stale();
      checkCancelled(signal);
    };
    if (query.kind === 'semantic-diff') {
      await this.#syncCheckpoints(state);
      const from =
        query.from === undefined ? null : this.#checkpointOf(state, query.from);
      const to = this.#checkpointOf(state, query.to);
      if (from !== null && from.journal.seq > to.journal.seq)
        throw new WorkspaceError(
          'malformed',
          'the starting checkpoint follows the end'
        );
      const adapter =
        this.#analyzerSource === undefined
          ? null
          : await this.#loadAnalyzer(this.#analyzerSource).catch(() => null);
      const pair =
        key +
        '\nreview\n' +
        JSON.stringify([from?.id, to.id, adapter?.version]);
      return this.#withIndex(at, id, pair, async () => {
        const result = await this.#semanticDiff(
          authorization,
          at,
          state,
          access,
          await this.#base(state.meta),
          this.#slot(pair),
          { from, to, adapter, policy, visibility, expect, window }
        );
        await confirm();
        return structuredClone(result);
      });
    }
    return this.#withIndex(at, id, key, async () => {
      const slot =
        query.kind === 'files'
          ? emptySlot()
          : this.#slot(key, {
              replay: replay?.key === key ? replay.slot : undefined,
            });
      const behind = () => {
        if (cursor !== undefined) cursor.replay = { key, state, slot };
        return stale('behind');
      };
      checkCancelled(signal);
      // Limit the workspace fold too. A cold read need not traverse the
      // whole journal before it can start advancing the selected index.
      await this.#sync(state, true, state.seq + this.#graphEntries);
      this.#access(authorization, state);
      if (state.membersVersion !== members) throw stale();
      const { seq, head } = state;
      const base = await this.#base(state);
      if (state.seq !== seq) throw stale();
      const nextKey = journalKey(at.tenant, at.repo, id, seq + 1);
      // The workspace fold and its indexes can be evicted separately. An
      // index ahead of a partial fold does not imply a shortened journal.
      if (seq < (slot.model?.at.seq ?? 0) || seq < (slot.history?.seq ?? 0)) {
        if ((await this.#journalRead(nextKey)) === undefined)
          throw journalChanged('the journal ends before the indexed position');
        throw behind();
      }
      if (seq > 0 && (await this.#journalRecord(state, seq)).id !== head)
        throw journalChanged(
          'the indexed journal no longer matches the workspace'
        );
      checkCancelled(signal);
      let answer: IndexedAnswer;
      let coverage: IndexedResult['coverage'] = null;
      let analyzer: IndexedResult['version']['analyzer'] = null;
      const checkedVersion = () => {
        if (state.seq !== seq) throw stale();
        // Each projection retains its own revision. File listings don't
        // occupy an index slot, so use the workspace's last listing for those.
        const memo = query.kind === 'files' ? state : slot;
        if (memo.revision?.key !== key || memo.revision.entry !== head) {
          const revision =
            seq === 0 && (!scoped || access.symbols !== undefined)
              ? state.base.revision
              : revisionId(
                  [...this.#walk(state, base, {})].filter(
                    (f) => access.symbols !== undefined || access.allows(f.path)
                  )
                );
          memo.revision = { key, entry: head, id: revision };
        }
        const position = {
          workspace: id,
          base: state.base.head,
          seq,
          entry: head,
          revision: memo.revision.id,
          access: visibility,
          analyzer,
        };
        const version = {
          ...position,
          id: digest('thaddeus.query.version.v1', JSON.stringify(position)),
        };
        if (expect !== undefined && expect !== version.id) throw stale();
        return version;
      };
      const work = { records: 0, indexedFiles: 0, parsed: 0, resolved: 0 };
      const history = async () => {
        const index = (slot.history ??= new HistoryIndex());
        const records = await this.#advanceHistory(
          state,
          index,
          access,
          !scoped,
          signal
        );
        if (records === null) throw behind();
        work.records = records;
        return index;
      };
      switch (query.kind) {
        case 'files': {
          const files = this.#walk(state, base, { prefix: query.prefix });
          function* visible() {
            for (const { path, contentId, changed } of files) {
              if (access.allows(path)) yield { path, contentId, changed };
            }
          }
          answer = { kind: 'files', ...page(visible()) };
          break;
        }
        case 'history':
        case 'ancestor':
          answer = (await history()).answer(query, window);
          break;
        case 'changed-paths':
        case 'diff': {
          // A partial fold can still reach the requested version. Once current,
          // refuse stale reads before opening either side of the comparison.
          if ((await this.#journalRead(nextKey)) !== undefined) throw behind();
          if (expect !== undefined) checkedVersion();
          const from =
            query.fromHead === undefined
              ? state.base.revision
              : (await history()).revision(query.fromHead);
          const before = await this.#base(state.meta, from);
          if (state.seq !== seq) throw stale();
          if (query.kind === 'changed-paths') {
            answer = {
              kind: query.kind,
              ...this.#differences(
                slot,
                state,
                base,
                before,
                from,
                access,
                window
              ),
            };
          } else {
            const { path } = query;
            const left = before.ids.get(path) ?? null;
            const right = this.#current(state, base, path);
            const patches = [];
            if (access.allows(path) && left !== right) {
              patches.push(
                await this.#diff(
                  authorization,
                  { path, before: left, after: right },
                  signal
                )
              );
            }
            answer = { kind: query.kind, ...page(patches, window) };
          }
          break;
        }
        case 'symbols':
        case 'callers':
        case 'references': {
          const result = await this.#querySymbols({
            authorization,
            at,
            source: state,
            base: await this.#base(state.meta),
            access,
            slot,
            scoped,
            query,
            window,
            behind,
          });
          if (access.symbols === undefined) {
            work.records = result.update.entries;
            work.parsed = result.update.parsed;
            work.resolved = result.update.resolved;
            work.indexedFiles = result.indexedFiles;
            coverage = result.symbols.coverage(result.model);
          }
          answer = result.answer;
          analyzer = result.model.analyzer;
          break;
        }
      }
      checkCancelled(signal);
      const next = await this.#journalRead(nextKey);
      await confirm();
      if (state.seq !== seq) throw stale();
      if (next !== undefined) throw behind();
      const version = checkedVersion();
      checkCancelled(signal);
      // The host may keep or mutate the result. Never hand it cached rows.
      return structuredClone({ version, answer, coverage, work });
    });
  }

  // A checkpoint pair gets its own bounded replay slot. Fork at the first
  // position, then stop at the second, even if the live index is far ahead.
  async #semanticDiff(
    authorization: Authorization,
    at: Served,
    live: State,
    access: Access,
    base: BaseTree,
    slot: GraphSlot,
    options: {
      from: CheckpointRecord | null;
      to: CheckpointRecord;
      adapter: Analyzer | null;
      policy: number;
      visibility: string;
      expect?: string;
      window?: QueryWindow;
    }
  ): Promise<IndexedResult> {
    const { from, to, adapter, policy, visibility, expect, window } = options;
    const signal = window?.signal;
    const { meta } = live;
    const review = (slot.review ??= {
      state: newState(meta),
      intent: [],
      analyzerChanged: false,
    });
    const state = review.state;
    const work = { records: 0, indexedFiles: 0, parsed: 0, resolved: 0 };
    const endpoint = (point: CheckpointRecord | null) => ({
      checkpoint: point?.id ?? null,
      journal: point?.journal ?? { seq: 0, entry: null },
      revision: point?.revision ?? meta.base.revision,
    });
    const binding: DiffBinding = {
      workspace: meta.id,
      base: meta.base,
      from: endpoint(from),
      to: endpoint(to),
      policyVersion: policy,
      analyzer: adapter?.version ?? null,
      limits: { ...DEFAULT_LIMITS, ...this.#graphLimits },
      classifier: 1,
    };
    const advance = async (
      target: DiffBinding['from'],
      checkpoint: CheckpointRecord | null
    ) => {
      checkCancelled(signal);
      const start = state.seq;
      const until = Math.min(
        target.journal.seq,
        start + this.#graphEntries - work.records
      );
      await this.#syncJournal(state, until, (entry) => {
        const recorded = entry.transaction?.analyzer;
        if (
          recorded !== undefined &&
          (recorded.family !== adapter?.version.family ||
            recorded.version !== adapter.version.version)
        )
          review.analyzerChanged = true;
        if (entry.seq > binding.from.journal.seq)
          review.intent.push(...intents(entry));
      });
      work.records += state.seq - start;
      if (state.seq < until)
        throw journalChanged('the journal ends before the checkpoint');
      if (adapter !== null && slot.stopped === null) {
        const { update } = await this.#advanceGraph(
          authorization,
          at,
          state,
          base,
          adapter,
          access,
          slot,
          'whole',
          signal
        );
        work.parsed += update.parsed;
        work.resolved += update.resolved;
      }
      if (
        state.seq < target.journal.seq ||
        (slot.model !== null &&
          slot.stopped === null &&
          slot.model.at.seq !== state.seq)
      )
        throw stale('behind');
      if (
        state.head !== target.journal.entry ||
        (state.seq > 0 &&
          (await this.#journalRecord(state, state.seq)).id !== state.head)
      )
        throw journalChanged('the checkpoint names a different journal entry');
      if (checkpoint !== null) {
        this.#verifyCheckpointState(state, await this.#base(state), checkpoint);
      }
      return slot.stopped === null ? slot.model : null;
    };
    if (review.before === undefined)
      review.before = (await advance(binding.from, from))?.fork() ?? null;
    const before = review.before;
    const after = await advance(binding.to, to);
    // Keep progress across bounded retries, but let the next comparison
    // rebuild both endpoints after a transient analyzer failure.
    if (slot.stopped?.state === 'failed') {
      slot.review = undefined;
      slot.model = null;
      slot.stopped = null;
    }
    const changes = treeChanges(
      from === null ? base : await this.#base(meta, from.base.revision),
      await this.#base(meta, to.base.revision),
      from?.changes,
      to.changes
    );
    const beforeCoverage = before === null ? null : coverageOf(before);
    const coverage = after === null ? null : coverageOf(after);
    const { analysis, rows } = comparison(
      changes,
      before,
      after,
      adapter,
      [beforeCoverage, coverage],
      review.intent,
      review.analyzerChanged
    );
    const version = {
      ...binding.to.journal,
      revision: to.revision,
      workspace: meta.id,
      base: meta.base.head,
      access: visibility,
      analyzer: binding.analyzer,
      id: digest(
        'thaddeus.semantic-diff.v1',
        JSON.stringify([
          binding,
          visibility,
          analysis,
          beforeCoverage,
          coverage,
        ])
      ),
    };
    if (expect !== undefined && expect !== version.id) throw stale();
    // Only open patches for this page. A binary or oversized input still
    // has content ids and a classification, even without a text patch.
    const slice = page(rows, window);
    const materialized: SemanticDiffRow[] = [];
    const budget = { remaining: CALL_BYTES };
    for (const row of slice.rows) {
      if (row.kind !== 'file') {
        materialized.push(row);
        continue;
      }
      if (budget.remaining < PATCH_TEXT_BYTES) break;
      try {
        const patched = {
          ...row,
          patch: await this.#diff(authorization, row, signal, budget),
        };
        // JSON escaping can exceed the page limit even for a small input.
        materialized.push(
          encoder.encode(JSON.stringify(patched)).length > CALL_BYTES
            ? row
            : patched
        );
      } catch (error) {
        if (!(error instanceof WorkspaceError && error.code === 'too_large'))
          throw error;
        materialized.push(row);
      }
    }
    const result = page(materialized, { offset: 0, limit: QUERY_MATCHES });
    return {
      version,
      coverage,
      work,
      answer: {
        kind: 'semantic-diff',
        binding,
        analysis,
        beforeCoverage,
        review: 'preserve',
        rows: result.rows,
        truncated: slice.truncated || result.rows.length < slice.rows.length,
      },
    };
  }

  // Keep the scan position private and cache only visible differences. One
  // extra match tells us a next page exists without counting hidden paths.
  #differences(
    slot: GraphSlot,
    state: State,
    base: BaseTree,
    before: BaseTree,
    from: string,
    access: Access,
    window?: QueryWindow
  ) {
    const scans = slot.comparisons?.filter((s) => s.entry === state.head) ?? [];
    let scan = scans.find((s) => s.from === from);
    if (scan === undefined) {
      const own = this.#changedPaths(state);
      const paths =
        from === state.base.revision
          ? own.values()
          : comparisonPaths(before.paths, comparisonPaths(base.paths, own));
      scan = { entry: state.head, from, paths, rows: [] };
    }
    // Retain the four most recent bases per projection so interleaved
    // retries can advance independently without pinning every old tree.
    slot.comparisons = [scan, ...scans.filter((s) => s !== scan)].slice(0, 4);
    const offset = window?.offset ?? 0;
    const end = offset + (window?.limit ?? QUERY_MATCHES);
    let inspected = 0;
    while (scan.paths !== null && scan.rows.length <= end) {
      if (inspected++ >= this.#inspect) throw stale('behind');
      const next = scan.paths.next();
      if (next.done === true) {
        scan.paths = null;
        break;
      }
      const path = next.value;
      if (!access.allows(path)) continue;
      const left = before.ids.get(path) ?? null;
      const right = this.#current(state, base, path);
      if (left !== right) scan.rows.push({ path, before: left, after: right });
    }
    return page(
      scan.rows.slice(offset, end + 1),
      window === undefined ? undefined : { ...window, offset: 0 }
    );
  }

  // Open just the requested pair, within the migration patcher's text budget.
  async #diff(
    authorization: Authorization,
    change: PathChange,
    signal?: AbortSignal,
    budget?: { remaining: number }
  ) {
    const { tenant, repo } = authorization;
    const { path } = change;
    let remaining = PATCH_TEXT_BYTES;
    const open = async (contentId: string | null) => {
      if (contentId === null) return null;
      checkCancelled(signal);
      const facts = await this.#read<StoredFacts>(
        factsKey(tenant, repo, { path, contentId })
      );
      if (facts !== undefined && facts.size > remaining)
        throw new WorkspaceError(
          'too_large',
          'the diff exceeds the input byte limit'
        );
      const bytes = await this.#openFile(
        authorization,
        tenant,
        repo,
        path,
        contentId,
        remaining
      );
      remaining -= bytes.length;
      if (budget !== undefined) budget.remaining -= bytes.length;
      return bytes;
    };
    const left = await open(change.before);
    const right = await open(change.after);
    checkCancelled(signal);
    return patchFor(path, left, right);
  }

  // Verify each link through the selected base and then along its journal.
  // Stop at the same replay budget as a graph read, retaining progress.
  async #advanceHistory(
    state: State,
    index: HistoryIndex,
    access: Access,
    whole: boolean,
    signal?: AbortSignal
  ): Promise<number | null> {
    const { tenant, repo } = state.meta;
    const target = state.seq;
    let count = 0;
    const through = async (base: WorkspaceBase) => {
      while (index.heads <= base.version) {
        checkCancelled(signal);
        if (count++ >= this.#graphEntries) return false;
        const head = await this.#authority.headAt(
          tenant,
          repo,
          base.view,
          index.heads
        );
        if (
          head === null ||
          head.previous !== index.head ||
          (head.version === base.version &&
            (head.id !== base.head || head.revision !== base.revision))
        ) {
          throw new WorkspaceError(
            'invalid_record',
            'the view history does not lead to the workspace base'
          );
        }
        // Readers know their own pinned base even when it has no paths.
        index.append(head, access.allows, whole || head.id === base.head);
      }
      return true;
    };
    if (!(await through(state.meta.base))) return null;
    while (index.seq < target) {
      checkCancelled(signal);
      if (count >= this.#graphEntries) return null;
      const entry = await this.#journalRecord(state, index.seq + 1);
      if (entry.previous !== index.entry)
        throw journalChanged(
          'the indexed journal no longer matches the workspace'
        );
      // A landing enters this workspace's history at its boundary.
      if (
        entry.baseUpdate?.state === 'advanced' &&
        !(await through(entry.baseUpdate.to))
      )
        return null;
      if (count++ >= this.#graphEntries) return null;
      index.append(entry, access.allows, whole);
    }
    if (index.seq !== state.seq) throw stale();
    if (index.entry !== state.head)
      throw journalChanged(
        'the indexed journal no longer matches the workspace'
      );
    return count;
  }

  // A structured patch waits for the exact graph, previews the ordered
  // steps off the write lock, then uses the same append as autosave. If an
  // autosave wins, the attempt under the lock recomputes from the new head.
  async transaction(
    authorization: Authorization,
    read: Authorization,
    id: string,
    input: TransactionInput,
    options: StoringOptions = {}
  ): Promise<WriteResult> {
    const {
      read: _proof,
      paths: _paths,
      except: _except,
      symbols: _symbols,
      ...request
    } = parseTransaction(input);
    const at = await this.#enter(authorization, 'edit', 'symbols');
    await this.#enter(read, 'read', 'symbols');
    if (
      read.tenant !== at.tenant ||
      read.repo !== at.repo ||
      read.credential !== authorization.credential
    )
      throw new WorkspaceError(
        'scope_denied',
        'both proofs must use the same credential'
      );
    const retry = {
      id: request.retry,
      digest: digest(
        'thaddeus.workspace.transaction.v1',
        JSON.stringify(request)
      ),
    };
    const plan = async (state: State): Promise<Prepared> => {
      const graph = await this.graph(read, id);
      const current = this.#graphs.get(stateKey(at, id))?.model;
      if (
        graph.state !== 'ready' ||
        current == null ||
        current.at.seq !== graph.at?.seq ||
        current.at.seq !== state.seq ||
        (state.seq > 0 && current.at.entry !== state.head)
      ) {
        throw new WorkspaceError(
          'graph_unavailable',
          graph.reason ?? 'refresh the workspace graph and retry'
        );
      }
      const model = current.fork();
      const access = this.#access(read, state);
      const edit = this.#access(authorization, state);
      for (const grant of [access.symbols, edit.symbols]) {
        if (grant === undefined) continue;
        if ('steps' in request)
          checkSteps(resolvedSymbols(model, grant), request.steps);
        else if ((request.generated?.length ?? 0) > 0) denied();
      }
      const { observed } = request;
      let observedRevision = state.meta.base.revision;
      let observedEntry: string | null = null;
      if (observed.seq > 0 && observed.seq <= model.at.seq) {
        const files = new Map(model.files);
        observedEntry = model.at.entry;
        for (let seq = model.at.seq; seq > observed.seq; seq--) {
          const record = await this.#journalRecord(state, seq);
          if (record.id !== observedEntry)
            throw journalChanged('the observed journal changed');
          observedEntry = record.previous;
          rewind(files, await this.#entryChanges(state, record));
        }
        observedRevision = revision(files);
      }
      if (
        observed.seq > model.at.seq ||
        observed.entry !== observedEntry ||
        observed.revision !== observedRevision
      )
        throw new WorkspaceError(
          'stale_precondition',
          'observed does not name this workspace revision',
          { observed, actual: graph.at }
        );
      let undo: JournalEntry | null = null;
      if ('revert' in request) {
        const { seq, entry } = request.revert;
        if (seq < 1 || seq > observed.seq)
          throw new WorkspaceError(
            'stale_precondition',
            'unknown entry to revert'
          );
        undo = await this.#journalRecord(state, seq);
        if (undo.id !== entry)
          throw new WorkspaceError(
            'stale_precondition',
            'wrong entry to revert'
          );
      }
      if (undo !== null) {
        for (const grant of [access.symbols, edit.symbols]) {
          if (grant === undefined) continue;
          if (undo.transaction === undefined) denied();
          checkRecord(grant, undo.transaction);
        }
      }
      const open = async (path: string, hash: string) => {
        if (access.symbols === undefined) this.#within(access, path, 'read');
        return this.#openFile(read, at.tenant, at.repo, path, hash, CALL_BYTES);
      };
      try {
        return await prepare(model, request, open, undo);
      } catch (error) {
        // A compiler error or stale locator can name a different file.
        if (access.symbols !== undefined && error instanceof WorkspaceError)
          throw new WorkspaceError(
            error.code,
            'the symbol edit could not be applied'
          );
        throw error;
      }
    };
    const state = await this.#open(at, id);
    await this.#sync(state, true);
    this.#access(authorization, state);
    const head = state.head;
    let preview: Prepared | undefined;
    if (!state.retries.has(writerKey(authorization.subject, retry.id))) {
      try {
        preview = await plan(state);
      } catch (error) {
        // A concurrent retry may have committed while this one prepared.
        await this.#sync(state, true);
        if (state.head === head) throw error;
      }
    }
    return this.#commit(
      authorization,
      at,
      id,
      'transaction',
      retry,
      undefined,
      undefined,
      [],
      async (latest) =>
        preview !== undefined && latest.head === head ? preview : plan(latest),
      options.storing,
      read
    );
  }

  /**
   * The workspace's symbol graph (THA-36): definitions, references, calls
   * and imports with stable symbol ids, bound to the journal entry, content
   * revision and analyzer version it describes, and to its coverage.
   *
   * The service keeps one model per workspace and brings it forward from
   * the journal, entry by entry, re-analyzing only what each entry can
   * affect. One call applies at most `graphEntries` entries and answers
   * `behind` when more remain. A process that starts cold rebuilds the
   * model from the base and the journal and computes the same ids.
   *
   * Only a reader of every file may see the full graph. A symbol reader
   * receives the authorized declarations after resolution on that graph.
   */
  async graph(
    authorization: Authorization,
    id: string,
    input: GraphInput = {}
  ): Promise<GraphResult> {
    const path =
      input.path === undefined ? null : exactPath('path', input.path);
    const at = await this.#enter(authorization, 'read', 'symbols');
    const key = stateKey(at, id);
    const state = await this.#open(at, id);
    await this.#sync(state, true);
    this.#access(authorization, state);
    const none = (graphState: GraphState, reason: string): GraphResult => ({
      workspace: id,
      state: graphState,
      reason,
      head: { seq: state.seq, entry: state.head },
      at: null,
      analyzer: null,
      coverage: null,
      counts: null,
      update: null,
      identity: [],
      file: null,
    });
    const source = this.#analyzerSource;
    if (source === undefined) {
      return none('unavailable', 'this service runs no analyzer');
    }
    const base = await this.#base(state);
    const access = this.#access(authorization, state);
    let hidden = 0;
    for (const file of this.#walk(state, base, {})) {
      if (access.symbols === undefined && !access.allows(file.path))
        hidden += 1;
    }
    if (hidden > 0) {
      throw new WorkspaceError(
        'scope_denied',
        `the symbol graph is built from every file of the workspace, and ${hidden} ${hidden === 1 ? 'is' : 'are'} outside the paths you may read`,
        { hidden }
      );
    }
    if (path !== null && access.symbols === undefined)
      this.#within(access, path, 'read');
    let analyzer: Analyzer;
    try {
      analyzer = await this.#loadAnalyzer(source);
    } catch (error) {
      return none(
        'failed',
        access.symbols !== undefined
          ? 'the analyzer did not load'
          : `the analyzer did not load: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    return this.#withIndex(at, id, key, async () => {
      const slot = this.#slot(key);
      const { update, steps } = await this.#advanceGraph(
        authorization,
        at,
        state,
        await this.#base(state.meta),
        analyzer,
        access,
        slot,
        'graph'
      );
      if (access.symbols !== undefined) {
        await this.#authority.recheck(authorization);
        await this.#syncMembers(state);
      }
      return this.#describeGraph(
        state,
        slot,
        update,
        analyzer,
        path,
        this.#access(authorization, state),
        steps
      );
    });
  }

  #loadAnalyzer(
    source: NonNullable<WorkspacesOptions['analyzer']>
  ): Promise<Analyzer> {
    if (this.#analyzer === undefined) {
      // A loader that throws before it returns a promise fails the same way.
      const loading = Promise.resolve().then(() =>
        typeof source === 'function' ? source() : source
      );
      this.#analyzer = loading;
      // A loader that failed is tried again by the next call.
      loading.catch(() => {
        if (this.#analyzer === loading) this.#analyzer = undefined;
      });
    }
    return this.#analyzer;
  }

  // A scoped projection shares the graph cache bound, but never a model
  // with a reader who sees a different set of files.
  async #withIndex<T>(
    at: Served,
    id: string,
    key: string,
    work: () => Promise<T>
  ): Promise<T> {
    try {
      return await this.#locked(`graph\n${key}`, () => {
        this.#refuseDamaged(at.tenant, at.repo, id);
        return work();
      });
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === 'invalid_record') {
        this.#graphs.delete(key);
      }
      if (changedJournal(error)) {
        this.#states.delete(stateKey(at, id));
        this.#damaged.add(damagedKey(at.tenant, at.repo, id));
      }
      throw error;
    }
  }

  #slot(
    key: string,
    { replay, published }: { replay?: GraphSlot; published?: boolean } = {}
  ): GraphSlot {
    const cached = this.#graphs.get(key);
    // If another reader started over after eviction, let this subscriber
    // finish its own replay without replacing the other reader's index.
    if (replay !== undefined && cached !== undefined && replay !== cached)
      return replay;
    const slot = cached ?? replay ?? emptySlot();
    if (published === true) slot.published = true;
    this.#graphs.delete(key);
    this.#graphs.set(key, slot);
    if (this.#graphs.size > this.#maxGraphs) {
      // A public search may use spare slots, but cannot evict a workspace
      // model that a transaction needs. If full, serve this search uncached.
      const entries = [...this.#graphs];
      const [oldest] =
        entries.find(([, entry]) => entry.published === true) ?? entries[0];
      this.#graphs.delete(oldest);
    }
    return slot;
  }

  // Published revisions and live workspaces use the same analyzer, scoped
  // model and postings. Only the latter can have a journal to catch up on.
  async #querySymbols(input: {
    authorization: Authorization;
    at: Served;
    source: State | ServiceHeadRecord;
    base: BaseTree;
    access: Pick<Access, 'allows' | 'symbols'>;
    slot: GraphSlot;
    scoped: boolean;
    query: SymbolQuery;
    window?: QueryWindow;
    behind?: () => WorkspaceError;
  }) {
    const {
      authorization,
      at,
      source,
      base,
      access,
      slot,
      scoped,
      query,
      window,
      behind = () => stale('behind'),
    } = input;
    if (this.#analyzerSource === undefined)
      throw new WorkspaceError(
        'index_unavailable',
        'this service runs no analyzer'
      );
    const adapter = await this.#loadAnalyzer(this.#analyzerSource).catch(() => {
      throw new WorkspaceError(
        'index_unavailable',
        'the analyzer did not load'
      );
    });
    const seq = 'meta' in source ? source.seq : 0;
    const { update } = await this.#advanceGraph(
      authorization,
      at,
      source,
      base,
      adapter,
      access,
      slot,
      scoped && access.symbols === undefined ? 'scoped' : 'whole',
      window?.signal
    );
    const model = slot.model;
    if (model === null || slot.stopped !== null)
      throw new WorkspaceError(
        'index_unavailable',
        'the analyzer could not index this revision'
      );
    if (model.at.seq !== seq) throw behind();
    if (model.bounds !== null) {
      // A later edit can bring the model back within its limits.
      if (
        'meta' in source &&
        (await this.#journalRead(
          journalKey(at.tenant, at.repo, source.meta.id, seq + 1)
        )) !== undefined
      )
        throw behind();
      throw new WorkspaceError(
        'index_unavailable',
        'the revision exceeds the analyzer limits'
      );
    }
    const symbols = (slot.symbols ??= new SymbolIndex());
    const indexedFiles = symbols.refresh(model);
    const answer = symbols.answer(model, query, access.symbols, window);
    return { answer, symbols, model, update, indexedFiles };
  }

  // Bring the model forward once for both the inspector and indexed reads.
  async #advanceGraph(
    authorization: Authorization,
    at: Served,
    source: State | ServiceHeadRecord,
    base: BaseTree,
    analyzer: Analyzer,
    access: Pick<Access, 'allows' | 'symbols'>,
    slot: GraphSlot,
    projection: 'graph' | 'whole' | 'scoped',
    signal?: AbortSignal
  ): Promise<{ update: GraphUpdate; steps: TransactionRecord['steps'] }> {
    const state = 'meta' in source ? source : undefined;
    const scoped = projection === 'scoped';
    const started = performance.now();
    const update = {
      entries: 0,
      rebuilt: false,
      parsed: 0,
      resolved: 0,
      reused: 0,
    };
    const count = (work: {
      parsed: readonly string[];
      resolved: readonly string[];
      reused: number;
    }) => {
      update.parsed += work.parsed.length;
      update.resolved += work.resolved.length;
      update.reused += work.reused;
    };
    // A file over the bound is refused by the size its facts record, before
    // its content record is fetched, as patch does; one sealed before facts
    // were recorded is refused by the size its content record states,
    // before it is decrypted. The model reports either as too large.
    const load = async (file: string, contentId: string, max: number) => {
      checkCancelled(signal);
      // A file the workspace held earlier may lie outside the caller's
      // reach even when every file it holds now does not. The refusal
      // names no path, since the caller may not know it.
      if (access.symbols === undefined && !access.allows(file)) {
        throw new WorkspaceError(
          'scope_denied',
          'the symbol graph is built through earlier files of this workspace that are outside the paths you may read'
        );
      }
      const facts = await this.#read<StoredFacts>(
        factsKey(at.tenant, at.repo, { path: file, contentId })
      );
      if (facts !== undefined && facts.size > max) return null;
      try {
        return await this.#openFile(
          authorization,
          at.tenant,
          at.repo,
          file,
          contentId,
          max
        );
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === 'too_large') {
          return null;
        }
        throw error;
      }
    };
    // A call that waited for the lock while another found the journal
    // changed is refused too.
    if (state !== undefined)
      this.#refuseDamaged(at.tenant, at.repo, state.meta.id);
    // The state this call folded before it waited for the graph lock may
    // be behind the model a call before it advanced, through another state
    // object if this one was evicted meanwhile; fold it forward first.
    if (state !== undefined && projection === 'graph')
      await this.#sync(state, true);
    const target = state?.seq ?? 0;
    let last: JournalEntry | undefined;
    // The journal is append-only: the entry a model was built to must
    // still be there, unchanged. One that is not is a damaged record, never
    // a graph built again on whatever the store holds now.
    if (state !== undefined && slot.model !== null && slot.model.at.seq > 0) {
      const built = slot.model.at;
      if (built.seq > target) {
        slot.model = null;
        throw journalChanged(
          `the journal holds ${target} entries, fewer than the symbol graph was built to`
        );
      }
      const held = await this.#journalRecord(state, built.seq);
      last = held;
      if (held.id !== built.entry) {
        slot.model = null;
        throw journalChanged(
          `the record stored as journal entry ${built.seq} is not the entry the symbol graph was built to`
        );
      }
    }
    const permanent =
      slot.stopped !== null &&
      slot.stopped.state === 'unavailable' &&
      slot.model === null;
    if (!permanent) {
      slot.stopped = null;
      // Errors from a read the model asked for reach here wrapped, so a
      // storage or custody fault is told apart from an analyzer that threw.
      const read = async (file: string, contentId: string, max: number) => {
        try {
          return await load(file, contentId, max);
        } catch (error) {
          throw new ReadFailure(error);
        }
      };
      const analyzing = async <T>(
        work: () => Promise<T>
      ): Promise<T | null> => {
        try {
          return await work();
        } catch (error) {
          if (error instanceof ReadFailure) throw error.error;
          if (error instanceof ModelLimitError) {
            slot.stopped = { state: 'unavailable', reason: error.message };
          } else {
            slot.stopped = {
              state: 'failed',
              reason: `the analyzer failed: ${error instanceof Error ? error.message : String(error)}`,
            };
          }
          return null;
        }
      };
      if (slot.model === null) {
        slot.model = await analyzing(() =>
          SemanticModel.open(
            {
              analyzer,
              partition: at.tenant,
              load: read,
              limits: this.#graphLimits,
            },
            {
              head: 'meta' in source ? source.meta.base.head : source.id,
              files: scoped
                ? [...base.ids].filter(([path]) => access.allows(path))
                : base.ids,
            }
          )
        );
        if (slot.model !== null) {
          update.rebuilt = true;
          count(slot.model.work);
        }
      }
      const model = slot.model;
      while (
        state !== undefined &&
        model !== null &&
        slot.stopped === null &&
        model.at.seq < target &&
        update.entries < this.#graphEntries
      ) {
        checkCancelled(signal);
        const seq = model.at.seq + 1;
        const entry = await this.#graphEntry(
          state,
          seq,
          seq === 1 ? null : model.at.entry,
          model.files,
          base.ids,
          scoped ? access.allows : undefined
        );
        // Read with this caller's authorization, never the one the model
        // was opened with.
        const applied = await analyzing(() =>
          model.apply(
            {
              seq,
              id: entry.id,
              changes: entry.changes,
              declared: declarations(
                entry.transaction?.steps ?? [],
                entry.transaction?.restored
              ),
            },
            read
          )
        );
        if (applied === null) break;
        if (slot.symbols !== undefined) {
          const changed = entry.changes.map((c) => c.path);
          if (model.bounds !== null || changed.includes(RULES_PATH))
            slot.symbols = undefined;
          else slot.symbols.invalidate(changed, applied.work.resolved);
        }
        last = entry;
        update.entries += 1;
        count(applied.work);
      }
      // Stopped short of the head: the next entry must follow this one, or
      // the graph was built on entries the journal no longer holds.
      if (state !== undefined && model !== null && model.at.seq < target) {
        const next = await this.#journalRecord(state, model.at.seq + 1);
        if (next.previous !== (model.at.seq === 0 ? null : model.at.entry)) {
          throw journalChanged(
            `journal entry ${model.at.seq + 1} does not follow the entry the symbol graph was built to`
          );
        }
      }
    }
    // What the journal holds now, so `ready` means the head, also when
    // another process committed while this one worked.
    if (state !== undefined && projection === 'graph')
      await this.#sync(state, true);
    const now: GraphUpdate = {
      ...update,
      ms: Math.round(performance.now() - started),
    };
    if (update.rebuilt || update.entries > 0) slot.last = now;
    const model = slot.model;
    // The graph read the journal from the store; this process folded it
    // earlier. Two entries at one sequence mean the store changed under it.
    if (
      state !== undefined &&
      model !== null &&
      model.at.seq === state.seq &&
      state.seq > 0 &&
      model.at.entry !== state.head
    ) {
      slot.model = null;
      throw journalChanged(
        `journal entry ${state.seq} is not the entry this service read before`
      );
    }
    return { update: now, steps: last?.transaction?.steps ?? [] };
  }

  #describeGraph(
    state: State,
    slot: GraphSlot,
    now: GraphUpdate,
    analyzer: Analyzer,
    path: string | null,
    access: Access,
    steps: TransactionRecord['steps']
  ): GraphResult {
    const head: GraphPosition = { seq: state.seq, entry: state.head };
    const done = slot.last ?? now;
    const model = slot.model;
    if (model === null) {
      return {
        workspace: state.meta.id,
        state: slot.stopped?.state ?? 'unavailable',
        reason:
          access.symbols !== undefined ? null : (slot.stopped?.reason ?? null),
        head,
        at: null,
        analyzer: analyzer.version,
        coverage: null,
        counts: null,
        update: access.symbols === undefined ? done : null,
        identity: [],
        file: null,
      };
    }
    // A graph behind the head describes files the workspace held then, and
    // may hold one the caller cannot read; it is answered only if not.
    let unseen = 0;
    for (const file of model.files.keys()) {
      if (access.symbols === undefined && !access.allows(file)) unseen += 1;
    }
    if (unseen > 0) {
      throw new WorkspaceError(
        'scope_denied',
        `the symbol graph describes ${model.at.seq === 0 ? 'the base' : `entry ${model.at.seq}`}, where ${unseen} ${unseen === 1 ? 'file is' : 'files are'} outside the paths you may read`,
        { hidden: unseen }
      );
    }
    const current = model.at.seq === state.seq;
    return graphOf(model, {
      access: access.symbols,
      steps,
      workspace: state.meta.id,
      state:
        slot.stopped?.state ??
        (model.bounds !== null ? 'unavailable' : current ? 'ready' : 'behind'),
      reason: slot.stopped?.reason ?? model.bounds,
      head,
      revision: revisionId(
        [...model.files].map(([file, contentId]) => ({ path: file, contentId }))
      ),
      update: done,
      path,
      allows: (file) => access.allows(file),
    });
  }

  // The journal entry at `seq`, which this process's fold has accepted
  // before: a record that is gone, does not decode or is no longer a sound
  // entry of that place shows the journal changed since.
  async #journalRecord(state: State, seq: number): Promise<JournalEntry> {
    const { tenant, repo, id } = state.meta;
    const read = await this.#journalRead(journalKey(tenant, repo, id, seq));
    const entry = read === DAMAGED ? undefined : (read as JournalEntry);
    try {
      if (
        entry !== undefined &&
        entry !== null &&
        typeof entry === 'object' &&
        entry.v === journalVersion(entry) &&
        entry.seq === seq &&
        (entry.kind === 'write' ||
          entry.kind === 'patch' ||
          entry.kind === 'update-base' ||
          entry.kind === 'lifecycle') &&
        !('requestedBy' in entry) &&
        (entry.previous === null || typeof entry.previous === 'string')
      ) {
        const { id: entryHash, ...body } = entry;
        if (entry.workspace === id && entryId(body) === entryHash) return entry;
      }
    } catch (error) {
      // A field of the wrong shape fails while the id is worked out.
      if (!(error instanceof TypeError)) throw error;
    }
    throw this.#changedJournal(
      state,
      read === undefined
        ? `the journal no longer holds entry ${seq}, which this service read before`
        : `the record stored as journal entry ${seq} is not the entry this service read before`
    );
  }

  // Expand shared changes only when replaying file history. A dirty path
  // already equal to the incoming file did not change at this boundary.
  async #entryChanges(
    state: State,
    entry: JournalEntry
  ): Promise<readonly PathChange[]> {
    const update = entry.baseUpdate;
    if (update?.state !== 'advanced') return entry.changes;
    const clean = new Set(entry.unchanged?.map((c) => c.path));
    const files = entry.integration?.files ?? [];
    return treeChanges(
      await this.#base(state.meta, update.from.revision),
      await this.#base(state.meta, update.to.revision),
      files.map((f) => ({ path: f.path, before: f.base, after: f.ours })),
      files.map((f) => ({
        path: f.path,
        before: f.theirs,
        after: f.result?.contentId ?? null,
      }))
    ).filter((c) => !clean.has(c.path));
  }

  // One journal entry, read for the graph, checked to be the entry its place
  // calls for and to change files from what the graph holds before it.
  async #graphEntry(
    state: State,
    seq: number,
    previous: string | null,
    files: ReadonlyMap<string, string>,
    base: ReadonlyMap<string, string>,
    allows?: (path: string) => boolean
  ): Promise<JournalEntry> {
    // Every entry replayed is one this process's fold accepted, so a
    // record that fails a check the fold made has changed since: one that
    // no longer reads as a sound entry of this place, no longer follows the
    // one replayed before it, names paths the fold would refuse, or starts
    // a path an earlier entry changed from content the workspace did not
    // hold there. Only a change that starts a path still as the base has it
    // was never checked by the fold, which does not read the base: that
    // record is damaged, with no sign it changed.
    const entry = await this.#journalRecord(state, seq);
    if (entry.previous !== previous) {
      throw journalChanged(
        `journal entry ${seq} does not follow the entry read before it`
      );
    }
    if (!changesFit(entry.changes)) {
      throw journalChanged(
        `the record stored as journal entry ${seq} is not the entry this service read before`
      );
    }
    // Every change is looked at before answering, so which of them comes
    // first never decides between the two.
    const all = await this.#entryChanges(state, entry);
    const changes =
      allows === undefined ? all : all.filter((c) => allows(c.path));
    const misfits = changes.filter(
      (c) => (files.get(c.path) ?? null) !== c.before
    );
    const changed = misfits.find(
      (c) => (files.get(c.path) ?? null) !== (base.get(c.path) ?? null)
    );
    if (changed !== undefined) {
      throw journalChanged(
        `journal entry ${seq} changes ${changed.path} from content the workspace did not hold when this service read it`
      );
    }
    if (misfits.length > 0) {
      throw new WorkspaceError(
        'invalid_record',
        `the record stored as journal entry ${seq} is not that entry`
      );
    }
    return { ...entry, changes };
  }

  /**
   * Finds lines that hold `text` in a workspace's files, in path order, a
   * page at a time. One call opens at most CALL_FILES files and CALL_BYTES
   * of them and answers at most QUERY_MATCHES lines, then names where the
   * next page starts. The text is matched as it stands; binary files are
   * skipped.
   */
  async query(
    authorization: Authorization,
    id: string,
    input: QueryInput
  ): Promise<QueryResult> {
    const request = parseQuery(input);
    const at = await this.#enter(authorization, 'read');
    const state = await this.#open(at, id);
    await this.#sync(state, true);
    // The caller's access is settled before the base is loaded, so a key
    // that cannot reach the workspace costs the service no revision.
    this.#access(authorization, state);
    const base = await this.#base(state);
    const access = this.#access(authorization, state);
    return this.#scan(authorization, base, access, request, state);
  }

  // At a published revision there is no overlay or workspace membership.
  async #scan(
    authorization: Authorization,
    base: BaseTree,
    access: Pick<Access, 'allows'>,
    request: QueryInput,
    state?: State
  ): Promise<QueryResult> {
    const { tenant, repo } = authorization;
    const limit = request.limit ?? QUERY_MATCHES;
    const seq = state?.seq ?? 0;
    // Where the page starts: after a path, or inside it when the cursor
    // names a line.
    const resume =
      request.after === undefined
        ? undefined
        : 'position' in request.after
          ? { path: pathAt(base, request.after, state), line: undefined }
          : { path: request.after.path, line: request.after.line };
    // The files this page may open, taken at one sequence before any is
    // opened. `stopped` is where the walk stopped at a bound with files
    // left, null when it reached the last file.
    const candidates: Walked[] = [];
    let inspected = 0;
    let stopped: QueryCursor | null = null;
    const walk = this.#walk(state, base, {
      ...(request.prefix === undefined ? {} : { prefix: request.prefix }),
      ...(resume === undefined ? {} : { after: resume.path }),
      // A cursor with a line goes on inside that file.
      inclusive: resume?.line !== undefined,
    });
    for (const file of walk) {
      inspected += 1;
      const allowed = access.allows(file.path);
      if (allowed) candidates.push(file);
      if (candidates.length < CALL_FILES && inspected < this.#inspect) continue;
      // The walk is at a bound. It stops at the first path the next page
      // can go on from without naming one the caller may not read (see
      // endsAt), and there is a next page only when it has a file left.
      const end = endsAt(file.path, allowed, file.index, state);
      if (end === null) continue;
      if (walk.next().done !== true) {
        stopped = typeof end === 'string' ? { path: end } : end;
      }
      break;
    }
    const needle =
      request.ignoreCase === true ? request.text.toLowerCase() : request.text;
    const matches: QueryMatch[] = [];
    let files = 0;
    let bytes = 0;
    const skipped: string[] = [];
    for (const [index, file] of candidates.entries()) {
      // The page ends before a file that does not fit what is left of its
      // byte budget, and the next page starts with that file.
      const pageEndsHere = (): QueryResult =>
        this.#queried(
          seq,
          matches,
          files,
          bytes,
          { path: candidates[index - 1].path },
          skipped
        );
      if (bytes >= CALL_BYTES) return pageEndsHere();
      let content: Uint8Array;
      try {
        content = await this.#openFile(
          authorization,
          tenant,
          repo,
          file.path,
          file.contentId,
          CALL_BYTES - bytes
        );
      } catch (error) {
        if (!(error instanceof WorkspaceError) || error.code !== 'too_large') {
          throw error;
        }
        if (bytes > 0) return pageEndsHere();
        // It holds more than a whole page opens, so no page can search it.
        skipped.push(file.path);
        continue;
      }
      files += 1;
      bytes += content.length;
      if (fileFacts(content).binary) continue;
      const lines = new TextDecoder().decode(content).split('\n');
      const from =
        resume?.path === file.path && resume.line !== undefined
          ? resume.line
          : 0;
      for (let i = from; i < lines.length; i += 1) {
        const line = lines[i];
        const column = (
          request.ignoreCase === true ? line.toLowerCase() : line
        ).indexOf(needle);
        if (column === -1) continue;
        // Published search shows a preview around a late match. Workspace
        // queries keep returning the start of the line as before.
        const offset =
          state === undefined && column + needle.length > QUERY_LINE
            ? column - Math.max(0, Math.floor((QUERY_LINE - needle.length) / 2))
            : 0;
        matches.push({
          path: file.path,
          line: i + 1,
          column: column + 1,
          ...(offset === 0 ? {} : { textOffset: offset }),
          text: line.slice(offset, offset + QUERY_LINE),
        });
        if (matches.length === limit) {
          return this.#queried(
            seq,
            matches,
            files,
            bytes,
            { path: file.path, line: i + 1 },
            skipped
          );
        }
      }
    }
    return this.#queried(seq, matches, files, bytes, stopped, skipped);
  }

  /** Who a workspace is shared with, for its owner and its members. */
  async members(
    authorization: Authorization,
    id: string,
    input: MembersInput = {}
  ): Promise<MembersResult> {
    parseCovered(input);
    const at = await this.#enter(authorization, 'read');
    const state = await this.#open(at, id);
    await this.#sync(state, false);
    this.#access(authorization, state);
    return this.#membership(state);
  }

  /**
   * Replaces who a workspace is shared with, for its owner, under an `edit`
   * authorization. The change names the membership version it replaces and
   * is refused as stale when another change got there first. It takes
   * effect for every call that starts after it returns, in any process.
   */
  async share(
    authorization: Authorization,
    id: string,
    input: ShareInput,
    options: StoringOptions = {}
  ): Promise<MembersResult> {
    const request = parseShare(input);
    const at = await this.#enter(authorization, 'edit');
    const { tenant, repo } = at;
    return this.#locked(stateKey(at, id), async () => {
      const state = await this.#open(at, id);
      await this.#sync(state, false);
      const access = this.#access(authorization, state);
      if (!access.owner) {
        throw new WorkspaceError(
          'not_owner',
          'only the key that created a workspace changes who it is shared with'
        );
      }
      if (request.members.some((m) => m.did === state.meta.owner.subject)) {
        throw new WorkspaceError(
          'malformed',
          'the owner is not listed as a member'
        );
      }
      const wanted = JSON.stringify(request.members);
      const same = (): boolean =>
        state.membersVersion === request.expectedVersion + 1 &&
        state.membersBy === authorization.subject &&
        JSON.stringify(state.members) === wanted;
      // The index is what `list` reads. It is written after the change and
      // again by every retry of it, so a change whose index writes failed is
      // repaired by sending it again.
      const index = (): Promise<unknown> =>
        settleAll(
          request.members.map((m) =>
            this.#backend.put(
              indexKey(tenant, repo, m.did, id),
              encodeRecord({ v: 1, id })
            )
          )
        );
      if (state.membersVersion !== request.expectedVersion) {
        // The same change sent again, after a lost answer or a failed index
        // write.
        if (same()) {
          // What this request matched, taken before the index writes await:
          // a newer change read meanwhile is not its answer.
          const matched = this.#membership(state);
          await index();
          await this.#authority.recheck(authorization);
          return matched;
        }
        throw new WorkspaceError(
          'stale_members',
          `the membership is at version ${state.membersVersion}, not ${request.expectedVersion}`,
          { version: state.membersVersion }
        );
      }
      await options.storing?.();
      const before = state.members;
      const record: MembersRecord = {
        v: 1,
        workspace: id,
        version: request.expectedVersion + 1,
        members: request.members,
        changedBy: actorOf(authorization),
        at: this.#now(),
      };
      const won = await this.#publish(
        authorization,
        membersKey(tenant, repo, id, record.version),
        record
      );
      await this.#sync(state, false);
      if (!won) {
        await this.#authority.recheck(authorization);
        if (!same()) {
          throw new WorkspaceError(
            'stale_members',
            `the membership is at version ${state.membersVersion}, not ${request.expectedVersion}`,
            { version: state.membersVersion }
          );
        }
      }
      const answer = this.#membership(state);
      // A listing checks each entry against the membership, so the entry of
      // a member that was left out shows nothing even if its delete fails.
      const now = new Set(request.members.map((m) => m.did));
      const left = before.filter((m) => !now.has(m.did));
      await settleAll([
        index(),
        ...left.map((m) =>
          this.#backend.delete(indexKey(tenant, repo, m.did, id))
        ),
      ]);
      if (left.length > 0) {
        // Another process may have shared the workspace with one of them
        // again and written its entry before this delete landed, which
        // would leave a member whose listing misses the workspace. Whoever
        // is a member now gets the entry back. An entry put back for
        // someone removed again meanwhile is one a listing filters out.
        await this.#sync(state, false);
        const members = new Set(state.members.map((m) => m.did));
        await settleAll(
          left
            .filter((m) => members.has(m.did))
            .map((m) =>
              this.#backend.put(
                indexKey(tenant, repo, m.did, id),
                encodeRecord({ v: 1, id })
              )
            )
        );
      }
      if (!won) await this.#authority.recheck(authorization);
      return answer;
    });
  }

  // Even a single test result can disclose other paths. Use a dedicated
  // workspace owned by the investigator, with both proofs from one session.
  async #historyWorkspace(
    edit: Authorization,
    read: Authorization,
    id: string
  ) {
    const at = await this.#enter(edit, 'edit');
    await this.#enter(read, 'read');
    if (
      edit.tenant !== read.tenant ||
      edit.repo !== read.repo ||
      edit.credential !== read.credential ||
      !edit.whole ||
      !read.whole
    )
      throw new WorkspaceError(
        'scope_denied',
        'history recovery requires full read and edit access from the same credential'
      );
    const state = await this.#open(at, id);
    await this.#sync(state, true);
    if (!this.#access(read, state).owner)
      throw new WorkspaceError(
        'not_owner',
        'use your own workspace for history recovery'
      );
    return { at, state };
  }

  // Follow signed links backwards from the workspace's pinned base. A
  // version number alone must never select a tree from another history.
  async #historyHeads(
    state: State,
    from: number
  ): Promise<ServiceHeadRecord[]> {
    const { tenant, repo } = state.meta;
    const base = state.base;
    if (from > base.version)
      throw new WorkspaceError(
        'unknown_base',
        'version is after the workspace base'
      );
    if (base.version - from >= PAGE_WORKSPACES)
      throw new WorkspaceError(
        'too_large',
        'choose a range of at most 100 heads'
      );
    const heads: ServiceHeadRecord[] = [];
    let expected: string | null = base.head;
    for (let n = base.version; n >= from; n--) {
      const head = await this.#authority.headAt(tenant, repo, base.view, n);
      if (
        head === null ||
        head.id !== expected ||
        (n === base.version && head.revision !== base.revision)
      )
        throw new WorkspaceError(
          'invalid_record',
          'broken history at version ' + n
        );
      heads.push(head);
      expected = head.previous;
    }
    return heads.reverse();
  }

  /** Open a historical tree or attach one local observation per run and point. */
  async bisect(
    edit: Authorization,
    read: Authorization,
    id: string,
    input: BisectInput,
    options: StoringOptions = {}
  ): Promise<BisectResult> {
    const { run, from = 0, snapshot, trial } = parseBisect(input);
    const { at, state } = await this.#historyWorkspace(edit, read, id);
    const members = state.membersVersion;
    await this.#syncCheckpoints(state);
    const checkpoints = state.checkpoints.slice();
    const heads = await this.#historyHeads(state, from);
    const graph = historyPoints(heads, checkpoints);
    if (graph.length > PAGE_WORKSPACES)
      throw new WorkspaceError(
        'too_large',
        'choose a range of at most 100 history points'
      );
    const cursor =
      typeof snapshot === 'string'
        ? { point: snapshot, index: 0, offset: 0 }
        : snapshot;
    const selected = cursor?.point ?? trial?.point;
    const point = graph.find((p) => p.id === selected);
    if (selected !== undefined && point === undefined)
      throw new WorkspaceError(
        'unknown_checkpoint',
        'no such point in this history'
      );

    const prefix = trustedPrefix(at.tenant, at.repo) + 'bisect/';
    // Seal commands and output too. Binding the ciphertext to the workspace,
    // run and point prevents a result being copied to a different checkpoint.
    const points = await pooled(graph, FILE_POOL, async (p) => {
      const key =
        prefix +
        digest('thaddeus.bisect.trial.v1', JSON.stringify([id, run, p.id]));
      let sealed = await this.#read<SealedContent>(key);
      if (trial?.point === p.id && sealed === undefined) {
        await options.storing?.();
        const observation: Observation = {
          ...trial,
          actor: actorOf(edit),
          at: this.#now(),
        };
        const value = await this.#custody.seal(
          edit,
          key,
          encodeRecord(observation),
          this.#backend
        );
        if (await this.#publish(edit, key, value, { state, members }, read))
          return { ...p, trial: observation };
        sealed = await this.#read<SealedContent>(key);
        if (sealed === undefined)
          throw new WorkspaceError('invalid_record', 'missing trial');
      }
      if (sealed === undefined) return p;
      const saved = decodeRecord(
        await this.#custody.open(read, key, sealed, this.#backend)
      ) as Observation;
      if (
        trial?.point === p.id &&
        (saved.command !== trial.command ||
          saved.outcome !== trial.outcome ||
          saved.result !== trial.result)
      )
        throw new WorkspaceError(
          'retry_reused',
          'this run already recorded another result for that point'
        );
      return { ...p, trial: saved };
    });

    const files = [];
    let nextFile = null;
    if (cursor !== undefined && point !== undefined) {
      const checkpoint = checkpoints.find((cp) => cp.id === point.id);
      const base = await this.#base(
        state.meta,
        checkpoint?.base.revision ?? point.revision
      );
      const entries = contentOf(base, checkpoint?.changes ?? []);
      if (revisionId(entries) !== point.revision)
        throw new WorkspaceError(
          'invalid_record',
          'snapshot differs from its checkpoint'
        );
      let { index, offset } = cursor;
      if (index > entries.length || (index === entries.length && offset !== 0))
        throw new WorkspaceError('malformed', 'invalid snapshot position');
      let left = CALL_BYTES;
      while (index < entries.length && files.length < CALL_FILES && left > 0) {
        const { path, contentId } = entries[index];
        const whole = await this.#openFile(
          read,
          at.tenant,
          at.repo,
          path,
          contentId
        );
        if (offset > whole.length)
          throw new WorkspaceError('malformed', 'invalid snapshot offset');
        const bytes = whole.slice(offset, offset + left);
        files.push({ path, contentId, offset, bytes });
        left -= bytes.length;
        offset += bytes.length;
        if (offset === whole.length) {
          index++;
          offset = 0;
        }
      }
      if (index < entries.length) nextFile = { point: point.id, index, offset };
    }
    await this.#verifyBoundary(state, edit, 'resume', read);
    return {
      run,
      points,
      ...findings(points),
      ...(snapshot === undefined ? {} : { files, nextFile }),
    };
  }

  // Apply the exact inverse of the accepted delta. The journal's normal
  // compare-and-swap checks all postimages together, including absent files.
  async revert(
    edit: Authorization,
    read: Authorization,
    id: string,
    input: RevertInput,
    options: StoringOptions = {}
  ): Promise<RevertResult> {
    const { version, head, retry } = parseRevert(input);
    const { at, state } = await this.#historyWorkspace(edit, read, id);
    const [parent, target] = await this.#historyHeads(state, version - 1);
    if (target?.id !== head)
      throw new WorkspaceError(
        'unknown_base',
        'the requested head is not at this version'
      );
    const before = await this.#base(parent);
    const after = await this.#base(target);
    const paths = changedPaths(contentOf(before, []), contentOf(after, []));
    if (paths.length === 0)
      throw new WorkspaceError('no_changes', 'this head changed no files');
    if (paths.length > CALL_FILES)
      throw new WorkspaceError('too_large', 'inverse exceeds the file limit');
    const result = await this.#commit(
      edit,
      at,
      id,
      'write',
      { id: retry, digest: digest('thaddeus.workspace.revert.v1', head) },
      undefined,
      undefined,
      paths.map((path) => ({ path, expect: after.ids.get(path) ?? null })),
      async (current, base) => {
        // A local edit can put back the target's bytes and mask a later
        // accepted change. Check the shared tree as well as the workspace.
        const latest = await this.#viewHead(
          at.tenant,
          at.repo,
          current.base.view
        );
        if (latest.id !== current.base.head)
          throw new WorkspaceError(
            'stale_base',
            'update the workspace before reverting'
          );
        const inverse = new Map<string, string | null>();
        for (const path of paths) {
          if (base.ids.get(path) !== after.ids.get(path))
            throw new WorkspaceError(
              'stale_write',
              'accepted content changed at ' + path
            );
          inverse.set(path, before.ids.get(path) ?? null);
        }
        for (const candidate of [
          new Map(base.ids),
          withOverlay(base, current),
        ]) {
          for (const [path, restored] of inverse) {
            if (restored === null) candidate.delete(path);
            else candidate.set(path, restored);
          }
          if (collisions(candidate).next().done !== true)
            throw new WorkspaceError(
              'stale_write',
              'inverse would collide with a file or directory'
            );
        }
        return inverse;
      },
      options.storing,
      read,
      head
    );
    const entry = await this.#journalRecord(state, result.seq);
    if (entry.id !== result.entry || entry.reverts !== head)
      throw new WorkspaceError(
        'invalid_record',
        'the journal does not hold this inverse'
      );
    await this.#authority.recheck(read);
    return { ...result, reverts: head, actor: entry.actor };
  }

  // A full read is required even for one path. The file set and its
  // semantic interactions can disclose other paths in either revision.
  async conflicts(
    authorization: Authorization,
    id: string,
    input: ConflictsInput = {}
  ): Promise<ConflictInspection | null> {
    const { seq, path, side } = parseConflicts(input);
    const at = await this.#enter(authorization, 'read');
    const state = await this.#open(at, id);
    await this.#sync(state, true);
    if (!this.#access(authorization, state).owner || !authorization.whole)
      throw new WorkspaceError(
        'scope_denied',
        'inspection requires the workspace owner and read access to the whole repository'
      );
    const position = seq ?? state.boundary;
    if (position === undefined) return null;
    if (position < 1 || position > state.seq) throw stale();
    const entry = await this.#journalRecord(state, position);
    if (entry.baseUpdate?.state === 'paused' && entry.integration === undefined)
      throw new WorkspaceError(
        'stale_result',
        'this pause predates inspection. Signal a new base update'
      );
    if (entry.integration === undefined || entry.baseUpdate === undefined)
      return null;
    const answer = {
      ...entry.baseUpdate,
      ...entry.integration,
      seq: position,
      entry: entry.id,
      actor: entry.actor,
      at: entry.at,
    };
    if (path === undefined) return answer;
    const file = entry.integration.files.find((f) => f.path === path);
    if (file === undefined)
      throw new WorkspaceError('malformed', 'no conflict for this path');
    let left = CALL_BYTES;
    const read = async (hash: string | null) => {
      if (hash === null) return null;
      const bytes = await this.#openFile(
        authorization,
        at.tenant,
        at.repo,
        path,
        hash,
        left
      );
      left -= bytes.length;
      return bytes;
    };
    const contents =
      side === undefined
        ? {
            base: await read(file.base),
            ours: await read(file.ours),
            theirs: await read(file.theirs),
          }
        : { [side]: await read(file[side]) };
    return { ...answer, contents };
  }

  // A base update can pause for a human. Automatic resolution must stop
  // if analysis or a merge exceeds its shared plaintext budget.
  async #integrate(
    tenant: string,
    base: BaseTree,
    ours: Map<string, string>,
    incoming: BaseTree,
    read: Authorization | undefined,
    seal: Parameters<typeof integrate>[0]['seal'],
    sources?: ReadonlyMap<string, number>,
    checkClaim?: CheckClaim
  ) {
    const bounded = sources !== undefined;
    let remaining = CALL_BYTES;
    const load = async (path: string, hash: string, max: number) => {
      if (read === undefined) return null;
      await checkClaim?.();
      if (!read.allows(path))
        throw new WorkspaceError(
          'incomplete_graph',
          'analysis needs broader read access'
        );
      try {
        const bytes = await this.#openFile(
          read,
          read.tenant,
          read.repo,
          path,
          hash,
          max
        );
        await checkClaim?.();
        return bytes;
      } catch (error) {
        if (
          !bounded &&
          error instanceof WorkspaceError &&
          error.code === 'too_large'
        )
          return null;
        throw error;
      }
    };
    const analyze = bounded ? budgetedLoader(load) : load;
    const analyzer =
      read === undefined || this.#analyzerSource === undefined
        ? null
        : await this.#loadAnalyzer(this.#analyzerSource);
    await checkClaim?.();
    return integrate({
      sources,
      from: base.revision,
      to: incoming.revision,
      base: base.ids,
      ours,
      theirs: incoming.ids,
      seal,
      model:
        analyzer === null
          ? null
          : {
              analyzer,
              partition: tenant,
              limits: this.#graphLimits,
              load: analyze,
              ...(bounded && read !== undefined && !read.whole
                ? { readable: (path: string) => read.allows(path) }
                : {}),
            },
      open: async (path, hash) => {
        const bytes = await analyze(path, hash, remaining);
        if (!bounded) remaining -= bytes?.length ?? 0;
        return bytes;
      },
    });
  }

  // The owner signals one safe sequence. A concurrent edit consumes that
  // slot, so a failed append may replay a retry but never move a later tip.
  async updateBase(
    authorization: Authorization,
    id: string,
    input: UpdateBaseInput,
    options: StoringOptions = {},
    read?: Authorization
  ): Promise<UpdateBaseResult> {
    const { expect, retry, resolve } = parseUpdateBase(input);
    const request =
      resolve === undefined ? undefined : prepareResolution(resolve);
    const at = await this.#enter(authorization, 'edit');
    if (read !== undefined) {
      await this.#enter(read, 'read');
      if (
        !read.whole ||
        read.credential !== authorization.credential ||
        read.repo !== at.repo ||
        read.tenant !== at.tenant
      )
        denied();
    }
    const mark = {
      id: retry,
      digest: digest(
        'thaddeus.workspace.update-base.v1',
        request === undefined
          ? String(expect.seq)
          : JSON.stringify([
              expect.seq,
              request.entry,
              request.edits.map((e) => [
                e.path,
                e.expect === undefined ? 'any' : e.expect,
                e.result,
              ]),
            ])
      ),
    };
    return this.#locked(stateKey(at, id), async () => {
      const state = await this.#open(at, id);
      for (let tries = 0; tries < APPEND_TRIES; tries++) {
        await this.#sync(state, true);
        if (!this.#access(authorization, state).owner)
          throw new WorkspaceError(
            'not_owner',
            'only the workspace owner can signal a safe boundary'
          );
        const members = state.membersVersion;
        if (!authorization.whole)
          throw new WorkspaceError(
            'scope_denied',
            'updating the base requires edit access to the whole repository'
          );
        if (expect.entry !== undefined)
          await this.#acknowledged(state, expect, 'stale_write');
        const earlier = state.retries.get(
          writerKey(authorization.subject, retry)
        );
        if (earlier !== undefined) {
          const entry = await this.#journalRecord(state, earlier);
          if (
            entry.retry.digest !== mark.digest ||
            entry.baseUpdate === undefined
          )
            throw new WorkspaceError(
              'retry_reused',
              'this retry id already committed another request'
            );
          await this.#authority.recheck(authorization);
          if (
            read !== undefined &&
            (entry.integration !== undefined || request !== undefined)
          )
            this.#authority.check(read);
          return {
            ...entry.baseUpdate,
            seq: earlier,
            entry: entry.id,
            retried: true,
          };
        }
        requireActive(state);
        expectSequence(state, expect.seq);
        const from = state.base;
        const head = await this.#viewHead(at.tenant, at.repo, from.view);
        const to = {
          view: from.view,
          version: head.version,
          revision: head.revision,
          head: head.id,
        };
        if (to.version <= from.version && to.head !== from.head)
          throw new WorkspaceError(
            'invalid_record',
            'the view no longer follows the workspace base'
          );
        const compare = from.head !== to.head && state.overlay.size > 0;
        if (!this.#integrationWrites && (compare || request !== undefined))
          throw new WorkspaceError(
            'wrong_state',
            'base integration is disabled during the journal upgrade'
          );
        const incoming = await this.#base(head);
        await options.storing?.();
        if (state.seq !== expect.seq) continue;
        const seal = (path: string, hash: string, bytes: Uint8Array) =>
          this.#seal(authorization, at.tenant, at.repo, path, hash, bytes);
        let integration: Integration | undefined;
        if (request !== undefined) {
          if (read === undefined)
            throw new WorkspaceError(
              'scope_denied',
              'integration needs read access to the whole repository'
            );
          if (
            state.head !== request.entry ||
            state.baseUpdate?.state !== 'paused' ||
            state.boundary !== state.seq
          )
            throw stale();
          const pause = await this.#journalRecord(state, state.seq);
          if (pause.id !== request.entry || pause.integration === undefined)
            throw stale();
          if (pause.baseUpdate?.to.head !== to.head)
            throw new WorkspaceError(
              'stale_base',
              'the shared head changed since inspection'
            );
          integration = await resolved(
            pause.integration,
            request,
            withOverlay(incoming, state),
            seal
          );
        } else if (compare) {
          const base = await this.#base(state.meta, from.revision);
          if (state.seq !== expect.seq) continue;
          integration = await this.#integrate(
            at.tenant,
            base,
            withOverlay(base, state),
            incoming,
            read,
            seal
          );
        }
        const reader = compare || request !== undefined ? read : undefined;
        await this.#verifyBoundary(state, authorization, 'append', reader);
        if (state.seq !== expect.seq) continue;
        const paused = integration?.files.some((f) => f.result === null);
        const baseUpdate: BaseUpdate = {
          from,
          to,
          state:
            paused === true
              ? 'paused'
              : from.head === to.head
                ? 'current'
                : 'advanced',
        };
        const unchanged: { path: string; contentId: string | null }[] = [];
        if (baseUpdate.state === 'advanced') {
          // A decision can replace even identical local and incoming bytes,
          // for example when a file must give way to a directory.
          const decided = new Set(integration?.files.map((f) => f.path));
          for (const [path, { now }] of state.overlay) {
            if (!decided.has(path) && now === (incoming.ids.get(path) ?? null))
              unchanged.push({ path, contentId: now });
          }
        }
        const body: Omit<JournalEntry, 'id'> = {
          v: integration === undefined ? 1 : 2,
          workspace: id,
          seq: state.seq + 1,
          previous: state.head,
          kind: 'update-base',
          baseUpdate,
          ...(integration === undefined ? {} : { integration }),
          changes: [],
          unchanged,
          retry: mark,
          actor: actorOf(authorization),
          at: this.#now(),
        };
        const entry = { ...body, id: entryId(body) };
        if (await this.#append(state, entry, authorization, members, reader))
          return {
            ...baseUpdate,
            seq: entry.seq,
            entry: entry.id,
            retried: false,
          };
      }
      throw new WorkspaceError('conflict', 'retry the same base update');
    });
  }

  /**
   * Names the workspace's content as it stands, under an `edit`
   * authorization: a checkpoint binds the revision of every path to the
   * journal entry that produced it. It stores one record that lists the
   * paths that differ from the base, so it costs what the change costs; the
   * revision id it names is worked out in memory from the base this process
   * holds. Sent again with its retry id, the request answers the checkpoint
   * it created.
   */
  async checkpoint(
    authorization: Authorization,
    id: string,
    input: CheckpointInput,
    options: StoringOptions = {}
  ): Promise<CheckpointResult> {
    const request = parseCheckpoint(input);
    const at = await this.#enter(authorization, 'edit', 'symbols');
    const { tenant, repo } = at;
    const retry = {
      id: request.retry,
      digest: digest(
        'thaddeus.workspace.checkpoint.request.v1',
        JSON.stringify([request.name, request.expect?.seq ?? null])
      ),
    };
    return this.#locked(stateKey(at, id), async () => {
      const state = await this.#open(at, id);
      let checked = options.storing === undefined;
      for (let tries = 0; tries < APPEND_TRIES; tries += 1) {
        const lifecycle = state.lifecycle;
        await Promise.all([
          this.#syncMembers(state),
          this.#syncJournal(state),
          this.#syncCheckpoints(state),
        ]);
        // The parallel checkpoint read can predate a discard observed in
        // the journal. Read again before ruling out a committed retry.
        if (state.lifecycle !== lifecycle) continue;
        // After discard only an existing retry can read this history. A
        // fresh request must not be able to probe the retired journal.
        this.#access(authorization, state);
        const members = state.membersVersion;
        const count = state.checkpoints.length;
        const earlier = state.checkpoints.find(
          (c) =>
            c.actor.subject === authorization.subject && c.retry.id === retry.id
        );
        if (earlier === undefined && state.lifecycle?.state === 'discarded')
          throw unknown(id);
        if (request.expect?.entry !== undefined)
          await this.#acknowledged(state, request.expect, 'stale_write');
        if (earlier !== undefined) {
          const access = this.#access(authorization, state);
          if (earlier.retry.digest !== retry.digest) {
            throw new WorkspaceError(
              'retry_reused',
              `retry id ${retry.id} already created checkpoint ${earlier.seq} from another request`,
              { checkpoint: earlier.seq }
            );
          }
          await this.#checkJournal(authorization, state, earlier);
          await this.#confirmMembership(state, members);
          await this.#authority.recheck(authorization);
          return this.#checkpointResult(state, earlier, access, true);
        }
        const base = await this.#base(state);
        await this.#syncCheckpoints(state);
        if (
          state.lifecycle !== lifecycle ||
          base.revision !== state.base.revision ||
          count !== state.checkpoints.length
        )
          continue;
        const access = this.#access(authorization, state);
        const currentMembers = state.membersVersion;
        const taken = state.checkpoints.find((c) => c.name === request.name);
        if (taken !== undefined) {
          throw new WorkspaceError(
            'name_taken',
            `checkpoint ${taken.seq} is already named ${request.name}`,
            { checkpoint: taken.seq }
          );
        }
        expectSequence(state, request.expect?.seq);
        if (!checked) {
          // The host's check awaits; decide again on what the workspace
          // holds after it.
          await options.storing?.();
          checked = true;
          continue;
        }
        // Capture the journal position and changes together, before
        // checking the immutable record against any symbol restriction.
        const { resolution, sourceAuthors } = state.meta;
        // Keep the original format on views without semantic review. A
        // resolution can only carry authors if every source tracked them.
        const track =
          landingRule(this.#authority.policy(tenant), repo, state.base.view)
            ?.semanticReview !== undefined &&
          (resolution === undefined || sourceAuthors != null);
        const changes: PathChange[] = this.#changedPaths(state).map((path) => {
          const tracked = state.overlay.get(path);
          return {
            path,
            before: tracked?.base ?? null,
            after: tracked?.now ?? null,
          };
        });
        const body: Omit<CheckpointRecord, 'id'> = {
          ...(track ? { authors: [...state.authors].sort(byCodeUnit) } : {}),
          v: 1,
          workspace: id,
          seq: state.checkpoints.length + 1,
          name: request.name,
          journal: { seq: state.seq, entry: state.head },
          base: state.base,
          revision: revisionId(contentOf(base, changes)),
          changes,
          retry,
          actor: actorOf(authorization),
          at: this.#now(),
        };
        const record: CheckpointRecord = { ...body, id: checkpointId(body) };
        await this.#verifyBoundary(state, authorization, 'checkpoint');
        if (access.symbols !== undefined)
          await this.#checkJournal(authorization, state, record);
        if (state.seq !== record.journal.seq) continue;
        this.#refuseDamaged(tenant, repo, id);
        if (
          !(await this.#publish(
            authorization,
            checkpointKey(tenant, repo, id, record.seq),
            record,
            { state, members: currentMembers, journal: record.journal.seq }
          ))
        ) {
          // A peer advanced the journal or created a checkpoint first.
          continue;
        }
        if (state.checkpoints.length === record.seq - 1) {
          state.checkpoints.push(record);
        }
        return this.#checkpointResult(state, record, access, false);
      }
      throw new WorkspaceError(
        'conflict',
        'the workspace kept moving under this checkpoint; send the same request again'
      );
    });
  }

  /** A workspace's checkpoints in order, each with its proposal, a page at a time. */
  async checkpoints(
    authorization: Authorization,
    id: string,
    input: CheckpointsInput = {}
  ): Promise<CheckpointsResult> {
    const request = parseCheckpoints(input);
    const at = await this.#enter(authorization, 'read');
    const state = await this.#open(at, id);
    await Promise.all([this.#sync(state, false), this.#syncCheckpoints(state)]);
    this.#access(authorization, state);
    const limit = request.limit ?? PAGE_WORKSPACES;
    const start = request.after ?? 0;
    const page = state.checkpoints.slice(start, start + limit);
    return {
      checkpoints: page.map((c) => this.#checkpointInfo(state, c)),
      next:
        start + limit < state.checkpoints.length
          ? (page.at(-1)?.seq ?? null)
          : null,
    };
  }

  // A proposal needs only edit authority. Without a matching read proof
  // for both sides and the analysis rules, it must go to a human instead.
  async #assess(
    state: State,
    checkpoint: CheckpointRecord,
    edit: Authorization,
    read: Authorization | undefined
  ): Promise<ReviewAssessment | undefined> {
    const { tenant, repo } = edit;
    const policy = this.#authority.policy(tenant);
    const rule = landingRule(
      policy,
      repo,
      checkpoint.base.view
    )?.semanticReview;
    if (rule === undefined) return;
    const unavailable = (
      reason: 'analyzer' | 'authorship' | 'read_scope' | 'bounds'
    ): ReviewAssessment => ({
      classifier: 1,
      analyzer: null,
      classification: 'unavailable',
      reason,
      path: null,
      policyVersion: policy.version,
    });
    if (checkpoint.authors === undefined) return unavailable('authorship');
    if (
      read === undefined ||
      read.scope !== 'read' ||
      read.credential !== edit.credential ||
      read.tenant !== tenant ||
      read.repo !== repo ||
      read.symbols !== undefined
    )
      return unavailable('read_scope');
    const member = state.members.find((m) => m.did === read.subject);
    if (member !== undefined && !member.scopes.includes('read'))
      return unavailable('read_scope');
    const access = this.#access(read, state);
    if (checkpoint.changes.length > CALL_FILES) return unavailable('bounds');
    const base = await this.#base(state.meta, checkpoint.base.revision);
    const rulesId = base.ids.get(RULES_PATH);
    if (
      (rulesId !== undefined && !access.allows(RULES_PATH)) ||
      checkpoint.changes.some((c) => !access.allows(c.path))
    )
      return unavailable('read_scope');
    if (
      checkpoint.changes.some(
        (c) => (base.ids.get(c.path) ?? null) !== c.before
      ) ||
      revisionId(contentOf(base, checkpoint.changes)) !== checkpoint.revision
    )
      throw new WorkspaceError('invalid_record', 'incorrect proposal revision');
    if (this.#analyzerSource === undefined) return unavailable('analyzer');
    const analyzer = await this.#loadAnalyzer(this.#analyzerSource).catch(
      () => null
    );
    if (analyzer === null) return unavailable('analyzer');
    const load = budgetedLoader(async (path, hash, max) => {
      if (!access.allows(path)) return null;
      try {
        return await this.#openFile(read, tenant, repo, path, hash, max);
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === 'too_large')
          return null;
        throw new ReadFailure(error);
      }
    });
    try {
      return await assessReview(
        { analyzer, partition: tenant, limits: this.#graphLimits, load },
        checkpoint,
        base.ids,
        rule,
        policy.version
      );
    } catch (error) {
      if (error instanceof ReadFailure) throw error.error;
      return unavailable(
        error instanceof ModelLimitError ? 'bounds' : 'analyzer'
      );
    }
  }

  /**
   * Offers a checkpoint for landing on the view its workspace's base came
   * from, under an `edit` authorization. The proposal fixes the candidate:
   * the base's head record, the checkpoint's revision and the paths it
   * changes. It is refused as `stale_base` when the view has moved past the
   * base, since no landing of it could succeed. Proposing a checkpoint that
   * is proposed already answers the proposal it has.
   */
  async propose(
    authorization: Authorization,
    id: string,
    input: ProposeInput,
    options: StoringOptions = {},
    read?: Authorization
  ): Promise<ProposeResult> {
    const request = parsePropose(input);
    const at = await this.#enter(authorization, 'edit', 'symbols');
    const { tenant, repo } = at;
    return this.#locked(stateKey(at, id), async () => {
      const state = await this.#open(at, id);
      let checked = options.storing === undefined;
      for (let tries = 0; tries < APPEND_TRIES; tries += 1) {
        await Promise.all([
          this.#sync(state, false),
          this.#syncCheckpoints(state),
        ]);
        this.#access(authorization, state);
        const members = state.membersVersion;
        const checkpoint = this.#checkpointOf(state, request.checkpoint);
        await this.#checkJournal(authorization, state, checkpoint);
        const view = checkpoint.base.view;
        const proposed = this.#proposalOf(state, checkpoint);
        if (proposed !== null) {
          // Sent again, or proposed by someone else first. Its landing is no
          // reason to refuse it; any other move of the view is.
          const head = await this.#viewHead(tenant, repo, view);
          if (head.id !== proposed.base) {
            const landed = await this.#landedAs(tenant, repo, proposed);
            if (landed === null) throw staleBase(checkpoint, head);
          }
          await this.#confirmMembership(state, members);
          await this.#authority.recheck(authorization);
          return {
            checkpoint: this.#checkpointInfo(state, checkpoint),
            proposal: proposalInfo(proposed),
            head: { version: head.version, id: head.id },
          };
        }
        if (checkpoint.changes.length === 0) {
          throw new WorkspaceError(
            'no_changes',
            `checkpoint ${checkpoint.name} holds what its base holds; there is nothing to land`,
            { checkpoint: checkpoint.seq }
          );
        }
        const head = await this.#viewHead(tenant, repo, view);
        if (head.id !== checkpoint.base.head) {
          throw staleBase(checkpoint, head);
        }
        if (!checked) {
          await options.storing?.();
          checked = true;
          continue;
        }
        const assessment = await this.#assess(
          state,
          checkpoint,
          authorization,
          read
        );
        const candidate = {
          ...(assessment === undefined ? {} : { assessment }),
          workspace: id,
          checkpoint: { seq: checkpoint.seq, id: checkpoint.id },
          view,
          base: checkpoint.base.head,
          baseVersion: checkpoint.base.version,
          revision: checkpoint.revision,
          paths: checkpoint.changes.map((c) => c.path),
        };
        const record: ProposalRecord = {
          v: 1,
          seq: state.proposals.length + 1,
          ...candidate,
          actor: actorOf(authorization),
          at: this.#now(),
          id: proposalId(candidate),
        };
        if (
          !(await this.#publish(
            authorization,
            proposalKey(tenant, repo, id, record.seq),
            record,
            { state, members },
            assessment === undefined ||
              assessment.classification === 'unavailable'
              ? undefined
              : read
          ))
        ) {
          continue;
        }
        if (state.proposals.length === record.seq - 1) {
          state.proposals.push(record);
        }
        return {
          checkpoint: this.#checkpointInfo(state, checkpoint),
          proposal: proposalInfo(this.#proposalOf(state, checkpoint) ?? record),
          head: { version: head.version, id: head.id },
        };
      }
      throw new WorkspaceError(
        'conflict',
        'the workspace kept moving under this proposal; send the same request again'
      );
    });
  }

  // Receipts and checkpoints can outlive the analyzer which produced them.
  async #activeAnalyzer() {
    const source = this.#analyzerSource;
    if (source === undefined)
      throw new WorkspaceError(
        'graph_unavailable',
        'this service runs no analyzer'
      );
    return (await this.#loadAnalyzer(source)).version;
  }

  // A checkpoint is immutable. Walk its hash chain, never today's head or a
  // caller's account of which symbols changed. A file write anywhere in
  // the chain needs file authority, even when a later rename touches it.
  async #checkJournal(
    authorization: Authorization,
    state: State,
    checkpoint: CheckpointRecord
  ): Promise<void> {
    if (authorization.symbols === undefined) return;
    const version = state.membersVersion;
    checkAnalyzer(authorization.symbols, await this.#activeAnalyzer());
    const member = state.members.find((m) => m.did === authorization.subject);
    const access = symbolAccess(
      authorization,
      (path) => member === undefined || within(member, path)
    );
    if (access === undefined || checkpoint.journal.entry === null) denied();
    // Only a base advance needs the tree to reconstruct the revision
    // before shared changes arrived. Check every private edit as usual.
    const files =
      checkpoint.base.head === state.meta.base.head
        ? null
        : new Map(
            contentOf(
              await this.#base(state.meta, checkpoint.base.revision),
              checkpoint.changes
            ).map(({ path, contentId }) => [path, contentId])
          );
    let entry: string | null = checkpoint.journal.entry;
    let expectedRevision = checkpoint.revision;
    let edited = false;
    for (let seq = checkpoint.journal.seq; seq > 0; seq--) {
      const record = await this.#journalRecord(state, seq);
      if (record.id !== entry)
        throw journalChanged('checkpoint journal changed');
      entry = record.previous;
      if (record.kind === 'lifecycle') continue;
      if (record.kind === 'update-base' && record.baseUpdate !== undefined) {
        if (
          record.integration !== undefined &&
          record.baseUpdate.state === 'advanced'
        )
          denied();
        if (record.baseUpdate.state === 'advanced') {
          if (files === null || revision(files) !== expectedRevision) denied();
          rewind(files, await this.#entryChanges(state, record));
          expectedRevision = revision(files);
        }
        continue;
      }
      const transaction = record.transaction;
      if (transaction === undefined || transaction.result !== expectedRevision)
        denied();
      checkRecord(access, transaction);
      edited = true;
      expectedRevision = transaction.base;
      if (files !== null) rewind(files, record.changes);
    }
    if (
      !edited ||
      entry !== null ||
      expectedRevision !== state.meta.base.revision
    )
      denied();
    await Promise.all([
      this.#syncMembers(state),
      this.#authority.recheck(authorization),
    ]);
    if (version !== state.membersVersion) denied();
  }

  // A share may be narrowed or withdrawn while a storage check waits.
  // Never publish a decision made against the old membership.
  async #confirmMembership(state: State, version: number): Promise<void> {
    await this.#syncMembers(state);
    if (state.membersVersion !== version) denied();
  }

  // Load the immutable proposal directly by log position. A workspace's
  // current overlay, later checkpoints and unshared paths are never inputs.
  async #source(at: Served, read: Authorization, ref: IntegrationSource) {
    const state = await this.#open(at, ref.workspace);
    await this.#syncMembers(state);
    const access = this.#access(read, state);
    const members = state.membersVersion;
    if (state.meta.resolution !== undefined)
      throw new WorkspaceError(
        'malformed',
        'coordinate the original proposals'
      );
    const proposal = await this.#readProposal(
      state.meta,
      ref.proposal.position
    );
    if (proposal?.id !== ref.proposal.id)
      throw new WorkspaceError(
        'not_proposed',
        'no such proposal at this position'
      );
    if (!proposal.paths.every((path) => access.allows(path))) denied();
    const checkpoint = await this.#readCheckpoint(
      state.meta,
      proposal.checkpoint.seq
    );
    if (checkpoint === undefined)
      throw new WorkspaceError('invalid_record', 'missing proposed checkpoint');
    return {
      proposal: this.#matchProposal(proposal, checkpoint),
      checkpoint,
      confirm: () => this.#confirmMembership(state, members),
    };
  }

  /** Resolve one queue batch, pause for signed evidence, or land it through the normal gates. */
  async coordinate(
    integrator: Authorization,
    read: Authorization,
    edit: Authorization,
    input: CoordinateInput,
    options: StoringOptions = {}
  ): Promise<CoordinationResult> {
    const request = parseCoordinate(input);
    const at = await this.#enter(integrator, 'integrate');
    const { tenant, repo } = at;
    await this.#enter(read, 'read');
    await this.#enter(edit, 'edit');
    for (const auth of [read, edit]) {
      if (
        auth.credential !== integrator.credential ||
        auth.repo !== repo ||
        auth.tenant !== tenant
      )
        denied();
    }
    const sources = await Promise.all(
      request.sources.map((ref) => this.#source(at, read, ref))
    );
    const proposals = sources.map((s) => s.proposal);
    const [first] = proposals;
    for (const proposal of proposals) {
      if (proposal.base !== first.base || proposal.view !== first.view)
        return { kind: 'escalated', reason: 'conflict' };
      if (
        !proposal.paths.every(
          (path) => edit.allows(path) && integrator.allows(path)
        )
      )
        denied();
    }
    const changes = sources.flatMap((s) => s.checkpoint.changes);
    if (changes.length > CALL_FILES)
      return { kind: 'escalated', reason: 'compute_limit' };
    if (new Set(changes.map((c) => c.path)).size !== changes.length)
      return { kind: 'escalated', reason: 'conflict' };
    const confirm = async () => {
      await Promise.all([
        ...sources.map((s) => s.confirm()),
        ...[integrator, read, edit].map((auth) =>
          this.#authority.recheck(auth)
        ),
      ]);
    };
    let checked = false;
    // Read the head before looking for a prior commit. A winner after this
    // point either appears in that lookup or defeats our compare-and-swap.
    for (let round = 0; round < MAX_RESOLUTIONS; round++) {
      const head = await this.#viewHead(tenant, repo, first.view);
      await confirm();
      if (head.id !== first.base) {
        const previous = await Promise.all(
          proposals.map(
            async (p) =>
              (await this.#landedAs(tenant, repo, p)) ??
              (await resolvedHead(this.#backend, this.#authority, read, p))
          )
        );
        const winner = previous.find((record) => record !== null);
        if (winner !== undefined)
          return previous.every((record) => record?.id === winner.id)
            ? landed(winner)
            : { kind: 'escalated', reason: 'conflict' };
      }
      const policy = this.#authority.policy(tenant);
      const storing = async () => {
        if (!checked) await options.storing?.();
        checked = true;
        await confirm();
        if (this.#authority.policy(tenant).version !== policy.version)
          throw new WorkspaceError(
            'stale_result',
            'policy changed before storage'
          );
      };
      const automation = policy.landing?.find(
        (r) => r.repo === repo && r.view === first.view
      )?.automation;
      if (automation === undefined)
        return { kind: 'escalated', reason: 'human_review' };
      const automated = changes.every((c) =>
        reaches(automation.paths, automation.except ?? [], c.path)
      );
      let proposal = first;
      try {
        const current = head.id === first.base && proposals.length === 1;
        const original = current
          ? await reviewState(this.#backend, this.#authority, read, first)
          : undefined;
        // Excluded paths need review and checks on the original proposal.
        // Never spend an automatic attempt preparing them.
        if (!automated && original?.kind !== 'ready')
          return {
            kind: 'escalated',
            reason: original?.escalation ?? 'human_review',
          };
        if (
          automated &&
          !(original?.kind === 'ready' && original.humanApproved) &&
          (original === undefined ||
            original.escalation === null ||
            original.escalation === 'attempt_limit')
        ) {
          // A crash before publication can leave the last authority slot
          // held by the isolated proposal, not the original. Only that
          // existing job may resume when the original has no slot left.
          const mode =
            original?.escalation === 'attempt_limit'
              ? 'resume'
              : original?.checks.every((c) => c.outcome === 'pass') === true
                ? 'direct'
                : 'prepare';
          const batch = proposals.map((p) => p.id).join('/');
          const key = stateKey(
            at,
            'resolve/' + head.id + '/' + at.subject + '/' + batch
          );
          const result = await this.#locked(
            key,
            () =>
              prepareOnce(
                this.#backend,
                read,
                head,
                proposals,
                automation.maxAttempts,
                mode,
                (id, checkClaim) =>
                  this.#prepareResolution({
                    at,
                    read,
                    edit,
                    head,
                    id,
                    checkClaim,
                    checkpoints: sources.map((s) => s.checkpoint),
                    authors: proposals.some((p) => p.authors === null)
                      ? null
                      : [...new Set(proposals.flatMap((p) => p.authors ?? []))],
                  }),
                storing,
                this.#now
              ),
            this.#preparations
          );
          if (result.kind === 'preparing') return result;
          if (result.kind === 'prepared') {
            await confirm();
            const prepared = await this.propose(
              edit,
              result.workspace,
              { checkpoint: result.checkpoint },
              { storing }
            );
            const state = await this.#open(at, result.workspace);
            const found = await this.#readProposal(
              state.meta,
              prepared.proposal.position
            );
            if (
              found === undefined ||
              found.id !== result.attempt ||
              prepared.proposal.id !== found.id
            )
              throw new WorkspaceError(
                'invalid_record',
                'resolution proposal changed'
              );
            const checkpoint = await this.#readCheckpoint(
              state.meta,
              result.checkpoint
            );
            if (checkpoint === undefined)
              throw new WorkspaceError(
                'invalid_record',
                'missing resolution checkpoint'
              );
            proposal = this.#matchProposal(found, checkpoint);
          } else if (result.kind !== 'direct')
            return { kind: 'escalated', reason: result.kind };
        }
        const candidate = {
          workspace: proposal.workspace,
          checkpoint: proposal.checkpoint.seq,
          proposal: proposalInfo(proposal),
        };
        const status =
          proposal === first && original !== undefined
            ? original
            : await reviewState(this.#backend, this.#authority, read, proposal);
        await confirm();
        if (
          status.policyVersion !== policy.version ||
          (await this.#viewHead(tenant, repo, first.view)).id !== head.id
        )
          continue;
        if (status.escalation !== null)
          return {
            kind: 'escalated',
            reason: status.escalation,
            candidate,
            status,
          };
        // A new proposal starts with no receipts. Keep a failure visible
        // until that particular check passes on the isolated revision.
        if (
          status.checks.some(
            (c, i) =>
              c.outcome === 'fail' ||
              (c.outcome === 'pending' &&
                original?.checks[i]?.outcome === 'fail')
          )
        )
          return {
            kind: 'escalated',
            reason: 'failed_check',
            candidate,
            status,
          };
        if (status.kind === 'pending') {
          if ((await this.#viewHead(tenant, repo, first.view)).id !== head.id)
            continue;
          return { kind: 'pending', candidate, status };
        }
        await this.#land(
          integrator,
          candidate.workspace,
          { checkpoint: candidate.checkpoint, evidence: status.evidence },
          { storing },
          policy.version
        );
        const record = await this.#landedAs(tenant, repo, proposal);
        if (record === null)
          throw new WorkspaceError('invalid_record', 'missing signed landing');
        return landed(record);
      } catch (error) {
        if (
          error instanceof WorkspaceError &&
          error.code === 'incomplete_graph'
        )
          return { kind: 'escalated', reason: 'analysis_unavailable' };
        if (error instanceof WorkspaceError && error.code === 'too_large')
          return { kind: 'escalated', reason: 'compute_limit' };
        if (error instanceof WorkspaceError && error.code === 'conflict')
          return { kind: 'escalated', reason: 'conflict' };
        if (
          (error instanceof WorkspaceError &&
            ['stale_base', 'stale_result'].includes(error.code)) ||
          (error instanceof AuthorityError &&
            [
              'conflict',
              'stale_result',
              'stale_evidence',
              'requirements_unmet',
              'vetoed',
              'attempt_reused',
            ].includes(error.code))
        )
          continue;
        throw error;
      }
    }
    return { kind: 'escalated', reason: 'attempt_limit' };
  }

  // Rebase disjoint checkpoint deltas as one change. Only unambiguous text
  // merges can synthesize new bytes. The source workspaces stay untouched.
  async #prepareResolution(input: {
    at: Served;
    read: Authorization;
    edit: Authorization;
    head: ServiceHeadRecord;
    id: string;
    checkClaim: CheckClaim;
    checkpoints: readonly CheckpointRecord[];
    authors: ReviewContext['authors'];
  }): Promise<Resolution> {
    const { at, read, edit, head, id, checkpoints, checkClaim } = input;
    const { tenant, repo } = at;
    const base = await this.#base(head, checkpoints[0].base.revision);
    await checkClaim();
    const incoming = await this.#base(head);
    await checkClaim();
    if (
      base.paths.length > PAGE_INSPECT ||
      incoming.paths.length > PAGE_INSPECT
    )
      return { kind: 'compute_limit' };
    const after = new Map<string, string | null>();
    const ours = new Map(base.ids);
    const sources = new Map<string, number>();
    for (const [index, cp] of checkpoints.entries()) {
      if (
        cp.base.revision !== base.revision ||
        revisionId(contentOf(base, cp.changes)) !== cp.revision
      )
        throw new WorkspaceError('invalid_record', 'incorrect source revision');
      for (const { path, after: value } of cp.changes) {
        after.set(path, value);
        sources.set(path, index);
        if (value === null) ours.delete(path);
        else ours.set(path, value);
      }
    }
    if (ours.size > PAGE_INSPECT) return { kind: 'compute_limit' };
    if (collisions(ours).next().done !== true) return { kind: 'conflict' };
    if (incoming.revision !== base.revision || checkpoints.length > 1) {
      try {
        const merge = await this.#integrate(
          tenant,
          base,
          ours,
          incoming,
          read,
          async (path, hash, bytes) => {
            await checkClaim();
            await this.#seal(edit, tenant, repo, path, hash, bytes);
          },
          sources,
          checkClaim
        );
        for (const file of merge?.files ?? []) {
          if (file.result === null || !after.has(file.path))
            return { kind: 'conflict' };
          after.set(file.path, file.result.contentId);
        }
      } catch (error) {
        if (
          error instanceof ModelLimitError ||
          (error instanceof WorkspaceError && error.code === 'too_large')
        )
          return { kind: 'compute_limit' };
        if (error instanceof WorkspaceError && error.code === 'conflict')
          return { kind: 'conflict' };
        throw error;
      }
    }
    for (const [path, value] of after)
      if ((incoming.ids.get(path) ?? null) === value) after.delete(path);
    if (after.size === 0) return { kind: 'conflict' };
    await checkClaim();
    const { id: workspace } = await this.#createWorkspace(
      edit,
      {
        retry: id,
        name: 'integration',
        base: { view: head.view, version: head.version },
      },
      {},
      { id, authors: input.authors }
    );
    await checkClaim();
    const saved = await this.#commit(
      edit,
      at,
      workspace,
      'write',
      { id, digest: id },
      undefined,
      { seq: 0 },
      [...after.keys()].map((path) => ({ path })),
      () => Promise.resolve(after)
    );
    await checkClaim();
    const checkpoint = await this.checkpoint(edit, workspace, {
      name: 'integration',
      retry: id,
      expect: { seq: saved.seq, entry: saved.entry },
    });
    if (
      checkpoint.base.head !== head.id ||
      checkpoint.journal.entry !== saved.entry ||
      checkpoint.changes.length !== after.size ||
      checkpoint.changes.some((c) => after.get(c.path) !== c.after)
    )
      throw new WorkspaceError(
        'invalid_record',
        'the workspace changed during resolution'
      );
    // The attempt includes the assessment of the composed bytes, never
    // one borrowed from a source or predicted from paths alone.
    const { proposal } = await this.propose(
      edit,
      workspace,
      { checkpoint: checkpoint.seq },
      { storing: checkClaim },
      read
    );
    return {
      kind: 'prepared',
      workspace,
      checkpoint: checkpoint.seq,
      attempt: proposal.id,
      base: head.id,
      version: head.version + 1,
      revision: checkpoint.revision,
    };
  }

  /** Each poll reads a bounded range of the proposal log, even on a cold service. */
  async queue(
    authorization: Authorization,
    id: string,
    input: QueueInput = {}
  ): Promise<QueuePage> {
    const request = parseQueue(input);
    const at = await this.#enter(authorization, 'read');
    const { tenant, repo } = at;
    const state = await this.#open(at, id);
    await this.#syncMembers(state);
    // The person behind an agent can already land its proposals. If an
    // explicit share exists, its read and path limits still apply.
    const access =
      authorization.subject === state.meta.owner.principal &&
      !this.#reaches(authorization, state)
        ? authorization
        : this.#access(authorization, state);
    const members = state.membersVersion;
    const after = request.after ?? 0;
    const limit = request.limit ?? QUEUE_PAGE;
    const items: QueueItem[] = [];
    let next: number | null = null;
    for (let offset = 1; offset <= limit + 1; offset++) {
      const seq = after + offset;
      const proposal = await this.#readProposal(state.meta, seq);
      if (proposal === undefined) break;
      if (offset > limit) {
        next = seq - 1;
        break;
      }
      if (!proposal.paths.every((path) => access.allows(path))) continue;
      const checkpoint = await this.#readCheckpoint(
        state.meta,
        proposal.checkpoint.seq
      );
      if (checkpoint === undefined)
        throw new WorkspaceError(
          'invalid_record',
          'missing proposed checkpoint'
        );
      const reviewed = this.#matchProposal(proposal, checkpoint);
      const attemptedAt =
        (await this.#read<number>(
          reviewPrefix(authorization, proposal) + 'attempt'
        )) ?? null;
      const head = await this.#viewHead(tenant, repo, proposal.view);
      let status: QueueItem['state'];
      if (head.id === proposal.base) {
        status = await reviewState(
          this.#backend,
          this.#authority,
          authorization,
          reviewed
        );
      } else {
        const landed =
          (await this.#landedAs(tenant, repo, proposal)) ??
          (await resolvedHead(
            this.#backend,
            this.#authority,
            authorization,
            proposal
          ));
        // A rebased or batched landing is a different proposal. Expose only
        // this source's assessment, never the other proposals' paths.
        const version =
          landed?.attempt === proposal.id
            ? landed.policyVersion
            : proposal.assessment?.policyVersion;
        const review =
          version === undefined
            ? undefined
            : await this.#authority.reviewAt(
                tenant,
                repo,
                proposal.view,
                version,
                reviewed
              );
        const reason = review === undefined ? {} : { review };
        status =
          landed === null
            ? {
                kind: 'conflict',
                head: head.id,
                version: head.version,
                ...reason,
              }
            : {
                kind: 'landed',
                ...reason,
                head: landed.id,
                version: landed.version,
                evidence: landed.evidence,
              };
      }
      items.push({
        checkpoint: { ...proposal.checkpoint, name: checkpoint.name },
        proposal: proposalInfo(proposal),
        attemptedAt,
        state: status,
      });
    }
    await Promise.all([
      this.#confirmMembership(state, members),
      this.#authority.recheck(authorization),
    ]);
    const version = digest(
      'thaddeus.workspace.queue.v1',
      JSON.stringify([tenant, repo, id, after, limit, items, next])
    );
    return { version, items: version === request.known ? null : items, next };
  }

  /** Record an approval only for the candidate the service has proposed. */
  async approve(
    authorization: Authorization,
    id: string,
    input: ProposeInput,
    options: StoringOptions = {}
  ): Promise<EvidenceRecord> {
    return this.#review(authorization, id, parsePropose(input), options);
  }

  /** Worker reports name the proposal and policy observed at the start of the run. */
  async recordCheck(
    authorization: Authorization,
    id: string,
    input: RecordCheckInput,
    options: StoringOptions = {}
  ): Promise<{ readonly id: string }> {
    const record = await this.#review(
      authorization,
      id,
      parseRecordCheck(input),
      options
    );
    return { id: record.id };
  }

  async #review(
    authorization: Authorization,
    id: string,
    request: ProposeInput | RecordCheckInput,
    options: StoringOptions
  ): Promise<EvidenceRecord> {
    const check = 'run' in request ? request : undefined;
    const at =
      check === undefined
        ? await this.#enter(authorization, 'review', 'symbols')
        : await this.#enter(authorization, 'execute');
    const state = await this.#open(at, id);
    await Promise.all([this.#sync(state, false), this.#syncCheckpoints(state)]);
    if (
      !this.#reaches(authorization, state) &&
      authorization.subject !== state.meta.owner.principal
    )
      throw unknown(id);
    const members = state.membersVersion;
    const checkpoint = this.#checkpointOf(state, request.checkpoint);
    const proposal = this.#proposalOf(state, checkpoint);
    if (proposal === null)
      throw new WorkspaceError(
        'not_proposed',
        'propose the checkpoint before recording evidence'
      );
    await this.#checkJournal(authorization, state, checkpoint);
    const member = state.members.find((m) => m.did === authorization.subject);
    for (const path of proposal.paths) {
      if (
        (authorization.symbols === undefined && !authorization.allows(path)) ||
        (member !== undefined && !within(member, path))
      )
        denied();
    }
    const record = await publishReview(
      this.#backend,
      this.#authority,
      authorization,
      proposal,
      check,
      async () => {
        if (
          (await this.#viewHead(at.tenant, at.repo, proposal.view)).id !==
          proposal.base
        )
          throw new WorkspaceError('stale_base', 'the proposed base has moved');
        await options.storing?.();
        await this.#confirmMembership(state, members);
      }
    );
    await Promise.all([
      this.#confirmMembership(state, members),
      this.#authority.recheck(authorization),
    ]);
    return record;
  }

  /**
   * Lands a proposed checkpoint on its view under an `integrate`
   * authorization, through the authority's compare-and-swap (`land`). The
   * caller must reach the workspace, as its owner or a member, or be the
   * member whose grants the owner's session was cut from; its credential must
   * cover every path the checkpoint changes. The landing
   * attempt is the proposal's id, so a landing sent again after a lost
   * answer is answered with the version it wrote and never lands twice.
   *
   * The revision a landing puts on the view is stored first, as one record
   * that lists every path, the format the migrator writes. That record is
   * the one cost here that grows with the repository.
   */
  async land(
    authorization: Authorization,
    id: string,
    input: LandInput,
    options: StoringOptions = {}
  ): Promise<LandResult> {
    return this.#land(authorization, id, input, options);
  }

  async #land(
    authorization: Authorization,
    id: string,
    input: LandInput,
    options: StoringOptions,
    expectedPolicyVersion?: number
  ): Promise<LandResult> {
    const request = parseLand(input);
    const at = await this.#enter(authorization, 'integrate', 'symbols');
    const { tenant, repo } = at;
    const state = await this.#open(at, id);
    await Promise.all([this.#sync(state, false), this.#syncCheckpoints(state)]);
    // The owner and the members reach it, and so does the member whose
    // grants the owner's session was cut from: the person or service that
    // runs an agent lands what the agent proposed without a share.
    if (
      !this.#reaches(authorization, state) &&
      authorization.subject !== state.meta.owner.principal
    ) {
      throw unknown(id);
    }
    const members = state.membersVersion;
    const checkpoint = this.#checkpointOf(state, request.checkpoint);
    const proposal = this.#proposalOf(state, checkpoint);
    if (proposal === null) {
      throw new WorkspaceError(
        'not_proposed',
        `checkpoint ${checkpoint.name} has not been proposed; propose it first`,
        { checkpoint: checkpoint.seq }
      );
    }
    await this.#checkJournal(authorization, state, checkpoint);
    const answer = (record: ServiceHeadRecord): LandResult => {
      // The authority may return a prior landing on retry. It cannot add
      // signatures to that immutable record.
      for (const claim of request.actorClaims ?? []) {
        if (
          !record.actorClaims.some(
            (c) => c.did === claim.did && c.signature === claim.signature
          )
        )
          throw new AuthorityError(
            'attempt_reused',
            'this proposal already landed without that signature'
          );
      }
      return {
        view: record.view,
        version: record.version,
        head: record.id,
        revision: record.revision,
        previous: record.previous,
        attempt: proposal.id,
        checkpoint: { seq: checkpoint.seq, name: checkpoint.name },
      };
    };
    const landing = {
      ...(expectedPolicyVersion === undefined ? {} : { expectedPolicyVersion }),
      view: proposal.view,
      attempt: proposal.id,
      base: proposal.base,
      revision: proposal.revision,
      changedPaths: proposal.paths,
      ...(request.actorClaims === undefined
        ? {}
        : { actorClaims: request.actorClaims }),
      ...(request.evidence === undefined ? {} : { evidence: request.evidence }),
    };
    // A landing that already happened stores nothing new. Sent again by the
    // same member's credential, it goes to the authority, which answers it
    // from its own record of the attempt, writes the audit entry, and
    // refuses one that asks for something else (`attempt_reused`). Sent by
    // anyone else, whose attempt the authority does not know, it is answered
    // from the record the landing wrote.
    const head = await this.#viewHead(tenant, repo, proposal.view);
    if (head.id !== proposal.base) {
      const landed = await this.#landedAs(tenant, repo, proposal);
      if (landed === null) throw staleBase(checkpoint, head);
      if (landed.requestedBy.principal === authorization.principal) {
        const result = answer(
          await this.#authority.land(authorization, landing, this.#backend)
        );
        await this.#confirmMembership(state, members);
        return result;
      }
      await this.#confirmMembership(state, members);
      await this.#authority.recheck(authorization);
      return answer(landed);
    }
    // A path the credential cannot integrate is refused here, before the
    // revision record is written, as the authority would refuse it after.
    const member = state.members.find((m) => m.did === authorization.subject);
    for (const path of proposal.paths) {
      if (member !== undefined && !within(member, path)) denied();
      if (authorization.symbols === undefined && !authorization.allows(path)) {
        throw new WorkspaceError(
          'scope_denied',
          `${path} changed but is outside the paths your credential may integrate`,
          { path }
        );
      }
    }
    await options.storing?.();
    const base = await this.#base(state.meta, checkpoint.base.revision);
    const entries = contentOf(base, checkpoint.changes);
    if (expectedPolicyVersion !== undefined) {
      if (base.paths.length > PAGE_INSPECT || entries.length > PAGE_INSPECT)
        throw new WorkspaceError(
          'too_large',
          'candidate exceeds the tree limit'
        );
      if (collisions(new Set(entries.map((e) => e.path))).next().done !== true)
        throw new WorkspaceError(
          'conflict',
          'a file cannot also be a directory'
        );
    }
    if (revisionId(entries) !== proposal.revision) {
      throw new WorkspaceError(
        'invalid_record',
        `checkpoint ${checkpoint.seq} does not hold the revision it names`
      );
    }
    const key = revisionKey(tenant, repo, proposal.revision);
    try {
      // The revision record and the head record are written while the
      // repository stays served under the cutover this call entered under,
      // so a rollback cannot delete the repository's records between this
      // check and the landing and leave a head with nothing under it.
      const landed = await this.#whileServed(at, async () => {
        await this.#create(key, {
          v: 1,
          id: proposal.revision,
          entries: entries.map((e) => [e.path, e.contentId]),
        });
        await this.#confirmMembership(state, members);
        // Keep the start even if the worker dies or a gate refuses this try.
        // The signed head is the only commit point for a successful landing.
        await this.#authority.recheck(authorization);
        await this.#create(
          reviewPrefix(authorization, proposal) + 'attempt',
          this.#now()
        );
        return this.#authority.land(authorization, landing, this.#backend, {
          ...proposal,
          confirmMembership: () => this.#confirmMembership(state, members),
        });
      });
      if (landed === null) {
        throw new WorkspaceError(
          'wrong_state',
          `${repo} was withdrawn while this landing waited; nothing landed`
        );
      }
      // The next workspace on the landed version has this revision for its
      // base. This process holds it already, so it keeps it parsed rather
      // than reading back the record it just wrote.
      this.#keepBase(key, {
        revision: proposal.revision,
        paths: entries.map((e) => e.path),
        ids: new Map(entries.map((e) => [e.path, e.contentId])),
      });
      return answer(landed);
    } catch (error) {
      if (!(error instanceof AuthorityError) || error.code !== 'stale_head') {
        throw error;
      }
      // Another landing won the version. It may be this proposal's, sent by
      // another key whose answer was lost.
      const landed = await this.#landedAs(tenant, repo, proposal);
      if (landed !== null) {
        await this.#confirmMembership(state, members);
        await this.#authority.recheck(authorization);
        return answer(landed);
      }
      throw staleBase(
        checkpoint,
        await this.#viewHead(tenant, repo, proposal.view)
      );
    }
  }

  // One transaction, from its checks to its journal entry. `batch` is the
  // autosave batch a write was sent as, `expects` are the paths it touches
  // with what the caller expects each to hold, and `build` answers what each
  // holds afterwards, sealing new content on the way. When another process
  // appends first, it reads what won and starts over.
  #commit(
    authorization: Authorization,
    at: Served,
    id: string,
    kind: 'write' | 'patch' | 'transaction',
    retry: JournalEntry['retry'],
    batch: BatchSequence | undefined,
    expected: ExpectSeq | undefined,
    expects: readonly {
      readonly path: string;
      readonly expect?: string | null | undefined;
    }[],
    build: (
      state: State,
      base: BaseTree
    ) => Promise<ReadonlyMap<string, string | null> | Prepared>,
    // A host's check before the transaction stores anything new (see
    // StoringOptions).
    storing?: () => void | Promise<void>,
    reader?: Authorization,
    reverts?: string
  ): Promise<WriteResult> {
    const { tenant, repo } = at;
    return this.#locked(stateKey(at, id), async () => {
      const state = await this.#open(at, id);
      let checked = storing === undefined;
      for (let tries = 0; tries < APPEND_TRIES; tries += 1) {
        await this.#sync(state, true);
        // The caller's access is settled before the base is loaded, so a
        // key that cannot reach the workspace costs the service no
        // revision. It is read again after the load, which awaits, so
        // everything from here to the create decides on one state.
        this.#access(authorization, state);
        if (expected?.entry !== undefined)
          await this.#acknowledged(state, expected, 'stale_write');
        const base = await this.#base(state);
        if (base.revision !== state.base.revision) continue;
        const access = this.#access(authorization, state);
        const members = state.membersVersion;
        for (const { path } of expects) this.#within(access, path, 'edit');
        const earlier = state.retries.get(
          writerKey(authorization.subject, retry.id)
        );
        if (earlier !== undefined) {
          const receipt = await this.#retried(
            tenant,
            repo,
            state,
            earlier,
            retry,
            expects.map((e) => e.path),
            reader !== undefined && kind === 'transaction'
              ? { edit: authorization, read: reader }
              : undefined
          );
          await this.#confirmMembership(state, members);
          await this.#authority.recheck(authorization);
          if (reader !== undefined) this.#authority.check(reader);
          return receipt;
        }
        // A batch out of order, or a write that is stale, is told so before
        // the host is asked about storage: the caller can act on what the
        // refusal says, and it stores nothing either way. The order comes
        // first, since it is the client's own and no other writer moves it.
        requireActive(state);
        this.#inOrder(state, authorization.subject, batch);
        this.#fresh(state, base, expected?.seq, expects);
        if (!checked) {
          // No entry carries this retry id, so the request stores something
          // new, and the host's check comes before it does. The check
          // awaits: when the workspace moved meanwhile, start over on what
          // it holds now.
          const seen = state.seq;
          await storing?.();
          checked = true;
          if (state.seq !== seen) continue;
        }
        const checkedAt = state.seq;
        const built = await build(state, base);
        const plan = 'transaction' in built ? built : null;
        const after = 'transaction' in built ? built.after : built;
        const paths =
          plan !== null
            ? [...after.keys()].sort(byCodeUnit)
            : expects.map((e) => e.path);
        if (plan !== null && reader !== undefined) {
          if (state.seq !== checkedAt) continue;
          const readAccess = this.#access(reader, state);
          const editAccess = this.#access(authorization, state);
          this.#checkTransaction(
            plan.transaction,
            paths,
            readAccess,
            editAccess
          );
          await pooled(
            plan.objects,
            FILE_POOL,
            async ({ path, contentId, bytes }) => {
              await this.#seal(
                authorization,
                tenant,
                repo,
                path,
                contentId,
                bytes
              );
            }
          );
        }
        if (state.membersVersion !== members || state.seq !== checkedAt)
          continue;
        await this.#verifyBoundary(state, authorization, 'append', reader);
        if (plan !== null && reader !== undefined) {
          this.#checkTransaction(
            plan.transaction,
            paths,
            this.#access(reader, state),
            this.#access(authorization, state)
          );
        }
        // Building awaited, and a read in this process may have applied
        // entries another process wrote meanwhile. The checks and what was
        // built hold for the sequence they saw, so start over on a newer
        // one. Nothing between here and the create awaits.
        if (state.seq !== checkedAt) continue;
        const changes: PathChange[] = [];
        const unchanged: { path: string; contentId: string | null }[] = [];
        for (const path of paths) {
          const before = this.#current(state, base, path);
          const next = after.get(path) ?? null;
          if (before !== next) changes.push({ path, before, after: next });
          else unchanged.push({ path, contentId: next });
        }
        changes.sort((a, b) => byCodeUnit(a.path, b.path));
        unchanged.sort((a, b) => byCodeUnit(a.path, b.path));
        const body: Omit<JournalEntry, 'id'> = {
          v: 1,
          workspace: id,
          seq: state.seq + 1,
          previous: state.head,
          kind: kind === 'transaction' ? 'patch' : kind,
          ...(plan !== null ? { transaction: plan.transaction } : {}),
          ...(reverts === undefined ? {} : { reverts }),
          changes,
          ...(unchanged.length === 0 ? {} : { unchanged }),
          retry,
          actor: actorOf(authorization),
          at: this.#now(),
          ...(batch === undefined ? {} : { batch }),
        };
        const entry: JournalEntry = { ...body, id: entryId(body) };
        if (!(await this.#append(state, entry, authorization, members, reader)))
          continue;
        return {
          seq: entry.seq,
          entry: entry.id,
          ...(plan !== null
            ? {
                transaction: receipt(
                  plan.transaction,
                  reader?.symbols !== undefined
                ),
              }
            : {}),
          files: paths.map((path) => ({
            path,
            contentId: after.get(path) ?? null,
          })),
          changed: changes,
          retried: false,
          ...(batch === undefined ? {} : { batch }),
        };
      }
      throw new WorkspaceError(
        'conflict',
        'the workspace kept moving under this write; send the same request again'
      );
    });
  }

  // The tenant publication slot orders this write with revokes and share
  // changes. All proofs on a call use the same tenant, so the edit's fresh
  // policy and revocation read covers the additional scopes too.
  #publish(
    edit: Authorization,
    key: string,
    value: unknown,
    guard?: { state: State; members: number; journal?: number },
    read?: Authorization,
    execute?: Authorization
  ): Promise<boolean> {
    return this.#authority.publishWorkspace(edit, {
      backend: this.#backend,
      key,
      value,
      confirm: async () => {
        if (guard !== undefined) {
          const { state, members, journal } = guard;
          // A checkpoint has a different key from a save. If a save won
          // the slot, rebuild against its position and check expect again.
          if (journal !== undefined) {
            await this.#syncJournal(state, journal + 1);
            if (state.seq !== journal) return false;
          }
          await this.#confirmMembership(state, members);
        }
        if (read !== undefined) this.#authority.check(read);
        if (execute !== undefined) this.#authority.check(execute);
        return true;
      },
    });
  }

  // Writes and base updates compete for the same journal position. A read
  // may already have applied the winning entry while the create returned.
  async #append(
    state: State,
    entry: JournalEntry,
    edit: Authorization,
    members: number,
    read?: Authorization,
    execute?: Authorization
  ): Promise<boolean> {
    const { tenant, repo, id } = state.meta;
    this.#refuseDamaged(tenant, repo, id);
    if (
      !(await this.#publish(
        edit,
        journalKey(tenant, repo, id, entry.seq),
        entry,
        { state, members },
        read,
        execute
      ))
    )
      return false;
    if (state.seq === entry.seq - 1) this.#apply(state, entry);
    return true;
  }

  // Check each step, including intermediate images and every reference the
  // analyzer rewrites. A retry must pass the same checks as a fresh edit.
  #checkTransaction(
    record: TransactionRecord,
    paths: readonly string[],
    read: Access,
    edit: Access
  ): void {
    for (const [access, scope] of [
      [read, 'read'],
      [edit, 'edit'],
    ] as const) {
      if (access.symbols !== undefined) checkRecord(access.symbols, record);
      else for (const path of paths) this.#within(access, path, scope);
    }
  }

  // The answer to a request whose retry id an entry already carries.
  async #retried(
    tenant: string,
    repo: string,
    state: State,
    seq: number,
    retry: JournalEntry['retry'],
    paths: readonly string[],
    grants?: { edit: Authorization; read: Authorization }
  ): Promise<WriteResult> {
    const entry = await this.#read<JournalEntry>(
      journalKey(tenant, repo, state.meta.id, seq)
    );
    if (entry === undefined || entry.retry.id !== retry.id) {
      throw new WorkspaceError(
        'invalid_record',
        `journal entry ${seq} is not the one that carries this retry id`
      );
    }
    if (entry.retry.digest !== retry.digest) {
      throw new WorkspaceError(
        'retry_reused',
        `retry id ${retry.id} already committed another request as entry ${seq}`,
        { seq }
      );
    }
    // What each path held once that entry committed, which the entry alone
    // says: its change where it made one, and what the path already held
    // where it made none. Nothing a later entry did shows in the answer.
    const held = new Map<string, string | null>([
      ...(entry.unchanged ?? []).map((u) => [u.path, u.contentId] as const),
      ...entry.changes.map((c) => [c.path, c.after] as const),
    ]);
    if (grants !== undefined) {
      if (entry.transaction === undefined || entryId(entry) !== entry.id)
        throw new WorkspaceError(
          'invalid_record',
          'invalid structured transaction'
        );
      paths = [...held.keys()].sort(byCodeUnit);
      if (
        grants.read.symbols !== undefined ||
        grants.edit.symbols !== undefined
      ) {
        const version = await this.#activeAnalyzer();
        for (const auth of [grants.read, grants.edit]) {
          if (auth.symbols !== undefined) checkAnalyzer(auth.symbols, version);
        }
        await Promise.all([
          this.#syncMembers(state),
          this.#authority.recheck(grants.edit),
          this.#authority.recheck(grants.read),
        ]);
      }
      const read = this.#access(grants.read, state);
      this.#checkTransaction(
        entry.transaction,
        paths,
        read,
        this.#access(grants.edit, state)
      );
      if (read.symbols === undefined)
        for (const step of entry.transaction.steps)
          if (step.kind === 'rename-symbol') {
            for (const m of step.mentions)
              if (!read.allows(m.path))
                throw new WorkspaceError(
                  'scope_denied',
                  'the recorded mentions include an unreadable file'
                );
          }
    }
    // A graph call may have seen the journal change while this one read
    // the entry: then the entry is no answer to give.
    this.#refuseDamaged(tenant, repo, state.meta.id);
    return {
      seq: entry.seq,
      entry: entry.id,
      files: paths.map((path) => ({
        path,
        contentId: held.get(path) ?? null,
      })),
      changed: entry.changes,
      retried: true,
      ...(entry.transaction !== undefined
        ? {
            transaction: receipt(
              entry.transaction,
              grants?.read.symbols !== undefined
            ),
          }
        : {}),
      ...(entry.batch === undefined ? {} : { batch: entry.batch }),
    };
  }

  // Refuses an autosave batch that is not the next one its client sends:
  // a number another request already committed, or one past the next,
  // which would leave a gap. A batch sent again with its retry id is
  // answered from its entry before this check.
  #inOrder(
    state: State,
    subject: string,
    batch: BatchSequence | undefined
  ): void {
    if (batch === undefined) return;
    const expected =
      (state.batches.get(writerKey(subject, batch.client)) ?? 0) + 1;
    if (batch.seq === expected) return;
    throw new WorkspaceError(
      'batch_sequence',
      batch.seq < expected
        ? `batch ${batch.seq} of ${batch.client} was committed by another request; the next is ${expected}`
        : `batch ${batch.seq} of ${batch.client} skips a batch; the next is ${expected}`,
      { expected, received: batch.seq }
    );
  }

  // Refuses a transaction whose expectations the workspace no longer meets:
  // the sequence it names, or the content it expects a path to hold. A
  // shared workspace also refuses one that names neither.
  #fresh(
    state: State,
    base: BaseTree,
    expectedSeq: number | undefined,
    expects: readonly {
      readonly path: string;
      readonly expect?: string | null | undefined;
    }[]
  ): void {
    if (
      state.members.length > 0 &&
      expectedSeq === undefined &&
      expects.some((e) => e.expect === undefined)
    ) {
      throw new WorkspaceError(
        'expectation_required',
        'this workspace is shared: each edit must say what it expects the path to hold, or the write the sequence it was made at',
        { seq: state.seq }
      );
    }
    expectSequence(state, expectedSeq);
    const conflicts = expects
      .filter((e) => e.expect !== undefined)
      .map((e) => ({
        path: e.path,
        expected: e.expect as string | null,
        actual: this.#current(state, base, e.path),
      }))
      .filter((c) => c.expected !== c.actual);
    if (conflicts.length > 0) {
      throw new WorkspaceError(
        'stale_write',
        `${conflicts.length === 1 ? `${conflicts[0]?.path} holds` : `${conflicts.length} paths hold`} other content than the write expects`,
        { seq: state.seq, conflicts }
      );
    }
  }

  // Checks the authorization against what every process has written, the
  // scope the call needs, and that the repository is served.
  async #enter(
    authorization: Authorization,
    scope: 'read' | 'edit' | 'integrate' | 'review' | 'execute',
    mode: 'files' | 'symbols' = 'files'
  ): Promise<Served> {
    await this.#authority.recheck(authorization);
    if (mode === 'files' && authorization.symbols !== undefined) denied();
    if (authorization.scope !== scope) {
      throw new WorkspaceError(
        'scope_denied',
        `this call needs a ${scope} authorization, not ${authorization.scope}`
      );
    }
    const { tenant, repo } = authorization;
    const generation = await this.#served(tenant, repo);
    if (generation === null) {
      throw new WorkspaceError(
        'wrong_state',
        `${repo} is not a repository this service serves`
      );
    }
    return { tenant, repo, generation, subject: authorization.subject };
  }

  // True when the caller's key owns the workspace or is one of its members.
  #reaches(authorization: Authorization, state: State): boolean {
    return (
      state.meta.owner.subject === authorization.subject ||
      state.members.some((m) => m.did === authorization.subject)
    );
  }

  // What the caller may do in a workspace. A key that neither owns it nor is
  // a member gets the answer a workspace that does not exist gets.
  #access(authorization: Authorization, state: State): Access {
    const owner = state.meta.owner.subject === authorization.subject;
    const member = owner
      ? null
      : (state.members.find((m) => m.did === authorization.subject) ?? null);
    if (!owner && member === null) throw unknown(state.meta.id);
    const scope = authorization.scope as 'read' | 'edit';
    if (member !== null && !member.scopes.includes(scope)) {
      throw new WorkspaceError(
        'scope_denied',
        `this workspace is shared with you without ${scope}`
      );
    }
    return {
      owner,
      member,
      symbols: symbolAccess(
        authorization,
        (path) => member === null || within(member, path)
      ),
      allows: (path) =>
        authorization.allows(path) && (member === null || within(member, path)),
    };
  }

  // Refuses a path the caller's membership or credential does not reach.
  #within(access: Access, path: string, scope: 'read' | 'edit'): void {
    if (!access.allows(path)) {
      throw new WorkspaceError(
        'scope_denied',
        `${path} is outside the paths you may ${scope} in this workspace`,
        { path }
      );
    }
  }

  #status(state: State, access: Access): WorkspaceStatus {
    const view: WorkspaceAccess = {
      owner: access.owner,
      scopes: access.owner ? ['edit', 'read'] : (access.member?.scopes ?? []),
      paths: access.owner ? ['**'] : (access.member?.paths ?? []),
      except: access.member?.except ?? [],
    };
    return {
      ...infoOf(state),
      ...(state.baseUpdate === undefined
        ? {}
        : { baseUpdate: state.baseUpdate }),
      seq: state.seq,
      head: state.head,
      changed: state.overlay.size,
      updatedAt: state.updatedAt,
      membersVersion: state.membersVersion,
      access: view,
    };
  }

  #membership(state: State): MembersResult {
    return {
      version: state.membersVersion,
      owner: infoOf(state).owner,
      members: state.members,
    };
  }

  #queried(
    seq: number,
    matches: QueryMatch[],
    files: number,
    bytes: number,
    next: QueryCursor | null,
    skipped: readonly string[]
  ): QueryResult {
    return {
      seq,
      matches,
      scanned: { files, bytes },
      ...(skipped.length === 0 ? {} : { skipped }),
      next,
    };
  }

  // The journal determines the current base, including after a restart.
  async #listed(
    at: Served,
    did: string,
    request: ListInput
  ): Promise<{ states: State[]; next: string | null }> {
    const { tenant, repo } = at;
    const prefix = indexPrefix(tenant, repo, did);
    const ids = (await this.#backend.list(prefix))
      .map((key) => key.slice(prefix.length))
      .filter((id) => WORKSPACE_ID.test(id))
      .sort(byCodeUnit);
    const limit = request.limit ?? PAGE_WORKSPACES;
    const start =
      request.after === undefined ? 0 : seek(ids, request.after, false);
    const page = ids.slice(start, start + limit);
    const states = await pooled(page, FILE_POOL, async (id) => {
      try {
        const state = await this.#open(at, id);
        await this.#sync(state, true);
        return state;
      } catch (error) {
        // An index entry whose workspace was never written, or is gone, or
        // one this process refuses (see #damaged), found so on this read or
        // before, which is left out of the page rather than costing the
        // caller every other row.
        if (
          error instanceof WorkspaceError &&
          (error.code === 'not_found' ||
            REFUSED.has(error) ||
            changedJournal(error))
        ) {
          return null;
        }
        throw error;
      }
    });
    return {
      states: states.filter((state): state is State => state !== null),
      next: start + limit < ids.length ? (page.at(-1) ?? null) : null,
    };
  }

  // Once replay proves a journal changed, even a sequence-only write must
  // stop. A mismatched client cursor alone is not evidence of store damage.
  #changedJournal(state: State, message: string): WorkspaceError {
    const { tenant, repo, id } = state.meta;
    this.#damaged.add(damagedKey(tenant, repo, id));
    return journalChanged(message);
  }

  // Refuses a workspace whose journal changed (see #damaged).
  #refuseDamaged(tenant: string, repo: string, id: string): void {
    if (this.#damaged.has(damagedKey(tenant, repo, id))) {
      const error = new WorkspaceError(
        'invalid_record',
        "this workspace's journal changed after this service read it, and the workspace is refused until the service restarts"
      );
      REFUSED.add(error);
      throw error;
    }
  }

  // A workspace's state in this process, read from its meta record when the
  // process has not seen it. Its membership and journal are read by #sync.
  // A refused workspace is refused only to its owner and members; anyone
  // else is told it does not exist, as for any workspace they cannot reach,
  // from its meta and membership records and never its journal.
  async #open(at: Served, id: string): Promise<State> {
    if (typeof id !== 'string' || !WORKSPACE_ID.test(id)) throw unknown(id);
    const { tenant, repo } = at;
    if (this.#damaged.has(damagedKey(tenant, repo, id))) {
      const meta = await this.#read<WorkspaceMeta>(metaKey(tenant, repo, id));
      if (meta === undefined) throw unknown(id);
      this.#checkMeta(meta, at, id);
      const seen = newState(meta);
      await this.#syncMembers(seen);
      if (
        meta.owner.subject !== at.subject &&
        !seen.members.some((m) => m.did === at.subject)
      ) {
        throw unknown(id);
      }
      this.#refuseDamaged(tenant, repo, id);
    }
    const key = stateKey(at, id);
    const cached = this.#states.get(key);
    if (cached !== undefined) {
      // Moved to the end, so the workspaces used least go first.
      this.#states.delete(key);
      this.#states.set(key, cached);
      return cached;
    }
    const meta = await this.#read<WorkspaceMeta>(metaKey(tenant, repo, id));
    if (meta === undefined) throw unknown(id);
    this.#checkMeta(meta, at, id);
    const again = this.#states.get(key);
    if (again !== undefined) return again;
    const state = newState(meta);
    this.#states.set(key, state);
    for (const oldest of this.#states.keys()) {
      if (this.#states.size <= this.#maxStates) break;
      // A workspace a call holds stays, so that call and the next read one
      // state.
      if (!this.#locks.has(oldest)) this.#states.delete(oldest);
    }
    return state;
  }

  async #readCheckpoint({ tenant, repo, id }: WorkspaceMeta, seq: number) {
    const record = await this.#read<CheckpointRecord>(
      checkpointKey(tenant, repo, id, seq)
    );
    if (record === undefined) return;
    const { id: recordId, ...body } = record;
    if (
      record.v !== 1 ||
      record.workspace !== id ||
      record.seq !== seq ||
      checkpointId(body) !== recordId
    ) {
      throw new WorkspaceError(
        'invalid_record',
        `the record stored as checkpoint ${seq} is not that checkpoint`
      );
    }
    return record;
  }

  async #readProposal({ tenant, repo, id }: WorkspaceMeta, seq: number) {
    const record = await this.#read<ProposalRecord>(
      proposalKey(tenant, repo, id, seq)
    );
    if (record === undefined) return;
    if (
      record.v !== 1 ||
      record.workspace !== id ||
      record.seq !== seq ||
      proposalId(record) !== record.id
    ) {
      throw new WorkspaceError(
        'invalid_record',
        `the record stored as proposal ${seq} is not that proposal`
      );
    }
    return record;
  }

  async #syncCheckpointsOnly(state: State): Promise<void> {
    for (;;) {
      const seq = state.checkpoints.length + 1;
      const record = await this.#readCheckpoint(state.meta, seq);
      if (record === undefined) return;
      // Another call in this process may have read it meanwhile.
      if (state.checkpoints.length === seq - 1) {
        state.checkpoints.push(record);
      }
    }
  }

  // Reads the checkpoint and proposal logs forward from what this process
  // has: one read of each that finds no key when nothing is new. Each
  // record must be the one its place calls for.
  async #syncCheckpoints(state: State): Promise<void> {
    await Promise.all([
      this.#syncCheckpointsOnly(state),
      (async () => {
        for (;;) {
          const seq = state.proposals.length + 1;
          const record = await this.#readProposal(state.meta, seq);
          if (record === undefined) return;
          if (state.proposals.length === seq - 1) {
            state.proposals.push(record);
          }
        }
      })(),
    ]);
  }

  // A checkpoint by name or number, or an `unknown_checkpoint` refusal.
  #checkpointOf(state: State, ref: CheckpointRef): CheckpointRecord {
    const found =
      typeof ref === 'number'
        ? state.checkpoints[ref - 1]
        : state.checkpoints.find((c) => c.name === ref);
    if (found === undefined) {
      throw new WorkspaceError(
        'unknown_checkpoint',
        `this workspace has no checkpoint ${typeof ref === 'number' ? ref : `named ${ref}`}`
      );
    }
    return found;
  }

  // The first proposal of a checkpoint, null when nobody proposed it. Two
  // processes that propose it at once write the same candidate, so the
  // first one in the log stands for both. A proposal must be for exactly
  // the checkpoint it names.
  #proposalOf(
    state: State,
    checkpoint: CheckpointRecord
  ): (ProposalRecord & ReviewContext) | null {
    const found = state.proposals.find(
      (p) => p.checkpoint.seq === checkpoint.seq
    );
    if (found === undefined) return null;
    return this.#matchProposal(found, checkpoint);
  }

  // The queue and landing both consume the full diff of this exact checkpoint.
  #matchProposal(
    found: ProposalRecord,
    checkpoint: CheckpointRecord
  ): ProposalRecord & ReviewContext {
    if (
      found.checkpoint.id !== checkpoint.id ||
      found.revision !== checkpoint.revision ||
      found.base !== checkpoint.base.head ||
      found.view !== checkpoint.base.view ||
      found.baseVersion !== checkpoint.base.version ||
      found.paths.length !== checkpoint.changes.length ||
      found.paths.some((path, i) => path !== checkpoint.changes[i].path)
    ) {
      throw new WorkspaceError(
        'invalid_record',
        `proposal ${found.seq} does not match checkpoint ${checkpoint.seq}`
      );
    }
    return {
      ...found,
      authors:
        checkpoint.authors === undefined
          ? null
          : [
              found.actor.principal,
              checkpoint.actor.principal,
              ...checkpoint.authors,
            ],
    };
  }

  #checkpointInfo(state: State, record: CheckpointRecord): CheckpointInfo {
    const proposal = this.#proposalOf(state, record);
    return {
      seq: record.seq,
      id: record.id,
      name: record.name,
      journal: record.journal,
      base: record.base,
      revision: record.revision,
      changed: record.changes.length,
      createdAt: record.at,
      createdBy: { subject: record.actor.subject, kind: record.actor.kind },
      proposal: proposal === null ? null : proposalInfo(proposal),
    };
  }

  // A checkpoint with the changed paths the caller reaches, at most a page
  // of them.
  #checkpointResult(
    state: State,
    record: CheckpointRecord,
    access: Access,
    retried: boolean
  ): CheckpointResult {
    const visible = record.changes.filter((c) => access.allows(c.path));
    return {
      ...this.#checkpointInfo(state, record),
      changes: visible.slice(0, PAGE_ENTRIES),
      hidden: record.changes.length - visible.length,
      more: visible.length > PAGE_ENTRIES,
      retried,
    };
  }

  // The newest head record of a view a workspace was opened on. It has one,
  // since the workspace's base is one of its versions.
  async #viewHead(
    tenant: string,
    repo: string,
    view: string
  ): Promise<ServiceHeadRecord> {
    const head = await this.#authority.head(tenant, repo, view);
    if (head === null) {
      throw new WorkspaceError(
        'invalid_record',
        `${view} has no head record, though a workspace was opened on it`
      );
    }
    return head;
  }

  // The head record a landing of `proposal` wrote, null when the version
  // after its base holds something else or nothing. A landing goes right
  // after its base, so that one version is where to look.
  async #landedAs(
    tenant: string,
    repo: string,
    proposal: ProposalRecord
  ): Promise<ServiceHeadRecordV2 | null> {
    const record = await this.#authority.headAt(
      tenant,
      repo,
      proposal.view,
      proposal.baseVersion + 1
    );
    return record !== null &&
      record.v === 2 &&
      record.attempt === proposal.id &&
      record.previous === proposal.base &&
      record.revision === proposal.revision
      ? record
      : null;
  }

  // A meta record must be the one its key names, so a record copied under
  // another workspace's key is refused.
  #checkMeta(meta: WorkspaceMeta, at: Served, id: string): void {
    if (
      (meta.v !== 1 && meta.v !== 2) ||
      meta.id !== id ||
      meta.tenant !== at.tenant ||
      meta.repo !== at.repo
    ) {
      throw new WorkspaceError(
        'invalid_record',
        `the record stored for workspace ${id} is not that workspace's`
      );
    }
    // A record from before a rollback, which a write that raced the
    // rollback can leave behind, is no workspace of this cutover.
    if (meta.generation !== at.generation) throw unknown(id);
  }

  // Reads what any process wrote for a workspace since this one last
  // looked: newer membership versions and, when `journal` is set, newer
  // journal entries. When nothing changed it costs one read per log that
  // finds no key, run at the same time.
  async #sync(state: State, journal: boolean, until?: number): Promise<void> {
    await Promise.all([
      this.#syncMembers(state),
      journal ? this.#syncLive(state, until) : Promise.resolve(),
    ]);
  }

  async #syncMembers(state: State): Promise<void> {
    const { tenant, repo, id } = state.meta;
    for (;;) {
      const version = state.membersVersion + 1;
      const record = await this.#read<MembersRecord>(
        membersKey(tenant, repo, id, version)
      );
      if (record === undefined) return;
      if (
        record.v !== 1 ||
        record.workspace !== id ||
        record.version !== version
      ) {
        throw new WorkspaceError(
          'invalid_record',
          `the record stored as membership version ${version} is not that version`
        );
      }
      if (state.membersVersion < version) {
        state.membersVersion = version;
        state.members = record.members;
        state.membersBy = record.changedBy.subject;
      }
    }
  }

  // Discard retires the live tree. Named checkpoint delivery and historical
  // review still read their own immutable records by workspace id.
  async #syncLive(state: State, until?: number): Promise<void> {
    await this.#syncJournal(state, until);
    if (state.lifecycle?.state === 'discarded') throw unknown(state.meta.id);
  }

  async #syncJournal(
    state: State,
    until = Infinity,
    observe?: (entry: JournalEntry) => void
  ): Promise<void> {
    const { tenant, repo, id } = state.meta;
    while (state.seq < until) {
      // A first read takes as many entries at a time as it has found so
      // far, up to a window, so a short journal costs few reads that find
      // no key and a long one few rounds. Once folded, one read of the next
      // sequence says whether anything is new.
      const width = state.folded
        ? 1
        : Math.min(FOLD_WINDOW, Math.max(1, state.seq), until - state.seq);
      const from = state.seq + 1;
      const entries = (await Promise.all(
        Array.from({ length: width }, (_, i) =>
          this.#journalRead(journalKey(tenant, repo, id, from + i))
        )
      )) as (JournalEntry | typeof DAMAGED | undefined)[];
      let ended = false;
      for (const [i, entry] of entries.entries()) {
        if (entry === undefined) {
          ended = true;
          break;
        }
        if (entry === DAMAGED) {
          throw new WorkspaceError(
            'invalid_record',
            `the record stored as journal entry ${from + i} does not decode`
          );
        }
        // A record stored under another sequence than its own would be
        // skipped below and read again forever.
        if (
          entry === null ||
          typeof entry !== 'object' ||
          entry.seq !== from + i
        ) {
          throw new WorkspaceError(
            'invalid_record',
            `the record stored as journal entry ${from + i} is not that entry`
          );
        }
        // Another call in this process may have applied it meanwhile.
        if (entry.seq <= state.seq) continue;
        try {
          this.#apply(state, entry);
          observe?.(entry);
        } catch (error) {
          if (changedJournal(error)) {
            this.#damaged.add(damagedKey(tenant, repo, id));
          }
          // A field of the wrong shape fails while the entry is checked.
          if (error instanceof TypeError) {
            throw new WorkspaceError(
              'invalid_record',
              `the record stored as journal entry ${entry.seq} is not that entry`
            );
          }
          throw error;
        }
      }
      if (ended) {
        state.folded = true;
        return;
      }
    }
  }

  // Applies the next journal entry to a workspace's state, after checking it
  // is the entry that place in the journal calls for. An entry that carries
  // a batch must be a write and the next batch of its key's client, as the
  // service only ever commits one.
  #apply(state: State, entry: JournalEntry): void {
    const { v, id, ...body } = entry;
    const { batch, baseUpdate } = entry;
    if (
      v !== journalVersion(entry) ||
      !follows(state, entry) ||
      entry.workspace !== state.meta.id ||
      entry.seq !== state.seq + 1 ||
      (entry.kind === 'update-base') !== (baseUpdate !== undefined) ||
      (entry.integration !== undefined && baseUpdate === undefined) ||
      !(entry.previous === null || typeof entry.previous === 'string') ||
      (entry.previous !== state.head && state.seq === 0) ||
      (batch !== undefined &&
        (entry.kind !== 'write' ||
          !isBatchSequence(batch) ||
          batch.seq !==
            (state.batches.get(writerKey(entry.actor.subject, batch.client)) ??
              0) +
              1)) ||
      entryId({ v, ...body }) !== id
    ) {
      throw new WorkspaceError(
        'invalid_record',
        `the record stored as journal entry ${state.seq + 1} is not that entry`
      );
    }
    // Every change is checked before any is applied, so an entry that does
    // not fit leaves the state as it was: each names a valid workspace path
    // once, with content ids or null, and starts from what the workspace
    // holds there. A record that names no valid change is damaged, whatever
    // it links to, so it is checked first.
    if (!changesFit(entry.changes)) {
      throw new WorkspaceError(
        'invalid_record',
        `the record stored as journal entry ${entry.seq} is not that entry`
      );
    }
    // A sound entry that does not follow the entry this process folded
    // before it: the journal changed after this process read it.
    if (entry.previous !== state.head) {
      throw journalChanged(
        `journal entry ${entry.seq} does not follow the entry this service read before`
      );
    }
    for (const c of entry.changes) {
      const tracked = state.overlay.get(c.path);
      if (tracked !== undefined && tracked.now !== c.before) {
        throw new WorkspaceError(
          'invalid_record',
          `journal entry ${entry.seq} changes ${c.path} from content the workspace does not hold`
        );
      }
    }
    if (baseUpdate !== undefined) {
      const { from, to, state: result } = baseUpdate;
      if (
        from.head !== state.base.head ||
        from.revision !== state.base.revision ||
        from.version !== state.base.version ||
        from.view !== state.base.view ||
        to.view !== from.view ||
        entry.changes.length !== 0 ||
        (result === 'current'
          ? to.head !== from.head
          : (result !== 'paused' && result !== 'advanced') ||
            to.version <= from.version) ||
        (entry.unchanged ?? []).some(
          ({ path, contentId }) =>
            result !== 'advanced' || state.overlay.get(path)?.now !== contentId
        )
      )
        throw new WorkspaceError(
          'invalid_record',
          'base update does not follow the workspace'
        );
      const files = entry.integration?.files ?? [];
      if (
        entry.integration !== undefined &&
        ((result === 'paused') !== files.some((f) => f.result === null) ||
          result === 'current' ||
          (entry.integration.resolves !== undefined &&
            (entry.integration.resolves !== entry.previous ||
              state.baseUpdate?.state !== 'paused' ||
              state.baseUpdate.to.head !== to.head)) ||
          !changesFit(
            files.map((f) => ({
              path: f.path,
              before: f.ours,
              after: f.result?.contentId ?? null,
            }))
          ) ||
          files.some((f) => {
            const tracked = state.overlay.get(f.path);
            return tracked === undefined
              ? f.ours !== f.base
              : tracked.now !== f.ours || tracked.base !== f.base;
          }))
      )
        throw new WorkspaceError(
          'invalid_record',
          'integration does not follow the workspace'
        );
      if (result === 'advanced') {
        for (const file of files) {
          const now = file.result?.contentId ?? null;
          if (now === file.theirs) state.overlay.delete(file.path);
          else {
            state.authors.add(entry.actor.principal);
            state.overlay.set(file.path, { base: file.theirs, now });
          }
        }
      }
      state.boundary = entry.seq;
      state.baseUpdate = baseUpdate;
      for (const { path } of entry.unchanged ?? []) state.overlay.delete(path);
      state.sorted = null;
    }
    if (entry.changes.length > 0) state.authors.add(entry.actor.principal);
    for (const change of entry.changes) {
      const tracked = state.overlay.get(change.path);
      if (tracked === undefined) {
        if (change.before !== change.after) {
          state.overlay.set(change.path, {
            base: change.before,
            now: change.after,
          });
          state.sorted = null;
        }
        continue;
      }
      tracked.now = change.after;
      if (tracked.now === tracked.base) {
        state.overlay.delete(change.path);
        state.sorted = null;
      }
    }
    if (entry.lifecycle !== undefined) {
      state.lifecycle = entry.lifecycle;
      if (entry.lifecycle.state === 'discarded') {
        state.overlay.clear();
        state.sorted = null;
        state.batches.clear();
        state.retries.clear();
        this.#liveFolds.delete(state);
      }
    } else {
      state.retries.set(
        writerKey(entry.actor.subject, entry.retry.id),
        entry.seq
      );
    }
    if (batch !== undefined) {
      state.batches.set(
        writerKey(entry.actor.subject, batch.client),
        batch.seq
      );
    }
    state.seq = entry.seq;
    state.head = entry.id;
    state.updatedAt = entry.at;
  }

  // The content id a path holds in a workspace, null when it holds no file.
  #current(state: State, base: BaseTree, path: string): string | null {
    if (base.revision !== state.base.revision) throw stale();
    const tracked = state.overlay.get(path);
    return tracked === undefined ? (base.ids.get(path) ?? null) : tracked.now;
  }

  // The existing files of a workspace in path order: the base's paths with
  // the workspace's changes merged in, starting after `after` and limited
  // to `prefix`.
  *#walk(
    state: State | undefined,
    base: BaseTree,
    range: {
      readonly prefix?: string;
      readonly after?: string;
      readonly inclusive?: boolean;
    }
  ): Generator<Walked> {
    if (state !== undefined && base.revision !== state.base.revision)
      throw stale();
    const prefix = range.prefix ?? '';
    // Start at the later of the prefix and the cursor.
    const afterCursor = range.after !== undefined && range.after >= prefix;
    const from = afterCursor ? range.after : prefix;
    const inclusive = afterCursor ? range.inclusive === true : true;
    const own = state === undefined ? [] : this.#changedPaths(state);
    let i = seek(base.paths, from, inclusive);
    let j = seek(own, from, inclusive);
    for (;;) {
      const a = base.paths[i];
      const b = own[j];
      if (a === undefined && b === undefined) return;
      let path: string;
      // The path's number in the base, when the base holds it.
      let index: number | null = null;
      if (b === undefined || (a !== undefined && a < b)) {
        path = a;
        index = i;
        i += 1;
      } else {
        path = b;
        j += 1;
        if (a === b) {
          index = i;
          i += 1;
        }
      }
      if (!path.startsWith(prefix)) return;
      const tracked = state?.overlay.get(path);
      const contentId =
        tracked === undefined ? (base.ids.get(path) ?? null) : tracked.now;
      if (contentId === null) continue;
      yield { path, contentId, changed: tracked !== undefined, index };
    }
  }

  // The paths a workspace changed, in order. Sorted once and kept until an
  // entry adds a path to the overlay or takes one out; never changed in
  // place, so a walk that holds the list keeps one view.
  #changedPaths(state: State): readonly string[] {
    state.sorted ??= [...state.overlay.keys()].sort(byCodeUnit);
    return state.sorted;
  }

  // A workspace's base revision, parsed once per process and kept for every
  // workspace on it. The record holds every path of the repository, so the
  // first call for a revision costs what the repository's size costs, and
  // every later one a map lookup.
  #base(
    source: State | WorkspaceMeta | ServiceHeadRecord,
    revision = 'base' in source ? source.base.revision : source.revision
  ): Promise<BaseTree> {
    const meta = 'meta' in source ? source.meta : source;
    const key = revisionKey(meta.tenant, meta.repo, revision);
    const cached = this.#bases.get(key);
    if (cached !== undefined) {
      this.#bases.delete(key);
      this.#bases.set(key, cached);
      return cached;
    }
    const loading = this.#loadBase(key, revision);
    this.#bases.set(key, loading);
    loading.catch(() => {
      if (this.#bases.get(key) === loading) this.#bases.delete(key);
    });
    for (const oldest of this.#bases.keys()) {
      if (this.#bases.size <= this.#maxBases) break;
      if (oldest !== key) this.#bases.delete(oldest);
    }
    return loading;
  }

  // Runs `work` while the repository stays served under the cutover a call
  // entered under, through the host's hold when it gave one; null when it is
  // served no more.
  #whileServed<T>(at: Served, work: () => Promise<T>): Promise<T | null> {
    if (this.#hold === undefined) return work();
    return this.#hold(at.tenant, at.repo, at.generation, work);
  }

  // Keeps a base revision this process built itself, as #base keeps one it
  // loaded, unless one is kept already.
  #keepBase(key: string, tree: BaseTree): void {
    if (this.#bases.has(key)) return;
    this.#bases.set(key, Promise.resolve(tree));
    for (const oldest of this.#bases.keys()) {
      if (this.#bases.size <= this.#maxBases) break;
      if (oldest !== key) this.#bases.delete(oldest);
    }
  }

  async #loadBase(key: string, revision: string): Promise<BaseTree> {
    const record = await this.#immutable<StoredRevision>(key);
    if (record === undefined) {
      throw new WorkspaceError(
        'invalid_record',
        `the base revision ${revision} is missing`
      );
    }
    const entries = record.entries.map(([path, contentId]) => ({
      path,
      contentId,
    }));
    if (
      record.v !== 1 ||
      record.id !== revision ||
      revisionId(entries) !== revision
    ) {
      throw new WorkspaceError(
        'invalid_record',
        `the record stored as revision ${revision} is not that revision`
      );
    }
    const paths = entries.map((e) => e.path).sort(byCodeUnit);
    return {
      revision,
      paths,
      ids: new Map(entries.map((e) => [e.path, e.contentId])),
    };
  }

  // Seals one file under the repository's content name for it, unless it is
  // stored already. The facts go first, as the migrator writes them, so no
  // content is stored without them.
  async #seal(
    authorization: Authorization,
    tenant: string,
    repo: string,
    path: string,
    contentId: string,
    bytes: Uint8Array
  ): Promise<void> {
    const file = { path, contentId };
    const key = contentKey(tenant, repo, file);
    if ((await this.#backend.get(key)) !== undefined) return;
    const facts: StoredFacts = { v: 1, path, contentId, ...fileFacts(bytes) };
    await this.#backend.put(factsKey(tenant, repo, file), encodeRecord(facts));
    const sealed = await this.#custody.seal(
      authorization,
      path,
      bytes,
      this.#backend
    );
    const record: StoredContent = {
      v: 1,
      path,
      contentId,
      size: bytes.length,
      sealed,
    };
    await this.#create(key, record);
  }

  // One sealed file, opened through key custody and checked against the
  // content id it was asked for by. A cached record that does not open is
  // dropped and read again from the backend.
  async #openFile(
    authorization: Authorization,
    tenant: string,
    repo: string,
    path: string,
    contentId: string,
    // The most bytes the file may hold. A larger one is refused by the size
    // its record states, before it is decrypted.
    limit?: number
  ): Promise<Uint8Array> {
    const key = contentKey(tenant, repo, { path, contentId });
    const open = async (record: StoredContent | undefined) => {
      if (record === undefined) {
        throw new WorkspaceError(
          'invalid_record',
          `the content of ${path} is missing`,
          { path }
        );
      }
      if (
        record.v !== 1 ||
        record.path !== path ||
        record.contentId !== contentId
      ) {
        throw new WorkspaceError(
          'invalid_record',
          `the record stored for ${path} names other content`,
          { path }
        );
      }
      if (limit !== undefined && record.size > limit) {
        throw new WorkspaceError(
          'too_large',
          `${path} is over ${limit} bytes`,
          { path, limit }
        );
      }
      const bytes = await this.#custody.open(
        authorization,
        path,
        record.sealed,
        this.#backend
      );
      if (address(bytes) !== contentId || bytes.length !== record.size) {
        throw new WorkspaceError(
          'invalid_record',
          `${path} does not decrypt to ${contentId}`,
          { path }
        );
      }
      return bytes;
    };
    if (this.#cache !== undefined) {
      const cached = await this.#cached<StoredContent>(key);
      if (cached !== undefined) {
        try {
          return await open(cached);
        } catch (error) {
          const code = (error as { code?: unknown }).code;
          if (code !== 'invalid_record' && code !== 'decrypt_failed') {
            throw error;
          }
          await this.#cache.evict(key).catch(() => undefined);
        }
      }
    }
    try {
      return await open(await this.#read<StoredContent>(key));
    } catch (error) {
      // The record the backend holds does not decrypt. The caller did
      // nothing to cause that: it is a damaged record, reported as one.
      if ((error as { code?: unknown }).code === 'decrypt_failed') {
        throw new WorkspaceError(
          'invalid_record',
          `the content stored for ${path} does not decrypt`,
          { path }
        );
      }
      throw error;
    }
  }

  // An immutable record: from the object cache when there is one, and from
  // the backend when the cache has no answer.
  async #immutable<T>(key: string): Promise<T | undefined> {
    return (await this.#cached<T>(key)) ?? this.#read<T>(key);
  }

  // A record from the object cache, undefined when there is no cache, it
  // does not hold the record, or it failed.
  async #cached<T>(key: string): Promise<T | undefined> {
    if (this.#cache === undefined) return undefined;
    try {
      const bytes = await this.#cache.get(key);
      return bytes === undefined ? undefined : (decodeRecord(bytes) as T);
    } catch {
      return undefined;
    }
  }

  async #read<T>(key: string): Promise<T | undefined> {
    const bytes = await this.#backend.get(key);
    return bytes === undefined ? undefined : (decodeRecord(bytes) as T);
  }

  // A journal record as stored: undefined when the key holds nothing, and
  // DAMAGED when its bytes do not decode to a record. Only the decoding is
  // judged here: a backend that fails, whatever it throws, is the caller's
  // to see and retry.
  async #journalRead(key: string): Promise<unknown> {
    const bytes = await this.#backend.get(key);
    if (bytes === undefined) return undefined;
    try {
      const record = decodeRecord(bytes);
      return record === undefined ? DAMAGED : record;
    } catch {
      return DAMAGED;
    }
  }

  // Creates a record once. True when this call wrote it.
  async #create(key: string, record: unknown): Promise<boolean> {
    return (
      (await this.#backend.putIfAbsent?.(key, encodeRecord(record))) === true
    );
  }

  // Runs `work` after every earlier call that holds the same workspace in
  // this process, so one process appends a workspace's entries one at a
  // time. Other processes are ordered by the journal's atomic create.
  #locked<T>(
    key: string,
    work: () => Promise<T>,
    locks = this.#locks
  ): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve();
    const result = previous.then(work, work);
    const settled = result.then(
      () => undefined,
      () => undefined
    );
    locks.set(key, settled);
    void settled.then(() => {
      if (locks.get(key) === settled) locks.delete(key);
    });
    return result;
  }
}

// The name every workspace of a repository is indexed under, beside the key
// of each owner and member, for `overview`. It is no did:key, so no key's
// own index can collide with it.
const EVERY = 'every';

function emptySlot(): GraphSlot {
  return { model: null, last: null, stopped: null };
}

function stale(reason: 'behind' | 'changed' = 'changed'): WorkspaceError {
  return new WorkspaceError(
    'stale_result',
    reason === 'behind'
      ? 'the index is catching up to the workspace. Retry the query'
      : 'the workspace or access changed. Read the current version',
    { reason }
  );
}

function unknown(id: unknown): WorkspaceError {
  return new WorkspaceError(
    'not_found',
    typeof id === 'string' && WORKSPACE_ID.test(id)
      ? `no workspace ${id} that you may reach`
      : 'a workspace is named by its 32-character id'
  );
}

function expectSequence(state: State, expected: number | undefined): void {
  if (expected !== undefined && expected !== state.seq)
    throw new WorkspaceError(
      'stale_write',
      `the workspace is at sequence ${state.seq}, not ${expected}`,
      { seq: state.seq, expected }
    );
}

function infoOf(state: State): WorkspaceInfo {
  const { meta } = state;
  return {
    id: meta.id,
    repo: meta.repo,
    name: meta.name,
    base: state.base,
    owner: {
      principal: meta.owner.principal,
      subject: meta.owner.subject,
      kind: meta.owner.kind,
    },
    createdAt: meta.createdAt,
    shared: state.members.length > 0,
    ...(state.lifecycle === undefined
      ? {}
      : { lifecycle: state.lifecycle.state }),
  };
}

// Applies text edits to a file's bytes in order, each against what the ones
// before it produced.
function applyEdits(
  path: string,
  bytes: Uint8Array,
  edits: PatchInput['files'][number]['edits']
): Uint8Array {
  const failed = (
    reason: string,
    message: string,
    more: Record<string, unknown> = {}
  ): WorkspaceError =>
    new WorkspaceError('patch_failed', message, { path, reason, ...more });
  if (fileFacts(bytes).binary) {
    throw failed('binary', `${path} is a binary file; write it whole instead`);
  }
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    throw failed('binary', `${path} is not UTF-8 text; write it whole instead`);
  }
  edits.forEach((edit, index) => {
    const first = text.indexOf(edit.find);
    if (first === -1) {
      throw failed('no_match', `edit ${index} of ${path} found no such text`, {
        edit: index,
      });
    }
    if (edit.all === true) {
      // Sized before it is built: many matches of a short text replaced by
      // a longer one would otherwise make a string far past the bound
      // before the bound is checked. A character is at least one byte, so
      // a result with more characters than the bound has bytes is over it.
      const matches = occurrences(text, edit.find, edit.find.length);
      const length =
        text.length + matches * (edit.replace.length - edit.find.length);
      if (length > FILE_BYTES) throw tooLarge(path);
      // Split and joined, so the replacement is taken as it stands, `$`
      // included. Not `replaceAll`: with millions of matches it ran out of
      // a 128 MiB V8 heap, with a function or a text to put in, where this
      // went through (Node 24, 8 MiB of one letter).
      text = text.split(edit.find).join(edit.replace);
      return;
    }
    if (text.indexOf(edit.find, first + 1) !== -1) {
      throw failed(
        'ambiguous',
        `edit ${index} of ${path} matches more than once; give more of the surrounding text, or set all`,
        // Counted as the check above sees them, overlapping ones too: `aa`
        // is in `aaa` twice.
        { edit: index, matches: occurrences(text, edit.find, 1) }
      );
    }
    text =
      text.slice(0, first) +
      edit.replace +
      text.slice(first + edit.find.length);
  });
  const next = encoder.encode(text);
  if (next.length > FILE_BYTES) throw tooLarge(path);
  return next;
}

// How often `find` is in `text`, where one match starts at least `step`
// characters after the one before: the length of `find` for matches that do
// not overlap, as a replacement of every match takes them, and 1 for every
// place the text is found.
function occurrences(text: string, find: string, step: number): number {
  let count = 0;
  for (
    let at = text.indexOf(find);
    at !== -1;
    at = text.indexOf(find, at + step)
  ) {
    count += 1;
  }
  return count;
}

// The refusal for a patch whose result would pass the bound of one file.
function tooLarge(path: string): WorkspaceError {
  return new WorkspaceError(
    'too_large',
    `${path} would be over ${FILE_BYTES} bytes`,
    { path, limit: FILE_BYTES }
  );
}

// Restore the file ids that preceded one journal entry.
function rewind(
  files: Map<string, string>,
  changes: readonly PathChange[]
): void {
  for (const c of changes) {
    if (c.before === null) files.delete(c.path);
    else files.set(c.path, c.before);
  }
}

// What a workspace holds once `changes` apply to its base: every path with
// content, in path order, as a revision lists them.
function contentOf(
  base: BaseTree,
  changes: readonly PathChange[]
): { path: string; contentId: string }[] {
  const changed = new Map(changes.map((c) => [c.path, c.after]));
  const entries: { path: string; contentId: string }[] = [];
  for (const path of base.paths) {
    if (changed.has(path)) continue;
    const contentId = base.ids.get(path);
    if (contentId !== undefined) entries.push({ path, contentId });
  }
  for (const [path, contentId] of changed) {
    if (contentId !== null) entries.push({ path, contentId });
  }
  return entries.sort((a, b) => byCodeUnit(a.path, b.path));
}

// #apply mutates tracked paths and batch counters. Extend a private copy
// so concurrent readers keep the verified tree at their original pin.
function extendDeliveryFold(prefix: State): State {
  const fold = newState(prefix.meta);
  fold.seq = prefix.seq;
  fold.head = prefix.head;
  fold.lifecycle = prefix.lifecycle;
  fold.baseUpdate = prefix.baseUpdate;
  fold.authors = new Set(prefix.authors);
  fold.overlay = structuredClone(prefix.overlay);
  fold.batches = new Map(prefix.batches);
  return fold;
}

// A workspace's state before any of its membership or journal is read.
function newState(meta: WorkspaceMeta): State {
  return {
    meta,
    get base() {
      const update = this.baseUpdate;
      if (update === undefined) return meta.base;
      return update.state === 'advanced' ? update.to : update.from;
    },
    membersVersion: 0,
    members: [],
    membersBy: null,
    folded: false,
    seq: 0,
    head: null,
    updatedAt: meta.createdAt,
    authors: new Set(meta.sourceAuthors),
    overlay: new Map(),
    sorted: null,
    retries: new Map(),
    batches: new Map(),
    checkpoints: [],
    proposals: [],
  };
}

// A journal record whose bytes do not decode.
const DAMAGED = Symbol('damaged record');

// Errors that show the journal changed after this process read it, as
// opposed to a record that is damaged: only these have the workspace
// refused for the rest of the process.
const CHANGED = new WeakSet<WorkspaceError>();
// The refusals of a workspace this process refuses for its lifetime.
const REFUSED = new WeakSet<WorkspaceError>();
function journalChanged(message: string): WorkspaceError {
  const error = new WorkspaceError('invalid_record', message);
  CHANGED.add(error);
  return error;
}
function changedJournal(error: unknown): boolean {
  return error instanceof WorkspaceError && CHANGED.has(error);
}

// A journal entry's changes as the fold and replay accept them: each names
// a valid workspace path, once, with content ids or null.
function changesFit(changes: unknown): changes is PathChange[] {
  if (!Array.isArray(changes)) return false;
  const paths = new Set<string>();
  for (const change of changes as unknown[]) {
    const c = change as Partial<PathChange> | null;
    if (
      c === null ||
      typeof c !== 'object' ||
      typeof c.path !== 'string' ||
      paths.has(c.path) ||
      !(c.before === null || typeof c.before === 'string') ||
      !(c.after === null || typeof c.after === 'string')
    ) {
      return false;
    }
    try {
      exactPath('path', c.path);
    } catch {
      return false;
    }
    paths.add(c.path);
  }
  return true;
}

// An earlier checkpoint keeps its base even if the workspace has advanced.
function staleBase(
  checkpoint: CheckpointRecord,
  head: ServiceHeadRecord
): WorkspaceError {
  const { base } = checkpoint;
  return new WorkspaceError(
    'stale_base',
    `${base.view} is at version ${head.version}, past this checkpoint's base, version ${base.version}. Create a new checkpoint on the updated base`,
    {
      view: base.view,
      base: { version: base.version, head: base.head },
      head: { version: head.version, id: head.id },
    }
  );
}

function proposalInfo(record: ProposalRecord): ProposalInfo {
  return {
    position: record.seq,
    id: record.id,
    view: record.view,
    base: { version: record.baseVersion, head: record.base },
    revision: record.revision,
    changed: record.paths.length,
    proposedAt: record.at,
    proposedBy: { subject: record.actor.subject, kind: record.actor.kind },
  };
}
