import {
  type Action,
  type ActorClaim,
  assertCheckResult,
  assertPath,
  assertPattern,
  AuthorityError,
  canonicalSymbols,
  type CheckResult,
  type LandingStatus,
  MAX_EVIDENCE,
  type Proof,
  type ReviewRequirement,
  type Scope,
  SCOPES,
  type SymbolScope,
} from '@thaddeus.run/authority';
import {
  type Locator,
  SYMBOL_KINDS,
  type SymbolKind,
} from '@thaddeus.run/graph';
import { PublicIdentity } from '@thaddeus.run/identity';

import type { SnapshotCursor, Trial } from './bisect';
import { WorkspaceError } from './errors';
import type {
  QueryCoverage,
  QueryOptions,
  QueryPage,
  RepositoryQuery,
  SymbolRow,
} from './indexed';
import {
  CALL_FILES,
  MEMBERS,
  NAME_LENGTH,
  PAGE_ENTRIES,
  PAGE_WORKSPACES,
  PATCH_EDITS,
  PATCH_FILES,
  QUERY_MATCHES,
  QUERY_TEXT,
  QUEUE_PAGE,
} from './limits';
import {
  type BaseUpdate,
  type BatchSequence,
  byCodeUnit,
  type PathChange,
  type WorkspaceActor,
  type WorkspaceBase,
  type WorkspaceMember,
} from './records';
import type {
  TransactionInput,
  TransactionRecord,
  TransactionStep,
} from './transaction';

// The calls a workspace takes, what each one carries and answers, and the
// action a caller signs for it. The service, the HTTP handler and the client
// all read these shapes from here, so a request means the same to each.
//
// Every call is one signed request. The action a caller signs is worked out
// from the call and its input alone (`actionFor`), so the service and the
// client always agree on it: the scope the call needs, and the exact paths a
// read, write or patch names, or else the patterns the caller says its
// credential covers.

/** Calls shared by the public service, hosted router and MCP tools. */
export const OPS = [
  'session',
  'create',
  'list',
  'get',
  'files',
  'changes',
  'read',
  'write',
  'patch',
  'edit-targets',
  'query',
  'members',
  'share',
  'checkpoint',
  'checkpoints',
  'queue',
  'propose',
  'approve',
  'land',
] as const;
/** Extra calls served by the standalone trusted service. */
export const CORE_OPS: readonly [
  ...typeof OPS,
  'update-base',
  'conflicts',
  'sync',
  'bisect',
  'revert',
  'record-check',
  'coordinate',
  'suspend',
  'resume',
  'discard',
  'snapshot',
] = [
  ...OPS,
  'update-base',
  'conflicts',
  'sync',
  'bisect',
  'revert',
  'record-check',
  'coordinate',
  'suspend',
  'resume',
  'discard',
  'snapshot',
];
export type WorkspaceOp = (typeof CORE_OPS)[number];

/** The calls that act on one workspace and name it in their path. */
export const WORKSPACE_OPS: ReadonlySet<WorkspaceOp> = new Set<WorkspaceOp>([
  'bisect',
  'revert',
  'record-check',
  'get',
  'suspend',
  'resume',
  'discard',
  'sync',
  'files',
  'changes',
  'read',
  'write',
  'patch',
  'edit-targets',
  'query',
  'members',
  'share',
  'update-base',
  'conflicts',
  'checkpoint',
  'checkpoints',
  'queue',
  'propose',
  'approve',
  'land',
  'snapshot',
]);

/** The calls that store something, which a host at a storage limit refuses. */
export const STORING_OPS: ReadonlySet<WorkspaceOp> = new Set<WorkspaceOp>([
  'bisect',
  'revert',
  'record-check',
  'coordinate',
  'suspend',
  'resume',
  'discard',
  'create',
  'write',
  'patch',
  'share',
  'update-base',
  'checkpoint',
  'propose',
  'approve',
  'land',
]);

// The scope each call signs for. A patch or base update can carry
// a second proof for read access.
const OP_SCOPE: Readonly<Record<Exclude<WorkspaceOp, 'session'>, Scope>> = {
  create: 'edit',
  suspend: 'edit',
  resume: 'edit',
  discard: 'edit',
  list: 'read',
  get: 'read',
  sync: 'read',
  files: 'read',
  changes: 'read',
  read: 'read',
  write: 'edit',
  patch: 'edit',
  'edit-targets': 'read',
  query: 'read',
  members: 'read',
  share: 'edit',
  'update-base': 'edit',
  conflicts: 'read',
  bisect: 'edit',
  revert: 'edit',
  checkpoint: 'edit',
  checkpoints: 'read',
  queue: 'read',
  'record-check': 'execute',
  coordinate: 'integrate',
  propose: 'edit',
  approve: 'review',
  land: 'integrate',
  snapshot: 'read',
};

/** The scope the action of `op` carries: what a credential must hold for it. */
export function scopeOf(op: Exclude<WorkspaceOp, 'session'>): Scope {
  return OP_SCOPE[op];
}

/**
 * The patterns a caller signs for on a call that names no file: the paths
 * its credential covers, `**` when it leaves them out. What the call answers
 * is cut down to them.
 */
export interface Covered {
  readonly symbols?: SymbolScope;
  readonly paths?: readonly string[];
  readonly except?: readonly string[];
}

export interface SessionInput extends Covered {
  readonly scope: Scope;
}

export interface CreateInput extends Covered {
  // The view and version to start from: `main` and its newest version when
  // left out.
  readonly base?: { readonly view?: string; readonly version?: number };
  readonly name?: string;
  // Sent again with the same retry id, the request returns the workspace it
  // first created.
  readonly retry: string;
}

export interface ListInput extends Covered {
  // The id of the last workspace of the page before.
  readonly after?: string;
  readonly limit?: number;
}

/** The last journal entry the caller applied. Sequence zero names the opening base. */
export interface JournalPosition {
  readonly seq: number;
  readonly entry: string | null;
}

export type LifecycleInput = Covered & { readonly expect: JournalPosition } & (
    | { readonly op: 'discard' }
    | { readonly op: 'suspend'; readonly environment?: string | null }
    | { readonly op: 'resume'; readonly execute?: Proof }
  );

export interface GetInput extends Covered {
  readonly after?: JournalPosition;
}

export interface SyncInput extends Covered {
  readonly after: JournalPosition;
  readonly limit?: number;
}

export interface SyncEntry extends JournalPosition {
  readonly entry: string;
  /** Null means refresh the file listing after a base advance. */
  readonly changes: readonly PathChange[] | null;
  readonly baseUpdate?: BaseUpdate;
}

export interface SyncResult {
  readonly entries: readonly SyncEntry[];
  readonly through: JournalPosition;
  readonly more: boolean;
}

/**
 * A place in the base, as a cursor names it when a page ended at a path the
 * caller may not read: the number of that path among the base's paths. Only
 * the service can turn it into a path, so a cursor never names a path its
 * answer left out.
 */
export interface PositionCursor {
  readonly position: number;
  // Absent for the opening base.
  readonly version?: number;
}

/**
 * Where a page of `files` or `changes` starts: after this path, or after
 * this place in the base. A caller passes back the `next` it was answered.
 */
export type PageCursor = string | PositionCursor;

/** One reader's tree at a particular journal entry and membership version. */
export interface Snapshot extends JournalPosition {
  readonly membersVersion: number;
  readonly revision: string;
}

export interface ProjectionInput extends Covered {
  readonly projection: 'delivery-v1';
  readonly at: 'current' | Snapshot;
  readonly acknowledged?: JournalPosition;
  readonly prefix?: string;
  readonly after?: string;
  readonly limit?: number;
}

export interface Projection {
  readonly projection: 'delivery-v1';
  readonly at: Snapshot;
  readonly entries: readonly [string, string][];
  readonly next: string | null;
}

export interface FilesInput extends Covered {
  /** Omit revision only to discover it on the first listing. */
  readonly at?: JournalPosition & { membersVersion: number; revision?: string };
  // Only paths that start with this.
  readonly prefix?: string;
  // The `next` of the page before.
  readonly after?: PageCursor;
  readonly limit?: number;
}

export interface ChangesInput extends Covered {
  // The `next` of the page before.
  readonly after?: PageCursor;
  readonly limit?: number;
}

/** One file to read, whole or a slice of it. */
export interface FileRequest {
  readonly path: string;
  readonly offset?: number;
  readonly length?: number;
}

