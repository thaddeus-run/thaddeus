import {
  AuthorityError,
  canonicalGrants,
  type Grant,
  proveChangePolicy,
  proveRevoke,
  type TenantPolicy,
} from '@thaddeus.run/authority';
import { and, eq, inArray, sql } from 'drizzle-orm';

import { tenantOf, TrustedError, unwrap } from '../trusted/client';
import { emailAllowed } from './auth';
import { forgetOrgCredentials } from './authorize';
import { type Db, db, hubEnv } from './context';
import {
  linkedKeys,
  members,
  organizations,
  repositories,
  session as sessions,
  user,
  webKeys,
} from './db/schema';
import { HubError, notFound } from './errors';
import { derivePolicy, type MemberKeys, samePolicy } from './policy';
import { webDidOf, webKeyOf } from './web-key';

// An organization handle is the first part of every repository address and
// the tenant's name, so it is short, lowercase and URL-safe.
export const HANDLE = /^[a-z0-9][a-z0-9-]{0,38}$/;
// Handles that would shadow the app's own top-level routes.
const RESERVED = new Set([
  'api',
  'assets',
  'new',
  'settings',
  'sign-in',
  'link',
  'keys',
  'login',
  'logout',
  'admin',
  'help',
  'static',
  'src',
  'node_modules',
]);

export interface Membership {
  readonly org: string;
  readonly name: string;
  readonly admin: boolean;
  readonly grants: readonly Grant[];
}

/**
 * The organizations a user belongs to, with the repositories they may see:
 * every one for an admin, and for anyone else only those they hold a grant
 * on, so a repository they cannot read is not named to them.
 */
export async function myOrganizations(userId: string) {
  const rows = await db()
    .select({
      org: members.org,
      admin: members.admin,
      grants: members.grants,
      name: organizations.name,
    })
    .from(members)
    .innerJoin(organizations, eq(organizations.handle, members.org))
    .where(eq(members.userId, userId))
    .orderBy(members.org);
  const repos =
    rows.length === 0
      ? []
      : await db()
          .select()
          .from(repositories)
          .where(
            inArray(
              repositories.org,
              rows.map((r) => r.org)
            )
          )
          .orderBy(repositories.name);
  return rows.map((r) => ({
    ...r,
    repositories: repos
      .filter(
        (x) =>
          x.org === r.org &&
          x.cutoverAt !== null &&
          x.withdrawnAt === null &&
          (r.admin || r.grants.some((g) => g.repo === x.name))
      )
      .map((x) => ({ name: x.name, sourceServer: x.sourceServer })),
  }));
}

/** The user's membership in an organization, or null. */
export async function membership(
  org: string,
  userId: string
): Promise<Membership | null> {
  const [row] = await db()
    .select({
      org: members.org,
      admin: members.admin,
      grants: members.grants,
      name: organizations.name,
    })
    .from(members)
    .innerJoin(organizations, eq(organizations.handle, members.org))
    .where(and(eq(members.org, org), eq(members.userId, userId)));
  return row ?? null;
}

// The 404 for anyone outside the organization, 403 for a member who is not
// an admin.
async function requireAdmin(org: string, userId: string): Promise<void> {
  const mine = await membership(org, userId);
  if (mine === null) throw notFound();
  if (!mine.admin) {
    throw new HubError(403, 'not_an_admin', 'only an admin may do this');
  }
}

/**
 * Creates an organization with its creator as the only admin, and the tenant
 * behind it with a policy naming the creator's web key. If the tenant cannot
 * be created, the rows are removed again.
 */
