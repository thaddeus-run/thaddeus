import { proveRevoke } from '@thaddeus.run/authority';
import { PublicIdentity, ready } from '@thaddeus.run/identity';
import { and, eq, gt, isNotNull, isNull, lt, sql } from 'drizzle-orm';

import { tenantOf, unwrap } from '../trusted/client';
import { serviceSigner } from '../trusted/keys';
import { db, hubEnv } from './context';
import { linkedKeys, linkRequests, members, user } from './db/schema';
import { HubError } from './errors';
import { syncPolicy, syncUserOrgs } from './orgs';
import { webKeyOf } from './web-key';

// Linking a machine key to a user, the way GitHub's CLI signs in: the machine
// asks for a device code and a short user code, the signed-in user approves
// the user code in the browser after reading the machine's name and key, and
// the machine then proves it holds the key by signing the device code. A code
// lasts ten minutes and works once.
//
// packages/cli/src/hub-client.ts builds the same challenge; change both
// together.
export const LINK_DOMAIN = 'thaddeus.hub.link.v1';
const LIFETIME_MS = 10 * 60 * 1000;
// Consonants only, so a user code spells no word.
const ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ';
// Link starts per address per minute.
const START_LIMIT = 10;

const encoder = new TextEncoder();
const starts = new Map<string, number[]>();
// Wrong codes one user may enter in a minute, and when each was entered.
const APPROVE_FAILURE_LIMIT = 10;
const failedApprovals = new Map<string, number[]>();

/** The bytes a machine signs to finish linking. */
export function linkChallenge(
  deviceCode: string,
  serviceOrigin: string
): Uint8Array {
  return encoder.encode(`${LINK_DOMAIN}\0${serviceOrigin}\0${deviceCode}`);
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(text));
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function userCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const letters = [...bytes]
    .map((b) => ALPHABET[b % ALPHABET.length] ?? 'B')
    .join('');
  return `${letters.slice(0, 4)}-${letters.slice(4)}`;
}

/**
 * Whether one more link start from `ip` goes over `limit` a minute. The
 * deployed Worker adds Cloudflare's rate limit binding (THA-47); this counter
 * covers one isolate under alchemy dev.
 */
export function rateLimited(
  seen: Map<string, number[]>,
  ip: string,
  limit: number,
  now: number
): boolean {
  // Addresses quiet for a minute leave the map, so it holds only the last
  // minute's callers however many addresses call.
  for (const [key, times] of seen) {
    if (now - (times.at(-1) ?? 0) >= 60_000) seen.delete(key);
  }
  const recent = (seen.get(ip) ?? []).filter((t) => now - t < 60_000);
  // A refused start is not recorded, so one address holds at most `limit`
  // times however hard it calls.
  if (recent.length >= limit) {
    seen.set(ip, recent);
    return true;
  }
  recent.push(now);
  seen.set(ip, recent);
  return false;
}

/**
 * Counts one call against a Cloudflare rate limit shared by every isolate,
 * and answers whether it is still under the limit. Without the binding, as
 * under alchemy dev, only the in-memory counters apply.
 */
async function sharedLimit(
  limiter: RateLimit | undefined,
  key: string
): Promise<boolean> {
  if (limiter === undefined) return true;
  return (await limiter.limit({ key })).success;
}

function origin(): string {
  return new URL(hubEnv().HUB_ORIGIN ?? 'http://localhost:1337').origin;
}

async function assertDid(did: unknown): Promise<string> {
  await ready();
  try {
    if (typeof did !== 'string') throw new TypeError('not a string');
    PublicIdentity.fromDid(did);
    return did;
  } catch {
    throw new HubError(400, 'malformed', 'did must be an ed25519 did:key');
  }
}

