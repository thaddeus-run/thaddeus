import {
  type Action,
  decodeCredential,
  type IssueRequest,
  type Proof,
  proveIssue,
} from '@thaddeus.run/authority';
import { ready } from '@thaddeus.run/identity';
import { refusalOf, statusOf } from '@thaddeus.run/workspace';
import { eq } from 'drizzle-orm';

import { type Outcome, tenantOf } from '../trusted/client';
import {
  AUTHORIZE_BODY_LIMIT,
  DELIVERY_REQUEST_LIMIT,
  DELIVERY_RESPONSE_LIMIT,
  type DeliveryAuthorization,
  parseDeliveryAuthorizeMachine,
  parseDeliveryAuthorizeWeb,
  parseDeliveryBody,
  parseDeliveryProofHeader,
  parseStrictJson,
  validateDeliveryIssueRequest,
} from '../trusted/delivery';
import { serviceSigner } from '../trusted/keys';
import { db, hubEnv } from './context';
import { organizations } from './db/schema';
import { HubError, NOT_FOUND_BODY, notFound } from './errors';
import {
  orNone,
  payerOf,
  payerOfKey,
  REPO,
  requireOrg,
  UNAUTHENTICATED,
} from './machine';
import { publicReaderDid } from './orgs';
import { openRepo } from './repo';
import type { User, WebSession } from './session';
import {
  boundedBody,
  PROOF_HEADER,
  requestDigest,
  TOKEN_HEADER,
} from './signed-request';
import { charge, unauthenticated } from './usage';
import { webKeyOf } from './web-key';

const DELIVERY_ENDPOINTS = {
  manifest: '/api/trusted/delivery/v1/manifest',
  objects: '/api/trusted/delivery/v1/objects',
} as const;

const JSON_CONTENT_TYPE = /^application\/json(?:\s*;\s*charset=utf-8)?$/i;

// Delivery responses, including refusals, must never be reused across readers.
function deliveryHeaders(
  extra: Record<string, string> = {}
): Record<string, string> {
  return {
    'content-type': 'application/json',
    'cache-control': 'private, no-store',
    'cdn-cache-control': 'no-store',
    vary: `${TOKEN_HEADER}, ${PROOF_HEADER}`,
    'x-content-type-options': 'nosniff',
    ...extra,
  };
}

function deliveryRefusal(
  error: string,
  status = statusOf(error),
  retryAfter?: number
): Response {
  const headers = deliveryHeaders(
    retryAfter === undefined ? {} : { 'retry-after': String(retryAfter) }
  );
  return new Response(
    JSON.stringify({ error, message: error.replaceAll('_', ' ') }),
    { status, headers }
  );
}

// Service DID resolved inside the Worker without touching any TenantObject,
// so forged or foreign-tenant requests can be refused before any DO lookup.
async function currentServiceDid(): Promise<string> {
  await ready();
  return (await serviceSigner(hubEnv())).did;
}

function mapDeliveryError(error: unknown): Response {
  if (error instanceof HubError) {
    if (error.status === 429) {
      return deliveryRefusal(error.code, 429, error.retryAfter);
    }
    if (error.code === 'too_large') return deliveryRefusal('too_large', 413);
    if (error.code === 'malformed') return deliveryRefusal('malformed', 400);
    if (error.code === 'unsigned') return deliveryRefusal('unsigned', 401);
    return deliveryRefusal(error.code, error.status);
  }
  const code = refusalOf(error)?.code;
  return mapDeliveryCode(code, error);
}

function mapDeliveryCode(
  code: string | undefined,
  rawError?: unknown
): Response {
  switch (code) {
    case 'not_found':
    case 'unknown_tenant':
    case 'wrong_tenant':
    case 'unknown_base':
      return deliveryRefusal('not_found', 404);
    case 'bad_proof':
    case 'replayed':
    case 'stale_proof':
      return deliveryRefusal('bad_proof', 403);
    case 'not_yet_valid':
    case 'wrong_service':
    case 'bad_credential':
      return deliveryRefusal('bad_credential', 403);
    case 'not_a_member':
      return deliveryRefusal('policy_denied', 403);
    case 'malformed':
    case 'too_large':
    case 'expired':
    case 'revoked':
    case 'scope_denied':
    case 'policy_denied':
    case 'replay_capacity':
    case 'stale_result':
    case 'wrong_state':
      return deliveryRefusal(code);
    case 'unavailable':
      return deliveryRefusal('unavailable', 503);
    case undefined:
      return rawError instanceof TypeError || rawError instanceof SyntaxError
        ? deliveryRefusal('invalid_record', 500)
        : deliveryRefusal('unavailable', 503);
    default:
      return deliveryRefusal('invalid_record', 500);
  }
}

/**
 * Serves `POST /api/trusted/delivery/:version/(manifest|objects)` at the edge.
 * Verifies request framing, credential signature and tenant/repo scope before
 * querying Postgres or calling a TenantObject, keeping storage keys inside
 * TenantObject custody and preventing shared-cache private data leakage.
 */