export interface ReadInput extends Covered {
  readonly at?: Snapshot;
  readonly files: readonly FileRequest[];
}

/**
 * One file edit with exact bytes. `expect` is the content id the caller
 * believes the path holds, or null for no file; the edit is refused as
 * stale when the workspace holds something else.
 */
export type FileEdit =
  | {
      readonly kind: 'write';
      readonly path: string;
      readonly bytes: Uint8Array;
      readonly expect?: string | null;
    }
  | {
      readonly kind: 'delete';
      readonly path: string;
      readonly expect?: string;
    };

/** The sequence a caller believes the workspace is at. */
export interface ExpectSeq {
  readonly seq: number;
  /** Also require the acknowledged entry at this sequence. */
  readonly entry?: string | null;
}

/**
 * A write sent as an autosave batch carries `batch`: the next number in its
 * client's run, which must also say in `expect.seq` where the workspace
 * stood. The service commits a client's batches only in order and each
 * once. A batch whose response was lost is sent again with the same retry
 * id and answered from what it committed.
 */
export interface WriteInput {
  readonly retry: string;
  readonly expect?: ExpectSeq;
  readonly edits: readonly FileEdit[];
  readonly batch?: BatchSequence;
}

/**
 * One text replacement: `find` must occur exactly once in the file, or at
 * least once when `all` is set, and every occurrence is then replaced.
 */
export interface TextEdit {
  readonly find: string;
  readonly replace: string;
  readonly all?: boolean;
}

export interface FilePatchRequest {
  readonly path: string;
  readonly expect?: string;
  readonly edits: readonly TextEdit[];
}

/**
 * Text edits the service applies to files it reads itself, so the caller
 * sends the change and not the file. The service opens each file with
 * `read` and seals the result with `edit`, so beside the request's own
 * `edit` proof the input carries a second proof from the same key for
 * `read` over the same paths (`readActionFor`).
 */
export interface PatchInput {
  readonly retry: string;
  readonly expect?: ExpectSeq;
  readonly files: readonly FilePatchRequest[];
  readonly read: { readonly proof: Proof };
}

/**
 * Where a query page starts: after this line of this path, after the whole
 * path when it names no line, or after a place in the base.
 */
export type QueryCursor =
  | { readonly path: string; readonly line?: number }
  | PositionCursor;

export interface QueryInput extends Covered {
  // Text to find, as it stands: no pattern syntax.
  readonly text: string;
  readonly prefix?: string;
  readonly ignoreCase?: boolean;
  readonly after?: QueryCursor;
  readonly limit?: number;
}

export interface SearchCursor {
  readonly cursor: QueryCursor | { readonly offset: number };
  readonly binding: string;
}

/** Search a published view without opening an editable workspace. */
export interface RepositorySearch {
  readonly kind: 'code' | 'symbols';
  readonly text: string;
  readonly at?: number;
  readonly limit?: number;
  readonly after?: SearchCursor;
}

export type RepositorySearchPage = {
  readonly view: string;
  readonly version: number;
  readonly revision: string;
  readonly head: number;
  readonly next: SearchCursor | null;
} & (
  | {
      readonly kind: 'code';
      readonly rows: readonly QueryMatch[];
      readonly scanned: QueryResult['scanned'];
      readonly skipped: readonly string[];
    }
  | {
      readonly kind: 'symbols';
      readonly rows: readonly SymbolRow[];
      readonly analyzer: NonNullable<QueryPage['analyzer']>;
      readonly coverage: QueryCoverage;
      readonly completeness: 'unproven';
    }
);

export type MembersInput = Covered;

export interface ShareInput extends Covered {
  // The membership version this change replaces: 0 for a workspace nobody
  // has shared yet.
  readonly expectedVersion: number;
  // Everyone the workspace is shared with from now on. An empty list makes
  // it the owner's alone again.
  readonly members: readonly WorkspaceMember[];
}

/**
 * Binds the workspace's content as it stands to a name. With `expect`, the
 * workspace must be at that sequence, so a caller checkpoints exactly what
 * it last saw.
 */
export interface CheckpointInput extends Covered {
  readonly name: string;
  readonly retry: string;
  readonly expect?: ExpectSeq;
}

export interface CheckpointsInput extends Covered {
  // The `seq` of the last checkpoint of the page before.
  readonly after?: number;
  readonly limit?: number;
}

export interface QueueInput extends Covered {
  /** The proposal position returned as next on the preceding page. */
  readonly after?: number;
  readonly limit?: number;
  /** Digest returned for the same page on the previous poll. */
  readonly known?: string;
}

/** An exact queue entry. The workspace may have moved on since this proposal. */
export interface IntegrationSource {
  readonly workspace: string;
  readonly proposal: Pick<ProposalInfo, 'id' | 'position'>;
}

export interface CoordinateInput extends Covered {
  readonly read: { readonly proof: Proof };
  readonly edit: { readonly proof: Proof };
  readonly sources: readonly IntegrationSource[];
}

export interface IntegrationCandidate {
  readonly workspace: string;
  readonly checkpoint: number;
  readonly proposal: ProposalInfo;
}

export type CoordinationResult =
  | { readonly kind: 'preparing' }
  | {
      readonly kind: 'landed';
      readonly version: number;
      readonly head: string;
      readonly revision: string;
      readonly attempt: string;
      readonly evidence: readonly string[];
    }
  | {
      readonly kind: 'pending';
      readonly candidate: IntegrationCandidate;
      readonly status: LandingStatus;
    }
  | {
      readonly kind: 'escalated';
      readonly reason:
        | 'failed_check'
        | 'analysis_unavailable'
        | 'conflict'
        | 'compute_limit'
        | NonNullable<LandingStatus['escalation']>;
      readonly candidate?: IntegrationCandidate;
      readonly status?: LandingStatus;
    };

export interface RecordCheckInput extends ProposeInput, CheckResult {
  readonly proposal: string;
  readonly policyVersion: number;
  /** Consecutive per check name, proposal and policy, starting at one. */
  readonly run: number;
}

export interface QueueItem {
  readonly checkpoint: {
    readonly seq: number;
    readonly id: string;
    readonly name: string;
  };
  readonly proposal: ProposalInfo;
  readonly attemptedAt: number | null;
  readonly state:
    | {
        readonly kind: 'landed';
        readonly review?: ReviewRequirement;
        readonly head: string;
        readonly version: number;
        readonly evidence: readonly string[];
      }
    | {
        readonly kind: 'conflict';
        readonly review?: ReviewRequirement;
        readonly head: string;
        readonly version: number;
      }
    | (LandingStatus & { readonly kind: 'pending' | 'ready' | 'escalated' });
}

export interface QueuePage {
  readonly version: string;
  /** Null if the caller already has this version, including its cursor. */
  readonly items: readonly QueueItem[] | null;
  readonly next: number | null;
}

/** A checkpoint by its name, or by its number in the workspace. */
export type CheckpointRef = string | number;

/** Read-only operations pinned to one named or numbered checkpoint. */
export type SnapshotInput = Covered & {
  readonly checkpoint: CheckpointRef;
  readonly checkpointId?: string;
} & (
    | { readonly op: 'lookup' }
    | { readonly op: 'read'; readonly files: readonly FileRequest[] }
    | {
        readonly op: 'list';
        readonly prefix?: string;
        readonly after?: PageCursor;
        readonly limit?: number;
      }
    | {
        readonly op: 'grep';
        readonly text: string;
        readonly prefix?: string;
        readonly ignoreCase?: boolean;
        readonly after?: QueryCursor;
        readonly limit?: number;
      }
  );

/** Verified checkpoint metadata returned by a snapshot lookup. */
export interface SnapshotLookupResult {
  readonly workspace: string;
  readonly base: WorkspaceBase;
  readonly at: JournalPosition;
  readonly checkpoint: Pick<CheckpointResult, 'id' | 'name' | 'revision'> & {
    readonly seq: number;
  };
}

/** Offers a checkpoint for landing on the view the workspace's base is from. */
export interface ProposeInput extends Covered {
  readonly checkpoint: CheckpointRef;
  readonly read?: { readonly proof: Proof };
}

/**
 * Lands a proposed checkpoint on its view. `evidence` names approvals and
 * check results recorded for the proposal's candidate, for a view whose
 * landing rule asks for them.
 */
export interface LandInput extends Covered {
  readonly checkpoint: CheckpointRef;
  readonly evidence?: readonly string[];
  readonly actorClaims?: readonly ActorClaim[];
}