export async function createOrg(
  userId: string,
  handle: string,
  name: string
): Promise<void> {
  if (!HANDLE.test(handle) || RESERVED.has(handle)) {
    throw new HubError(
      400,
      'bad_handle',
      'a handle is 1 to 39 lowercase letters, digits or dashes, starting with a letter or digit'
    );
  }
  const did = await webDidOf(userId);
  try {
    await db().transaction(async (tx) => {
      await tx.insert(organizations).values({
        handle,
        name: name.trim() === '' ? handle : name.trim(),
        createdBy: userId,
      });
      await tx
        .insert(members)
        .values({ org: handle, userId, admin: true, grants: [] });
    });
  } catch (error) {
    if (pgCode(error) === '23505') {
      throw new HubError(409, 'handle_taken', `${handle} is taken`);
    }
    throw error;
  }
  // Any failure here, refused or thrown, removes the rows again, so the
  // handle is free to try once more.
  let outcome: Awaited<ReturnType<ReturnType<typeof tenantOf>['createTenant']>>;
  try {
    outcome = await tenantOf(hubEnv(), handle).createTenant(
      derivePolicy([{ admin: true, grants: [], dids: [did] }])
    );
  } catch (error) {
    await db().delete(organizations).where(eq(organizations.handle, handle));
    throw error;
  }
  if (!outcome.ok) {
    // An earlier try may have created this tenant and lost the answer on the
    // way back. If the tenant holds that try's first policy, naming this
    // creator as the only admin, the organization is theirs and stays.
    if (outcome.code === 'tenant_exists' && (await createdBy(handle, did))) {
      return;
    }
    await db().delete(organizations).where(eq(organizations.handle, handle));
    if (outcome.code === 'tenant_exists') {
      throw new HubError(409, 'handle_taken', `${handle} is taken`);
    }
    throw new TrustedError(outcome.code, outcome.message);
  }
}

// Whether a tenant still holds the first policy createOrg gives it, with
// `did` as its only admin and no change since.
async function createdBy(handle: string, did: string): Promise<boolean> {
  const current = await tenantOf(hubEnv(), handle).policy();
  if (!current.ok || current.value === null) return false;
  const policy = current.value;
  return (
    policy.version === 0 &&
    policy.admins.length === 1 &&
    policy.admins[0] === did
  );
}

export interface MemberInput {
  readonly email: string;
  readonly admin: boolean;
  readonly grants: readonly Grant[];
}

/**
 * Adds a member or changes one, by email, then updates the tenant policy. A
 * person added before their first sign-in gets a user and a web key now, so
 * the policy can name them; signing in later reaches that same user.
 */
export async function setMember(
  actorId: string,
  org: string,
  input: MemberInput
): Promise<void> {
  await requireAdmin(org, actorId);
  let grants: Grant[];
  try {
    grants = canonicalGrants(input.grants);
  } catch (error) {
    if (error instanceof AuthorityError) {
      throw new HubError(400, 'bad_grants', error.message);
    }
    throw error;
  }
  const email = input.email.trim().toLowerCase();
  if (!emailAllowed(hubEnv(), email)) {
    throw new HubError(
      400,
      'not_allowed',
      `${email} may not sign in to ThadHub`
    );
  }
  let [target] = await db().select().from(user).where(eq(user.email, email));
  if (target === undefined) {
    await db()
      .insert(user)
      .values({
        id: crypto.randomUUID(),
        name: email.split('@')[0] ?? email,
        email,
      })
      .onConflictDoNothing({ target: user.email });
    [target] = await db().select().from(user).where(eq(user.email, email));
  }
  if (target === undefined)
    throw new Error(`could not create a user for ${email}`);
  const targetId = target.id;
  await webDidOf(targetId);
  const isTarget = and(eq(members.org, org), eq(members.userId, targetId));
  const before = await keepingAnAdmin(
    org,
    actorId,
    targetId,
    !input.admin,
    async (tx) => {
      const [previous] = await tx.select().from(members).where(isTarget);
      await tx
        .insert(members)
        .values({ org, userId: targetId, admin: input.admin, grants })
        .onConflictDoUpdate({
          target: [members.org, members.userId],
          set: { admin: input.admin, grants },
        });
      return previous;
    }
  );
  try {
    await syncPolicy(org, actorId);
  } catch (error) {
    // The tenant still enforces the old settings, so the row goes back to
    // them: the page shows what is in force, and saving again retries. Only
    // while the row still holds this save, so a later save that did land is
    // never undone.
    const stillThisSave = and(
      isTarget,
      eq(members.admin, input.admin),
      sql`${members.grants} = ${JSON.stringify(grants)}::jsonb`
    );
    await (before === undefined
      ? db().delete(members).where(stillThisSave)
      : db()
          .update(members)
          .set({ admin: before.admin, grants: before.grants })
          .where(stillThisSave));
    throw error;
  }
  // Their next request gets a credential with the new grants. A narrowed
  // grant already binds the old one, since every use is checked against the
  // current policy.
  await forgetOrgCredentials(org, await sessionIdsOf(target.id));
}

