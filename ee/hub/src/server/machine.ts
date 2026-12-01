import type {
  Action,
  Grant,
  IssueRequest,
  Proof,
  Scope,
} from '@thaddeus.run/authority';
import type { HeadRecord } from '@thaddeus.run/log';
import { decodeRecord, encodeRecord } from '@thaddeus.run/store';
import { and, eq, isNotNull, isNull, or } from 'drizzle-orm';

import { type Outcome, type Signed, tenantOf } from '../trusted/client';
import { db, hubEnv } from './context';
import { linkedKeys, members, repositories } from './db/schema';
import { errorResponse, HubError, logUnexpected } from './errors';
import { findOrg, refreshCredentials, syncPolicy } from './orgs';
import {
  boundedBody,
  PREPARE_DOMAIN,
  requestDigest,
  SIGNATURE_HEADER,
  signedHeaders,
  verifyBodySignature,
} from './signed-request';

// The routes a linked machine calls with its own key: getting a credential,
// and every step of moving a repository in. No cookie and no Origin rule
// apply here; every request is signed.

const ALL_SCOPES: Scope[] = ['edit', 'execute', 'integrate', 'read', 'review'];
// A repository name inside an organization.
const REPO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
// One file of a migration, as sealed content, is at most this large.
export const PUT_LIMIT = 16 * 1024 * 1024;
// Evidence and the other step bodies.
const BODY_LIMIT = 64 * 1024 * 1024;
// How far a prepare request's clock may be from ours.
const PREPARE_SKEW_MS = 5 * 60 * 1000;

const STEPS: Record<string, Scope> = {
  begin: 'edit',
  missing: 'edit',
  put: 'edit',
  verify: 'read',
  cutover: 'integrate',
  rollback: 'integrate',
  status: 'read',
};