export interface BisectInput extends Covered {
  readonly read: { readonly proof: Proof };
  readonly run: string;
  readonly from?: number;
  readonly trial?: Trial;
  readonly snapshot?: string | SnapshotCursor;
}

export interface RevertInput extends Covered {
  readonly read: { readonly proof: Proof };
  readonly version: number;
  readonly head: string;
  readonly retry: string;
}

export interface RevertResult extends WriteResult {
  readonly actor: WorkspaceActor;
  readonly reverts: string;
}

export interface ConflictsInput extends Covered {
  readonly seq?: number;
  readonly path?: string;
  readonly side?: 'base' | 'ours' | 'theirs';
}

export interface UpdateBaseInput extends Covered {
  readonly read?: { readonly proof: Proof };
  readonly resolve?: {
    readonly entry: string;
    readonly edits: readonly FileEdit[];
  };
  readonly expect: ExpectSeq;
  readonly retry: string;
}

export interface UpdateBaseResult extends BaseUpdate {
  readonly seq: number;
  readonly entry: string;
  readonly retried: boolean;
}

/** A workspace as a listing names it. */
export interface WorkspaceInfo {
  /** Absent on workspaces that have never been suspended. */
  readonly lifecycle?: 'suspended' | 'active' | 'discarded';
  readonly id: string;
  readonly repo: string;
  readonly name: string | null;
  readonly base: WorkspaceBase;
  // The key that created the workspace, the member behind it and its kind.
  readonly owner: {
    readonly principal: string;
    readonly subject: string;
    readonly kind: string;
  };
  readonly createdAt: number;
  // True while the workspace is shared with anyone besides its owner.
  readonly shared: boolean;
}

/** What the caller may do in a workspace. */
export interface WorkspaceAccess {
  readonly owner: boolean;
  readonly scopes: readonly ('read' | 'edit')[];
  readonly paths: readonly string[];
  readonly except: readonly string[];
}

/** A workspace with where its journal stands. */
export interface WorkspaceStatus extends WorkspaceInfo {
  /** Latest boundary, retained across edits and restarts. */
  readonly baseUpdate?: BaseUpdate;
  // How many transactions the workspace has committed, and the id of the
  // last, null before the first.
  readonly seq: number;
  readonly head: string | null;
  // How many paths differ from the base, whatever the caller may read.
  readonly changed: number;
  readonly updatedAt: number;
  readonly membersVersion: number;
  readonly access: WorkspaceAccess;
}

export interface ListResult {
  readonly workspaces: readonly WorkspaceInfo[];
  // The id to pass as `after` for the next page, null on the last.
  readonly next: string | null;
}

/**
 * A workspace as a host's overview lists it: where its journal stands and
 * how many keys it is shared with, and no path or content.
 */
export interface WorkspaceOverview extends WorkspaceInfo {
  readonly seq: number;
  readonly head: string | null;
  readonly changed: number;
  readonly updatedAt: number;
  readonly members: number;
}

export interface OverviewResult {
  readonly workspaces: readonly WorkspaceOverview[];
  readonly next: string | null;
}

/** One file of a workspace, and whether it differs from the base. */
export interface FileEntry {
  readonly path: string;
  readonly contentId: string;
  readonly changed: boolean;
}

export interface FilesResult {
  readonly at?: Snapshot;
  readonly seq: number;
  readonly entries: readonly FileEntry[];
  readonly next: PageCursor | null;
}

export interface ChangesResult {
  readonly seq: number;
  readonly base: WorkspaceBase;
  readonly changes: readonly PathChange[];
  // Changed paths on this page the caller may not read.
  readonly hidden: number;
  readonly next: PageCursor | null;
}

/**
 * One file a read answers. `contentId` is null when the path holds no file.
 * `bytes` is the slice asked for, cut short when the call's byte budget ran
 * out; null with `deferred` when the budget ran out before this file, which
 * the caller reads again.
 */
export interface FileContent {
  readonly path: string;
  readonly contentId: string | null;
  readonly size: number | null;
  readonly offset: number;
  readonly bytes: Uint8Array | null;
  readonly deferred: boolean;
}

export interface ReadResult {
  readonly at?: Snapshot;
  readonly seq: number;
  readonly files: readonly FileContent[];
}

export interface WriteResult {
  readonly transaction?: TransactionRecord;
  readonly seq: number;
  // The id of the journal entry this transaction committed as.
  readonly entry: string;
  // The content id each path of the request held once the transaction
  // committed, null where it held no file. A later write names these in
  // `expect`.
  readonly files: readonly {
    readonly path: string;
    readonly contentId: string | null;
  }[];
  // The paths whose content this transaction changed.
  readonly changed: readonly PathChange[];
  // True when this answer comes from an entry an earlier send committed.
  readonly retried: boolean;
  // The autosave batch the entry committed, on a write sent as one.
  readonly batch?: BatchSequence;
}

export interface QueryMatch {
  readonly path: string;
  // Counted from 1.
  readonly line: number;
  readonly column: number;
  // Characters omitted before the preview. The column still counts from 1
  // in the original line.
  readonly textOffset?: number;
  readonly text: string;
}

export interface QueryResult {
  readonly seq: number;
  readonly matches: readonly QueryMatch[];
  readonly scanned: { readonly files: number; readonly bytes: number };
  // Files that were not searched because one holds more than a call opens.
  // Left out when there are none.
  readonly skipped?: readonly string[];
  // Where the next page starts, null when every file has been searched.
  readonly next: QueryCursor | null;
}

export interface MembersResult {
  readonly version: number;
  readonly owner: WorkspaceInfo['owner'];
  readonly members: readonly WorkspaceMember[];
}

/** A proposal as a checkpoint listing names it. */
export interface ProposalInfo {
  /** One-based position in this workspace's proposal log. */
  readonly position: number;
  // The landing attempt a landing of it names.
  readonly id: string;
  readonly view: string;
  // The view's head record the candidate was built on, and its version.
  readonly base: { readonly version: number; readonly head: string };
  readonly revision: string;
  // How many paths it changes against the base.
  readonly changed: number;
  readonly proposedAt: number;
  readonly proposedBy: { readonly subject: string; readonly kind: string };
}

/** A checkpoint as the checkpoint calls answer it. */
export interface CheckpointInfo {
  readonly seq: number;
  readonly id: string;
  readonly name: string;
  // The journal entry whose content it binds.
  readonly journal: { readonly seq: number; readonly entry: string | null };
  readonly base: WorkspaceBase;
  readonly revision: string;
  // How many paths differ from the base, whatever the caller may read.
  readonly changed: number;
  readonly createdAt: number;
  readonly createdBy: { readonly subject: string; readonly kind: string };
  // Null until someone proposes it.
  readonly proposal: ProposalInfo | null;
}

export interface CheckpointResult extends CheckpointInfo {
  // The paths that differ from the base that the caller may read, sorted,
  // at most PAGE_ENTRIES of them; `hidden` counts the ones left out because
  // the caller may not read them, `more` whether others are past the bound.
  readonly changes: readonly PathChange[];
  readonly hidden: number;
  readonly more: boolean;
  // True when this answer comes from a checkpoint an earlier send created.
  readonly retried: boolean;
}

export interface CheckpointsResult {
  readonly checkpoints: readonly CheckpointInfo[];
  // The `seq` to pass as `after` for the next page, null on the last.
  readonly next: number | null;
}

export interface ProposeResult {
  readonly checkpoint: CheckpointInfo;
  readonly proposal: ProposalInfo;
  // The view's head when the proposal was checked: its base, or the call
  // was refused as `stale_base`.
  readonly head: { readonly version: number; readonly id: string };
}

export interface LandResult {
  readonly view: string;
  // The version the landing wrote, its head record and revision.
  readonly version: number;
  readonly head: string;
  readonly revision: string;
  readonly previous: string | null;
  // The landing attempt, which is the proposal's id.
  readonly attempt: string;
  readonly checkpoint: { readonly seq: number; readonly name: string };
}

/** What a credential may do right now, as `session` answers. */
export interface SessionResult {
  readonly tenant: string;
  readonly repo: string;
  readonly principal: string;
  readonly subject: string;
  readonly kind: string;
  readonly credential: string;
  readonly scope: Scope;
  readonly paths: readonly string[];
  readonly except: readonly string[];
  readonly symbols?: SymbolScope;
  readonly expiresAt: number;
  readonly policyVersion: number;
  // The service's clock when it answered.
  readonly now: number;
}