/**
 * Removes a member: revokes every credential their keys hold in the tenant,
 * then drops their keys from the policy. An organization always keeps one
 * admin.
 */
export async function removeMember(
  actorId: string,
  org: string,
  userId: string
): Promise<void> {
  await requireAdmin(org, actorId);
  const target = await membership(org, userId);
  if (target === null) throw notFound();
  if (target.admin) await assertAnotherAdmin(db(), org, userId);
  // Revoke first: if a tenant call fails, the member is still in Postgres and
  // the admin can simply try again.
  const actor = await webKeyOf(actorId);
  const tenant = tenantOf(hubEnv(), org);
  const service = await tenant.did();
  for (const did of await keysOf(userId)) {
    const request = {
      service,
      tenant: org,
      actor: actor.did,
      target: { did },
    };
    unwrap(await tenant.revoke(request, proveRevoke(actor, request)));
  }
  const [row] = await keepingAnAdmin(
    org,
    actorId,
    userId,
    target.admin,
    async (tx) =>
      tx
        .delete(members)
        .where(and(eq(members.org, org), eq(members.userId, userId)))
        .returning()
  );
  try {
    await syncPolicy(org, actorId);
  } catch (error) {
    // The tenant still lists the member's keys, so keep them a member in
    // Postgres too, and the removal stays retryable.
    if (row !== undefined) await db().insert(members).values(row);
    throw error;
  }
  await forgetOrgCredentials(org, await sessionIdsOf(userId));
}

// Postgres's error code, which Drizzle keeps on the error or its cause.
function pgCode(error: unknown): string | undefined {
  const own = (error as { code?: unknown }).code;
  const cause = (error as { cause?: { code?: unknown } }).cause?.code;
  return typeof own === 'string'
    ? own
    : typeof cause === 'string'
      ? cause
      : undefined;
}

// A transaction on the hub's database.
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

async function assertAnotherAdmin(
  q: Pick<Db, 'select'>,
  org: string,
  userId: string
): Promise<void> {
  const admins = await q
    .select({ userId: members.userId })
    .from(members)
    .where(and(eq(members.org, org), eq(members.admin, true)));
  if (!admins.some((a) => a.userId !== userId)) {
    throw new HubError(409, 'last_admin', 'an organization needs an admin');
  }
}

/**
 * Runs a change to one member's row that may take admin away from them,
 * refusing it unless another admin remains. The organization's row is locked
 * first, so two such changes in one organization run one after the other and
 * the second sees what the first did: two admins demoting or removing each
 * other at once leave one of them an admin.
 */
async function keepingAnAdmin<T>(
  org: string,
  actorId: string,
  userId: string,
  losesAdmin: boolean,
  change: (tx: Tx) => Promise<T>
): Promise<T> {
  return db().transaction(async (tx) => {
    await tx
      .select({ handle: organizations.handle })
      .from(organizations)
      .where(eq(organizations.handle, org))
      .for('update');
    // The actor was an admin when the request began; another admin may have
    // demoted them since. Under the lock, that is settled.
    const [actor] = await tx
      .select({ admin: members.admin })
      .from(members)
      .where(and(eq(members.org, org), eq(members.userId, actorId)));
    if (actor?.admin !== true) {
      throw new HubError(403, 'not_an_admin', 'only an admin may do this');
    }
    if (losesAdmin) await assertAnotherAdmin(tx, org, userId);
    return change(tx);
  });
}

/**
 * Makes a member's browsers take a fresh credential on their next request,
 * after their grants changed.
 */
