import {
  type Action,
  type Grant,
  type IssueRequest,
  type Proof,
  type Scope,
} from '@thaddeus.run/authority';
import { ready } from '@thaddeus.run/identity';
import type { HeadRecord } from '@thaddeus.run/log';
import { decodeRecord, encodeRecord } from '@thaddeus.run/store';
import { and, eq, isNotNull, isNull, or } from 'drizzle-orm';

import {
  type Outcome,
  type Signed,
  tenantOf,
  UPLOAD_LIMIT,
} from '../trusted/client';
import type { CheckStep, ReadProof } from '../trusted/tenant-object';
import type { RouteGroup } from '../trusted/usage-meter';
import { db, hubEnv } from './context';
import { linkedKeys, members, repositories, webKeys } from './db/schema';
import { errorResponse, HubError, logUnexpected, notFound } from './errors';
import { orgLimits } from './limits';
import {
  findOrg,
  membership,
  movedTo,
  type Org,
  refreshCredentials,
  syncPolicy,
  withHandles,
} from './orgs';
import {
  boundedBody,
  PREPARE_DOMAIN,
  provenHolder,
  requestDigest,
  RESOLVE_DOMAIN,
  SIGNATURE_HEADER,
  signedHeaders,
  USAGE_CHECK_DOMAIN,
  verifyBodySignature,
} from './signed-request';
import { charge, noteReceived, type Payer, unauthenticated } from './usage';

// The routes a linked machine calls with its own key: learning an
// organization's tenant ID, getting a credential, and every step of moving a
// repository in. No cookie and no Origin rule apply here; every request is
// signed.

const ALL_SCOPES: Scope[] = ['edit', 'execute', 'integrate', 'read', 'review'];
// A repository name inside an organization.
export const REPO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
// The body of any other step. An upload or evidence part is at most
// UPLOAD_LIMIT; the tenant object holds an evidence part of several records
// to EVIDENCE_PART_BYTES.
const BODY_LIMIT = 32 * 1024 * 1024;
// How far the clock of a resolve or prepare request may be from ours.
const SIGNED_BODY_SKEW_MS = 5 * 60 * 1000;

const STEPS: Record<string, Scope> = {
  open: 'edit',
  evidence: 'edit',
  finish: 'edit',
  missing: 'edit',
  upload: 'edit',
  patches: 'edit',
  verify: 'read',
  cutover: 'integrate',
  rollback: 'integrate',
  status: 'read',
};

// The steps of thaddeus 0.1.12-alpha and older: the whole evidence in one
// begin, and one file per put. This hub answers them with 410.
const RETIRED_STEPS = new Set(['begin', 'put']);
// The most a retired step's body is read before its answer; 0.1.12-alpha
// sent up to 64 MiB.
const RETIRED_BODY_LIMIT = 64 * 1024 * 1024;
export const CLI_TOO_OLD =
  'This hub needs a newer thaddeus to migrate: the latest nightly, or 0.1.13-alpha or newer. Update thaddeus and run the command again.';

// The steps that store a repository's data, which the storage limit and the
// fixed ceiling refuse. Every other step, rollback and status among them,
// goes ahead at any size.
const STORING_STEPS = new Set(['open', 'evidence', 'upload', 'patches']);
// Seconds a machine waits before it tries a write again while the tenant
// object sizes the rows it held before the storage count.
const SIZING_RETRY_AFTER = 5;

// Refusals from a tenant object that mean the request did not prove who sent
// it: its credential or its proof. Such a request is counted under `none`,
// with no user.
export const UNAUTHENTICATED: ReadonlySet<string> = new Set([
  'bad_credential',
  'wrong_tenant',
  'wrong_service',
  'not_yet_valid',
  'expired',
  'revoked',
  'bad_proof',
  'stale_proof',
  'replayed',
]);

