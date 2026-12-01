import postgres from 'postgres';

import type { CookieJar } from './browser';
import type { Dev } from './dev';
import { call, type Outcome, value } from './trusted';

export interface Policy {
  readonly version: number;
  readonly admins: string[];
  readonly members: { subject: string; kind: string; grants: unknown[] }[];
  readonly changedBy: string | null;
}

/**
 * The tenant policy behind an organization, by its tenant ID. An
 * organization's ID is its handle until organizations get random IDs.
 */
export async function policyOf(dev: Dev, orgId: string): Promise<Policy> {
  const policy = value(
    await call<Outcome<Policy | null>>(dev, orgId, 'policy')
  );
  if (policy === null) throw new Error(`${orgId} has no tenant`);
  return policy;
}

/** A user's id, looked up by email. */
export async function userIdOf(dev: Dev, email: string): Promise<string> {
  const sql = postgres(dev.postgres.url, { max: 1 });
  try {
    const [row] = await sql<
      { id: string }[]
    >`select id from "user" where email = ${email}`;
    if (row === undefined) throw new Error(`no user ${email}`);
    return row.id;
  } finally {
    await sql.end();
  }
}

/** The DID of a user's web key. */
export async function webDid(dev: Dev, userId: string): Promise<string> {
  const res = await fetch(`${dev.base}/__test/webkey/did?user=${userId}`, {
    method: 'POST',
  });
  return (JSON.parse(await res.text()) as { did: string }).did;
}

export async function createOrg(
  jar: CookieJar,
  handle: string
): Promise<Response> {
  return jar.json('/api/orgs', { handle, name: handle });
}

export async function setMember(
  jar: CookieJar,
  org: string,
  email: string,
  grants: unknown[] = [],
  admin = false
): Promise<Response> {
  return jar.json(`/api/orgs/${org}/members`, { email, admin, grants });
}

/** Links a machine key to a user through the test hook. */
export async function linkKeyByHook(
  dev: Dev,
  email: string,
  did: string
): Promise<void> {
  const res = await fetch(`${dev.base}/__test/link-key`, {
    method: 'POST',
    body: JSON.stringify({ userId: await userIdOf(dev, email), did }),
  });
  if (res.status !== 200) throw new Error(`link-key answered ${res.status}`);
}
