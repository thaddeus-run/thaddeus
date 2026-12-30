import {
  type EvidenceRecord,
  type Grant,
  type HolderKey,
  type IssueRequest,
  proveAction,
  proveIssue,
  proveRevoke,
  type RevokeRequest,
  type RevokeTarget,
  type Scope,
} from '@thaddeus.run/authority';
import { address, decodeRecord, encodeRecord } from '@thaddeus.run/store';

import { type Autosave, type AutosaveOptions, openAutosave } from './autosave';
import type { BisectResult } from './bisect';
import { boundedBody, invalid, parseJson, RESPONSE_LIMIT } from './delivery';
import {
  deliver,
  type Delivery,
  type DeliveryOptions,
  MemoryDeliveryCache,
  projectedPage,
  trustedURL,
} from './delivery-client';
import type { SessionToken } from './dispatch';
import { type WorkspaceErrorDetails, WorkspaceRefusal } from './errors';
import type { GraphResult } from './graph';
import type { QueryOptions, QueryPage, RepositoryQuery } from './indexed';
import type { ConflictInspection } from './integration';
import type { LifecycleResult } from './lifecycle';
import {
  actionFor,
  type BisectInput,
  type ChangesInput,
  type ChangesResult,
  type CheckpointRef,
  type CheckpointResult,
  type CheckpointsInput,
  type CheckpointsResult,
  type ConflictsInput,
  type CoordinationResult,
  type Covered,
  type CreateInput,
  encodeProof,
  type ExpectSeq,
  type FileEdit,
  type FilePatchRequest,
  type FileRequest,
  type FilesInput,
  type FilesResult,
  type IntegrationSource,
  type JournalPosition,
  type LandInput,
  type LandResult,
  type ListInput,
  type ListResult,
  type MembersResult,
  type PageCursor,
  type PatchInput,
  type Projection,
  type ProjectionInput,
  PROOF_HEADER,
  type ProposeResult,
  type QueryCursor,
  type QueryInput,
  type QueryResult,
  type QueueInput,
  type QueuePage,
  readActionFor,
  type ReadResult,
  type RecordCheckInput,
  requestDigest,
  type RevertInput,
  type RevertResult,
  type SessionResult,
  type Snapshot,
  type SnapshotLookupResult,
  type SyncInput,
  type SyncResult,
  TOKEN_HEADER,
  type UpdateBaseInput,
  type UpdateBaseResult,
  wireInput,
  type WorkspaceOp,
  type WorkspaceStatus,
  type WriteInput,
  type WriteResult,
} from './protocol';
import type { WorkspaceMember } from './records';
import type { TransactionRequest } from './transaction';

export type FetchLike = (request: Request) => Promise<Response>;

export { WorkspaceRefusal } from './errors';

async function refusal(response: Response): Promise<WorkspaceRefusal> {
  const raw = await response.text();
  let body: { error?: unknown; message?: unknown; details?: unknown } = {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object') body = parsed;
  } catch {
    // Not JSON: the raw text is the message.
  }
  return new WorkspaceRefusal(
    response.status,
    typeof body.error === 'string' ? body.error : 'refused',
    typeof body.message === 'string'
      ? body.message
      : raw === ''
        ? response.statusText
        : raw,
    body.details !== null && typeof body.details === 'object'
      ? (body.details as WorkspaceErrorDetails)
      : undefined
  );
}

async function post(
  fetchImpl: FetchLike,
  url: string,
  body: Uint8Array,
  headers: Record<string, string> = {},
  signal?: AbortSignal,
  projection = false
): Promise<unknown> {
  signal?.throwIfAborted();
  const response = await fetchImpl(
    new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: body.slice(),
      ...(projection ? { redirect: 'error', cache: 'no-store' } : {}),
      signal,
    })
  );
  signal?.throwIfAborted();
  if (projection) {
    const bytes = await boundedBody(response, RESPONSE_LIMIT);
    if (!response.ok)
      throw await refusal(
        new Response(bytes.slice(), { status: response.status })
      );
    try {
      const value = parseJson(bytes);
      if (
        value === null ||
        typeof value !== 'object' ||
        !('v' in value) ||
        value.v !== 'tplv1' ||
        !('d' in value)
      )
        invalid();
      return value.d;
    } catch {
      return invalid();
    }
  }
  if (!response.ok) throw await refusal(response);
  const data = await response.arrayBuffer();
  signal?.throwIfAborted();
  return decodeRecord(new Uint8Array(data));
}

