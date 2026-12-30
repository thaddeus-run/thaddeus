import {
  type Authority,
  AuthorityError,
  type Authorization,
  type IssueRequest,
  type Proof,
  type RevokeRequest,
} from '@thaddeus.run/authority';

import { WorkspaceError } from './errors';
import {
  actionFor,
  type BisectInput,
  type ChangesInput,
  type CheckpointInput,
  type CheckpointsInput,
  type ConflictsInput,
  type CoordinateInput,
  CORE_OPS,
  type CreateInput,
  type FilesInput,
  type GetInput,
  type LandInput,
  type LifecycleInput,
  type ListInput,
  type MembersInput,
  parseInput,
  type PatchInput,
  type ProjectionInput,
  type ProposeInput,
  type QueryInput,
  type QueueInput,
  readActionFor,
  type ReadInput,
  type RecordCheckInput,
  type RevertInput,
  type SessionInput,
  type SessionResult,
  type ShareInput,
  type SnapshotInput,
  STORING_OPS,
  type SyncInput,
  type UpdateBaseInput,
  WORKSPACE_OPS,
  type WorkspaceOp,
  type WriteInput,
} from './protocol';
import type { TransactionInput } from './transaction';
import type { StoringOptions, Workspaces } from './workspaces';

// One workspace call as any transport hands it over: what was asked, and
// the credential and proof it came with. An HTTP handler builds this from a
// request; a host that runs the service behind its own RPC, as ThadHub does
// inside a Durable Object, builds it there. Nothing here knows about HTTP.
export interface WorkspaceCall {
  readonly op: WorkspaceOp;
  readonly tenant: string;
  readonly repo: string;
  // The workspace a call acts on. Left out for `session`, `create` and
  // `list`.
  readonly workspace?: string;
  // The call's input, decoded but not yet checked.
  readonly input: unknown;
  readonly token: string;
  readonly proof: Proof;
  // What binds the proof to this one request: a digest the caller signed,
  // which the transport works out again from what it received, such as
  // `requestDigest` of an HTTP request. It must cover the call, the
  // workspace and the whole input. Without it a proof would name only a
  // scope and paths, and would pass for another workspace or other content
  // at the same paths, so a call that carries none is refused.
  readonly digest: string;
  // For a call with a read proof, the digest of the
  // same request with an empty body.
  readonly readDigest?: string;
}

export interface WorkspaceService {
  readonly authority: Authority;
  readonly workspaces: Workspaces;
  readonly now?: () => number;
  /**
   * Called when a call of STORING_OPS is about to store something new: after its credential and proof are accepted and its
   * access is checked, and not for a request sent again that is answered
   * from what it committed. A host puts its storage limit here, whose
   * answer only an authorized caller may learn; what it throws refuses the
   * call.
   */
  readonly storing?: (
    call: { readonly op: WorkspaceOp },
    authorization: Authorization
  ) => void | Promise<void>;
}

// A proof with no digest is bound to no request (see WorkspaceCall).
const bound = (digest: unknown): digest is string =>
  typeof digest === 'string' && digest.length > 0;

/**
 * Runs one workspace call: checks its input, works out the action the caller
 * must have signed, authorizes the credential and proof for exactly that
 * action, and hands the authorization to the service. A refusal is thrown
 * as a `WorkspaceError`, an `AuthorityError` or a `MigrationError`, each
 * with a stable `code`.
 *
 * The input is checked before the credential, so a malformed request spends
 * no nonce. Nothing is read from storage before the authority has accepted
 * the proof.
 */
export async function callWorkspace(
  service: WorkspaceService,
  call: WorkspaceCall
): Promise<unknown> {
  const { authority } = service;
  const { op } = call;
  if (!(CORE_OPS as readonly string[]).includes(op)) {
    throw new WorkspaceError('malformed', 'no such workspace call');
  }
  const input = parseInput(op, call.input);
  const needsWorkspace = WORKSPACE_OPS.has(op);
  if (needsWorkspace !== (call.workspace !== undefined)) {
    throw new WorkspaceError(
      'malformed',
      needsWorkspace
        ? `${op} acts on one workspace`
        : `${op} names no workspace`
    );
  }
  if (!bound(call.digest) || (op === 'patch' && !bound(call.readDigest))) {
    throw new WorkspaceError(
      'malformed',
      'a workspace call carries the digest that binds its proof to the request'
    );
  }
  const target = { tenant: call.tenant, repo: call.repo };
  const authorization = await authority.authorize(
    call.token,
    actionFor(op, target, input, call.digest),
    call.proof
  );
  try {
    return await dispatch(service, call, input, authorization);
  } finally {
    // Both cached replies and errors such as stale_write carry workspace
    // data. Check after the last asynchronous step before releasing either.
    await authority.recheck(authorization);
  }
}