function malformed(message: string): never {
  throw new WorkspaceError('malformed', message);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function object(what: string, value: unknown): Record<string, unknown> {
  if (!isObject(value)) malformed(`${what} must be an object`);
  return value;
}

// Runs an authority check and reports its refusal as this package's
// `malformed`, so every bad input answers with one code.
function checked<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof AuthorityError) malformed(error.message);
    throw error;
  }
}

/** Throws unless `path` is an exact repository path. */
export function exactPath(what: string, path: unknown): string {
  if (typeof path !== 'string') malformed(`${what} must be a path`);
  checked(() => assertPath(path));
  return path;
}

function patterns(what: string, value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    malformed(`${what} must be a list of at least one path pattern`);
  }
  if (value.length > CALL_FILES) {
    malformed(`${what} names at most ${CALL_FILES} patterns`);
  }
  for (const pattern of value) checked(() => assertPattern(pattern));
  return [...new Set(value as string[])].sort(byCodeUnit);
}

function covered(input: Record<string, unknown>): Covered {
  const out: { paths?: string[]; except?: string[]; symbols?: SymbolScope } =
    {};
  if (input.symbols !== undefined)
    out.symbols = checked(() => canonicalSymbols(input.symbols));
  if (input.paths !== undefined) out.paths = patterns('paths', input.paths);
  // An empty `except` leaves nothing out, the same as none.
  if (
    input.except !== undefined &&
    !(Array.isArray(input.except) && input.except.length === 0)
  ) {
    const except = patterns('except', input.except);
    if (except.includes('**')) malformed('except cannot leave out **');
    out.except = except;
  }
  return out;
}

const CONTENT_ID = /^[0-9a-f]{64}$/;
// Control characters have no place in a name or an id that is logged.
// oxlint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

function contentId(what: string, value: unknown): string {
  if (typeof value !== 'string' || !CONTENT_ID.test(value)) {
    malformed(`${what} must be a content id`);
  }
  return value;
}

function isLabel(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= NAME_LENGTH &&
    !CONTROL.test(value)
  );
}

function label(what: string, value: unknown): string {
  if (!isLabel(value)) {
    malformed(
      `${what} must be 1-${NAME_LENGTH} characters with no control characters`
    );
  }
  return value;
}

function count(what: string, value: unknown, most: number): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > most
  ) {
    malformed(`${what} must be a whole number from 1 to ${most}`);
  }
  return value;
}

function whole(what: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    malformed(`${what} must be a whole number, 0 or more`);
  }
  return value;
}

function position(value: unknown): JournalPosition {
  const input = object('journal position', value);
  const seq = whole('seq', input.seq);
  if (seq === 0 && input.entry !== null)
    malformed('sequence zero has no entry');
  return { seq, entry: seq === 0 ? null : contentId('entry', input.entry) };
}

function expectSeq(value: unknown): ExpectSeq | undefined {
  if (value === undefined) return undefined;
  const input = object('expect', value);
  return input.entry === undefined
    ? { seq: whole('expect.seq', input.seq) }
    : position(input);
}

export function parseLifecycle(
  op: LifecycleInput['op'],
  value: unknown
): LifecycleInput {
  const input = object('the request', value);
  const target = { expect: position(input.expect), ...covered(input) };
  switch (op) {
    case 'discard':
      return { op, ...target };
    case 'suspend':
      return {
        op,
        ...target,
        ...(input.environment === undefined
          ? {}
          : {
              environment:
                input.environment === null
                  ? null
                  : exactPath('environment', input.environment),
            }),
      };
    case 'resume':
      return {
        op,
        ...target,
        ...(input.execute === undefined
          ? {}
          : { execute: object('execute', input.execute) as unknown as Proof }),
      };
  }
}

export function parseGet(value: unknown): GetInput {
  const input = object('the request', value);
  return {
    ...covered(input),
    ...(input.after === undefined ? {} : { after: position(input.after) }),
  };
}

export function parseSync(value: unknown): SyncInput {
  const input = object('the request', value);
  return {
    ...covered(input),
    after: position(input.after),
    ...(input.limit === undefined
      ? {}
      : { limit: count('limit', input.limit, PAGE_ENTRIES) }),
  };
}

// An autosave batch: a client label and its number in that client's run,
// counted from 1.
export function isBatchSequence(value: unknown): value is BatchSequence {
  return (
    isObject(value) &&
    isLabel(value.client) &&
    typeof value.seq === 'number' &&
    Number.isSafeInteger(value.seq) &&
    value.seq > 0
  );
}

export function parseSession(value: unknown): SessionInput {
  const input = object('the request', value);
  if (!SCOPES.includes(input.scope as Scope)) {
    malformed(`scope must be one of ${SCOPES.join(', ')}`);
  }
  return { scope: input.scope as Scope, ...covered(input) };
}

export function parseCreate(value: unknown): CreateInput {
  const input = object('the request', value);
  let base: { view?: string; version?: number } | undefined;
  if (input.base !== undefined) {
    const given = object('base', input.base);
    base = {
      ...(given.view === undefined
        ? {}
        : { view: label('base.view', given.view) }),
      ...(given.version === undefined
        ? {}
        : { version: whole('base.version', given.version) }),
    };
  }
  return {
    ...(base === undefined ? {} : { base }),
    ...(input.name === undefined ? {} : { name: label('name', input.name) }),
    retry: label('retry', input.retry),
    ...covered(input),
  };
}

export function parseList(value: unknown): ListInput {
  const input = object('the request', value);
  return {
    ...(input.after === undefined
      ? {}
      : { after: label('after', input.after) }),
    ...(input.limit === undefined
      ? {}
      : { limit: count('limit', input.limit, PAGE_WORKSPACES) }),
    ...covered(input),
  };
}

export function parseCovered(value: unknown): Covered {
  return covered(object('the request', value));
}

// A path a listing starts after or filters by. It need not be a whole
// path, only text without control characters.
function pathText(what: string, value: unknown): string {
  if (typeof value !== 'string' || value.length > 4096 || CONTROL.test(value)) {
    malformed(`${what} must be path text`);
  }
  return value;
}

// A cursor of a listing: path text, or a place in the base.
function pageCursor(value: unknown): PageCursor {
  if (typeof value === 'string') return pathText('after', value);
  return positionCursor(object('after', value));
}

function positionCursor(cursor: Record<string, unknown>): PositionCursor {
  return {
    position: whole('after.position', cursor.position),
    ...(cursor.version === undefined
      ? {}
      : { version: whole('after.version', cursor.version) }),
  };
}

function snapshot(value: unknown) {
  const at = object('at', value);
  return {
    ...position(at),
    membersVersion: whole('membersVersion', at.membersVersion),
    ...(at.revision === undefined
      ? {}
      : { revision: contentId('revision', at.revision) }),
  };
}

export function parseProjection(value: unknown): ProjectionInput {
  const input = object('the request', value);
  if (
    input.projection !== 'delivery-v1' ||
    (input.at === 'current'
      ? input.after !== undefined
      : input.acknowledged !== undefined)
  )
    malformed('invalid projection or cursor');
  const at = input.at === 'current' ? 'current' : snapshot(input.at);
  if (at !== 'current' && at.revision === undefined)
    malformed('expected a readable revision');
  return {
    projection: 'delivery-v1',
    ...(input.acknowledged === undefined
      ? {}
      : { acknowledged: position(input.acknowledged) }),
    at:
      at === 'current'
        ? at
        : { ...at, revision: contentId('revision', at.revision) },
    ...covered(input),
    ...(input.after === undefined
      ? {}
      : { after: pathText('after', input.after) }),
    ...(input.prefix === undefined
      ? {}
      : { prefix: pathText('prefix', input.prefix) }),
    ...(input.limit === undefined
      ? {}
      : { limit: count('limit', input.limit, CALL_FILES) }),
  };
}

export function parseFiles(value: unknown): FilesInput {
  const input = object('the request', value);
  return {
    ...(input.at === undefined ? {} : { at: snapshot(input.at) }),
    ...(input.prefix === undefined
      ? {}
      : { prefix: pathText('prefix', input.prefix) }),
    ...(input.after === undefined ? {} : { after: pageCursor(input.after) }),
    ...(input.limit === undefined
      ? {}
      : { limit: count('limit', input.limit, PAGE_ENTRIES) }),
    ...covered(input),
  };
}