export async function deliveryCall(
  version: string,
  op: 'manifest' | 'objects',
  request: Request
): Promise<Response> {
  if (version !== 'v1') {
    return deliveryRefusal('unsupported_version', 426);
  }
  const token = request.headers.get(TOKEN_HEADER);
  const proofHeader = request.headers.get(PROOF_HEADER);
  if (token === null || proofHeader === null) {
    return deliveryRefusal('unsigned', 401);
  }
  let proof: Proof;
  try {
    proof = parseDeliveryProofHeader(proofHeader);
  } catch {
    return deliveryRefusal('bad_proof', 403);
  }
  const url = new URL(request.url);
  if (
    request.method !== 'POST' ||
    url.search !== '' ||
    request.headers.has('content-encoding') ||
    !JSON_CONTENT_TYPE.test(request.headers.get('content-type') ?? '')
  ) {
    return deliveryRefusal('malformed', 400);
  }

  let body: Uint8Array<ArrayBuffer>;
  try {
    body = await boundedBody(request, DELIVERY_REQUEST_LIMIT);
  } catch (error) {
    return mapDeliveryError(error);
  }

  let input: ReturnType<typeof parseDeliveryBody>;
  try {
    input = parseDeliveryBody(parseStrictJson(body), op === 'objects');
  } catch (error) {
    return mapDeliveryError(error);
  }

  let serviceDid: string;
  try {
    serviceDid = await currentServiceDid();
  } catch {
    return deliveryRefusal('unavailable', 503);
  }
  try {
    const claims = decodeCredential(token, serviceDid);
    if (
      claims.tenant !== input.tenant ||
      !claims.grants.some((g) => g.repo === input.repo)
    ) {
      return deliveryRefusal('not_found', 404);
    }
  } catch {
    return deliveryRefusal('bad_credential', 403);
  }

  // Confirm the organization exists in Postgres before addressing its Durable
  // Object, so an unknown tenant ID never creates an empty object.
  try {
    const [org] = await db()
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, input.tenant));
    if (org === undefined) {
      return deliveryRefusal('not_found', 404);
    }

    const digest = await requestDigest('POST', url.pathname, body);
    const action: Action = {
      scope: 'read',
      tenant: input.tenant,
      repo: input.repo,
      paths: input.paths,
      digest,
    };
    const signed = { token, action, proof };
    const payer = await payerOf(org.id, signed);
    await charge({
      orgId: org.id,
      ...payer,
      group: 'machine',
      limited: payer.who !== 'none',
    });

    const outcome = await tenantOf(hubEnv(), org.id).delivery({
      token,
      proof,
      digest,
      input,
    });
    if (!outcome.ok) {
      if (UNAUTHENTICATED.has(outcome.code)) unauthenticated();
      return mapDeliveryCode(outcome.code);
    }
    if (outcome.value.byteLength > DELIVERY_RESPONSE_LIMIT) {
      return deliveryRefusal('too_large', 413);
    }
    const reply = new Uint8Array(outcome.value);
    return new Response(reply, {
      status: 200,
      headers: deliveryHeaders({ 'content-length': String(reply.byteLength) }),
    });
  } catch (error) {
    if (error instanceof HubError) return mapDeliveryError(error);
    unauthenticated();
    return deliveryRefusal('unavailable', 503);
  }
}

function authorizedPayload(auth: DeliveryAuthorization) {
  return {
    ...auth,
    endpoints: DELIVERY_ENDPOINTS,
  };
}

/**
 * `POST /api/trusted/:org/:repo/delivery/authorize`: issues a short-lived,
 * read-only, repository- and path-scoped delivery credential after verifying
 * the member's signed proof, repository cutover state, policy grants and
 * optional workspace membership.
 */