async function dispatch(
  service: WorkspaceService,
  call: WorkspaceCall,
  input: unknown,
  authorization: Authorization
): Promise<unknown> {
  const { authority, workspaces, storing } = service;
  const { op } = call;
  const id = call.workspace ?? '';
  const target = { tenant: call.tenant, repo: call.repo };
  const options: StoringOptions =
    storing === undefined || !STORING_OPS.has(op)
      ? {}
      : { storing: () => storing({ op }, authorization) };
  switch (op) {
    case 'session': {
      const session = input as SessionInput;
      const result: SessionResult = {
        tenant: authorization.tenant,
        repo: authorization.repo,
        principal: authorization.principal,
        subject: authorization.subject,
        kind: authorization.kind,
        credential: authorization.credential,
        scope: session.scope,
        paths: authorization.paths,
        except: authorization.except,
        ...(authorization.symbols === undefined
          ? {}
          : { symbols: authorization.symbols }),
        expiresAt: authorization.expiresAt,
        policyVersion: authorization.policyVersion,
        now: (service.now ?? Date.now)(),
      };
      return result;
    }
    case 'create':
      return workspaces.create(authorization, input as CreateInput, options);
    case 'list':
      return workspaces.list(authorization, input as ListInput);
    case 'get':
      return workspaces.get(authorization, id, input as GetInput);
    case 'sync':
      return workspaces.sync(authorization, id, input as SyncInput);
    case 'files':
      return typeof input === 'object' &&
        input !== null &&
        'projection' in input
        ? workspaces.project(authorization, id, input as ProjectionInput)
        : workspaces.files(authorization, id, input as FilesInput);
    case 'changes':
      return workspaces.changes(authorization, id, input as ChangesInput);
    case 'read':
      return workspaces.read(authorization, id, input as ReadInput);
    case 'write':
      return workspaces.write(authorization, id, input as WriteInput, options);
    case 'patch': {
      const patch = input as PatchInput | TransactionInput;
      // The second proof, from the same key for the same credential. Its
      // nonce is spent here too, before anything is opened.
      const reader = await authority.authorize(
        call.token,
        readActionFor(target, patch, call.readDigest),
        patch.read.proof
      );
      return 'observed' in patch
        ? workspaces.transaction(authorization, reader, id, patch, options)
        : workspaces.patch(authorization, reader, id, patch, options);
    }
    case 'edit-targets':
      return workspaces.graph(authorization, id, input as { path: string });
    case 'query':
      return workspaces.query(authorization, id, input as QueryInput);
    case 'members':
      return workspaces.members(authorization, id, input as MembersInput);
    case 'share':
      return workspaces.share(authorization, id, input as ShareInput, options);
    case 'discard':
      return workspaces.transition(
        authorization,
        id,
        input as LifecycleInput,
        options
      );
    case 'suspend':
    case 'resume': {
      if (!bound(call.readDigest))
        throw new WorkspaceError('malformed', 'missing read digest');
      const request = input as LifecycleInput & { read: { proof: Proof } };
      const read = await authority.authorize(
        call.token,
        actionFor('get', target, request, call.readDigest),
        request.read.proof
      );
      const execute =
        request.op === 'resume' && request.execute !== undefined
          ? await authority.authorize(
              call.token,
              actionFor('record-check', target, request, call.readDigest),
              request.execute
            )
          : undefined;
      return workspaces.transition(
        authorization,
        id,
        request,
        options,
        read,
        execute
      );
    }
    case 'coordinate': {
      if (!bound(call.readDigest))
        throw new WorkspaceError('malformed', 'missing coordinate digest');
      const request = input as CoordinateInput;
      const read = await authority.authorize(
        call.token,
        actionFor('get', target, request, call.readDigest),
        request.read.proof
      );
      const edit = await authority.authorize(
        call.token,
        actionFor('create', target, request, call.readDigest),
        request.edit.proof
      );
      return workspaces.coordinate(authorization, read, edit, request, options);
    }
    case 'bisect':
    case 'revert': {
      if (!bound(call.readDigest))
        throw new WorkspaceError('malformed', 'missing read digest');
      const reader = await authority.authorize(
        call.token,
        actionFor('get', target, input, call.readDigest),
        (input as BisectInput | RevertInput).read.proof
      );
      return op === 'bisect'
        ? workspaces.bisect(
            authorization,
            reader,
            id,
            input as BisectInput,
            options
          )
        : workspaces.revert(
            authorization,
            reader,
            id,
            input as RevertInput,
            options
          );
    }
    case 'conflicts':
      return workspaces.conflicts(authorization, id, input as ConflictsInput);
    case 'propose':
    case 'update-base': {
      const request = input as UpdateBaseInput | ProposeInput;
      let reader: Authorization | undefined;
      // Older transports have no second digest for proposals. Without one
      // a proposal can still be reviewed, but never auto-clear.
      if (
        request.read !== undefined &&
        (op !== 'propose' || bound(call.readDigest))
      ) {
        if (!bound(call.readDigest))
          throw new WorkspaceError('malformed', 'missing read digest');
        try {
          reader = await authority.authorize(
            call.token,
            actionFor('get', target, request, call.readDigest),
            request.read.proof
          );
        } catch (error) {
          // Edit-only callers can still propose or advance a clean base.
          if (
            !(error instanceof AuthorityError) ||
            (error.code !== 'scope_denied' && error.code !== 'policy_denied')
          )
            throw error;
        }
      }
      return 'checkpoint' in request
        ? workspaces.propose(authorization, id, request, options, reader)
        : workspaces.updateBase(authorization, id, request, options, reader);
    }
    case 'checkpoint':
      return workspaces.checkpoint(
        authorization,
        id,
        input as CheckpointInput,
        options
      );
    case 'checkpoints':
      return workspaces.checkpoints(
        authorization,
        id,
        input as CheckpointsInput
      );
    case 'queue':
      return workspaces.queue(authorization, id, input as QueueInput);
    case 'record-check':
      return workspaces.recordCheck(
        authorization,
        id,
        input as RecordCheckInput,
        options
      );
    case 'approve':
      return workspaces.approve(
        authorization,
        id,
        input as ProposeInput,
        options
      );
    case 'land':
      return workspaces.land(authorization, id, input as LandInput, options);
    case 'snapshot':
      return workspaces.snapshot(authorization, id, input as SnapshotInput);
  }
}

