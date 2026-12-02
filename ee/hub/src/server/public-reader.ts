import { Identity, ready } from '@thaddeus.run/identity';
import { eq } from 'drizzle-orm';

import { rootKey } from '../trusted/keys';
import { db, hubEnv } from './context';
import { publicReaders } from './db/schema';

// The key ThadHub signs with when it reads a public repository for someone
// who holds no grant on it: a visitor who is not signed in, or a user outside
// the organization. Each organization has its own, so the key in one tenant's
// policy acts nowhere else. Its 32-byte seed is stored only wrapped by the
// root key provider, under a context that names the organization, so a row
// moved to another organization cannot be unwrapped as its key.
const CONTEXT = 'thaddeus.hub.public-reader.v1\0';
// How long an unwrapped key stays in this isolate's memory.
const CACHE_MS = 5 * 60 * 1000;

const cache = new Map<string, { key: Identity; until: number }>();

function context(orgId: string): Uint8Array {
  return new TextEncoder().encode(CONTEXT + orgId);
}

/**
 * The organization's public reader key, or null when it has none. With
 * `create`, a missing key is made first; only making a repository public
 * does that, so an organization without public repositories has no such key.
 * Concurrent first calls race on the insert and the losers read back the
 * winner's row, as with web keys.
 */
export async function publicReaderOf(
  orgId: string,
  options: { readonly create?: boolean } = {}
): Promise<Identity | null> {
  const now = Date.now();
  for (const [id, entry] of cache) if (entry.until <= now) cache.delete(id);
  const cached = cache.get(orgId);
  if (cached !== undefined) return cached.key;
  await ready();
  const root = rootKey(hubEnv());
  const find = () =>
    db().select().from(publicReaders).where(eq(publicReaders.orgId, orgId));
  let [row] = await find();
  if (row === undefined) {
    if (options.create !== true) return null;
    const seed = crypto.getRandomValues(new Uint8Array(32));
    const key = Identity.fromSeed(seed);
    const wrapped = await root.wrap(seed, context(orgId));
    seed.fill(0);
    await db()
      .insert(publicReaders)
      .values({ orgId, did: key.did, wrapped, rootKeyId: root.id })
      .onConflictDoNothing({ target: publicReaders.orgId });
    [row] = await find();
  }
  if (row === undefined) throw new Error(`no public reader key for ${orgId}`);
  const seed = await root.unwrap(row.wrapped, context(orgId));
  const key = Identity.fromSeed(seed);
  seed.fill(0);
  if (key.did !== row.did) {
    throw new Error(`the public reader key of ${orgId} does not match its DID`);
  }
  cache.set(orgId, { key, until: now + CACHE_MS });
  return key;
}