/** POST /api/hub/link/start, from the machine. */
export async function startLink(
  body: { did?: unknown; machine?: unknown },
  ip: string
) {
  const limit = Number(hubEnv().HUB_LINK_START_LIMIT ?? START_LIMIT);
  if (
    rateLimited(starts, ip, limit, Date.now()) ||
    !(await sharedLimit(hubEnv().LINK_START_LIMITER, `start:${ip}`))
  ) {
    throw new HubError(
      429,
      'slow_down',
      'too many link requests; wait a minute'
    );
  }
  const did = await assertDid(body.did);
  const machine =
    typeof body.machine === 'string' ? body.machine.trim().slice(0, 100) : '';
  if (machine === '') throw new HubError(400, 'malformed', 'name the machine');
  // A key linked to someone else is refused at completion, once the
  // approving user is known; the same user may link it again.
  const deviceCode = [...crypto.getRandomValues(new Uint8Array(20))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  const code = userCode();
  // Codes that expired over a day ago go, so these unauthenticated inserts
  // cannot pile up. A day later than expiry, so a code just past its ten
  // minutes is still there to be refused as expired.
  await db()
    .delete(linkRequests)
    .where(lt(linkRequests.expiresAt, sql`now() - interval '1 day'`));
  await db()
    .insert(linkRequests)
    .values({
      deviceCodeHash: await sha256Hex(deviceCode),
      userCode: code,
      did,
      machine,
      expiresAt: new Date(Date.now() + LIFETIME_MS),
    });
  return {
    deviceCode,
    userCode: code,
    verifyUrl: `${origin()}/link?code=${code}`,
    expiresIn: LIFETIME_MS / 1000,
    interval: 2,
  };
}

/** What the approve page shows for a user code, or null when it is not live. */
export async function pendingLink(code: string) {
  const [row] = await db()
    .select()
    .from(linkRequests)
    .where(
      and(
        eq(linkRequests.userCode, code.trim().toUpperCase()),
        isNull(linkRequests.usedAt),
        isNull(linkRequests.approvedBy),
        gt(linkRequests.expiresAt, new Date())
      )
    );
  if (row === undefined) return null;
  return { userCode: row.userCode, machine: row.machine, did: row.did };
}

/**
 * POST /api/hub/link/approve, from the signed-in browser. A code is eight
 * letters, so wrong codes are limited: after ten in a minute a user waits
 * before trying again, and guessing someone else's pending code is slow.
 */
export async function approveLink(userId: string, code: string) {
  const now = Date.now();
  const recent = (failedApprovals.get(userId) ?? []).filter(
    (t) => now - t < 60_000
  );
  if (
    recent.length >= APPROVE_FAILURE_LIMIT ||
    !(await sharedLimit(hubEnv().LINK_APPROVE_LIMITER, `approve:${userId}`))
  ) {
    throw new HubError(429, 'slow_down', 'too many wrong codes; wait a minute');
  }
  const approved = await db()
    .update(linkRequests)
    .set({ approvedBy: userId })
    .where(
      and(
        eq(linkRequests.userCode, code.trim().toUpperCase()),
        isNull(linkRequests.usedAt),
        isNull(linkRequests.approvedBy),
        gt(linkRequests.expiresAt, new Date())
      )
    )
    .returning();
  if (approved.length === 0) {
    failedApprovals.set(userId, [...recent, now]);
    throw new HubError(
      400,
      'expired_token',
      'that code is not valid any more; start again on the machine'
    );
  }
  return { machine: approved[0]?.machine ?? '' };
}

/** POST /api/hub/link/complete, from the machine, signed by its key. */
export async function completeLink(body: {
  deviceCode?: unknown;
  did?: unknown;
  signature?: unknown;
}) {
  if (
    typeof body.deviceCode !== 'string' ||
    typeof body.signature !== 'string'
  ) {
    throw new HubError(
      400,
      'malformed',
      'the body needs deviceCode, did and signature'
    );
  }
  const did = await assertDid(body.did);
  const hash = await sha256Hex(body.deviceCode);
  const [row] = await db()
    .select()
    .from(linkRequests)
    .where(eq(linkRequests.deviceCodeHash, hash));
  if (row === undefined || row.did !== did) {
    throw new HubError(
      400,
      'invalid_grant',
      'no link request with that code for this key'
    );
  }
  if (row.usedAt !== null)
    throw new HubError(400, 'invalid_grant', 'that code was used already');
  if (row.expiresAt.getTime() <= Date.now()) {
    throw new HubError(400, 'expired_token', 'that code expired; start again');
  }
  const signature = Uint8Array.from(Buffer.from(body.signature, 'base64url'));
  if (
    !PublicIdentity.fromDid(did).verify(
      linkChallenge(body.deviceCode, origin()),
      signature
    )
  ) {
    throw new HubError(
      403,
      'bad_signature',
      'the signature is not by this key'
    );
  }
  if (row.approvedBy === null) {
    throw new HubError(
      400,
      'authorization_pending',
      'waiting for approval in the browser'
    );
  }
  // The machine names the service DID in every credential request it makes.
  // Read it before the code is spent: if KMS cannot answer, the machine can
  // try again with the same code.
  const service = (await serviceSigner(hubEnv())).did;
  // Checking and spending the code is one statement, so it works once.
  const spent = await db()
    .update(linkRequests)
    .set({ usedAt: new Date() })
    .where(
      and(
        eq(linkRequests.deviceCodeHash, hash),
        isNull(linkRequests.usedAt),
        isNotNull(linkRequests.approvedBy),
        gt(linkRequests.expiresAt, sql`now()`)
      )
    )
    .returning();
  const userId = spent[0]?.approvedBy;
  if (userId == null)
    throw new HubError(400, 'invalid_grant', 'that code was used already');
  const [existing] = await db()
    .select()
    .from(linkedKeys)
    .where(eq(linkedKeys.did, did));
  if (existing !== undefined && existing.userId !== userId) {
    throw new HubError(
      409,
      'already_linked',
      'this key is linked to another ThadHub user'
    );
  }
  // Two completions for one key under different users can both pass the
  // check above; the insert decides, and the one that lost is refused.
  const inserted = await db()
    .insert(linkedKeys)
    .values({ did, userId, machine: row.machine })
    .onConflictDoNothing()
    .returning({ userId: linkedKeys.userId });
  if (inserted.length === 0) {
    const [winner] = await db()
      .select({ userId: linkedKeys.userId })
      .from(linkedKeys)
      .where(eq(linkedKeys.did, did));
    if (winner?.userId !== userId) {
      throw new HubError(
        409,
        'already_linked',
        'this key is linked to another ThadHub user'
      );
    }
  }
  await syncUserOrgs(userId);
  const [owner] = await db()
    .select({ email: user.email })
    .from(user)
    .where(eq(user.id, userId));
  return { email: owner?.email ?? '', did, service };
}

/** The machine keys a user linked. */
export async function listLinkedKeys(userId: string) {
  return db()
    .select({
      did: linkedKeys.did,
      machine: linkedKeys.machine,
      createdAt: linkedKeys.createdAt,
    })
    .from(linkedKeys)
    .where(eq(linkedKeys.userId, userId))
    .orderBy(linkedKeys.createdAt);
}

/**
 * Unlinks one of a user's machine keys: revokes every credential it holds in
 * each of the user's organizations, then drops it from their policies. A
 * revocation by DID needs an admin's signature, so in an organization where
 * the user is not an admin another admin's web key signs it.
 *
 * The key stays linked until every organization has revoked it, and comes
 * back if a policy update fails, so a removal that fails partway is still
 * listed and the user can run it again.
 */
export async function removeLinkedKey(
  userId: string,
  did: string
): Promise<void> {
  const [row] = await db()
    .select()
    .from(linkedKeys)
    .where(and(eq(linkedKeys.did, did), eq(linkedKeys.userId, userId)));
  if (row === undefined) throw new HubError(404, 'not_found', 'not found');
  const mine = await db()
    .select({ orgId: members.orgId, admin: members.admin })
    .from(members)
    .where(eq(members.userId, userId));
  const signers: { orgId: string; adminId: string }[] = [];
  for (const { orgId, admin } of mine) {
    const [anyAdmin] = admin
      ? [{ userId }]
      : await db()
          .select({ userId: members.userId })
          .from(members)
          .where(and(eq(members.orgId, orgId), eq(members.admin, true)));
    if (anyAdmin !== undefined) {
      signers.push({ orgId, adminId: anyAdmin.userId });
    }
  }
  for (const { orgId, adminId } of signers) {
    const actor = await webKeyOf(adminId);
    const tenant = tenantOf(hubEnv(), orgId);
    const request = {
      service: await tenant.did(),
      tenant: orgId,
      actor: actor.did,
      target: { did },
    };
    unwrap(await tenant.revoke(request, proveRevoke(actor, request)));
  }
  await db().delete(linkedKeys).where(eq(linkedKeys.did, did));
  try {
    for (const { orgId, adminId } of signers) {
      await syncPolicy(orgId, adminId);
    }
  } catch (error) {
    await db().insert(linkedKeys).values(row).onConflictDoNothing();
    throw error;
  }
}