export async function authorizeDeliveryForMachine(
  handle: string,
  repo: string,
  request: Request
): Promise<Response> {
  const org = await requireOrg(handle);
  if (!REPO.test(repo)) return deliveryRefusal('not_found', 404);
  const url = new URL(request.url);
  if (
    request.method !== 'POST' ||
    url.search !== '' ||
    request.headers.has('content-encoding') ||
    !JSON_CONTENT_TYPE.test(request.headers.get('content-type') ?? '')
  ) {
    return deliveryRefusal('malformed', 400);
  }
  const serviceDid = await currentServiceDid();
  let parsed: ReturnType<typeof parseDeliveryAuthorizeMachine>;
  try {
    parsed = await orNone(org.id, 'machine', async () => {
      const bytes = await boundedBody(request, AUTHORIZE_BODY_LIMIT);
      const input = parseDeliveryAuthorizeMachine(parseStrictJson(bytes));
      validateDeliveryIssueRequest(input.request, {
        service: serviceDid,
        tenant: org.id,
        repo,
      });
      return input;
    });
  } catch (error) {
    return mapDeliveryError(error);
  }

  let outcome: Outcome<DeliveryAuthorization>;
  try {
    outcome = await tenantOf(hubEnv(), org.id).authorizeDelivery(
      repo,
      parsed.request,
      parsed.proof,
      parsed.workspace
    );
  } catch {
    await charge({
      orgId: org.id,
      who: 'none',
      group: 'machine',
      limited: false,
    });
    return deliveryRefusal('unavailable', 503);
  }
  await charge(
    outcome.ok
      ? {
          orgId: org.id,
          ...(await payerOfKey(org.id, parsed.request.principal)),
          group: 'machine',
          limited: false,
        }
      : { orgId: org.id, who: 'none', group: 'machine', limited: false }
  );
  if (!outcome.ok) {
    const code =
      outcome.code === 'replayed' || outcome.code === 'stale_proof'
        ? outcome.code
        : undefined;
    if (code !== undefined) return deliveryRefusal(code, 403);
    return mapDeliveryCode(outcome.code);
  }
  const body = JSON.stringify(authorizedPayload(outcome.value));
  return new Response(body, {
    status: 200,
    headers: deliveryHeaders({
      'content-length': String(new TextEncoder().encode(body).byteLength),
    }),
  });
}

/**
 * `POST /api/delivery/:org/:repo/authorize`: issues a short-lived, read-only,
 * path-scoped delivery credential for a signed-in browser session without
 * browser key wrapping. The Worker signs the issue request with the user's
 * server-held web key after checking membership and repository state.
 */
export async function authorizeDeliveryForWeb(
  signedIn: { readonly user: User; readonly session: WebSession },
  handle: string,
  repo: string,
  request: Request
): Promise<Response> {
  const url = new URL(request.url);
  if (
    url.search !== '' ||
    request.headers.has('content-encoding') ||
    !JSON_CONTENT_TYPE.test(request.headers.get('content-type') ?? '')
  ) {
    throw new HubError(400, 'malformed', 'invalid delivery request');
  }
  const open = await openRepo(signedIn, handle, repo, 'read', 'member');
  await ready();
  let input: ReturnType<typeof parseDeliveryAuthorizeWeb>;
  try {
    const bytes = await boundedBody(request, AUTHORIZE_BODY_LIMIT);
    input = parseDeliveryAuthorizeWeb(parseStrictJson(bytes));
  } catch (error) {
    if (error instanceof HubError) throw error;
    throw new HubError(400, 'malformed', 'invalid delivery request');
  }

  const service = await currentServiceDid();
  const readerDid = await publicReaderDid(open.orgId);
  if (input.subject === service || input.subject === readerDid) {
    throw notFound();
  }
  const webKey = await webKeyOf(signedIn.user.id);
  if (input.subject === webKey.did) {
    throw new HubError(400, 'malformed', 'invalid delivery subject');
  }
  const issueRequest: IssueRequest = {
    service,
    tenant: open.orgId,
    principal: webKey.did,
    subject: input.subject,
    kind: 'agent',
    grants: [
      {
        repo,
        scopes: ['read'],
        paths: [...input.paths],
        ...(input.except.length === 0 ? {} : { except: [...input.except] }),
      },
    ],
    ttlMs: input.ttlMs,
  };
  let outcome: Outcome<DeliveryAuthorization>;
  try {
    outcome = await tenantOf(hubEnv(), open.orgId).authorizeDelivery(
      repo,
      issueRequest,
      proveIssue(webKey, issueRequest),
      input.workspace
    );
  } catch {
    return new Response(
      JSON.stringify({ error: 'unavailable', message: 'unavailable' }),
      { status: 503, headers: deliveryHeaders({ vary: 'cookie' }) }
    );
  }
  if (!outcome.ok) {
    switch (outcome.code) {
      case 'malformed':
        throw new HubError(400, 'malformed', 'invalid delivery request');
      case 'scope_denied':
      case 'policy_denied':
        return new Response(
          JSON.stringify({
            error: outcome.code,
            message: outcome.code.replaceAll('_', ' '),
          }),
          { status: 403, headers: deliveryHeaders({ vary: 'cookie' }) }
        );
      case 'replay_capacity':
        return new Response(
          JSON.stringify({
            error: 'replay_capacity',
            message: 'replay capacity',
          }),
          { status: 429, headers: deliveryHeaders({ vary: 'cookie' }) }
        );
      default:
        return new Response(NOT_FOUND_BODY, {
          status: 404,
          headers: deliveryHeaders({ vary: 'cookie' }),
        });
    }
  }
  const body = JSON.stringify(authorizedPayload(outcome.value));
  return new Response(body, {
    status: 200,
    headers: deliveryHeaders({
      vary: 'cookie',
      'content-length': String(new TextEncoder().encode(body).byteLength),
    }),
  });
}
