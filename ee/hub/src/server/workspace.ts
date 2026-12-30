import {
  MAX_VETO_REASON,
  type Proof,
  type RevokeRequest,
} from '@thaddeus.run/authority';
import { encodeRecord } from '@thaddeus.run/store';
import {
  actionFor,
  BODY_LIMIT,
  decodeBody,
  decodeProof,
  isFault,
  OPS,
  parseInput,
  statusOf,
  STORING_OPS,
  WORKSPACE_ID,
  WORKSPACE_OPS,
  WorkspaceError,
  type WorkspaceInfo,
  type WorkspaceOp,
  type WorkspaceOverview,
} from '@thaddeus.run/workspace';

import { parseCheck } from '../trusted/check';
import { parseCI } from '../trusted/ci';
import {
  type Outcome,
  type Signed,
  tenantOf,
  TrustedError,
} from '../trusted/client';
import type { Decision } from '../trusted/review';
import { checkId } from '../trusted/run-state';
import type { InspectionRequest } from '../trusted/workspace-inspection';
import { authorizeWeb } from './authorize';
import { hubEnv } from './context';
import { errorResponse, HubError, notFound, signInFirst } from './errors';
import { orgLimits } from './limits';
import {
  decodeBody as decodeRecordBody,
  isObject,
  orNone,
  payerOf,
  payerOfKey,
  REPO,
  requireOrg,
  UNAUTHENTICATED,
} from './machine';
import { type Org, withHandles } from './orgs';
import { type OpenRepo, openRepo, type Viewer } from './repo';
import { jsonBody } from './session';
import { boundedBody, requestDigest, signedHeaders } from './signed-request';
import { charge, unauthenticated } from './usage';
import { webDidOf } from './web-key';

// Remote workspaces for external agents (THA-152): the workspace API of
// `@thaddeus.run/workspace`, served under an organization's trusted routes.
// The Worker reads the request, works out who pays for it and checks the
// limits; the organization's tenant object authorizes the credential and
// runs the call, as it does for every other read and write.
//
//   POST /api/trusted/:org/:repo/workspaces/<call>        session, create, list
//   POST /api/trusted/:org/:repo/workspaces/<id>/<call>   one workspace
//   POST /api/trusted/:org/revoke                         end a session
//
// A session is opened on the route that already issues credentials,
// /api/trusted/:org/issue. Requests are signed exactly as the migration
// steps are: the credential token and a single-use proof from the holder's
// key, bound to this request by a digest. Any key with a credential may
// call, an agent's too; it need not be linked to a user.

// Seconds a caller waits before it tries a write again while the tenant
// object sizes the rows it held before the storage count.
const SIZING_RETRY_AFTER = 5;

// A refusal's status: the one the workspace package gives its code, and 503
// while the organization's stored rows are being sized.
function statusFor(code: string): number {
  if (code === 'queue_full') return 429;
  return code === 'usage_sizing' ? 503 : statusOf(code);
}

// A refusal as the workspace API answers it: the stable code, a message
// that names the organization by handle, and what the refusal carries.
function refuse(
  org: Org,
  code: string,
  message: string,
  details?: string
): Response {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };
  if (code === 'queue_full') headers['retry-after'] = '1';
  if (code === 'usage_sizing') {
    headers['retry-after'] = String(SIZING_RETRY_AFTER);
  }
  return new Response(
    JSON.stringify({
      error: code,
      message: withHandles(message, [org]),
      // The tenant object sends the details as JSON text.
      ...(details === undefined
        ? {}
        : { details: JSON.parse(details) as unknown }),
    }),
    { status: statusFor(code), headers }
  );
}

// The tenant object's answer as a response: a store record, or a refusal. A
// request refused for its credential or proof is charged to nobody. For a
// `delivery-v1` projection, storage errors are sanitized so hidden revision
// hashes or paths cannot leak to a path-limited reader.
function answer(
  outcome: Outcome<Uint8Array>,
  org: Org,
  projection = false
): Response {
  if (!outcome.ok) {
    if (UNAUTHENTICATED.has(outcome.code)) unauthenticated();
    if (projection) {
      const code = isFault(outcome.code) ? 'invalid_record' : outcome.code;
      return new Response(
        JSON.stringify({ error: code, message: code.replaceAll('_', ' ') }),
        {
          status: statusFor(code),
          headers: {
            'content-type': 'application/json',
            'cache-control': 'private, no-store',
            'cdn-cache-control': 'no-store',
          },
        }
      );
    }
    return refuse(org, outcome.code, outcome.message, outcome.details);
  }
  return new Response(new Uint8Array(outcome.value), {
    status: 200,
    headers: {
      'content-type': 'application/json',
      ...(projection
        ? {
            'cache-control': 'private, no-store',
            'cdn-cache-control': 'no-store',
          }
        : {}),
    },
  });
}

