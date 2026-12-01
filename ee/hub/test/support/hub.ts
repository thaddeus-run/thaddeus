import postgres from 'postgres';

import { derivePolicy } from '../../src/server/policy';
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
 * The tenant policy behind the organization with this handle, read from the
 * tenant object named by its tenant ID.
 */
export async function policyOf(dev: Dev, handle: string): Promise<Policy> {
  const orgId = await tenantIdOf(dev, handle);
  const policy = value(
    await call<Outcome<Policy | null>>(dev, orgId, 'policy')
  );
  if (policy === null) throw new Error(`${handle} has no tenant`);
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

/** The tenant ID of the organization with this handle, from Postgres. */
export async function tenantIdOf(dev: Dev, handle: string): Promise<string> {
  const sql = postgres(dev.postgres.url, { max: 1 });
  try {
    const [row] = await sql<
      { id: string }[]
    >`select id from organization where handle = ${handle}`;
    if (row === undefined) throw new Error(`no organization ${handle}`);
    return row.id;
  } finally {
    await sql.end();
  }
}

/**
 * Puts an organization straight into Postgres with the user behind
 * `adminEmail` as its only admin, and creates its tenant at the object named
 * `id` with the policy createOrg gives a new organization. A test uses it to
 * pick the tenant ID: one that differs from the handle, or a legacy one that
 * equals it.
 */
export async function seedOrg(
  dev: Dev,
  org: { id: string; handle: string; adminEmail: string }
): Promise<void> {
  const userId = await userIdOf(dev, org.adminEmail);
  const sql = postgres(dev.postgres.url, { max: 1 });
  try {
    await sql`insert into organization (id, handle, name, created_by)
      values (${org.id}, ${org.handle}, ${org.handle}, ${userId})`;
    await sql`insert into member (org, user_id, admin)
      values (${org.id}, ${userId}, true)`;
  } finally {
    await sql.end();
  }
  const did = await webDid(dev, userId);
  value(
    await call<Outcome>(
      dev,
      org.id,
      'createTenant',
      derivePolicy([{ admin: true, grants: [], dids: [did] }])
    )
  );
}

/**
 * Makes the next organization created on this stage get `id` as its tenant
 * ID instead of a random one, so a test can arm a failure on its tenant
 * object before the organization exists.
 */
export async function nextTenantId(dev: Dev, id: string): Promise<void> {
  const res = await fetch(`${dev.base}/__test/next-tenant-id/${id}`, {
    method: 'POST',
  });
  if (res.status !== 200) {
    throw new Error(`next-tenant-id answered ${res.status}`);
  }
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