// How a refusal from the tenant answers a machine.
function statusFor(code: string): number {
  if (code === 'too_large') return 413;
  if (code === 'usage_sizing') return 503;
  if (['not_in_evidence', 'unknown_tenant'].includes(code)) return 404;
  if (['wrong_state', 'conflict', 'stale_head', 'exists'].includes(code))
    return 409;
  if (
    ['malformed', 'invalid_evidence', 'incomplete', 'unsupported'].includes(
      code
    )
  )
    return 400;
  return 403;
}

// The tenant object's answer as a response to a machine. A refusal's message
// names the organization `org` by handle, never by tenant ID.
function answer<T>(outcome: Outcome<T>, org: Org, status = 200): Response {
  if (!outcome.ok) {
    if (UNAUTHENTICATED.has(outcome.code)) unauthenticated();
    return errorResponse(
      new HubError(
        statusFor(outcome.code),
        outcome.code,
        withHandles(outcome.message, [org]),
        outcome.code === 'usage_sizing' ? SIZING_RETRY_AFTER : undefined
      )
    );
  }
  return record(outcome.value, status);
}

// Bodies and answers are store records: JSON that keeps byte arrays intact.
function record(value: unknown, status = 200): Response {
  return new Response(new Uint8Array(encodeRecord(value ?? null)), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

// Decodes a body sent as a store record holding an object. Anything else is
// refused with 400 here, before it reaches a tenant object, instead of
// failing as a 500.
export function decodeBody<T>(bytes: Uint8Array): Partial<T> {
  let value: unknown;
  try {
    value = decodeRecord(bytes);
  } catch {
    throw new HubError(400, 'malformed', 'the body is not a store record');
  }
  if (!isObject(value)) {
    throw new HubError(400, 'malformed', 'the body holds no object');
  }
  return value as Partial<T>;
}

export function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

// The organization with this handle. A name that is not an organization is
// refused before anything reaches a tenant object, so a request cannot make
// Cloudflare create one.
export async function requireOrg(handle: string): Promise<Org> {
  const found = await findOrg(handle);
  if (found === null) throw new HubError(404, 'not_found', 'not found');
  return found;
}

// The service DID that signs every tenant's credentials. It is the same for
// every tenant of a deployment, so an isolate asks a tenant object once.
let serviceDid: string | undefined;

/**
 * Who a signed migration step is charged to: the user behind the key its
 * credential names, once the caller has shown it holds the credential's
 * key (provenHolder): a live token of this service for this organization,
 * and a proof its subject signed over exactly this request. A token is not
 * a secret, so anything less gives `none`, and the request is charged to
 * nobody and refused by no limit. Whether the credential is still good is
 * the tenant object's to decide, and a request it refuses for its
 * credential or proof moves to `none` too (see `answer`).
 */
export async function payerOf(
  orgId: string,
  signed: Signed
): Promise<Pick<Payer, 'who' | 'userId' | 'key'>> {
  serviceDid ??= await tenantOf(hubEnv(), orgId).did();
  await ready();
  const claims = provenHolder(signed, serviceDid, orgId);
  if (claims === null) return { who: 'none' };
  return payerOfKey(orgId, claims.principal);
}

// The payer behind a key in one organization: the member it is linked to, or
// whose web key it is, and otherwise `other`, as for a worker's key, which
// belongs to no user. A key whose user is no longer a member gives `none`:
// the Worker cannot see that the tenant object revoked their credential, and
// a limit check would tell someone who has left what the organization's
// limit is and when it eases.
export async function payerOfKey(
  orgId: string,
  did: string
): Promise<Pick<Payer, 'who' | 'userId' | 'key'>> {
  const [linked] = await db()
    .select({ userId: linkedKeys.userId, member: members.userId })
    .from(linkedKeys)
    .leftJoin(
      members,
      and(eq(members.userId, linkedKeys.userId), eq(members.orgId, orgId))
    )
    .where(eq(linkedKeys.did, did));
  if (linked !== undefined) {
    return linked.member === null
      ? { who: 'none' }
      : { who: 'member', userId: linked.userId, key: did };
  }
  const [web] = await db()
    .select({ userId: webKeys.userId, member: members.userId })
    .from(webKeys)
    .leftJoin(
      members,
      and(eq(members.userId, webKeys.userId), eq(members.orgId, orgId))
    )
    .where(eq(webKeys.did, did));
  if (web !== undefined) {
    return web.member === null
      ? { who: 'none' }
      : { who: 'member', userId: web.userId, key: 'web' };
  }
  return { who: 'other', key: did };
}

/**
 * Runs one check of a machine request whose payer is not known yet, such as
 * reading its body or its signature. A request it refuses is counted under
 * `none`, so its bytes count against no limit.
 */
export async function orNone<T>(
  orgId: string,
  group: RouteGroup,
  run: () => T | Promise<T>
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    await charge({ orgId, who: 'none', group, limited: false });
    throw error;
  }
}

// The refusal for a CLI from before tenant IDs, which signs an
// organization's handle as its tenant. That works only where the two are
// the same; elsewhere the tenant object would answer wrong_tenant, which
// tells the user nothing.
function updateCli(): HubError {
  return new HubError(
    426,
    'update_cli',
    'this organization needs a newer thaddeus CLI; update the CLI and run the command again'
  );
}

// What a machine signs over a request body before it holds a credential: its
// key, the organization's handle as in the path, and when it made the
// request.
interface SignedBody {
  readonly did: string;
  readonly org: string;
  readonly at: number;
}

/**
 * The checks resolve and prepare share, in this order: the body is JSON
 * that `fits` and names `handle`, it was made within five minutes of our
 * clock, it is signed under `domain` by the key it names, and that key is
 * linked to a ThadHub user. Answers the body and that user's id. Whether the
 * user belongs to the organization is the caller's to check.
 */
async function fromLinkedKey<T extends SignedBody>(
  handle: string,
  request: Request,
  domain: string,
  fits: (body: T) => boolean,
  malformed: string
): Promise<{ body: T; userId: string }> {
  const bytes = await boundedBody(request, 64 * 1024);
  let body: T;
  try {
    body = JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    throw new HubError(400, 'malformed', 'the body must be JSON');
  }
  if (
    !isObject(body) ||
    body.org !== handle ||
    typeof body.did !== 'string' ||
    !fits(body)
  ) {
    throw new HubError(400, 'malformed', malformed);
  }
  if (
    typeof body.at !== 'number' ||
    Math.abs(Date.now() - body.at) > SIGNED_BODY_SKEW_MS
  ) {
    throw new HubError(
      403,
      'stale_proof',
      'the request is too old or from the future'
    );
  }
  if (
    !(await verifyBodySignature(
      domain,
      body.did,
      bytes,
      request.headers.get(SIGNATURE_HEADER)
    ))
  ) {
    throw new HubError(
      403,
      'bad_proof',
      'the signature does not match the key'
    );
  }
  const [linked] = await db()
    .select()
    .from(linkedKeys)
    .where(eq(linkedKeys.did, body.did));
  if (linked === undefined) {
    throw new HubError(
      403,
      'not_linked',
      'this key is not linked to a ThadHub user'
    );
  }
  return { body, userId: linked.userId };
}

/**
 * POST /api/trusted/:org/resolve: the tenant ID and current handle of the
 * organization with this handle, for a linked key whose user belongs to it.
 * The CLI signs the ID everywhere it names a tenant and puts the handle in
 * its URLs. A handle the organization has left still finds it, so a member
 * who typed the old one learns the new one; this is the only machine route
 * that follows an old handle. A linked key whose user is not a member gets
 * the 404 a handle that never existed gets.
 */
export async function resolveForMachine(
  handle: string,
  request: Request
): Promise<Response> {
  const { body, userId } = await fromLinkedKey<SignedBody>(
    handle,
    request,
    RESOLVE_DOMAIN,
    () => true,
    'the body must name this organization'
  );
  // Counted once the organization is found, never refused by a limit.
  const resolved = (orgId: string) =>
    charge({
      orgId,
      who: 'member',
      userId,
      key: body.did,
      group: 'machine',
      limited: false,
    });
  const mine = await membership(handle, userId);
  if (mine !== null) {
    await resolved(mine.id);
    return record({ tenant: mine.id, handle: mine.org });
  }
  const moved = await movedTo(handle, userId);
  if (moved === null) throw new HubError(404, 'not_found', 'not found');
  await resolved(moved.id);
  return record({ tenant: moved.id, handle: moved.handle });
}

// What `moonx hub:usage-check` signs: one slice of the storage check, by
// its phase and the cursor to go on from, or `recount: true` and neither.
interface UsageCheckBody extends SignedBody {
  readonly phase?: unknown;
  readonly cursor?: unknown;
  readonly recount?: unknown;
}

/**
 * POST /api/trusted/:org/usage-check: one slice of the organization's
 * storage check (TenantObject.storageCheck), or the start of a recount of
 * its storage (TenantObject.storageRecount), for a linked key whose user is
 * an admin of it. Signed as resolve is. Anyone else, a member who is not an
 * admin too, gets the 404 a handle that never existed gets. Counted in
 * group `machine` and never refused by a limit.
 */
export async function usageCheckForMachine(
  handle: string,
  request: Request
): Promise<Response> {
  const { body, userId } = await fromLinkedKey<UsageCheckBody>(
    handle,
    request,
    USAGE_CHECK_DOMAIN,
    (b) =>
      b.recount === true
        ? b.phase === undefined && b.cursor === undefined
        : b.recount === undefined &&
          (b.phase === 'rows' || b.phase === 'bucket') &&
          (b.cursor === null || typeof b.cursor === 'string'),
    'the body must name this organization and a phase with its cursor, or a recount'
  );
  const mine = await membership(handle, userId);
  if (mine === null) throw notFound();
  await charge({
    orgId: mine.id,
    who: 'member',
    userId,
    key: body.did,
    group: 'machine',
    limited: false,
  });
  if (!mine.admin) throw notFound();
  const tenant = tenantOf(hubEnv(), mine.id);
  if (body.recount === true) {
    await tenant.storageRecount();
    return record({ recount: 'started' });
  }
  const step: CheckStep = {
    phase: body.phase as CheckStep['phase'],
    cursor: body.cursor as string | null,
  };
  return record(await tenant.storageCheck(step));
}

/** Runs one machine route and turns a HubError into its response. */
export async function machineRoute(
  run: () => Promise<Response>
): Promise<Response> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof HubError) return errorResponse(error);
    logUnexpected('a machine route', error);
    throw error;
  }
}

