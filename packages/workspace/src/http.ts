import { decodeRecord, encodeRecord } from '@thaddeus.run/store';

import {
  callWorkspace,
  closeSession,
  openSession,
  type WorkspaceService,
} from './dispatch';
import {
  isFault,
  statusOf,
  WorkspaceError,
  type WorkspaceErrorDetails,
} from './errors';
import { CALL_BYTES } from './limits';
import {
  actionFor,
  CORE_OPS,
  decodeProof,
  parseRepositoryQuery,
  PROOF_HEADER,
  requestDigest,
  TOKEN_HEADER,
  type WorkspaceOp,
} from './protocol';
import { WORKSPACE_ID } from './records';

// The workspace API over HTTP. Every route is a POST whose body and answer
// are store records: JSON that keeps byte arrays intact. Under a prefix a
// host chooses:
//
//   /<tenant>/issue                          open a session
//   /<tenant>/revoke                         end one
//   /<tenant>/<repo>/workspaces/<call>       session, create, list
//   /<tenant>/<repo>/workspaces/<id>/<call>  get, files, changes, read,
//                                            write, patch, query, members,
//                                            share
//   /<tenant>/<repo>/workspaces/<id>/queries/<kind>  repository query page
//   /<tenant>/<repo>/workspaces/<id>/guarded/<call>  requires journal position support
//
// A workspace call carries the credential token and a proof in two headers.
// The proof signs the action `actionFor` works out from the call and its
// body, with a digest of this exact request, so it cannot be used for
// another. A refusal answers `{ error, message, details? }` with the status
// `statusOf` gives its code; `error` is the stable code to branch on.

/**
 * The most bytes of a request body: the CALL_BYTES a write carries, as
 * base64 in JSON, with room for the rest of the request.
 */
export const BODY_LIMIT: number = Math.ceil((CALL_BYTES * 4) / 3) + 1024 * 1024;

export interface WorkspaceHandlerOptions extends WorkspaceService {
  // The path before `/<tenant>/…`, such as `/api/trusted`. Empty by default.
  readonly prefix?: string;
  // Called with anything that is not a refusal, and with a fault in the
  // store (`invalid_record`), before it answers 500.
  readonly onError?: (error: unknown) => void;
}

/** A refusal as a response: its code, its message and what it carries. */
export function refusalResponse(
  code: string,
  message: string,
  details?: WorkspaceErrorDetails
): Response {
  return new Response(
    JSON.stringify({
      error: code,
      message,
      ...(details === undefined ? {} : { details }),
    }),
    {
      status: statusOf(code),
      headers: { 'content-type': 'application/json' },
    }
  );
}

