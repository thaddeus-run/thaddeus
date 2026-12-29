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
import { publicReaderOf } from './public-reader';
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

// The credential this isolate holds for one organization's public reader on
// one repository. A token does nothing without the reader key, which stays
// wrapped in Postgres, so memory is enough: another isolate issues its own.
const publicCredentials = new Map<
  string,
  { token: string; expiresAt: number }
>();

/**
 * Signs one read of a public repository as the organization's public reader,
 * for a viewer who holds no grant on it. The credential covers that one
 * repository and lasts as long as a worker's may; the tenant still checks
 * every use against its current policy, so a repository made private stops
 * answering at once whatever this isolate holds. Without a reader key, or
 * when the policy gives the reader nothing here, this is the shared 404.
 */
export async function authorizePublic(
  orgId: string,
  repo: string,
  action: Omit<Action, 'tenant'>
): Promise<Signed> {
  const key = await publicReaderOf(orgId);
  if (key === null) throw notFound();
  const now = Date.now();
  for (const [name, held] of publicCredentials) {
    if (held.expiresAt - RENEW_MS <= now) publicCredentials.delete(name);
  }
  const name = `${orgId}\n${repo}`;
  let token = publicCredentials.get(name)?.token;
  if (token === undefined) {
    const tenant = tenantOf(hubEnv(), orgId);
    const request: IssueRequest = {
      service: await tenant.did(),
      tenant: orgId,
      principal: key.did,
      subject: key.did,
      kind: 'worker',
      grants: [{ repo, scopes: ['read'], paths: ['**'] }],
    };
    const outcome = await tenant.issue(request, proveIssue(key, request), true);
    if (!outcome.ok) {
      if (
        outcome.code === 'not_a_member' ||
        outcome.code === 'unknown_tenant' ||
        outcome.code === 'policy_denied'
      ) {
        throw notFound();
      }
      throw new TrustedError(outcome.code, outcome.message);
    }
    token = outcome.value.token;
    publicCredentials.set(name, {
      token,
      expiresAt: outcome.value.claims.expiresAt,
    });
  }
  const full: Action = { ...action, tenant: orgId };
  return { token, action: full, proof: proveAction(key, token, full) };
}

/**
 * Drops the public reader's credential for one repository from this isolate,
 * so the next read issues a fresh one. Called when the tenant refuses it.
 */
export function forgetPublicCredential(orgId: string, repo: string): void {
  publicCredentials.delete(`${orgId}\n${repo}`);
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