/**
 * POST /api/trusted/:org/issue: a credential for a signed issue request.
 * Counted for the user behind the key the credential is issued to once the
 * tenant issues it, and under `none` otherwise. No limit refuses it.
 */
export async function issueForMachine(
  handle: string,
  request: Request
): Promise<Response> {
  const org = await requireOrg(handle);
  const orgId = org.id;
  const body = await orNone(orgId, 'machine', async () => {
    const decoded = decodeBody<{ request: IssueRequest; proof: Proof }>(
      await boundedBody(request, 1024 * 1024)
    );
    if (!isObject(decoded.request) || !isObject(decoded.proof)) {
      throw new HubError(400, 'malformed', 'the body needs request and proof');
    }
    if (decoded.request.tenant === handle && orgId !== handle) {
      throw updateCli();
    }
    return decoded as { request: IssueRequest; proof: Proof };
  });
  const outcome = await tenantOf(hubEnv(), orgId).issue(
    body.request,
    body.proof
  );
  await charge(
    outcome.ok
      ? {
          orgId,
          ...(await payerOfKey(orgId, body.request.principal)),
          group: 'machine',
          limited: false,
        }
      : { orgId, who: 'none', group: 'machine', limited: false }
  );
  return answer(
    outcome.ok
      ? {
          ok: true,
          value: {
            token: outcome.value.token,
            expiresAt: outcome.value.claims.expiresAt,
          },
        }
      : outcome,
    org
  );
}