// Hub workspace routes include `record-check` so authorized execute workers can
// publish auditable check evidence for proposed checkpoints.
const HUB_OPS: ReadonlySet<string> = new Set([...OPS, 'record-check']);

// Which call a path under …/workspaces/ names, and on which workspace.
function routeOf(
  splat: string
): { op: WorkspaceOp; workspace?: string } | null {
  const parts = splat.split('/');
  const op = parts.at(-1);
  if (op === undefined || !HUB_OPS.has(op)) return null;
  const call = op as WorkspaceOp;
  if (parts.length === 1) {
    return WORKSPACE_OPS.has(call) ? null : { op: call };
  }
  const workspace = parts[0];
  if (
    parts.length !== 2 ||
    !WORKSPACE_OPS.has(call) ||
    !WORKSPACE_ID.test(workspace)
  ) {
    return null;
  }
  return { op: call, workspace };
}

/**
 * POST /api/trusted/:org/:repo/workspaces/…: one workspace call. Counted
 * in route group `machine`, charged to the user behind the key the
 * credential was cut from once the caller has shown it holds the
 * credential's key, and refused at that user's or the organization's
 * transfer limit. The calls that store something are refused at the
 * organization's storage limit too, by the tenant object, after it has
 * authorized the request.
 */
export async function workspaceCall(
  handle: string,
  repo: string,
  splat: string,
  request: Request
): Promise<Response> {
  const org = await requireOrg(handle);
  const orgId = org.id;
  const check =
    __HUB_LOCAL__ && hubEnv().HUB_CHECK_PORT
      ? /^([a-f0-9]{32})\/check$/.exec(splat)?.[1]
      : undefined;
  const route =
    splat === 'ci' && hubEnv().HUB_POST_LAND
      ? { op: 'ci' as const }
      : check === undefined
        ? routeOf(splat)
        : { op: 'check' as const, workspace: check };
  if (!REPO.test(repo) || route === null) throw notFound();
  const url = new URL(request.url);
  const path = url.pathname + url.search;
  // What the Worker checks itself: the body's size, the signed headers and
  // the call's input. Nothing has shown who sent the request yet, so one
  // refused here is counted under `none`.
  const prepared = await orNone(orgId, 'machine', async () => {
    const body = await boundedBody(
      request,
      route.op === 'check' || route.op === 'ci' ? 65536 : BODY_LIMIT
    );
    const { token, proof } = signedHeaders(request);
    try {
      const digest = await requestDigest(request.method, path, body);
      if (route.op === 'check' || route.op === 'ci') {
        return {
          ...(route.op === 'ci'
            ? {
                ci: parseCI(decodeBody(body)),
                integrate: decodeProof(
                  request.headers.get('x-thaddeus-integrate-proof') ?? ''
                ),
              }
            : { check: parseCheck(decodeBody(body)) }),
          read: decodeProof(request.headers.get('x-thaddeus-read-proof') ?? ''),
          edit: decodeProof(request.headers.get('x-thaddeus-edit-proof') ?? ''),
          signed: {
            token,
            proof,
            action: {
              tenant: orgId,
              repo,
              scope: 'execute',
              paths: ['**'],
              digest,
            },
          } satisfies Signed,
        };
      }
      const input = parseInput(route.op, decodeBody(body));
      const projection =
        route.op === 'files' &&
        typeof input === 'object' &&
        input !== null &&
        'projection' in input;
      return {
        body,
        token,
        proof,
        digest,
        projection,
        // The read proof is bound to an empty body since the body holds it.
        readDigest:
          route.op === 'patch' || route.op === 'propose'
            ? await requestDigest(request.method, path, new Uint8Array())
            : undefined,
        signed: {
          token,
          proof,
          action: actionFor(route.op, { tenant: orgId, repo }, input, digest),
        } satisfies Signed,
      };
    } catch (error) {
      if (error instanceof WorkspaceError) {
        throw new HubError(statusOf(error.code), error.code, error.message);
      }
      throw error;
    }
  });
  const payer = await payerOf(orgId, prepared.signed);
  const limits = await charge({
    orgId,
    ...payer,
    group: 'machine',
    limited: payer.who !== 'none',
  });
  const stores =
    route.op === 'ci'
      ? true
      : route.op === 'check'
        ? 'check' in prepared &&
          prepared.check?.action !== 'status' &&
          prepared.check?.action !== 'cancel'
        : STORING_OPS.has(route.op);
  const storage = stores ? (limits ?? (await orgLimits(orgId))).storage : null;
  let outcome: Outcome<Uint8Array>;
  try {
    const tenant = tenantOf(hubEnv(), orgId);
    if ('ci' in prepared && route.op === 'ci') {
      outcome = await tenant.postLand(
        prepared.signed,
        prepared.ci,
        {
          read: prepared.read,
          edit: prepared.edit,
          integrate: prepared.integrate,
        },
        storage
      );
    } else if ('check' in prepared && route.op === 'check') {
      outcome = await tenant.workspaceCheck(
        prepared.signed,
        route.workspace,
        prepared.check,
        prepared.read,
        prepared.edit,
        storage
      );
    } else if (
      prepared.body !== undefined &&
      route.op !== 'check' &&
      route.op !== 'ci'
    ) {
      outcome = await tenant.workspace(
        {
          op: route.op,
          repo,
          ...(route.workspace === undefined
            ? {}
            : { workspace: route.workspace }),
          body: prepared.body,
          token: prepared.token,
          proof: prepared.proof,
          digest: prepared.digest,
          ...(prepared.readDigest === undefined
            ? {}
            : { readDigest: prepared.readDigest }),
        },
        storage
      );
    } else throw notFound();
  } catch (error) {
    // The tenant object gave no answer, so the caller got no result and its
    // bytes are charged to nobody.
    unauthenticated();
    throw error;
  }
  return answer(outcome, org, prepared.projection === true);
}