/** A call's answer as a response: a store record. */
export function recordResponse(value: unknown): Response {
  return new Response(new Uint8Array(encodeRecord(value ?? null)), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * Decodes a request body sent as a store record. An empty body is an empty
 * request. Anything that does not decode is refused as `malformed`.
 */
export function decodeBody(body: Uint8Array): unknown {
  if (body.byteLength === 0) return {};
  try {
    return decodeRecord(body);
  } catch {
    throw new WorkspaceError('malformed', 'the body is not a store record');
  }
}

// Reads a body, refusing one over the limit without reading all of it.
async function boundedBody(request: Request): Promise<Uint8Array> {
  const tooLarge = () =>
    new WorkspaceError('too_large', `the body is over ${BODY_LIMIT} bytes`, {
      limit: BODY_LIMIT,
    });
  if (Number(request.headers.get('content-length') ?? '0') > BODY_LIMIT) {
    throw tooLarge();
  }
  const reader = request.body?.getReader();
  if (reader === undefined) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > BODY_LIMIT) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

// One path segment as the name it encodes, or undefined when it is not one.
function segment(text: string | undefined): string | undefined {
  if (text === undefined || text === '') return undefined;
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
}

const isOp = (name: string | undefined): name is WorkspaceOp =>
  (CORE_OPS as readonly string[]).includes(name ?? '');

/**
 * The workspace API as a `fetch` handler, for a host that serves the
 * trusted service over HTTP. It answers every request, a refusal included,
 * and never throws.
 */
export function createWorkspaceHandler(
  options: WorkspaceHandlerOptions
): (request: Request) => Promise<Response> {
  const prefix = (options.prefix ?? '').replace(/\/+$/, '');
  const notFound = () => refusalResponse('not_found', 'not found');

  const route = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(`${prefix}/`)) return notFound();
    if (request.method !== 'POST') {
      return new Response(
        JSON.stringify({
          error: 'malformed',
          message: 'every workspace route is a POST',
        }),
        {
          status: 405,
          headers: { 'content-type': 'application/json', allow: 'POST' },
        }
      );
    }
    const parts = url.pathname.slice(prefix.length + 1).split('/');
    const tenant = segment(parts[0]);
    if (tenant === undefined) return notFound();
    if (parts.length === 2 && (parts[1] === 'issue' || parts[1] === 'revoke')) {
      const input = decodeBody(await boundedBody(request));
      return recordResponse(
        parts[1] === 'issue'
          ? await openSession(options, tenant, input)
          : await closeSession(options, tenant, input)
      );
    }
    const repo = segment(parts[1]);
    if (repo === undefined || parts[2] !== 'workspaces') return notFound();
    const indexed = parts.length === 6 && parts[4] === 'queries';
    const guarded = parts.length === 6 && parts[4] === 'guarded';
    const named = parts.length === 5 || indexed || guarded;
    const workspace = named ? parts[3] : undefined;
    const op = indexed
      ? 'query'
      : guarded
        ? parts[5]
        : named
          ? parts[4]
          : parts[3];
    if (
      (parts.length !== 4 && !named) ||
      (guarded &&
        !['get', 'write', 'patch', 'checkpoint', 'update-base'].includes(
          op ?? ''
        )) ||
      !isOp(op) ||
      (workspace !== undefined && !WORKSPACE_ID.test(workspace))
    ) {
      return notFound();
    }
    const token = request.headers.get(TOKEN_HEADER);
    const proof = request.headers.get(PROOF_HEADER);
    if (token === null || proof === null) {
      return refusalResponse('unsigned', 'this route needs a signed request');
    }
    const body = await boundedBody(request);
    const path = url.pathname + url.search;
    const digest = await requestDigest(request.method, path, body);
    const input = decodeBody(body);
    if (indexed && workspace !== undefined) {
      const page = parseRepositoryQuery(parts[5], input);
      const read = await options.authority.authorize(
        token,
        actionFor('query', { tenant, repo }, page.covered, digest),
        decodeProof(proof)
      );
      const result = await options.workspaces.queryPage(
        read,
        workspace,
        page.query,
        { ...page.options, signal: request.signal }
      );
      const response = recordResponse(result);
      response.headers.set('cache-control', 'private, no-store');
      return response;
    }
    return recordResponse(
      await callWorkspace(options, {
        op,
        tenant,
        repo,
        ...(workspace === undefined ? {} : { workspace }),
        input,
        token,
        proof: decodeProof(proof),
        digest,
        ...(op === 'patch' || op === 'update-base'
          ? {
              readDigest: await requestDigest(
                request.method,
                path,
                new Uint8Array()
              ),
            }
          : {}),
      })
    );
  };

  return async (request) => {
    try {
      return await route(request);
    } catch (error) {
      const refused = refusalOf(error);
      if (refused !== null) {
        // A record that is missing or wrong is a fault in the store. It is
        // answered with its code and reported like any other failure.
        if (isFault(refused.code)) options.onError?.(error);
        return refusalResponse(refused.code, refused.message, refused.details);
      }
      options.onError?.(error);
      return new Response(
        JSON.stringify({ error: 'internal', message: 'internal error' }),
        { status: 500, headers: { 'content-type': 'application/json' } }
      );
    }
  };
}

// The error classes whose `code` is a refusal's stable code. They are told
// apart by name, so a host that bundles two copies of a package still
// recognizes them. A system error also carries a string `code`, such as
// ECONNRESET, and is a fault.
const REFUSALS = new Set([
  'WorkspaceError',
  'AuthorityError',
  'MigrationError',
]);

/**
 * The code, message and details of a thrown refusal from this package, the
 * authority or the migrator. Null for everything else, which is a fault and
 * not a refusal.
 */
export function refusalOf(error: unknown): {
  code: string;
  message: string;
  details?: WorkspaceErrorDetails;
} | null {
  if (!(error instanceof Error) || !REFUSALS.has(error.name)) return null;
  const { code, details } = error as {
    code?: unknown;
    details?: unknown;
  };
  if (typeof code !== 'string') return null;
  return {
    code,
    message: error.message,
    ...(details !== null && typeof details === 'object'
      ? { details: details as WorkspaceErrorDetails }
      : {}),
  };
}