// Answers a step from thaddeus 0.1.12-alpha or older with 410 and the
// version it needs. The body is read and dropped first, so a CLI still
// sending a large begin gets this answer, not a closed connection. The
// answer carries the code as `code` and, for HubRefusal in those CLIs,
// as `error`.
async function cliTooOld(request: Request): Promise<Response> {
  const reader = request.body?.getReader();
  if (reader !== undefined) {
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      noteReceived(value.byteLength);
      if (size > RETIRED_BODY_LIMIT) {
        await reader.cancel();
        break;
      }
    }
  }
  return new Response(
    JSON.stringify({
      error: 'cli_too_old',
      code: 'cli_too_old',
      message: CLI_TOO_OLD,
    }),
    { status: 410, headers: { 'content-type': 'application/json' } }
  );
}

// The most bytes a step's body may hold before it is refused with 413.
function bodyLimit(step: string): number {
  if (step === 'evidence' || step === 'upload') return UPLOAD_LIMIT;
  return BODY_LIMIT;
}

// The `limit` query a sliced step takes: a positive whole number. Undefined
// when it is absent and the step does not need one.
function limitOf(url: URL, required: boolean): number | undefined {
  const text = url.searchParams.get('limit');
  if (text === null) {
    if (!required) return undefined;
    throw new HubError(400, 'malformed', 'this step needs a limit');
  }
  if (!/^[1-9][0-9]{0,8}$/.test(text)) {
    throw new HubError(400, 'malformed', 'a limit is a positive whole number');
  }
  return Number(text);
}