export function parseChanges(value: unknown): ChangesInput {
  const input = object('the request', value);
  return {
    ...(input.after === undefined ? {} : { after: pageCursor(input.after) }),
    ...(input.limit === undefined
      ? {}
      : { limit: count('limit', input.limit, PAGE_ENTRIES) }),
    ...covered(input),
  };
}

// Refuses a list of files that is empty, too long or names a path twice,
// since a transaction that edits one path twice has no single outcome.
function distinctPaths(what: string, paths: readonly string[]): void {
  if (paths.length === 0) malformed(`${what} names at least one file`);
  if (new Set(paths).size !== paths.length) {
    malformed(`${what} names a path more than once`);
  }
}

export function parseRead(value: unknown): ReadInput {
  const input = object('the request', value);
  if (!Array.isArray(input.files) || input.files.length > CALL_FILES) {
    malformed(`files must be a list of at most ${CALL_FILES} files`);
  }
  const files = input.files.map((entry: unknown): FileRequest => {
    const file = object('a file', entry);
    return {
      path: exactPath('a file path', file.path),
      ...(file.offset === undefined
        ? {}
        : { offset: whole('offset', file.offset) }),
      ...(file.length === undefined
        ? {}
        : { length: whole('length', file.length) }),
    };
  });
  distinctPaths(
    'a read',
    files.map((f) => f.path)
  );
  if (input.at === undefined) return { files };
  const at = snapshot(input.at);
  if (at.revision === undefined) malformed('a pinned read needs a revision');
  return { files, ...covered(input), at: { ...at, revision: at.revision } };
}

export function parseWrite(value: unknown): WriteInput {
  const input = object('the request', value);
  if (!Array.isArray(input.edits) || input.edits.length > CALL_FILES) {
    malformed(`edits must be a list of at most ${CALL_FILES} edits`);
  }
  const edits = input.edits.map((entry: unknown): FileEdit => {
    const edit = object('an edit', entry);
    const path = exactPath('an edit path', edit.path);
    if (edit.kind === 'delete') {
      return {
        kind: 'delete',
        path,
        ...(edit.expect === undefined
          ? {}
          : { expect: contentId('expect', edit.expect) }),
      };
    }
    if (edit.kind !== 'write') malformed('an edit is a write or a delete');
    if (!(edit.bytes instanceof Uint8Array)) {
      malformed(`the write of ${path} carries no bytes`);
    }
    return {
      kind: 'write',
      path,
      bytes: edit.bytes,
      ...(edit.expect === undefined
        ? {}
        : {
            expect:
              edit.expect === null ? null : contentId('expect', edit.expect),
          }),
    };
  });
  distinctPaths(
    'a write',
    edits.map((e) => e.path)
  );
  const expect = expectSeq(input.expect);
  const batch = input.batch;
  if (batch !== undefined && !isBatchSequence(batch)) {
    malformed(
      'a batch requires a client label and a positive safe integer seq'
    );
  }
  // A batch is built on what its client last saw, so it says where the
  // workspace stood, and another writer's change in between refuses it.
  if (batch !== undefined && expect === undefined) {
    malformed('a batch must say in expect.seq where the workspace stood');
  }
  return {
    retry: label('retry', input.retry),
    ...(expect === undefined ? {} : { expect }),
    edits,
    ...(batch === undefined
      ? {}
      : { batch: { client: batch.client, seq: batch.seq } }),
  };
}

function locator(value: unknown): Locator {
  const l = object('locator', value);
  if (
    !Array.isArray(l.container) ||
    !l.container.every((x) => typeof x === 'string') ||
    typeof l.name !== 'string' ||
    l.name === '' ||
    typeof l.kind !== 'string' ||
    !SYMBOL_KINDS.includes(l.kind as SymbolKind)
  )
    malformed('invalid symbol locator');
  return {
    path: exactPath('locator.path', l.path),
    container: [...l.container],
    name: l.name,
    kind: l.kind as SymbolKind,
  };
}

function sourceText(text: unknown): string {
  if (typeof text !== 'string' || /[\ud800-\udfff]/u.test(text))
    malformed('expected well-formed text');
  return text;
}

function generated(value: unknown, forStep: 'rename' | 'revert') {
  if (value === undefined) return {};
  if (!Array.isArray(value) || value.length > CALL_FILES)
    malformed('expected a list of generated files');
  const files = value.map((item: unknown) => {
    const g = object('generated file', item);
    return {
      path: exactPath('path', g.path),
      text: sourceText(g.text),
      expect: contentId('expect', g.expect),
    };
  });
  // A revert may undo multiple renames that each reached the same path.
  if (forStep === 'rename')
    distinctPaths(
      'generated',
      files.map((g) => g.path)
    );
  return { generated: files };
}

function transactionStep(value: unknown): TransactionStep {
  const s = object('step', value);
  const { kind } = s;
  switch (kind) {
    case 'write':
      return {
        kind,
        path: exactPath('path', s.path),
        text: sourceText(s.text),
        expect: s.expect === null ? null : contentId('expect', s.expect),
      };
    case 'delete':
      return {
        kind,
        path: exactPath('path', s.path),
        expect: contentId('expect', s.expect),
      };
    case 'move':
      return {
        kind,
        from: exactPath('from', s.from),
        to: exactPath('to', s.to),
        expect: contentId('expect', s.expect),
      };
    case 'rename-symbol':
    case 'edit-function': {
      const target = isObject(s.target)
        ? { born: locator(s.target.born) }
        : contentId('target', s.target);
      const e = object('expect', s.expect);
      const expect = { locator: locator(e.locator) };
      if (kind === 'rename-symbol')
        return {
          kind,
          target,
          expect,
          to: label('to', s.to),
          ...generated(s.generated, 'rename'),
        };
      if (s.part !== 'body' && s.part !== 'declaration')
        malformed('part must be body or declaration');
      return {
        kind,
        target,
        expect: {
          ...expect,
          declaration: contentId('declaration', e.declaration),
        },
        part: s.part,
        text: sourceText(s.text),
      };
    }
    default:
      malformed('unknown transaction step');
  }
}

// Structured patches use the same pair of proofs as text patches. Their
// affected paths depend on the graph, so both proofs cover path patterns.
export function parseTransaction(value: unknown): TransactionInput {
  const input = object('transaction', value);
  if (
    input.files !== undefined ||
    input.batch !== undefined ||
    input.expect !== undefined
  )
    malformed('use observed and a precondition on each step');
  const o = object('observed', input.observed);
  const seq = whole('seq', o.seq);
  const observed = {
    seq,
    entry: seq === 0 && o.entry === null ? null : contentId('entry', o.entry),
    revision: contentId('revision', o.revision),
  };
  const proof = object('read.proof', object('read', input.read).proof);
  const common = {
    retry: label('retry', input.retry),
    observed,
    read: { proof: proof as unknown as Proof },
    ...covered(input),
  };
  if (input.revert !== undefined) {
    if (input.steps !== undefined) malformed('a revert cannot carry steps');
    const r = object('revert', input.revert);
    return {
      ...common,
      revert: {
        seq: whole('revert.seq', r.seq),
        entry: contentId('revert.entry', r.entry),
      },
      ...generated(input.generated, 'revert'),
    };
  }
  if (
    !Array.isArray(input.steps) ||
    input.steps.length === 0 ||
    input.steps.length > PATCH_FILES
  )
    malformed(`expected 1 to ${PATCH_FILES} steps`);
  const steps = input.steps.map(transactionStep);
  if (
    !steps.some((s) => s.kind === 'rename-symbol' || s.kind === 'edit-function')
  )
    malformed('expected a structured edit');
  return { ...common, steps };
}