/** Where a tenant's workspace routes are, and what its service signs as. */
export interface ServiceTarget {
  // The address of the tenant's routes: the handler's prefix and the tenant
  // as the address names it, such as `https://hub.example/api/trusted/acme`.
  readonly url: string;
  // The tenant as requests sign it. ThadHub names an organization by its
  // handle in the address and by its tenant ID here.
  readonly tenant: string;
  readonly fetch?: FetchLike;
}

export interface OpenSessionOptions extends ServiceTarget {
  // The DID of the trusted service, which the signed request names so it
  // cannot be replayed at another deployment.
  readonly service: string;
  // The policy member that asks. It signs the request.
  readonly principal: HolderKey;
  // The key the session is for: an agent key the member runs. The member
  // itself when left out.
  readonly subject?: string;
  // What the session may do, inside the member's own grants.
  readonly grants: readonly Grant[];
  // `agent` for another key; for the member itself, the kind the tenant's
  // policy lists it as.
  readonly kind?: IssueRequest['kind'];
  readonly ttlMs?: number;
}

/**
 * Opens a session: asks the service for a short-lived credential for
 * `subject`, an agent key the member `principal` runs, cut from the
 * member's own grants. The agent then signs every call with its own key,
 * and the credential does nothing without it.
 */
export async function openSession(
  options: OpenSessionOptions
): Promise<SessionToken> {
  const subject = options.subject ?? options.principal.did;
  const request: IssueRequest = {
    service: options.service,
    tenant: options.tenant,
    principal: options.principal.did,
    subject,
    kind:
      options.kind ?? (subject === options.principal.did ? 'human' : 'agent'),
    grants: options.grants,
    ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
  };
  return (await post(
    options.fetch ?? ((r) => fetch(r)),
    `${options.url.replace(/\/+$/, '')}/issue`,
    encodeRecord({
      request,
      proof: proveIssue(options.principal, request),
    })
  )) as SessionToken;
}

export interface CloseSessionOptions extends ServiceTarget {
  readonly service: string;
  // Who ends the session: the key that holds it, the member behind it or a
  // tenant admin. It signs the request.
  readonly actor: HolderKey;
  // The credential token to revoke, or a key whose every credential so far
  // is revoked.
  readonly target: RevokeTarget;
}

/** Ends a session: the credential is refused from the next call on. */
export async function closeSession(
  options: CloseSessionOptions
): Promise<void> {
  const request: RevokeRequest = {
    service: options.service,
    tenant: options.tenant,
    actor: options.actor.did,
    target: options.target,
  };
  await post(
    options.fetch ?? ((r) => fetch(r)),
    `${options.url.replace(/\/+$/, '')}/revoke`,
    encodeRecord({ request, proof: proveRevoke(options.actor, request) })
  );
}

export interface WorkspaceClientOptions extends ServiceTarget {
  readonly repo: string;
  // The key the credential was issued to. It signs every call.
  readonly key: HolderKey;
  readonly token: string;
  // The patterns the credential covers, for calls that name no file. `**`
  // when left out, which a credential over fewer paths is refused for.
  readonly covered?: Covered;
}

/**
 * An agent's connection to the workspaces of one repository. Each method is
 * one signed request: the agent's key signs the exact request, so the
 * credential token is no bearer secret. A refusal is thrown as a
 * `WorkspaceRefusal` whose `code` is the service's stable code.
 *
 * Calls that change something carry a retry id. The client makes one per
 * call unless it is given one; to retry after a lost answer, send the same
 * call again with the same id and the service answers from what it
 * committed.
 */
export class WorkspaceClient {
  readonly url: string;
  readonly tenant: string;
  readonly repo: string;
  readonly #key: HolderKey;
  readonly #fetch: FetchLike;
  readonly #covered: Covered;
  #token: string;
  readonly #objects = new MemoryDeliveryCache();

  constructor(options: WorkspaceClientOptions) {
    this.url = options.url.replace(/\/+$/, '');
    this.tenant = options.tenant;
    this.repo = options.repo;
    this.#key = options.key;
    this.#token = options.token;
    this.#fetch = options.fetch ?? ((r) => fetch(r));
    this.#covered = options.covered ?? {};
  }

  /** Uses a new credential from now on, such as after the old one expired. */
  renew(token: string): void {
    this.#token = token;
  }