// How a refusal from the tenant answers a machine.
function statusFor(code: string): number {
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

function answer<T>(outcome: Outcome<T>, status = 200): Response {
  if (!outcome.ok) {
    return errorResponse(
      new HubError(statusFor(outcome.code), outcome.code, outcome.message)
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
function decodeBody<T>(bytes: Uint8Array): Partial<T> {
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

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

// The tenant ID of the organization with this handle. A name that is not an
// organization is refused before anything reaches a tenant object, so a
// request cannot make Cloudflare create one.
async function requireOrg(handle: string): Promise<string> {
  const found = await findOrg(handle);
  if (found === null) throw new HubError(404, 'not_found', 'not found');
  return found.id;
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

/** POST /api/trusted/:org/issue: a credential for a signed issue request. */
export async function issueForMachine(
  handle: string,
  request: Request
): Promise<Response> {
  const orgId = await requireOrg(handle);
  const body = decodeBody<{ request: IssueRequest; proof: Proof }>(
    await boundedBody(request, 1024 * 1024)
  );
  if (!isObject(body.request) || !isObject(body.proof)) {
    throw new HubError(400, 'malformed', 'the body needs request and proof');
  }
  const outcome = await tenantOf(hubEnv(), orgId).issue(
    body.request,
    body.proof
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
      : outcome
  );
}

/** POST /api/trusted/:org/:repo/migrate/:step. */
export async function migrateStep(
  handle: string,
  repo: string,
  step: string,
  request: Request
): Promise<Response> {
  const orgId = await requireOrg(handle);
  if (!REPO.test(repo)) throw new HubError(404, 'not_found', 'not found');
  if (step === 'prepare') return prepare(handle, orgId, repo, request);
  const scope = STEPS[step];
  if (scope === undefined) throw new HubError(404, 'not_found', 'not found');
  const body = await boundedBody(
    request,
    step === 'put' ? PUT_LIMIT : BODY_LIMIT
  );
  const url = new URL(request.url);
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
  const signed: Signed = { token, action, proof };
  const tenant = tenantOf(hubEnv(), orgId);
  switch (step) {
    case 'begin':
      // As a stream: the evidence covers every file of every version, and
      // for a large repository it is over the 32 MiB Workers RPC allows for
      // a value passed whole.
      return answer(
        await tenant.migrateBegin(signed, new Blob([body]).stream())
      );
    case 'missing':
      return answer(await tenant.migrateMissing(signed));
    case 'put':
      return answer(
        await tenant.migratePut(signed, {
          path: url.searchParams.get('path') ?? '',
          contentId: url.searchParams.get('content') ?? '',
          bytes: body,
        })
      );
    case 'verify':
      return answer(await tenant.migrateVerify(signed));
    case 'cutover': {
      const { latest } = decodeBody<{ latest: HeadRecord[] }>(body);
      if (!Array.isArray(latest)) {
        throw new HubError(400, 'malformed', 'the body needs latest');
      }
      const outcome = await tenant.migrateCutover(signed, latest);
      if (outcome.ok) {
        await db()
          .update(repositories)
          .set({ cutoverAt: new Date(), withdrawnAt: null })
          .where(
            and(eq(repositories.orgId, orgId), eq(repositories.name, repo))
          );
      }
      return answer(outcome);
    }
    case 'rollback': {
      const outcome = await tenant.migrateRollback(signed);
      const isRepo = and(
        eq(repositories.orgId, orgId),
        eq(repositories.name, repo)
      );
      if (outcome.ok && outcome.value === null) {
        // A reservation that no migration used: it goes, and any source may
        // take the name again.
        await db()
          .delete(repositories)
          .where(and(isRepo, isNull(repositories.cutoverAt)));
      } else if (outcome.ok) {
        await db()
          .update(repositories)
          .set({ withdrawnAt: new Date() })
          .where(isRepo);
      }
      return answer(outcome);
    }
    default:
      return answer(await tenant.migrateStatus(signed));
  }
}

interface PrepareBody {
  readonly did: string;
  readonly org: string;
  readonly repo: string;
  readonly source: { readonly server: string; readonly repo: string };
  readonly at: number;
}

/**
 * The step before a migration's first credential. The machine's key must be
 * linked to an admin of the organization. For that admin the repository gets
 * all five scopes over every path, so the credential the machine asks for
 * next fits the tenant policy, and the repository is recorded with its
 * source. Answers with the service DID the consent must name. The body names
 * the organization by `handle`; `orgId` is its tenant ID.
 */
async function prepare(
  handle: string,
  orgId: string,
  repo: string,
  request: Request
): Promise<Response> {
  const bytes = await boundedBody(request, 64 * 1024);
  let body: PrepareBody;
  try {
    body = JSON.parse(new TextDecoder().decode(bytes)) as PrepareBody;
  } catch {
    throw new HubError(400, 'malformed', 'the body must be JSON');
  }
  if (
    !isObject(body) ||
    body.org !== handle ||
    body.repo !== repo ||
    typeof body.did !== 'string' ||
    typeof body.source?.server !== 'string' ||
    typeof body.source.repo !== 'string'
  ) {
    throw new HubError(
      400,
      'malformed',
      'the body must name this organization and repository'
    );
  }
  if (
    typeof body.at !== 'number' ||
    Math.abs(Date.now() - body.at) > PREPARE_SKEW_MS
  ) {
    throw new HubError(
      403,
      'stale_proof',
      'the request is too old or from the future'
    );
  }
  if (
    !(await verifyBodySignature(
      PREPARE_DOMAIN,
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
  const [member] = await db()
    .select()
    .from(members)
    .where(and(eq(members.orgId, orgId), eq(members.userId, linked.userId)));
  if (member === undefined) throw new HubError(404, 'not_found', 'not found');
  if (!member.admin) {
    throw new HubError(
      403,
      'not_an_admin',
      'only an admin of the organization moves a repository in'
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
      createdBy: linked.userId,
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
  const isMember = and(
    eq(members.orgId, orgId),
    eq(members.userId, linked.userId)
  );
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
  await syncPolicy(orgId, linked.userId);
  // The admin's browsers hold credentials without the new repository.
  await refreshCredentials(orgId, linked.userId);
  return record({ service: await tenantOf(hubEnv(), orgId).did() });
}