export function parsePatch(value: unknown): PatchInput {
  const input = object('the request', value);
  if (input.batch !== undefined)
    malformed('only a write can be an autosave batch');
  if (!Array.isArray(input.files) || input.files.length > PATCH_FILES) {
    malformed(`files must be a list of at most ${PATCH_FILES} files`);
  }
  const files = input.files.map((entry: unknown): FilePatchRequest => {
    const file = object('a file', entry);
    const path = exactPath('a file path', file.path);
    if (
      !Array.isArray(file.edits) ||
      file.edits.length === 0 ||
      file.edits.length > PATCH_EDITS
    ) {
      malformed(`${path} needs 1 to ${PATCH_EDITS} edits`);
    }
    const edits = file.edits.map((each: unknown): TextEdit => {
      const edit = object('an edit', each);
      if (typeof edit.find !== 'string' || edit.find.length === 0) {
        malformed(`an edit of ${path} must say what text to find`);
      }
      if (typeof edit.replace !== 'string') {
        malformed(`an edit of ${path} must say what to replace it with`);
      }
      if (edit.all !== undefined && typeof edit.all !== 'boolean') {
        malformed('all must be true or false');
      }
      return {
        find: edit.find,
        replace: edit.replace,
        ...(edit.all === true ? { all: true } : {}),
      };
    });
    return {
      path,
      ...(file.expect === undefined
        ? {}
        : { expect: contentId('expect', file.expect) }),
      edits,
    };
  });
  distinctPaths(
    'a patch',
    files.map((f) => f.path)
  );
  const read = object('read', input.read);
  const proof = object('read.proof', read.proof);
  const expect = expectSeq(input.expect);
  return {
    retry: label('retry', input.retry),
    ...(expect === undefined ? {} : { expect }),
    files,
    read: { proof: proof as unknown as Proof },
  };
}

// Parse only the fields of the selected route. Their fixed order also gives
// a query the same cursor binding regardless of the incoming JSON key order.
export function parseRepositoryQuery(
  kind: string,
  value: unknown
): {
  covered: Covered;
  query: RepositoryQuery;
  options: QueryOptions;
} {
  const input = object('request', value);
  const version =
    input.version === undefined
      ? undefined
      : contentId('version', input.version);
  const cursor =
    input.after === undefined ? undefined : object('after', input.after);
  if (
    version === undefined &&
    (cursor !== undefined || kind === 'callers' || kind === 'references')
  )
    malformed('a continuation or symbol id needs its query version');
  const options = {
    version,
    limit:
      input.limit === undefined
        ? QUERY_MATCHES
        : count('limit', input.limit, QUERY_MATCHES),
    after:
      cursor === undefined
        ? undefined
        : {
            offset: count(
              'after.offset',
              cursor.offset,
              Number.MAX_SAFE_INTEGER
            ),
            binding: contentId('after.binding', cursor.binding),
          },
  };
  let query: RepositoryQuery;
  switch (kind) {
    case 'history':
      query = {
        kind,
        path:
          input.path === undefined ? undefined : exactPath('path', input.path),
        author:
          input.author === undefined
            ? undefined
            : label('author', input.author),
        from: input.from === undefined ? undefined : whole('from', input.from),
        to: input.to === undefined ? undefined : whole('to', input.to),
      };
      break;
    case 'ancestor':
      query = {
        kind,
        ancestor: contentId('ancestor', input.ancestor),
        descendant:
          input.descendant === undefined
            ? undefined
            : contentId('descendant', input.descendant),
      };
      break;
    case 'semantic-diff':
      query = {
        kind,
        from: input.from === undefined ? undefined : checkpointRef(input.from),
        to: checkpointRef(input.to),
      };
      break;
    case 'changed-paths':
    case 'diff': {
      const fromHead =
        input.fromHead === undefined
          ? undefined
          : contentId('fromHead', input.fromHead);
      query =
        kind === 'diff'
          ? { kind, fromHead, path: exactPath('path', input.path) }
          : { kind, fromHead };
      break;
    }
    case 'symbols':
      query = {
        kind,
        path:
          input.path === undefined ? undefined : exactPath('path', input.path),
        name:
          input.name === undefined ? undefined : pathText('name', input.name),
      };
      break;
    case 'references':
    case 'callers':
      query = { kind, symbol: contentId('symbol', input.symbol) };
      break;
    default:
      malformed('unknown repository query');
  }
  return { covered: covered(input), query, options };
}

// Reuse the text query's bounds and canonical path cursor. Only symbol
// searches count results by offset.
export function parseRepositorySearch(value: unknown): RepositorySearch {
  const input = object('request', value);
  const { kind } = input;
  if (kind !== 'code' && kind !== 'symbols') malformed('unknown search kind');
  const after =
    input.after === undefined ? undefined : object('after', input.after);
  const cursor =
    after === undefined ? undefined : object('cursor', after.cursor);
  const {
    text,
    limit,
    after: path,
  } = parseQuery({
    text: input.text,
    limit: input.limit,
    after: kind === 'code' ? cursor : undefined,
  });
  if (kind === 'symbols') pathText('name', text);
  return {
    kind,
    text,
    limit,
    at:
      input.at === undefined
        ? undefined
        : count('at', input.at, Number.MAX_SAFE_INTEGER),
    after:
      after === undefined
        ? undefined
        : {
            binding: contentId('binding', after.binding),
            cursor: path ?? {
              offset: count('offset', cursor?.offset, Number.MAX_SAFE_INTEGER),
            },
          },
  };
}

export function parseQuery(value: unknown): QueryInput {
  const input = object('the request', value);
  if (
    typeof input.text !== 'string' ||
    input.text.length === 0 ||
    input.text.length > QUERY_TEXT ||
    input.text.includes('\n')
  ) {
    malformed(
      `text must be 1-${QUERY_TEXT} characters on one line; it is searched for as it stands`
    );
  }
  let after: QueryCursor | undefined;
  if (input.after !== undefined) {
    const cursor = object('after', input.after);
    after =
      cursor.position === undefined
        ? {
            path: pathText('after.path', cursor.path),
            ...(cursor.line === undefined
              ? {}
              : { line: whole('after.line', cursor.line) }),
          }
        : positionCursor(cursor);
  }
  if (input.ignoreCase !== undefined && typeof input.ignoreCase !== 'boolean') {
    malformed('ignoreCase must be true or false');
  }
  return {
    text: input.text,
    ...(input.prefix === undefined
      ? {}
      : { prefix: pathText('prefix', input.prefix) }),
    ...(input.ignoreCase === true ? { ignoreCase: true } : {}),
    ...(after === undefined ? {} : { after }),
    ...(input.limit === undefined
      ? {}
      : { limit: count('limit', input.limit, QUERY_MATCHES) }),
    ...covered(input),
  };
}

/** Validates the keys a workspace is shared with and sorts them by key. */
export function canonicalMembers(value: unknown): WorkspaceMember[] {
  if (!Array.isArray(value) || value.length > MEMBERS) {
    malformed(`members must be a list of at most ${MEMBERS} keys`);
  }
  const seen = new Set<string>();
  const members = value.map((entry: unknown): WorkspaceMember => {
    const member = object('a member', entry);
    const { did } = member;
    if (typeof did !== 'string') malformed('a member is named by its did:key');
    try {
      PublicIdentity.fromDid(did);
    } catch {
      malformed('a member is named by an ed25519 did:key');
    }
    if (seen.has(did)) malformed(`${did} appears twice`);
    seen.add(did);
    const { scopes } = member;
    if (
      !Array.isArray(scopes) ||
      scopes.length === 0 ||
      scopes.some((s) => s !== 'read' && s !== 'edit')
    ) {
      malformed('a member holds read, edit or both');
    }
    const paths = patterns('a member’s paths', member.paths);
    // An empty `except` leaves nothing out, the same as none.
    const except =
      member.except === undefined ||
      (Array.isArray(member.except) && member.except.length === 0)
        ? []
        : patterns('a member’s except', member.except);
    if (except.includes('**')) malformed('except cannot leave out **');
    return {
      did,
      scopes: [...new Set(scopes as ('read' | 'edit')[])].sort(byCodeUnit),
      paths,
      ...(except.length === 0 ? {} : { except }),
    };
  });
  return members.sort((a, b) => byCodeUnit(a.did, b.did));
}

export function parseShare(value: unknown): ShareInput {
  const input = object('the request', value);
  return {
    expectedVersion: whole('expectedVersion', input.expectedVersion),
    members: canonicalMembers(input.members),
    ...covered(input),
  };
}

export function parseUpdateBase(value: unknown): UpdateBaseInput {
  const input = object('the request', value);
  const expect = expectSeq(input.expect);
  if (expect === undefined) malformed('update-base requires expect.seq');
  const retry = label('retry', input.retry);
  const read =
    input.read === undefined
      ? undefined
      : object('read.proof', object('read', input.read).proof);
  const resolve =
    input.resolve === undefined ? undefined : object('resolve', input.resolve);
  return {
    expect,
    retry,
    ...covered(input),
    ...(read === undefined
      ? {}
      : { read: { proof: read as unknown as Proof } }),
    ...(resolve === undefined
      ? {}
      : {
          resolve: {
            entry: contentId('resolve.entry', resolve.entry),
            edits: parseWrite({ retry, edits: resolve.edits }).edits,
          },
        }),
  };
}