/**
 * The read proof a patches request carries in its body as `{ read: {
 * action, proof } }`. Its action must be read over the whole repository of
 * the organization with tenant ID `orgId`, with the digest of this
 * request's method, path and query over an empty body, since the body holds
 * the proof. The tenant object checks it against the request's own
 * credential and spends its nonce.
 */
async function readProofOf(
  orgId: string,
  repo: string,
  request: Request,
  url: URL,
  body: Uint8Array
): Promise<ReadProof> {
  const { read } = decodeBody<{
    read: { action?: Partial<Action>; proof?: Proof };
  }>(body);
  if (!isObject(read) || !isObject(read.action) || !isObject(read.proof)) {
    throw new HubError(
      400,
      'malformed',
      'patches needs { read: { action, proof } } in its body'
    );
  }
  const action: Action = {
    scope: 'read',
    tenant: orgId,
    repo,
    paths: ['**'],
    digest: await requestDigest(
      request.method,
      url.pathname + url.search,
      new Uint8Array()
    ),
  };
  const sent = read.action;
  if (
    sent.scope !== action.scope ||
    sent.tenant !== action.tenant ||
    sent.repo !== action.repo ||
    !Array.isArray(sent.paths) ||
    sent.paths.length !== 1 ||
    sent.paths[0] !== '**' ||
    sent.digest !== action.digest
  ) {
    throw new HubError(
      403,
      'scope_denied',
      'the read proof must be for read over the whole repository, on this request'
    );
  }
  return { action, proof: read.proof };
}

// What a step takes from its body and query beside the signed request.
interface StepInput {
  readonly body: Uint8Array<ArrayBuffer>;
  readonly consent?: string;
  readonly latest?: HeadRecord[];
  readonly limit?: number | undefined;
  readonly read?: ReadProof;
}

/**
 * Reads what `step` takes from its body and query, refusing a malformed
 * one with 400 (or a read proof for another request with 403) here in the
 * Worker, so the tenant object never sees it.
 */
