import { and, eq } from 'drizzle-orm';

import { TrustedError } from '../trusted/client';
import { auth, emailAllowed, SESSION_COOKIE } from './auth';
import { revokeSessionCredentials } from './authorize';
import { currentRequest, db, hubEnv } from './context';
import { session as sessions } from './db/schema';
import {
  errorResponse,
  HubError,
  logUnexpected,
  notFound,
  OrgMoved,
} from './errors';
import { orgsOf, withHandles } from './orgs';
import { boundedBody } from './signed-request';

// A web session ends after an hour without a request.
export const IDLE_MS = 60 * 60 * 1000;
// lastSeenAt is written at most once a minute, so most requests only read.
const TOUCH_MS = 60 * 1000;

export interface User {
  readonly id: string;
  readonly email: string;
  readonly name: string;
}

export interface WebSession {
  readonly id: string;
  readonly userId: string;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly lastSeenAt: Date;
}

/**
 * The signed-in user and web session of the current request, or null. Better
 * Auth refuses an expired session; this also ends one that has been idle for
 * an hour, and records the request as the session's last use.
 */
export async function webSession(): Promise<{
  user: User;
  session: WebSession;
} | null> {
  const request = currentRequest();
  const found = await auth().api.getSession({ headers: request.headers });
  if (found === null) return null;
  // Taking an address off the allowlist ends that user's live sessions on
  // their next request, not only their next sign-in.
  if (!emailAllowed(hubEnv(), found.user.email)) {
    await endWebSession(found.session.id);
    return null;
  }
  const now = Date.now();
  const lastSeenAt = found.session.lastSeenAt ?? found.session.createdAt;
  if (now - lastSeenAt.getTime() > IDLE_MS) {
    await endWebSession(found.session.id);
    return null;
  }
  if (now - lastSeenAt.getTime() > TOUCH_MS) {
    await db()
      .update(sessions)
      .set({ lastSeenAt: new Date(now) })
      .where(eq(sessions.id, found.session.id));
  }
  return {
    user: {
      id: found.user.id,
      email: found.user.email,
      name: found.user.name,
    },
    session: {
      id: found.session.id,
      userId: found.session.userId,
      createdAt: found.session.createdAt,
      expiresAt: found.session.expiresAt,
      lastSeenAt: new Date(Math.max(now, lastSeenAt.getTime())),
    },
  };
}

/** Like webSession, but answers 401 when nobody is signed in. */
export async function requireWebSession(): Promise<{
  user: User;
  session: WebSession;
}> {
  const found = await webSession();
  if (found === null) {
    throw Response.json({ error: 'sign in first' }, { status: 401 });
  }
  return found;
}

/**
 * Ends one web session: deletes its row, so the cookie that names it stops
 * working at once, then revokes each session credential it held.
 */
export async function endWebSession(sessionId: string): Promise<void> {
  const [row] = await db()
    .select({ userId: sessions.userId })
    .from(sessions)
    .where(eq(sessions.id, sessionId));
  await db().delete(sessions).where(eq(sessions.id, sessionId));
  if (row !== undefined) await revokeSessionCredentials(row.userId, sessionId);
}

/** Ends one of a user's web sessions, if it is theirs. */
export async function endOwnWebSession(
  userId: string,
  sessionId: string
): Promise<boolean> {
  const own = await db()
    .select({ id: sessions.id })
    .from(sessions)
    .where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId)));
  if (own.length === 0) return false;
  await endWebSession(sessionId);
  return true;
}

/** A Set-Cookie value that removes the session cookie from the browser. */
export function clearedSessionCookie(): string {
  return `${SESSION_COOKIE}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`;
}

/** The user's web sessions, newest first. */
export async function listWebSessions(userId: string) {
  return db()
    .select({
      id: sessions.id,
      userAgent: sessions.userAgent,
      createdAt: sessions.createdAt,
      lastSeenAt: sessions.lastSeenAt,
      expiresAt: sessions.expiresAt,
    })
    .from(sessions)
    .where(eq(sessions.userId, userId))
    .orderBy(sessions.createdAt);
}