/**
 * POST /api/trusted/:org/revoke: ends a session. The body is a signed
 * revocation, as the issue route takes a signed issue request: the key
 * that holds the credential, the member behind it or an admin revokes one
 * credential, or every credential issued so far to or through a key.
 * Counted for the user behind the signing key once the tenant object has
 * accepted it, and under `none` otherwise. No limit refuses it, so a
 * leaked session can always be ended.
 */
export async function revokeForMachine(
  handle: string,
  request: Request
): Promise<Response> {
  const org = await requireOrg(handle);
  const orgId = org.id;
  const body = await orNone(orgId, 'machine', async () => {
    const decoded = decodeRecordBody<{ request: RevokeRequest; proof: Proof }>(
      await boundedBody(request, 1024 * 1024)
    );
    if (!isObject(decoded.request) || !isObject(decoded.proof)) {
      throw new HubError(400, 'malformed', 'the body needs request and proof');
    }
    return decoded as { request: RevokeRequest; proof: Proof };
  });
  const outcome = await tenantOf(hubEnv(), orgId).revoke(
    body.request,
    body.proof
  );
  await charge(
    outcome.ok
      ? {
          orgId,
          ...(await payerOfKey(orgId, body.request.actor)),
          group: 'machine',
          limited: false,
        }
      : { orgId, who: 'none', group: 'machine', limited: false }
  );
  if (!outcome.ok) {
    return errorResponse(
      new HubError(
        statusFor(outcome.code),
        outcome.code,
        withHandles(outcome.message, [org])
      )
    );
  }
  return new Response(new Uint8Array(encodeRecord(null)), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

/** One workspace as the organization's admins see it listed. */
export interface WorkspaceRow {
  readonly id: string;
  readonly name: string | null;
  // The version of `main` the workspace was opened on.
  readonly base: { readonly view: string; readonly version: number };
  // The key that owns the workspace and the member key it acts for, which
  // are the same unless the member issued an agent session.
  readonly owner: {
    readonly key: string;
    readonly member: string;
    readonly kind: string;
  };
  readonly createdAt: number;
  readonly updatedAt: number;
  // How many transactions it has committed, and how many paths differ from
  // its base.
  readonly seq: number;
  readonly changed: number;
  // How many keys it is shared with besides its owner.
  readonly members: number;
}

/**
 * GET /api/workspaces/:org/:repo: every workspace of the repository with
 * where it stands, for the organization's admins, a page at a time
 * (`?after=<id>`). It names no path and holds no content. Anyone else gets
 * the shared 404, as on the organization's settings pages.
 */
export async function listWorkspaces(
  open: OpenRepo,
  after: string | null,
  directory = false
): Promise<{ workspaces: WorkspaceRow[]; next: string | null }> {
  if (!open.member || !open.admin) throw notFound();
  if (after !== null && !WORKSPACE_ID.test(after)) throw notFound();
  const outcome = await tenantOf(hubEnv(), open.orgId).workspaceOverview(
    await signWorkspaceRead(open),
    after
  );
  if (!directory && !outcome.ok) throw notFound();
  const value = workspaceValue(outcome);
  const row = (w: WorkspaceOverview): WorkspaceRow => ({
    id: w.id,
    name: w.name,
    base: { view: w.base.view, version: w.base.version },
    owner: {
      key: w.owner.subject,
      member: w.owner.principal,
      kind: w.owner.kind,
    },
    createdAt: w.createdAt,
    updatedAt: w.updatedAt,
    seq: w.seq,
    changed: w.changed,
    members: w.members,
  });
  return {
    workspaces: value.workspaces.map(row),
    next: value.next,
  };
}

// The first read may need a new credential. Issuing it can hit the same
// proof limit as the read itself.
async function signWorkspaceRead(open: OpenRepo): Promise<Signed> {
  try {
    return await open.sign(open.paths, open.except);
  } catch (error) {
    if (error instanceof TrustedError)
      return workspaceValue<never>({
        ok: false,
        code: error.code,
        message: error.message,
      });
    throw error;
  }
}

// A missing grant and a missing workspace look alike. A store fault must
// let the reader retry without sending storage details to the browser.
function workspaceValue<T>(outcome: Outcome<T>): T {
  if (outcome.ok) return outcome.value;
  switch (outcome.code) {
    case 'stale_result':
    case 'conflict':
      throw new HubError(
        409,
        outcome.code,
        'The workspace changed. Refresh to try again.'
      );
    case 'replay_capacity':
      throw new HubError(429, 'busy', 'Too many requests. Try again later.');
    case 'invalid_record':
    case 'invalid_claim':
    case 'unsupported_format':
    case 'unavailable':
    case 'invalid_evidence':
    case 'incomplete':
    case 'content_mismatch':
    case 'decrypt_failed':
    case 'not_in_evidence':
      throw new HubError(503, 'unavailable', 'Workspace data is unavailable.');
    default:
      throw notFound();
  }
}

export interface WorkspaceDirectory {
  readonly webKey: string;
  readonly admin: boolean;
  readonly public: boolean;
  readonly workspaces: readonly (WorkspaceRow | WorkspaceInfo)[];
  readonly next: string | null;
}

function cursor(text: string): number {
  const value = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(value)) throw notFound();
  return value;
}

// An admin can list every workspace. Opening one always uses the same
// member-scoped read as for anyone else, including on public repositories.
export async function workspacePage(
  viewer: Viewer,
  org: string,
  repo: string,
  query: URLSearchParams
) {
  const id = query.get('workspace');
  const after = query.get('after');
  const directory = query.has('directory');
  if (id === null && !directory)
    return listWorkspaces(await openRepo(viewer, org, repo), after);
  if (viewer === null) throw signInFirst();
  const open = await openRepo(viewer, org, repo, 'read', 'member');
  const tenant = tenantOf(hubEnv(), open.orgId);
  const sign = () => signWorkspaceRead(open);
  if (id === null) {
    if (after !== null && !WORKSPACE_ID.test(after)) throw notFound();
    const page = open.admin
      ? await listWorkspaces(open, after, true)
      : workspaceValue(await tenant.sharedWorkspaces(await sign(), after));
    return {
      ...page,
      webKey: await webDidOf(viewer.user.id),
      admin: open.admin,
      public: open.public,
    } satisfies WorkspaceDirectory;
  }
  if (!WORKSPACE_ID.test(id)) throw notFound();
  const queueAfter = query.get('queueAfter');
  if (queueAfter !== null) {
    return workspaceValue(
      await tenant.workspaceQueue(await sign(), id, cursor(queueAfter))
    );
  }
  const position = query.get('position');
  const checkpoint = query.get('checkpointAfter');
  const selected = __HUB_LOCAL__
    ? /^(build|test)-([a-f0-9]{64})$/.exec(query.get('check') ?? '')
    : null;
  const run =
    selected !== null
      ? checkId(id, selected[1], selected[2])
      : query.get('run');
  const log = query.get('logAfter');
  const artifact = query.get('artifact');
  if (log !== null || artifact !== null) {
    const execution = query.get('execution');
    if (
      run === null ||
      execution === null ||
      execution === '' ||
      (log !== null && artifact !== null)
    )
      throw notFound();
    const body = workspaceValue(
      await tenant.workspaceOutput(await sign(), {
        workspace: id,
        id: run,
        execution,
        ...(artifact === null ? { after: cursor(log ?? '') } : { artifact }),
      })
    );
    return new Response(body, {
      headers: {
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
        'content-type':
          artifact === null
            ? 'application/x-ndjson'
            : 'application/octet-stream',
        ...(artifact === null ? {} : { 'content-disposition': 'attachment' }),
      },
    });
  }
  const pending = query.get('pending');
  const fileHead = query.get('fileHead');
  const request: InspectionRequest = {
    id,
    path: query.get('path'),
    from: query.get('from') === 'previous' ? 'previous' : 'base',
    ...(pending === null ? {} : { pending: pending === '1' }),
    ...(fileHead === null ? {} : { fileHead }),
    ...(query.get('graph') === '1' ? { graph: true } : {}),
    ...(position !== null
      ? { after: { position: cursor(position) } }
      : after === null
        ? {}
        : { after }),
    ...(run === null ? {} : { run }),
    ...(checkpoint === null ? {} : { checkpointAfter: cursor(checkpoint) }),
  };
  return workspaceValue(
    await tenant.workspaceInspection(await sign(), request)
  );
}

function decisionOf(body: Record<string, unknown>): Decision {
  const { action, policyVersion, reason, attempt, veto } = body;
  if (
    action === 'withdraw' &&
    typeof veto === 'string' &&
    /^[a-f0-9]{32}$/.test(veto)
  )
    return { action, veto };
  if (
    typeof policyVersion === 'number' &&
    Number.isSafeInteger(policyVersion)
  ) {
    if (action === 'approve') return { action, policyVersion };
    if (
      action === 'veto' &&
      typeof reason === 'string' &&
      reason.trim() !== '' &&
      reason.length <= MAX_VETO_REASON &&
      typeof attempt === 'string' &&
      /^[a-f0-9-]{36}$/.test(attempt)
    )
      return { action, policyVersion, reason: reason.trim(), attempt };
  }
  throw new HubError(400, 'malformed', 'Invalid review decision.');
}

// Reopen the exact queue position under this session before signing. Neither
// the paths, view nor checkpoint number come from the browser.
export async function decideReview(
  viewer: NonNullable<Viewer>,
  org: string,
  repo: string,
  request: Request
) {
  const open = await openRepo(viewer, org, repo, 'read', 'member');
  const workspace = new URL(request.url).searchParams.get('workspace');
  if (!workspace || !WORKSPACE_ID.test(workspace)) throw notFound();
  const body = await jsonBody<Record<string, unknown>>(request);
  const { position, proposal } = body;
  if (
    typeof position !== 'number' ||
    !Number.isSafeInteger(position) ||
    position < 1 ||
    typeof proposal !== 'string' ||
    !/^[a-f0-9]{32}$/.test(proposal)
  )
    throw new HubError(400, 'malformed', 'Invalid proposal.');
  const decision = decisionOf(body);
  const tenant = tenantOf(hubEnv(), open.orgId);
  const [item] = workspaceValue(
    await tenant.workspaceQueue(
      await signWorkspaceRead(open),
      workspace,
      position - 1,
      1
    )
  ).queue;
  if (item === undefined) throw notFound();
  if (
    item.proposal.id !== proposal ||
    (decision.action !== 'withdraw' &&
      (!('policyVersion' in item.state) ||
        item.state.policyVersion !== decision.policyVersion))
  )
    throw new HubError(
      409,
      'stale_result',
      'Proposal or policy changed. Refresh and review again.'
    );
  const target = {
    workspace,
    checkpoint: item.checkpoint.seq,
    view: item.proposal.view,
    base: item.proposal.base.head,
  };
  const signed = await authorizeWeb(viewer, org, {
    scope: decision.action === 'approve' ? 'review' : 'veto',
    repo,
    paths: item.paths,
    digest: await requestDigest(
      'POST',
      request.url,
      encodeRecord({ target, proposal, decision })
    ),
  });
  const result = await tenant.decide(
    signed,
    target,
    decision,
    (await orgLimits(open.orgId)).storage
  );
  if (!result.ok) {
    switch (result.code) {
      case 'attempt_reused':
      case 'stale_base':
      case 'stale_result':
        throw new HubError(
          409,
          result.code,
          'Review changed. Refresh and try again.'
        );
      case 'storage_full':
      case 'storage_limit':
      case 'usage_sizing':
        throw new HubError(
          statusFor(result.code),
          result.code,
          'Storage unavailable for this decision.'
        );
    }
  }
  return workspaceValue(result);
}
