import { and, eq } from 'drizzle-orm';

import { auth, SESSION_COOKIE } from './auth';
import { currentRequest, db } from './context';
import { session as sessions } from './db/schema';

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
 * working at once.
 */
export async function endWebSession(sessionId: string): Promise<void> {
  await db().delete(sessions).where(eq(sessions.id, sessionId));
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
 * signed in and passing through any Response the handler throws.
 */
export async function withWebSession(
  handler: (signedIn: { user: User; session: WebSession }) => Promise<Response>
): Promise<Response> {
  try {
    return await handler(await requireWebSession());
  } catch (error) {
    if (error instanceof Response) return error;
    throw error;
  }
}