export function parseConflicts(value: unknown): ConflictsInput {
  const input = object('the request', value);
  const { side } = input;
  if (
    side !== undefined &&
    (input.path === undefined ||
      (side !== 'base' && side !== 'ours' && side !== 'theirs'))
  )
    malformed('a side requires a path and must be base, ours or theirs');
  return {
    ...covered(input),
    ...(side === undefined ? {} : { side }),
    ...(input.seq === undefined ? {} : { seq: whole('seq', input.seq) }),
    ...(input.path === undefined
      ? {}
      : { path: exactPath('path', input.path) }),
  };
}

export function parseCheckpoint(value: unknown): CheckpointInput {
  const input = object('the request', value);
  const expect = expectSeq(input.expect);
  return {
    name: label('name', input.name),
    retry: label('retry', input.retry),
    ...(expect === undefined ? {} : { expect }),
    ...covered(input),
  };
}

function parsePage(value: unknown, maximum: number): CheckpointsInput {
  const input = object('the request', value);
  return {
    ...(input.after === undefined
      ? {}
      : { after: whole('after', input.after) }),
    ...(input.limit === undefined
      ? {}
      : { limit: count('limit', input.limit, maximum) }),
    ...covered(input),
  };
}

export function parseCheckpoints(value: unknown): CheckpointsInput {
  return parsePage(value, PAGE_WORKSPACES);
}

export function parseQueue(value: unknown): QueueInput {
  const input = object('the request', value);
  return {
    ...parsePage(input, QUEUE_PAGE),
    ...(input.known === undefined
      ? {}
      : { known: contentId('known', input.known) }),
  };
}

export function parseCoordinate(value: unknown): CoordinateInput {
  const input = object('the request', value);
  if (
    !Array.isArray(input.sources) ||
    input.sources.length < 1 ||
    input.sources.length > QUEUE_PAGE
  )
    malformed(`coordinate needs 1 to ${QUEUE_PAGE} proposals`);
  const seen = new Set<string>();
  const sources = input.sources.map((row: unknown) => {
    const { workspace, proposal } = object('source', row);
    const { id, position } = object('proposal', proposal);
    if (
      typeof workspace !== 'string' ||
      !/^[0-9a-f]{32}$/.test(workspace) ||
      typeof id !== 'string' ||
      !/^[0-9a-f]{32}$/.test(id) ||
      seen.has(id)
    )
      malformed('expected distinct workspace proposals');
    seen.add(id);
    return {
      workspace,
      proposal: {
        id,
        position: count('position', position, Number.MAX_SAFE_INTEGER),
      },
    };
  });
  const edit = object('edit.proof', object('edit', input.edit).proof);
  return {
    ...historyRead(input),
    edit: { proof: edit as unknown as Proof },
    sources: sources.sort((a, b) => byCodeUnit(a.proposal.id, b.proposal.id)),
  };
}

export function parseRecordCheck(value: unknown): RecordCheckInput {
  const input = object('the request', value);
  const check = checked(() => {
    assertCheckResult(input);
    return { name: input.name, outcome: input.outcome };
  });
  if (
    typeof input.proposal !== 'string' ||
    !/^[0-9a-f]{32}$/.test(input.proposal)
  )
    malformed('a check needs the exact proposal id');
  return {
    ...parsePropose(input),
    ...check,
    proposal: input.proposal,
    policyVersion: whole('policyVersion', input.policyVersion),
    run: count('run', input.run, Number.MAX_SAFE_INTEGER),
  };
}

// A checkpoint by name, or by its number counted from 1.
function checkpointRef(value: unknown): CheckpointRef {
  if (typeof value === 'number') return count('checkpoint', value, 2 ** 53 - 1);
  return label('checkpoint', value);
}

/** Validates a signed read-only checkpoint snapshot request. */
export function parseSnapshot(value: unknown): SnapshotInput {
  const input = object('the request', value);
  const checkpoint = checkpointRef(input.checkpoint);
  const id =
    input.checkpointId === undefined
      ? undefined
      : contentId('checkpointId', input.checkpointId);
  const head = {
    checkpoint,
    ...(id === undefined ? {} : { checkpointId: id }),
  };
  switch (input.op) {
    case 'lookup':
      return { op: 'lookup', ...head, ...covered(input) };
    case 'read': {
      if (input.at !== undefined)
        malformed('a checkpoint snapshot read takes no live at cursor');
      return {
        op: 'read',
        ...head,
        files: parseRead({ files: input.files }).files,
      };
    }
    case 'list': {
      if (input.at !== undefined || input.projection !== undefined)
        malformed(
          'a checkpoint snapshot listing takes no live at cursor or projection'
        );
      const { prefix, after, limit, paths, except, symbols } = parseFiles({
        prefix: input.prefix,
        after: input.after,
        limit: input.limit,
        paths: input.paths,
        except: input.except,
        symbols: input.symbols,
      });
      return {
        op: 'list',
        ...head,
        ...(prefix === undefined ? {} : { prefix }),
        ...(after === undefined ? {} : { after }),
        ...(limit === undefined ? {} : { limit }),
        ...(paths === undefined ? {} : { paths }),
        ...(except === undefined ? {} : { except }),
        ...(symbols === undefined ? {} : { symbols }),
      };
    }
    case 'grep': {
      const { text, prefix, ignoreCase, after, limit, paths, except, symbols } =
        parseQuery(input);
      return {
        op: 'grep',
        ...head,
        text,
        ...(prefix === undefined ? {} : { prefix }),
        ...(ignoreCase === true ? { ignoreCase: true } : {}),
        ...(after === undefined ? {} : { after }),
        ...(limit === undefined ? {} : { limit }),
        ...(paths === undefined ? {} : { paths }),
        ...(except === undefined ? {} : { except }),
        ...(symbols === undefined ? {} : { symbols }),
      };
    }
    default:
      malformed('snapshot op must be lookup, read, list or grep');
  }
}

export function parsePropose(value: unknown): ProposeInput {
  const input = object('the request', value);
  return {
    checkpoint: checkpointRef(input.checkpoint),
    ...(input.read === undefined ? covered(input) : historyRead(input)),
  };
}

function historyRead(input: Record<string, unknown>) {
  const proof = object('read.proof', object('read', input.read).proof);
  return { read: { proof: proof as unknown as Proof }, ...covered(input) };
}

export function parseRevert(value: unknown): RevertInput {
  const input = object('the request', value);
  return {
    ...historyRead(input),
    head: contentId('head', input.head),
    version: count('version', input.version, Number.MAX_SAFE_INTEGER),
    retry: label('retry', input.retry),
  };
}

export function parseBisect(value: unknown): BisectInput {
  const input = object('the request', value);
  const request = {
    ...historyRead(input),
    run: label('run', input.run),
    ...(input.from === undefined ? {} : { from: whole('from', input.from) }),
  };
  if (input.snapshot !== undefined) {
    if (input.trial !== undefined)
      malformed('request a snapshot or record a trial separately');
    if (typeof input.snapshot === 'string')
      return { ...request, snapshot: contentId('snapshot', input.snapshot) };
    const cursor = object('snapshot', input.snapshot);
    return {
      ...request,
      snapshot: {
        point: contentId('point', cursor.point),
        index: whole('index', cursor.index),
        offset: whole('offset', cursor.offset),
      },
    };
  }
  if (input.trial === undefined) return request;
  const { point, outcome, command, result } = object('trial', input.trial);
  if (outcome !== 'good' && outcome !== 'bad' && outcome !== 'skip')
    malformed('expected good, bad or skip');
  if (
    typeof command !== 'string' ||
    command.trim() === '' ||
    command.length > QUERY_TEXT ||
    typeof result !== 'string' ||
    result.trim() === '' ||
    result.length > 4096
  )
    malformed(
      'a trial requires a command and result of at most 1024 and 4096 characters'
    );
  return {
    ...request,
    trial: { point: contentId('point', point), outcome, command, result },
  };
}