  // One signed call. `covered` calls sign the patterns the credential
  // covers; the others sign the exact paths their input names.
  async #call<T>(
    op: WorkspaceOp,
    workspace: string | null,
    input: Record<string, unknown>,
    covered = false,
    options?: { kind?: RepositoryQuery['kind']; signal?: AbortSignal }
  ): Promise<T> {
    // One token for the whole call: `renew` may run while this awaits, and
    // a patch's two proofs and the header must name the same credential.
    const token = this.#token;
    const full = covered ? { ...this.#covered, ...input } : input;
    const route =
      options?.kind === undefined
        ? op
        : `queries/${encodeURIComponent(options.kind)}`;
    const path = `${new URL(this.url).pathname}/${encodeURIComponent(this.repo)}/workspaces/${workspace === null ? '' : `${workspace}/`}${route}`;
    const target = { tenant: this.tenant, repo: this.repo };
    let payload = full;
    if (
      op === 'patch' ||
      op === 'propose' ||
      op === 'update-base' ||
      op === 'suspend' ||
      op === 'resume' ||
      op === 'coordinate' ||
      op === 'bisect' ||
      op === 'revert'
    ) {
      // The read proof is bound to this request with an empty body, since
      // the body holds it.
      const digest = await requestDigest('POST', path, new Uint8Array());
      const read =
        op === 'patch'
          ? readActionFor(target, full as unknown as PatchInput, digest)
          : actionFor('get', target, full, digest);
      payload = {
        ...full,
        ...(op === 'resume' && full.worker === true
          ? {
              execute: proveAction(
                this.#key,
                token,
                actionFor('record-check', target, full, digest)
              ),
            }
          : {}),
        ...(op === 'coordinate'
          ? {
              edit: {
                proof: proveAction(
                  this.#key,
                  token,
                  actionFor('create', target, full, digest)
                ),
              },
            }
          : {}),
        read: { proof: proveAction(this.#key, token, read) },
      };
    }
    const body = encodeRecord(wireInput(op, payload));
    const action = actionFor(
      op,
      target,
      full,
      await requestDigest('POST', path, body)
    );
    return (await post(
      this.#fetch,
      `${new URL(this.url).origin}${path}`,
      body,
      {
        [TOKEN_HEADER]: token,
        [PROOF_HEADER]: encodeProof(proveAction(this.#key, token, action)),
      },
      options?.signal,
      op === 'files' && full.projection === 'delivery-v1'
    )) as T;
  }

  /**
   * What the credential may do right now for `scope`: who it is for, the
   * paths it reaches and when it expires. Refused, with the reason as its
   * code, when it is expired, revoked or no longer granted.
   */
  session(scope: Scope = 'read'): Promise<SessionResult> {
    return this.#call('session', null, { scope }, true);
  }

  /** Opens a workspace on a view's newest version, or on `base.version`. */
  create(
    input: Omit<CreateInput, 'retry' | 'paths' | 'except'> & {
      readonly retry?: string;
    } = {}
  ): Promise<WorkspaceStatus> {
    return this.#call(
      'create',
      null,
      { ...input, retry: input.retry ?? crypto.randomUUID() },
      true
    );
  }

  /** The workspaces this key owns or is a member of. */
  list(input: Omit<ListInput, 'paths' | 'except'> = {}): Promise<ListResult> {
    return this.#call('list', null, { ...input }, true);
  }

  get(workspace: string, after?: JournalPosition): Promise<WorkspaceStatus> {
    return this.#call(
      'get',
      workspace,
      after === undefined ? {} : { after },
      true
    );
  }

  /** Read the next page without advancing the workspace or acknowledging it for the caller. */
  sync(
    workspace: string,
    input: Pick<SyncInput, 'after' | 'limit'>
  ): Promise<SyncResult> {
    return this.#call('sync', workspace, { ...input }, true);
  }

  files(
    workspace: string,
    input: Omit<ProjectionInput, keyof Covered>
  ): Promise<Projection>;
  files(
    workspace: string,
    input?: Omit<FilesInput, 'paths' | 'except'>
  ): Promise<FilesResult>;
  async files(
    workspace: string,
    input:
      | Omit<FilesInput, 'paths' | 'except'>
      | Omit<ProjectionInput, keyof Covered> = {}
  ): Promise<FilesResult | Projection> {
    if ('projection' in input) {
      trustedURL(this.url);
      return projectedPage(
        await this.#call('files', workspace, { ...input }, true),
        input
      );
    }
    return this.#call('files', workspace, { ...input }, true);
  }

  /** Materialize a selection from this trusted repository after final authorization. */
  deliver(options: DeliveryOptions): Promise<Delivery> {
    return deliver(
      {
        url: this.url,
        tenant: this.tenant,
        repo: this.repo,
        key: this.#key,
        token: this.#token,
        fetch: this.#fetch,
      },
      options,
      options.cache ?? this.#objects
    );
  }

  changes(
    workspace: string,
    input: Omit<ChangesInput, 'paths' | 'except'> = {}
  ): Promise<ChangesResult> {
    return this.#call('changes', workspace, { ...input }, true);
  }

  /** Reads files, whole or in slices, within one call's byte budget. */
  read(
    workspace: string,
    files: readonly (string | FileRequest)[],
    at?: Snapshot,
    signal?: AbortSignal
  ): Promise<ReadResult> {
    return this.#call(
      'read',
      workspace,
      {
        files: files.map((f) => (typeof f === 'string' ? { path: f } : f)),
        ...(at === undefined ? {} : { at }),
      },
      at !== undefined,
      { signal }
    );
  }

  /**
   * One whole file, read in as many calls as its size needs. Null when the
   * path holds no file. Refused as `stale_write` if the file changed
   * between two of those calls.
   */
  async readFile(
    workspace: string,
    path: string,
    snapshot?: Snapshot
  ): Promise<{ contentId: string; bytes: Uint8Array } | null> {
    const chunks: Uint8Array[] = [];
    let contentId: string | null = null;
    let offset = 0;
    for (;;) {
      const { files, at: delivered } = await this.read(
        workspace,
        [{ path, offset }],
        snapshot
      );
      const file = files[0];
      if (
        snapshot !== undefined &&
        (delivered?.revision !== snapshot.revision ||
          delivered.seq !== snapshot.seq ||
          delivered.entry !== snapshot.entry ||
          delivered.membersVersion !== snapshot.membersVersion ||
          file.path !== path ||
          file.offset !== offset)
      )
        throw new WorkspaceRefusal(
          409,
          'stale_result',
          'the service did not return the requested snapshot',
          {}
        );
      // No file at the first read is an answer. Another content id, or no
      // file after part of one was read, means it changed meanwhile.
      if (file.contentId === null && contentId === null) return null;
      if (
        file.contentId === null ||
        (contentId !== null && file.contentId !== contentId)
      ) {
        throw new WorkspaceRefusal(
          409,
          'stale_write',
          `${path} changed while it was being read`,
          { path }
        );
      }
      contentId = file.contentId;
      const bytes = file.bytes ?? new Uint8Array();
      chunks.push(bytes);
      offset += bytes.length;
      if (file.size === null || offset >= file.size || bytes.length === 0) {
        break;
      }
    }
    const whole = new Uint8Array(offset);
    let at = 0;
    for (const chunk of chunks) {
      whole.set(chunk, at);
      at += chunk.length;
    }
    if (snapshot !== undefined && address(whole) !== contentId)
      throw new WorkspaceRefusal(
        500,
        'invalid_record',
        `content verification failed for ${path}`,
        { path }
      );
    return { contentId, bytes: whole };
  }

  /** Editors with pending edits should use Autosave.close to drain them first. */
  suspend(
    workspace: string,
    { seq, entry }: JournalPosition,
    environment?: string | null
  ): Promise<LifecycleResult<'suspended'>> {
    return this.#call(
      'suspend',
      workspace,
      { expect: { seq, entry }, environment },
      true
    );
  }

  /** Reopen for editing. Only an explicit worker request starts development processes. */
  resume(
    workspace: string,
    { seq, entry }: JournalPosition,
    options: { worker?: boolean } = {}
  ): Promise<LifecycleResult<'active'>> {
    return this.#call(
      'resume',
      workspace,
      { expect: { seq, entry }, worker: options.worker },
      true
    );
  }

  discard(
    workspace: string,
    { seq, entry }: JournalPosition
  ): Promise<LifecycleResult<'discarded'>> {
    return this.#call('discard', workspace, { expect: { seq, entry } }, true);
  }

  /** Opens this key's pending edits, scheduling any unfinished save again. */
  autosave(workspace: string, options: AutosaveOptions): Promise<Autosave> {
    return openAutosave(this, this.#key.did, workspace, options);
  }

  /** Commits file edits as one transaction. */
  write(
    workspace: string,
    edits: readonly FileEdit[],
    options:
      | {
          readonly retry?: string;
          readonly expect?: ExpectSeq;
          readonly batch?: never;
        }
      | Required<Omit<WriteInput, 'edits'>> = {}
  ): Promise<WriteResult> {
    return this.#call('write', workspace, {
      retry: options.retry ?? crypto.randomUUID(),
      ...(options.expect === undefined ? {} : { expect: options.expect }),
      ...(options.batch === undefined ? {} : { batch: options.batch }),
      edits,
    });
  }

  /**
   * Applies text edits on the service, as one transaction, so only the
   * change travels.
   */
  patch(
    workspace: string,
    files: readonly FilePatchRequest[],
    options: { readonly retry?: string; readonly expect?: ExpectSeq } = {}
  ): Promise<WriteResult> {
    return this.#call('patch', workspace, {
      retry: options.retry ?? crypto.randomUUID(),
      ...(options.expect === undefined ? {} : { expect: options.expect }),
      files,
    });
  }

  /** Read the revision, stable ids and declaration hashes used by transaction. */
  editTargets(workspace: string, path: string): Promise<GraphResult> {
    return this.#call('edit-targets', workspace, { path }, true);
  }

  transaction(
    workspace: string,
    request: TransactionRequest
  ): Promise<WriteResult> {
    return this.#call('patch', workspace, { ...request }, true);
  }

  /** Read one page at the current revision, or require a previously returned version. */
  indexed(
    workspace: string,
    query: RepositoryQuery,
    options: QueryOptions = {}
  ): Promise<QueryPage> {
    const { kind, ...filters } = query;
    const { signal, ...paging } = options;
    return this.#call('query', workspace, { ...filters, ...paging }, true, {
      kind,
      signal,
    });
  }

  /** Finds lines that hold `text`, a page at a time. */
  query(
    workspace: string,
    input: Omit<QueryInput, 'paths' | 'except'>
  ): Promise<QueryResult> {
    return this.#call('query', workspace, { ...input }, true);
  }

  members(workspace: string): Promise<MembersResult> {
    return this.#call('members', workspace, {}, true);
  }

  /** Replaces who the workspace is shared with; only its owner may. */
  share(
    workspace: string,
    members: readonly WorkspaceMember[],
    expectedVersion: number
  ): Promise<MembersResult> {
    return this.#call('share', workspace, { expectedVersion, members }, true);
  }

  /**
   * Names the workspace's content as it stands. With `expect`, only if the
   * workspace is still at that sequence. Sent again with the same retry id,
   * it answers the checkpoint it created.
   */
  checkpoint(
    workspace: string,
    name: string,
    options: { readonly retry?: string; readonly expect?: ExpectSeq } = {}
  ): Promise<CheckpointResult> {
    return this.#call(
      'checkpoint',
      workspace,
      {
        name,
        retry: options.retry ?? crypto.randomUUID(),
        ...(options.expect === undefined ? {} : { expect: options.expect }),
      },
      true
    );
  }

  /** Signal that all editors and tests have stopped at this sequence. */
  updateBase(
    workspace: string,
    options: Pick<UpdateBaseInput, 'expect' | 'retry' | 'resolve'>
  ): Promise<UpdateBaseResult> {
    return this.#call('update-base', workspace, { ...options }, true);
  }

  /** Inspect the last base decision or a specific journal position. */
  conflicts(
    workspace: string,
    options: Pick<ConflictsInput, 'seq' | 'path' | 'side'> = {}
  ): Promise<ConflictInspection | null> {
    return this.#call('conflicts', workspace, { ...options }, true);
  }

  /** Inspect exact snapshots or record a local test against an immutable point. */
  bisect(
    workspace: string,
    input: Omit<BisectInput, 'read'>
  ): Promise<BisectResult> {
    return this.#call('bisect', workspace, { ...input }, true);
  }

  /** Stage an inverse. Checkpoint, propose and land it like any other edit. */
  revert(
    workspace: string,
    input: Omit<RevertInput, 'read'>
  ): Promise<RevertResult> {
    return this.#call('revert', workspace, { ...input }, true);
  }

  /** The workspace's checkpoints in order, each with its proposal. */
  checkpoints(
    workspace: string,
    input: Omit<CheckpointsInput, 'paths' | 'except'> = {}
  ): Promise<CheckpointsResult> {
    return this.#call('checkpoints', workspace, { ...input }, true);
  }

  /** Verify and read a named or numbered checkpoint without touching live edits. */
  snapshot(
    workspace: string,
    input: {
      readonly op: 'lookup';
      readonly checkpoint: CheckpointRef;
      readonly checkpointId?: string;
    }
  ): Promise<SnapshotLookupResult>;
  snapshot(
    workspace: string,
    input: {
      readonly op: 'read';
      readonly checkpoint: CheckpointRef;
      readonly checkpointId?: string;
      readonly files: readonly (string | FileRequest)[];
    },
    signal?: AbortSignal
  ): Promise<ReadResult>;
  snapshot(
    workspace: string,
    input: {
      readonly op: 'list';
      readonly checkpoint: CheckpointRef;
      readonly checkpointId?: string;
      readonly prefix?: string;
      readonly after?: PageCursor;
      readonly limit?: number;
    }
  ): Promise<FilesResult>;
  snapshot(
    workspace: string,
    input: {
      readonly op: 'grep';
      readonly checkpoint: CheckpointRef;
      readonly checkpointId?: string;
      readonly text: string;
      readonly prefix?: string;
      readonly ignoreCase?: boolean;
      readonly after?: QueryCursor;
      readonly limit?: number;
    }
  ): Promise<QueryResult>;
  snapshot(
    workspace: string,
    input:
      | {
          readonly op: 'lookup';
          readonly checkpoint: CheckpointRef;
          readonly checkpointId?: string;
        }
      | {
          readonly op: 'read';
          readonly checkpoint: CheckpointRef;
          readonly checkpointId?: string;
          readonly files: readonly (string | FileRequest)[];
        }
      | {
          readonly op: 'list';
          readonly checkpoint: CheckpointRef;
          readonly checkpointId?: string;
          readonly prefix?: string;
          readonly after?: PageCursor;
          readonly limit?: number;
        }
      | {
          readonly op: 'grep';
          readonly checkpoint: CheckpointRef;
          readonly checkpointId?: string;
          readonly text: string;
          readonly prefix?: string;
          readonly ignoreCase?: boolean;
          readonly after?: QueryCursor;
          readonly limit?: number;
        },
    signal?: AbortSignal
  ): Promise<SnapshotLookupResult | ReadResult | FilesResult | QueryResult> {
    if (input.op === 'read') {
      return this.#call(
        'snapshot',
        workspace,
        {
          ...input,
          files: input.files.map((f) =>
            typeof f === 'string' ? { path: f } : f
          ),
        },
        false,
        { signal }
      );
    }
    return this.#call('snapshot', workspace, { ...input }, true, { signal });
  }

  /** Poll a page of proposals and the gates that apply to this caller. */
  queue(
    workspace: string,
    input: Omit<QueueInput, keyof Covered> = {}
  ): Promise<QueuePage> {
    return this.#call('queue', workspace, { ...input }, true);
  }

  /** Advance a batch, or return the exact candidate waiting for checks and review. */
  coordinate(
    sources: readonly IntegrationSource[]
  ): Promise<CoordinationResult> {
    return this.#call('coordinate', null, { sources }, true);
  }

  /** Publish one completed run. Retry with the same run number and outcome. */
  recordCheck(
    workspace: string,
    input: Omit<RecordCheckInput, keyof Covered>
  ): Promise<{ readonly id: string }> {
    return this.#call('record-check', workspace, { ...input }, true);
  }

  /**
   * Offers a checkpoint, by name or number, for landing on the view the
   * workspace's base came from. Refused as `stale_base` when the view has
   * moved past that base.
   */
  propose(
    workspace: string,
    checkpoint: CheckpointRef
  ): Promise<ProposeResult> {
    return this.#call('propose', workspace, { checkpoint }, true);
  }

  /** Sign a review request for the exact checkpoint proposed for landing. */
  approve(
    workspace: string,
    checkpoint: CheckpointRef
  ): Promise<EvidenceRecord> {
    return this.#call('approve', workspace, { checkpoint }, true);
  }

  /**
   * Lands a proposed checkpoint on its view. Needs a credential with
   * `integrate` over the paths it changes. Safe to send again: the landing
   * attempt is the proposal's id.
   */
  land(
    workspace: string,
    checkpoint: CheckpointRef,
    options: Pick<LandInput, 'evidence' | 'actorClaims'> = {}
  ): Promise<LandResult> {
    return this.#call(
      'land',
      workspace,
      {
        checkpoint,
        ...(options.actorClaims === undefined
          ? {}
          : { actorClaims: options.actorClaims }),
        ...(options.evidence === undefined
          ? {}
          : { evidence: options.evidence }),
      },
      true
    );
  }
}