async function stepInput(
  step: string,
  orgId: string,
  repo: string,
  request: Request,
  url: URL,
  body: Uint8Array<ArrayBuffer>
): Promise<StepInput> {
  switch (step) {
    case 'open': {
      const { consent } = decodeBody<{ consent: unknown }>(body);
      if (typeof consent !== 'string') {
        throw new HubError(400, 'malformed', 'open needs { consent }');
      }
      return { body, consent };
    }
    case 'cutover': {
      const { latest } = decodeBody<{ latest: HeadRecord[] }>(body);
      if (!Array.isArray(latest)) {
        throw new HubError(400, 'malformed', 'the body needs latest');
      }
      return { body, latest };
    }
    case 'missing':
      return { body, limit: limitOf(url, false) };
    case 'verify':
      return { body, limit: limitOf(url, true) };
    case 'patches':
      return {
        body,
        limit: limitOf(url, true),
        read: await readProofOf(orgId, repo, request, url, body),
      };
    default:
      return { body };
  }
}

/** POST /api/trusted/:org/:repo/migrate/:step. */
export async function migrateStep(
  handle: string,
  repo: string,
  step: string,
  request: Request
): Promise<Response> {
  const org = await requireOrg(handle);
  const orgId = org.id;
  if (!REPO.test(repo)) throw new HubError(404, 'not_found', 'not found');
  if (step === 'prepare') return prepare(handle, org, repo, request);
  if (RETIRED_STEPS.has(step)) {
    await charge({ orgId, who: 'none', group: 'migrate', limited: false });
    return cliTooOld(request);
  }
  const scope = STEPS[step];
  if (scope === undefined) throw new HubError(404, 'not_found', 'not found');
  const url = new URL(request.url);
  // Everything the Worker checks itself comes first: the body's size, the
  // signed headers, and the step's body and query. Nothing has shown who
  // sent the request yet, so one refused here is counted under `none`.
  const { signed, input } = await orNone(orgId, 'migrate', async () => {
    const body = await boundedBody(request, bodyLimit(step));
    const { token, proof } = signedHeaders(request);
    const action: Action = {
      scope,
      tenant: orgId,
      repo,
      paths: ['**'],
      digest: await requestDigest(
        request.method,
        url.pathname + url.search,
        body
      ),
    };
    return {
      signed: { token, action, proof },
      input: await stepInput(step, orgId, repo, request, url, body),
    };
  });
  // Charged to the user behind the credential's key once the caller has
  // shown it holds that key, and under `none` otherwise, which no limit
  // refuses: a token alone spends nobody's transfer and learns nothing of
  // their limits. The transfer limits refuse every step but rollback and
  // status, which always go ahead.
  const payer = await payerOf(orgId, signed);
  const limits = await charge({
    orgId,
    ...payer,
    group: 'migrate',
    limited: payer.who !== 'none' && step !== 'rollback' && step !== 'status',
  });
  // Read from Postgres for this request, so a changed limit applies at once:
  // by charge along with the transfer limits, or here for a request charged
  // to nobody.
  const storage = STORING_STEPS.has(step)
    ? (limits ?? (await orgLimits(orgId))).storage
    : 0;
  let outcome: Outcome<unknown>;
  try {
    outcome = await runStep(step, orgId, signed, input, storage);
  } catch (error) {
    // The tenant object gave no answer. Whatever it did, the caller got no
    // result from the request, so its bytes are charged to nobody.
    unauthenticated();
    throw error;
  }
  if (outcome.ok && step === 'cutover') {
    await db()
      .update(repositories)
      .set({ cutoverAt: new Date(), withdrawnAt: null })
      .where(and(eq(repositories.orgId, orgId), eq(repositories.name, repo)));
  }
  if (outcome.ok && step === 'rollback') {
    const isRepo = and(
      eq(repositories.orgId, orgId),
      eq(repositories.name, repo)
    );
    if (outcome.value === null) {
      // A reservation that no migration used: it goes, and any source may
      // take the name again.
      await db()
        .delete(repositories)
        .where(and(isRepo, isNull(repositories.cutoverAt)));
    } else {
      // A withdrawn repository is public to nobody, and stays private if
      // its source moves it in again. The policy drops the public reader's
      // grant the next time it is derived; until then the grant opens
      // nothing, since the tenant serves no withdrawn repository.
      await db()
        .update(repositories)
        .set({ withdrawnAt: new Date(), publicAt: null })
        .where(isRepo);
    }
  }
  return answer(outcome, org);
}