/**
 * Runs an API handler for a signed-in user, answering 401 when nobody is
 * signed in. A HubError becomes its status, and a trusted-service refusal
 * that means "not yours" becomes the shared 404. Any other refusal keeps its
 * message, with the user's organizations named by handle. A member's GET
 * under a handle their organization has left goes to the same address under
 * the current one; any other request there gets the shared 404.
 */
export async function withWebSession(
  handler: (signedIn: { user: User; session: WebSession }) => Promise<Response>
): Promise<Response> {
  let userId: string | undefined;
  try {
    const signedIn = await requireWebSession();
    userId = signedIn.user.id;
    return await handler(signedIn);
  } catch (error) {
    return refusal(error, userId);
  }
}

/**
 * Runs an API handler that also answers a visitor with no session, who gets
 * null as the viewer: the routes that read a repository, since a public one
 * is readable without signing in. Refusals are answered as in
 * withWebSession, with one difference. A visitor who would get the shared
 * 404 gets 401 instead, the answer these routes gave before any repository
 * could be public. So without a session a private repository, a missing one
 * and a missing path all look the same, and only a public repository
 * answers.
 */
export async function withViewer(
  handler: (
    viewer: { user: User; session: WebSession } | null
  ) => Promise<Response>
): Promise<Response> {
  let viewer: { user: User; session: WebSession } | null = null;
  try {
    viewer = await webSession();
    return await handler(viewer);
  } catch (error) {
    const response = await refusal(error, viewer?.user.id);
    return viewer === null && response.status === 404
      ? Response.json({ error: 'sign in first' }, { status: 401 })
      : response;
  }
}

// The response for whatever a handler threw. Anything unexpected is logged
// and thrown on, to become a bare 500.
async function refusal(error: unknown, userId?: string): Promise<Response> {
  if (error instanceof Response) return error;
  if (error instanceof OrgMoved) return movedResponse(error.handle);
  if (error instanceof HubError) return errorResponse(error);
  if (error instanceof TrustedError) {
    if (NOT_YOURS.has(error.code)) return errorResponse(notFound());
    const theirs = userId === undefined ? [] : await orgsOf(userId);
    return errorResponse(
      new HubError(500, error.code, withHandles(error.message, theirs))
    );
  }
  logUnexpected('a web route', error);
  throw error;
}

// The answer to a member who asked under a handle their organization has
// left: on GET or HEAD a permanent redirect to the same path and query with
// `handle` in place of the old one, which is the second segment after
// /api/. The redirect depends on who asked, so no cache may keep it. A write
// is not redirected; it gets the shared 404.
function movedResponse(handle: string): Response {
  const request = currentRequest();
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return errorResponse(notFound());
  }
  const url = new URL(request.url);
  const segments = url.pathname.split('/');
  segments[3] = handle;
  return new Response(null, {
    status: 308,
    headers: {
      location: `${segments.join('/')}${url.search}`,
      'cache-control': 'private, no-store',
    },
  });
}

// Refusals that only mean the viewer has no business here.
const NOT_YOURS = new Set([
  'not_a_member',
  'unknown_tenant',
  'scope_denied',
  'policy_denied',
  'revoked',
  'not_in_evidence',
  'wrong_state',
]);

// The largest JSON body a route takes. Counted while the body streams in, so
// an oversized one, even on the unauthenticated link routes, is refused with
// 413 before it is read whole.
const JSON_LIMIT = 1024 * 1024;

/** Reads a JSON body, answering 400 when it is not JSON. */
export async function jsonBody<T>(request: Request): Promise<T> {
  const bytes = await boundedBody(request, JSON_LIMIT);
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new HubError(400, 'bad_json', 'the body must be JSON');
  }
  // Every caller reads fields off it, so `null` or a number would crash
  // the route into a 500.
  if (typeof value !== 'object' || value === null) {
    throw new HubError(400, 'bad_json', 'the body must be a JSON object');
  }
  return value as T;
}
