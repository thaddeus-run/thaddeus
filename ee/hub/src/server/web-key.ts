import { Identity, ready } from '@thaddeus.run/identity';
import { eq } from 'drizzle-orm';

import { rootKey } from '../trusted/keys';
import { db, hubEnv } from './context';
import { webKeys } from './db/schema';

// The key ThadHub signs with on behalf of one user's web sessions (ADR 0007).
// Its 32-byte seed is stored only wrapped by the root key provider, under a
// context that names the user, so a row moved to another user cannot be
// unwrapped as theirs.
const CONTEXT = 'thaddeus.hub.web-key.v1\0';
// How long an unwrapped key stays in this isolate's memory.
const CACHE_MS = 5 * 60 * 1000;

const cache = new Map<string, { key: Identity; until: number }>();

function context(userId: string): Uint8Array {
  return new TextEncoder().encode(CONTEXT + userId);
}

/**
 * The user's web key, created on first use. Concurrent first calls race on
 * the insert; the losers read back the winner's row, so a user only ever has
 * one web key.
 */
export async function webKeyOf(userId: string): Promise<Identity> {
  const now = Date.now();
  // Expired keys leave memory on the next call from anyone, so the cache
  // holds only the users seen in the last five minutes.
  for (const [id, entry] of cache) if (entry.until <= now) cache.delete(id);
  const cached = cache.get(userId);
  if (cached !== undefined) return cached.key;
  await ready();
  const root = rootKey(hubEnv());
  let [row] = await db()
    .select()
    .from(webKeys)
    .where(eq(webKeys.userId, userId));
  if (row === undefined) {
    const seed = crypto.getRandomValues(new Uint8Array(32));
    const key = Identity.fromSeed(seed);
    const wrapped = await root.wrap(seed, context(userId));
    seed.fill(0);
    await db()
      .insert(webKeys)
      .values({ userId, did: key.did, wrapped, rootKeyId: root.id })
      .onConflictDoNothing({ target: webKeys.userId });
    [row] = await db().select().from(webKeys).where(eq(webKeys.userId, userId));
  }
  if (row === undefined) throw new Error(`no web key for user ${userId}`);
  const seed = await root.unwrap(row.wrapped, context(userId));
  const key = Identity.fromSeed(seed);
  seed.fill(0);
  if (key.did !== row.did) {
    throw new Error(`the web key of user ${userId} does not match its DID`);
  }
  cache.set(userId, { key, until: now + CACHE_MS });
  return key;
}

/** The DID of the user's web key, creating the key on first use. */
export async function webDidOf(userId: string): Promise<string> {
  return (await webKeyOf(userId)).did;
}

/** Drops unwrapped keys from this isolate's memory. Tests use it. */
export function forgetWebKeys(): void {
  cache.clear();
}

/**
 * How many unwrapped keys this isolate holds, after moving every expiry
 * `agedMs` earlier as if that much time had passed. Tests use it.
 */
export function cachedWebKeys(agedMs = 0): number {
  for (const entry of cache.values()) entry.until -= agedMs;
  return cache.size;
}