// Asks the organization's tenant object to run one step. The evidence and
// upload bodies go as streams, which the tenant object reads itself, never
// as one RPC value.
async function runStep(
  step: string,
  orgId: string,
  signed: Signed,
  input: StepInput,
  storage: number
): Promise<Outcome<unknown>> {
  const tenant = tenantOf(hubEnv(), orgId);
  const { body } = input;
  switch (step) {
    case 'open':
      return tenant.migrateOpen(signed, input.consent ?? '', storage);
    case 'evidence':
      return tenant.migrateEvidence(signed, new Blob([body]).stream(), storage);
    case 'upload':
      return tenant.migrateUpload(signed, new Blob([body]).stream(), storage);
    case 'finish':
      return tenant.migrateFinish(signed);
    case 'missing':
      return tenant.migrateMissing(signed, input.limit);
    case 'patches':
      return tenant.migratePatches(
        signed,
        input.read as ReadProof,
        input.limit as number,
        storage
      );
    case 'verify':
      return tenant.migrateVerify(signed, input.limit as number);
    case 'cutover':
      return tenant.migrateCutover(signed, input.latest ?? []);
    case 'rollback':
      return tenant.migrateRollback(signed);
    default:
      return tenant.migrateStatus(signed);
  }
}

interface PrepareBody extends SignedBody {
  // The tenant ID. A CLI from before tenant IDs sends none.
  readonly tenant?: unknown;
  readonly repo: string;
  readonly source: { readonly server: string; readonly repo: string };
}

/**
 * The step before a migration's first credential. The machine's key must be
 * linked to an admin of the organization. For that admin the repository gets
 * all five scopes over every path, so the credential the machine asks for
 * next fits the tenant policy, and the repository is recorded with its
 * source. Answers with the service DID the consent must name. The body names
 * the organization by `handle`, and by `org.id`, its tenant ID, in `tenant`.
 */