export async function refreshCredentials(
  org: string,
  userId: string
): Promise<void> {
  await forgetOrgCredentials(org, await sessionIdsOf(userId));
}

/** The ids of a user's live web sessions. */
async function sessionIdsOf(userId: string): Promise<string[]> {
  const rows = await db()
    .select({ id: sessions.id })
    .from(sessions)
    .where(eq(sessions.userId, userId));
  return rows.map((r) => r.id);
}

/** Every DID that acts for a user: their web key and their machine keys. */
export async function keysOf(userId: string): Promise<string[]> {
  const web = await db()
    .select({ did: webKeys.did })
    .from(webKeys)
    .where(eq(webKeys.userId, userId));
  const linked = await db()
    .select({ did: linkedKeys.did })
    .from(linkedKeys)
    .where(eq(linkedKeys.userId, userId));
  return [...web, ...linked].map((k) => k.did);
}

/** The policy an organization's members in Postgres call for. */
export async function memberPolicy(org: string) {
  const rows = await db().select().from(members).where(eq(members.org, org));
  const withKeys: MemberKeys[] = [];
  for (const row of rows) {
    withKeys.push({
      admin: row.admin,
      grants: row.grants,
      dids: await keysOf(row.userId),
    });
  }
  return derivePolicy(withKeys);
}

/**
 * Brings the tenant's policy in line with Postgres, signed by the acting
 * admin's web key. Two admins saving at once race on the policy version: the
 * loser rereads every member, including the winner's change, and tries again,
 * up to five times.
 */
export async function syncPolicy(
  org: string,
  actingUserId: string
): Promise<TenantPolicy> {
  const tenant = tenantOf(hubEnv(), org);
  const actor = await webKeyOf(actingUserId);
  const service = await tenant.did();
  for (let attempt = 0; attempt < 5; attempt++) {
    const body = await memberPolicy(org);
    const current = unwrap(await tenant.policy());
    if (current === null) throw new Error(`${org} has no tenant`);
    if (samePolicy(current, body)) return current;
    const change = {
      service,
      tenant: org,
      admin: actor.did,
      expectedVersion: current.version,
      policy: body,
    };
    const outcome = await tenant.changePolicy(
      change,
      proveChangePolicy(actor, change)
    );
    if (outcome.ok) return outcome.value;
    if (outcome.code !== 'conflict') {
      throw new TrustedError(outcome.code, outcome.message);
    }
  }
  throw new HubError(409, 'conflict', 'the policy kept changing; try again');
}

/**
 * Brings every organization a user belongs to in line after their keys
 * changed, signed by the user's own web key where they are an admin and by
 * another admin's otherwise.
 */
export async function syncUserOrgs(userId: string): Promise<void> {
  const mine = await db()
    .select({ org: members.org, admin: members.admin })
    .from(members)
    .where(eq(members.userId, userId));
  for (const { org, admin } of mine) {
    let acting = admin ? userId : undefined;
    if (acting === undefined) {
      const [other] = await db()
        .select({ userId: members.userId })
        .from(members)
        .where(and(eq(members.org, org), eq(members.admin, true)));
      acting = other?.userId;
    }
    if (acting !== undefined) await syncPolicy(org, acting);
  }
}

/** An organization's members with their emails, for its admins. */
export async function listMembers(actorId: string, org: string) {
  const mine = await membership(org, actorId);
  // A member who is not an admin sees the same 404 as a stranger.
  if (mine === null || !mine.admin) throw notFound();
  const rows = await db()
    .select({
      userId: members.userId,
      admin: members.admin,
      grants: members.grants,
      email: user.email,
      name: user.name,
    })
    .from(members)
    .innerJoin(user, eq(user.id, members.userId))
    .where(eq(members.org, org))
    .orderBy(user.email);
  const repos = await db()
    .select({ name: repositories.name })
    .from(repositories)
    .where(eq(repositories.org, org))
    .orderBy(repositories.name);
  return { org, members: rows, repositories: repos.map((r) => r.name) };
}
