import {
  type Action,
  type IssueRequest,
  proveAction,
  proveIssue,
  proveRevoke,
} from '@thaddeus.run/authority';
import { and, eq } from 'drizzle-orm';

import { type Signed, tenantOf, TrustedError, unwrap } from '../trusted/client';
import { db, hubEnv } from './context';
import { sessionCredentials } from './db/schema';
import { notFound } from './errors';
import { membership } from './orgs';
import type { User, WebSession } from './session';
import { webKeyOf } from './web-key';

// A credential this close to its expiry is replaced instead of used.
const RENEW_MS = 30 * 1000;

/**
 * Signs one action for a signed-in browser. The web session holds one
 * session credential per organization, issued on first use for the rest of
 * the session's life with the member's grants; this finds or issues it and
 * signs the action with the user's web key, which never leaves the Worker.
 *
 * Anyone who is not a member, or holds no grant at all, gets the shared 404,
 * and so does every refusal from the tenant that means "not yours".
 */
export async function authorizeWeb(
  signedIn: { readonly user: User; readonly session: WebSession },
  handle: string,
  action: Omit<Action, 'tenant'>
): Promise<Signed> {
  const mine = await membership(handle, signedIn.user.id);
  if (mine === null || mine.grants.length === 0) throw notFound();
  const orgId = mine.id;
  const key = await webKeyOf(signedIn.user.id);
  const now = Date.now();
  const [held] = await db()
    .select()
    .from(sessionCredentials)
    .where(
      and(
        eq(sessionCredentials.sessionId, signedIn.session.id),
        eq(sessionCredentials.orgId, orgId)
      )
    );
  let token = held?.token;
  if (
    token === undefined ||
    held === undefined ||
    held.expiresAt.getTime() - RENEW_MS <= now
  ) {
    const tenant = tenantOf(hubEnv(), orgId);
    const ttlMs = signedIn.session.expiresAt.getTime() - now;
    if (ttlMs <= RENEW_MS) throw notFound();
    const request: IssueRequest = {
      service: await tenant.did(),
      tenant: orgId,
      principal: key.did,
      subject: key.did,
      kind: 'human',
      grants: mine.grants,
      ttlMs,
    };
    const outcome = await tenant.issue(request, proveIssue(key, request));
    if (!outcome.ok) {
      if (
        outcome.code === 'not_a_member' ||
        outcome.code === 'unknown_tenant'
      ) {
        throw notFound();
      }
      throw new TrustedError(outcome.code, outcome.message);
    }
    token = outcome.value.token;
    const expiresAt = new Date(outcome.value.claims.expiresAt);
    await db()
      .insert(sessionCredentials)
      .values({ sessionId: signedIn.session.id, orgId, token, expiresAt })
      .onConflictDoUpdate({
        target: [sessionCredentials.sessionId, sessionCredentials.orgId],
        set: { token, expiresAt },
      });
  }
  const full: Action = { ...action, tenant: orgId };
  return { token, action: full, proof: proveAction(key, token, full) };
}

/**
 * Revokes every session credential a web session holds, each in its own
 * organization's tenant, signed by the user's web key, and forgets them.
 * A tenant that refuses (say, the member was removed and already revoked)
 * does not stop the others.
 */
export async function revokeSessionCredentials(
  userId: string,
  sessionId: string
): Promise<void> {
  const held = await db()
    .select()
    .from(sessionCredentials)
    .where(eq(sessionCredentials.sessionId, sessionId));
  if (held.length === 0) return;
  const key = await webKeyOf(userId);
  for (const row of held) {
    const tenant = tenantOf(hubEnv(), row.orgId);
    const request = {
      service: await tenant.did(),
      tenant: row.orgId,
      actor: key.did,
      target: { credential: row.token },
    };
    const outcome = await tenant.revoke(request, proveRevoke(key, request));
    if (
      !outcome.ok &&
      outcome.code !== 'not_a_member' &&
      outcome.code !== 'unknown_tenant'
    ) {
      unwrap(outcome);
    }
  }
  await db()
    .delete(sessionCredentials)
    .where(eq(sessionCredentials.sessionId, sessionId));
}

/**
 * Forgets the credentials a user's sessions hold for one organization, so the
 * next request issues one with the member's current grants.
 */
export async function forgetOrgCredentials(
  orgId: string,
  sessionIds: readonly string[]
): Promise<void> {
  for (const sessionId of sessionIds) {
    await db()
      .delete(sessionCredentials)
      .where(
        and(
          eq(sessionCredentials.sessionId, sessionId),
          eq(sessionCredentials.orgId, orgId)
        )
      );
  }
}