async function prepare(
  handle: string,
  org: Org,
  repo: string,
  request: Request
): Promise<Response> {
  const orgId = org.id;
  const { body, userId } = await orNone(orgId, 'migrate', () =>
    fromLinkedKey<PrepareBody>(
      handle,
      request,
      PREPARE_DOMAIN,
      (b) =>
        b.repo === repo &&
        typeof b.source?.server === 'string' &&
        typeof b.source.repo === 'string',
      'the body must name this organization and repository'
    )
  );
  const [member] = await db()
    .select()
    .from(members)
    .where(and(eq(members.orgId, orgId), eq(members.userId, userId)));
  if (member === undefined) {
    // A key whose user is not a member is charged to nobody here.
    await charge({ orgId, who: 'none', group: 'migrate', limited: false });
    throw new HubError(404, 'not_found', 'not found');
  }
  // A member's key from here on, checked against both transfer limits.
  const limits = await charge({
    orgId,
    who: 'member',
    userId,
    key: body.did,
    group: 'migrate',
    limited: true,
  });
  if (!member.admin) {
    throw new HubError(
      403,
      'not_an_admin',
      'only an admin of the organization moves a repository in'
    );
  }
  // Before anything is written: a CLI that sends no tenant signs the handle
  // as the tenant, which works only where the ID is the handle.
  if (body.tenant === undefined) {
    if (orgId !== handle) throw updateCli();
  } else if (body.tenant !== orgId) {
    throw new HubError(
      400,
      'malformed',
      "the body must name this organization's tenant ID"
    );
  }
  // A cutover whose own Postgres write failed leaves the row pending while
  // the tenant already serves the repository. Record it now, and answer as
  // for any repository already moved in.
  const migration = await tenantOf(hubEnv(), orgId).migrationState(repo);
  if (migration.ok && migration.value?.state === 'cutover') {
    await db()
      .update(repositories)
      .set({ cutoverAt: new Date(migration.value.at), withdrawnAt: null })
      .where(
        and(
          eq(repositories.orgId, orgId),
          eq(repositories.name, repo),
          isNull(repositories.cutoverAt)
        )
      );
    throw new HubError(
      409,
      'exists',
      `${handle}/${repo} is already in ThadHub`
    );
  }
  // Nothing is reserved for an organization at its storage limit, at the
  // fixed ceiling, or whose stored rows are still being sized.
  const gate = await tenantOf(hubEnv(), orgId).storageGate(
    (limits ?? (await orgLimits(orgId))).storage
  );
  if (!gate.ok) return answer(gate, org);
  // Records the repository and its source in one statement. An existing row
  // is taken over only by its own source, when it was withdrawn or is an
  // import still in progress: the tenant keeps a withdrawn repository's
  // signed history, which another source's history would not extend.
  // Postgres runs two of these for one repository one after the other, so
  // of two machines naming different sources at once, one gets the
  // repository and the other is refused.
  const reserved = await db()
    .insert(repositories)
    .values({
      orgId,
      name: repo,
      sourceServer: body.source.server,
      sourceRepo: body.source.repo,
      createdBy: userId,
    })
    .onConflictDoUpdate({
      target: [repositories.orgId, repositories.name],
      set: {
        sourceServer: body.source.server,
        sourceRepo: body.source.repo,
        cutoverAt: null,
        withdrawnAt: null,
      },
      setWhere: and(
        eq(repositories.sourceServer, body.source.server),
        eq(repositories.sourceRepo, body.source.repo),
        or(isNotNull(repositories.withdrawnAt), isNull(repositories.cutoverAt))
      ),
    })
    .returning({ name: repositories.name });
  if (reserved.length === 0) {
    const [existing] = await db()
      .select()
      .from(repositories)
      .where(and(eq(repositories.orgId, orgId), eq(repositories.name, repo)));
    if (existing?.withdrawnAt != null) {
      throw new HubError(
        409,
        'withdrawn',
        `${handle}/${repo} was moved in from ${existing.sourceServer} ${existing.sourceRepo} and withdrawn; only that source can use the name again`
      );
    }
    if (existing?.cutoverAt != null) {
      throw new HubError(
        409,
        'exists',
        `${handle}/${repo} is already in ThadHub`
      );
    }
    // An import still in progress keeps the source it started from; another
    // source has to wait until it is rolled back.
    const from =
      existing === undefined
        ? ''
        : ` from ${existing.sourceServer} ${existing.sourceRepo}`;
    throw new HubError(
      409,
      'pending',
      `${handle}/${repo} is being moved in${from}`
    );
  }
  // The grants are read again under a row lock, so two prepares by one
  // admin at once each add their repository to what the other wrote.
  const full: Grant = { repo, scopes: ALL_SCOPES, paths: ['**'] };
  const isMember = and(eq(members.orgId, orgId), eq(members.userId, userId));
  await db().transaction(async (tx) => {
    const [current] = await tx
      .select({ grants: members.grants, admin: members.admin })
      .from(members)
      .where(isMember)
      .for('update');
    // An admin demoted since the check above gets no new grants.
    if (current?.admin !== true) {
      throw new HubError(
        403,
        'not_an_admin',
        'only an admin of the organization moves a repository in'
      );
    }
    const grants = [
      ...(current?.grants ?? []).filter((g) => g.repo !== repo),
      full,
    ];
    await tx.update(members).set({ grants }).where(isMember);
  });
  await syncPolicy(orgId, userId);
  // The admin's browsers hold credentials without the new repository.
  await refreshCredentials(orgId, userId);
  return record({ service: await tenantOf(hubEnv(), orgId).did() });
}