// The session calls come before any credential, or end one, so they carry
// their own signed request and no token.

/** What `openSession` answers: the credential and when it stops working. */
export interface SessionToken {
  readonly token: string;
  readonly expiresAt: number;
}

function signedRequest<T>(
  what: string,
  input: unknown
): { request: T; proof: Proof } {
  const body = input as { request?: unknown; proof?: unknown } | null;
  if (
    body === null ||
    typeof body !== 'object' ||
    body.request === null ||
    typeof body.request !== 'object' ||
    body.proof === null ||
    typeof body.proof !== 'object'
  ) {
    throw new WorkspaceError('malformed', `${what} needs request and proof`);
  }
  return { request: body.request as T, proof: body.proof as Proof };
}

/**
 * Opens a session: a short-lived credential for the key the request names.
 * A policy member asks for itself, or for an agent key it runs, in which
 * case the credential is an agent session cut from the member's own grants.
 * The member's key signs the request.
 */
export async function openSession(
  service: Pick<WorkspaceService, 'authority'>,
  tenant: string,
  input: unknown
): Promise<SessionToken> {
  const { request, proof } = signedRequest<IssueRequest>('a session', input);
  if (request.tenant !== tenant) {
    throw new WorkspaceError(
      'malformed',
      'the request names another tenant than the one it was sent to'
    );
  }
  const issued = await service.authority.issue(request, proof);
  return { token: issued.token, expiresAt: issued.claims.expiresAt };
}

/**
 * Ends a session: revokes one credential, or every credential issued so far
 * to or through a key. The holder, the member behind it or a tenant admin
 * signs the request. The credential is refused from the next call on, in
 * every process.
 */
export async function closeSession(
  service: Pick<WorkspaceService, 'authority'>,
  tenant: string,
  input: unknown
): Promise<null> {
  const { request, proof } = signedRequest<RevokeRequest>(
    'a revocation',
    input
  );
  if (request.tenant !== tenant) {
    throw new WorkspaceError(
      'malformed',
      'the request names another tenant than the one it was sent to'
    );
  }
  await service.authority.revoke(request, proof);
  return null;
}