export function parseLand(value: unknown): LandInput {
  const input = object('the request', value);
  let actorClaims: ActorClaim[] | undefined;
  if (input.actorClaims !== undefined) {
    if (
      !Array.isArray(input.actorClaims) ||
      input.actorClaims.length > MAX_EVIDENCE
    )
      malformed('invalid actor claims');
    actorClaims = input.actorClaims.map((value: unknown) => {
      const { did, signature } = object('actor claim', value);
      if (typeof did !== 'string' || typeof signature !== 'string')
        malformed('expected a DID and signature');
      return { did, signature };
    });
  }
  let evidence: string[] | undefined;
  if (input.evidence !== undefined) {
    if (
      !Array.isArray(input.evidence) ||
      input.evidence.length > MAX_EVIDENCE
    ) {
      malformed(`evidence must list at most ${MAX_EVIDENCE} record ids`);
    }
    evidence = input.evidence.map((id: unknown) => {
      if (typeof id !== 'string' || !CONTENT_ID.test(id)) {
        malformed('evidence lists record ids');
      }
      return id;
    });
  }
  return {
    checkpoint: checkpointRef(input.checkpoint),
    ...(evidence === undefined ? {} : { evidence }),
    ...(actorClaims === undefined ? {} : { actorClaims }),
    ...covered(input),
  };
}

// Keep the existing routes. Older parsers require an object, so a tagged
// pair makes them refuse a guard they would silently ignore as an extra field.
const GUARDED = 'journal-v1';

function structuredPatch(input: Record<string, unknown>): boolean {
  return 'steps' in input || 'revert' in input || 'observed' in input;
}

function hasPosition(op: WorkspaceOp, input: Record<string, unknown>): boolean {
  if (op === 'get') return input.after !== undefined;
  if (op === 'files' || op === 'read') return input.at !== undefined;
  return (
    (op === 'write' ||
      op === 'checkpoint' ||
      op === 'update-base' ||
      (op === 'patch' && !structuredPatch(input))) &&
    isObject(input.expect) &&
    input.expect.entry !== undefined
  );
}

export function wireInput(
  op: WorkspaceOp,
  input: Record<string, unknown>
): unknown {
  // Older services ignore extra object fields. Refuse there instead of
  // silently landing without the caller's signatures.
  if (op === 'land' && input.actorClaims !== undefined)
    return ['signed-land-v1', input];
  return hasPosition(op, input) ? [GUARDED, input] : input;
}

/** The parsed input of `op`, or a `malformed` refusal. */
export function parseInput(op: WorkspaceOp, value: unknown): unknown {
  if (
    op === 'land' &&
    Array.isArray(value) &&
    value.length === 2 &&
    value[0] === 'signed-land-v1'
  )
    return parseLand(value[1]);
  if (Array.isArray(value) && value.length === 2 && value[0] === GUARDED) {
    const input = object('guarded request', value[1]);
    if (!hasPosition(op, input))
      malformed('a guarded call requires a journal position');
    value = input;
  }
  switch (op) {
    case 'session':
      return parseSession(value);
    case 'create':
      return parseCreate(value);
    case 'list':
      return parseList(value);
    case 'get':
      return parseGet(value);
    case 'sync':
      return parseSync(value);
    case 'discard':
      return parseLifecycle(op, value);
    case 'suspend':
    case 'resume':
      return {
        ...parseLifecycle(op, value),
        ...historyRead(object('request', value)),
      };
    case 'members':
      return parseCovered(value);
    case 'files':
      return isObject(value) && 'projection' in value
        ? parseProjection(value)
        : parseFiles(value);
    case 'changes':
      return parseChanges(value);
    case 'read':
      return parseRead(value);
    case 'write':
      return parseWrite(value);
    case 'edit-targets': {
      const input = object('request', value);
      return { ...covered(input), path: exactPath('path', input.path) };
    }
    case 'patch':
      return isObject(value) && structuredPatch(value)
        ? parseTransaction(value)
        : parsePatch(value);
    case 'query':
      return parseQuery(value);
    case 'share':
      return parseShare(value);
    case 'conflicts':
      return parseConflicts(value);
    case 'bisect':
      return parseBisect(value);
    case 'revert':
      return parseRevert(value);
    case 'update-base':
      return parseUpdateBase(value);
    case 'checkpoint':
      return parseCheckpoint(value);
    case 'checkpoints':
      return parseCheckpoints(value);
    case 'queue':
      return parseQueue(value);
    case 'coordinate':
      return parseCoordinate(value);
    case 'record-check':
      return parseRecordCheck(value);
    case 'approve':
    case 'propose':
      return parsePropose(value);
    case 'land':
      return parseLand(value);
    case 'snapshot':
      return parseSnapshot(value);
  }
}

/**
 * The action a caller signs for one call: the scope the call needs over the
 * exact paths a plain read, write or patch names. A pinned read signs the
 * listing's coverage so both see the same revision. Other calls sign the patterns
 * the input says the caller's credential covers. `input` is the call's
 * parsed input, and `digest` binds the proof to one transport request.
 */
export function actionFor(
  op: WorkspaceOp,
  target: { readonly tenant: string; readonly repo: string },
  input: unknown,
  digest?: string
): Action {
  const given = input as Covered & {
    op?: string;
    scope?: Scope;
    files?: readonly { path: string }[];
    edits?: readonly { path: string }[];
  };
  const named =
    (op === 'read' && !('at' in given)) ||
    (op === 'snapshot' && given.op === 'read') ||
    (op === 'patch' && !('observed' in given))
      ? (given.files ?? []).map((f) => f.path)
      : op === 'write'
        ? (given.edits ?? []).map((e) => e.path)
        : undefined;
  const except = named === undefined ? given.except : undefined;
  return {
    scope: op === 'session' ? (given.scope ?? 'read') : OP_SCOPE[op],
    tenant: target.tenant,
    repo: target.repo,
    paths: named ?? given.paths ?? ['**'],
    ...(named === undefined && given.symbols !== undefined
      ? { symbols: given.symbols }
      : {}),
    ...(except === undefined || except.length === 0 ? {} : { except }),
    ...(digest === undefined ? {} : { digest }),
  };
}

/**
 * The second action a patch is signed for: `read` over the same paths, bound
 * by `digest` to the same request with an empty body, since the body holds
 * this proof.
 */
export function readActionFor(
  target: { readonly tenant: string; readonly repo: string },
  input: PatchInput | TransactionInput,
  digest?: string
): Action {
  if ('observed' in input) return actionFor('get', target, input, digest);
  return {
    scope: 'read',
    tenant: target.tenant,
    repo: target.repo,
    paths: input.files.map((f) => f.path),
    ...(digest === undefined ? {} : { digest }),
  };
}

// How a signed request travels. A caller never sends a bearer secret: the
// credential token goes with a single-use proof from the holder's key, and
// the proof's action carries a digest of the exact request, so a proof made
// for one request cannot be replayed on another. These are the bytes
// ThadHub's machine routes already take (ee/hub/src/server/signed-request.ts
// and packages/cli/src/hub-client.ts); change all three together.
export const REQUEST_DOMAIN = 'thaddeus.hub.request.v1';
export const TOKEN_HEADER = 'x-thaddeus-token';
export const PROOF_HEADER = 'x-thaddeus-proof';

const encoder = new TextEncoder();

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary)
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

function fromBase64url(text: string): Uint8Array {
  const b64 = text.replaceAll('-', '+').replaceAll('_', '/');
  return Uint8Array.from(
    atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)),
    (c) => c.charCodeAt(0)
  );
}

/**
 * The digest a signed request's action carries: SHA-256 over the domain,
 * the method, the path with its query, and the hex SHA-256 of the body, as
 * base64url.
 */
export async function requestDigest(
  method: string,
  path: string,
  body: Uint8Array
): Promise<string> {
  const bodyHash = hex(await crypto.subtle.digest('SHA-256', body.slice()));
  const text = `${REQUEST_DOMAIN}\0${method.toUpperCase()}\0${path}\0${bodyHash}`;
  return base64url(
    new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)))
  );
}

/** A proof as the proof header carries it. */
export function encodeProof(proof: Proof): string {
  return base64url(encoder.encode(JSON.stringify(proof)));
}

/** The proof a proof header carries, or a `malformed` refusal. */
export function decodeProof(header: string): Proof {
  try {
    const proof: unknown = JSON.parse(
      new TextDecoder().decode(fromBase64url(header))
    );
    if (isObject(proof)) return proof as unknown as Proof;
  } catch {
    // Reported below.
  }
  return malformed('the proof header is not base64url JSON');
}
