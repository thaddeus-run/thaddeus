import {
  AuthorityError,
  canonicalGrants,
  type Grant,
  proveChangePolicy,
  proveRevoke,
  type TenantPolicy,
} from '@thaddeus.run/authority';
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';

import { tenantOf, TrustedError, unwrap } from '../trusted/client';
import { emailAllowed } from './auth';
import { forgetOrgCredentials } from './authorize';
import { type Db, db, hubEnv } from './context';
import {
  linkedKeys,
  members,
  organizations,
  publicReaders,
  repositories,
  retiredHandles,
  session as sessions,
  user,
  webKeys,
} from './db/schema';
import { HubError, notFound, OrgMoved } from './errors';
import { derivePolicy, type MemberKeys, samePolicy } from './policy';
import { publicReaderOf } from './public-reader';
import { charge } from './usage';
import { webDidOf, webKeyOf } from './web-key';

// An organization handle is the first part of every repository address, so
// it is short, lowercase and URL-safe.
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

// Refuses a handle an organization may not take, whether new or renamed.
function assertHandle(handle: string): void {
  if (!HANDLE.test(handle) || RESERVED.has(handle)) {
    throw new HubError(
      400,
      'bad_handle',
      'a handle is 1 to 39 lowercase letters, digits or dashes, starting with a letter or digit'
    );
  }
}

// The refusal for a handle another organization has now or used to have.
function handleTaken(handle: string): HubError {
  return new HubError(409, 'handle_taken', `${handle} is taken`);
}

// A tenant ID: `org-` and 36 lowercase hex characters from 18 random bytes.
// At 40 characters it is longer than any handle, so it never equals a handle
// or the ID of an organization made before tenant IDs, which is a handle.
export const TENANT_ID = /^org-[0-9a-f]{36}$/;

/** A new, random tenant ID. */
export function newTenantId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  return `org-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

// An organization: its tenant ID, which never changes, and its current
// handle.
export interface Org {
  readonly id: string;
  readonly handle: string;
  readonly name: string;
}

// A tenant name as the authority takes it: a handle-shaped legacy ID or an
// `org-` ID. A slot that only ever holds the object's own tenant is matched
// with this, so text a caller sent elsewhere in the message cannot move it.
const TENANT_NAME = '[a-z0-9][a-z0-9-]*';

// Every refusal a tenant object can return that names a tenant, as a
// pattern for the whole message and a function that writes the message
// again with each tenant slot passed through `name`. They come from
// `packages/authority/src/authority.ts`, `ee/hub/src/trusted/tenant-object.ts`
// and `packages/migrate/src/migrator.ts`; a change to one of those messages
// belongs here too.
const TENANT_REFUSALS: readonly {
  readonly pattern: RegExp;
  readonly show: (
    name: (tenant: string) => string,
    ...parts: string[]
  ) => string;
}[] = [
  {
    pattern: new RegExp(`^this object serves (${TENANT_NAME}), not (.*)$`, 's'),
    show: (name, own, sent) =>
      `this object serves ${name(own)}, not ${name(sent)}`,
  },
  {
    pattern: new RegExp(
      `^the credential is for (.*), not (${TENANT_NAME})$`,
      's'
    ),
    show: (name, held, own) =>
      `the credential is for ${name(held)}, not ${name(own)}`,
  },
  {
    pattern: new RegExp(`^(.*) holds nothing in (${TENANT_NAME})$`, 's'),
    show: (name, did, own) => `${did} holds nothing in ${name(own)}`,
  },
  {
    pattern: new RegExp(`^(.*) does not administer (${TENANT_NAME})$`, 's'),
    show: (name, did, own) => `${did} does not administer ${name(own)}`,
  },
  {
    pattern: /^no tenant named (.*)$/s,
    show: (name, tenant) => `no tenant named ${name(tenant)}`,
  },
  {
    pattern: new RegExp(
      `^the consent is for ([^/]*)/(.*), not (${TENANT_NAME})/([^/]*)$`,
      's'
    ),
    show: (name, theirs, repo, own, ownRepo) =>
      `the consent is for ${name(theirs)}/${repo}, not ${name(own)}/${ownRepo}`,
  },
  {
    pattern: new RegExp(
      `^the record at (migrate|trusted)/(${TENANT_NAME})/(.*) does not decode$`,
      's'
    ),
    show: (name, area, own, rest) =>
      `the record at ${area}/${name(own)}/${rest} does not decode`,
  },
  {
    pattern: new RegExp(`^(${TENANT_NAME}) already exists$`, 's'),
    show: (name, own) => `${name(own)} already exists`,
  },
];

/**
 * A tenant object names its tenant in some refusal messages, and an
 * organization's tenant is its tenant ID, which nothing shows a person. The
 * hub calls this before it passes such a message to a browser or a machine.
 * When the whole message is one of the refusals above, each tenant slot
 * shows the handle of the organization in `orgs` whose ID it holds, whatever
 * the ID's shape, and "another organization" for anything else, including
 * text the caller sent. The ID of an organization made before tenant IDs is
 * a handle it once had, so it must never reach a reader who does not know
 * it. A message that matches none of them keeps every word but `org-` IDs:
 * one of an organization in `orgs` becomes its handle and any other becomes
 * "another organization". A legacy ID is never looked for as a word there,
 * because it can be `key` or `in`, which also occur inside a DID or a
 * sentence.
 */
export function withHandles(
  message: string,
  orgs: readonly Pick<Org, 'id' | 'handle'>[]
): string {
  const name = (tenant: string): string =>
    orgs.find((o) => o.id === tenant)?.handle ?? 'another organization';
  for (const { pattern, show } of TENANT_REFUSALS) {
    const match = pattern.exec(message);
    if (match !== null) return show(name, ...match.slice(1));
  }
  let shown = message;
  for (const { id, handle } of orgs) {
    if (!TENANT_ID.test(id)) continue;
    shown = shown.replace(
      new RegExp(`(?<![a-z0-9-])${id}(?![a-z0-9-])`, 'g'),
      handle
    );
  }
  return shown.replace(
    /(?<![a-z0-9-])org-[0-9a-f]{36}(?![a-z0-9-])/g,
    'another organization'
  );
}

/** The tenant ID and handle of each organization a user belongs to. */
export async function orgsOf(
  userId: string
): Promise<Pick<Org, 'id' | 'handle'>[]> {
  return db()
    .select({ id: organizations.id, handle: organizations.handle })
    .from(members)
    .innerJoin(organizations, eq(organizations.id, members.orgId))
    .where(eq(members.userId, userId));
}

/** The organization whose current handle this is, or null. */
export async function findOrg(handle: string): Promise<Org | null> {
  const [row] = await db()
    .select({
      id: organizations.id,
      handle: organizations.handle,
      name: organizations.name,
    })
    .from(organizations)
    .where(eq(organizations.handle, handle));
  return row ?? null;
}

// A user's place in one organization. `id` is the tenant ID; `org` is the
// current handle, the one to show.
export interface Membership {
  readonly id: string;
  readonly org: string;
  readonly name: string;
  readonly admin: boolean;
  readonly grants: readonly Grant[];
}

/**
 * Read each membership and its directory in one snapshot. An admin can
 * manage every served repository. Workspace links always need a personal
 * read grant, even when the repository is public. A symbol-only grant
 * cannot authorize the file reads these views make.
 *
 * Keep the grants in Postgres. They can name excluded paths, and neither
 * the directory nor its callers need the original migration source.
 */
export async function myOrganizations(userId: string) {
  return db()
    .select({
      org: organizations.handle,
      name: organizations.name,
      admin: members.admin,
      repositories: sql<{ name: string; read: boolean }[]>`(
        select coalesce(jsonb_agg(jsonb_build_object(
          'name', ${repositories.name}, 'read', readable.repo is not null
        ) order by ${repositories.name}), '[]'::jsonb)
        from ${repositories}
        left join (
          select distinct g->>'repo' as repo
          from jsonb_array_elements(${members.grants}) g
          where g->'scopes' ? 'read' and not (g ? 'symbols')
        ) readable on readable.repo = ${repositories.name}
        where ${repositories.orgId} = ${members.orgId} and ${served}
          and (${members.admin} or readable.repo is not null)
      )`,
    })
    .from(members)
    .innerJoin(organizations, eq(organizations.id, members.orgId))
    .where(eq(members.userId, userId))
    .orderBy(organizations.handle);
}

/** The user's membership in the organization with this handle, or null. */
export async function membership(
  handle: string,
  userId: string
): Promise<Membership | null> {
  const [row] = await db()
    .select({
      id: organizations.id,
      org: organizations.handle,
      admin: members.admin,
      grants: members.grants,
      name: organizations.name,
    })
    .from(members)
    .innerJoin(organizations, eq(organizations.id, members.orgId))
    .where(and(eq(organizations.handle, handle), eq(members.userId, userId)));
  return row ?? null;
}

/**
 * The tenant ID and current handle of the organization that used to have
 * `handle`, if the user is a member of it, otherwise null. Both come from one
 * row, so a rename in between cannot split them. Only a member learns where
 * an organization went: to anyone else an old handle is one that never
 * existed.
 */
export async function movedTo(
  handle: string,
  userId: string
): Promise<Pick<Org, 'id' | 'handle'> | null> {
  const [row] = await db()
    .select({ id: organizations.id, handle: organizations.handle })
    .from(retiredHandles)
    .innerJoin(organizations, eq(organizations.id, retiredHandles.orgId))
    .innerJoin(
      members,
      and(eq(members.orgId, retiredHandles.orgId), eq(members.userId, userId))
    )
    .where(eq(retiredHandles.handle, handle));
  return row ?? null;
}

/**
 * The user's membership by the handle in a browser's URL. When no
 * organization has that handle now but one of the user's used to, this
 * throws OrgMoved with the current handle, so the request can be sent
 * there. A member under a current handle costs one query, as with
 * membership. A signed-in non-member costs a second one whatever the
 * handle, so the count does not tell a retired handle from one that never
 * existed.
 */
export async function membershipOrMoved(
  handle: string,
  userId: string
): Promise<Membership | null> {
  const mine = await membership(handle, userId);
  if (mine !== null) return mine;
  const moved = await movedTo(handle, userId);
  if (moved !== null) throw new OrgMoved(moved.handle);
  return null;
}

/**
 * Charges a request to an organization's settings or its API to the member
 * who made it, in route group `manage`. A transfer limit never refuses one.
 */
export async function chargeManage(
  orgId: string,
  userId: string
): Promise<void> {
  await charge({
    orgId,
    who: 'member',
    userId,
    group: 'manage',
    limited: false,
  });
}

// The admin's membership. The 404 for anyone outside the organization, 403
// for a member who is not an admin. A member's request is counted.
async function requireAdmin(
  handle: string,
  userId: string
): Promise<Membership> {
  const mine = await membershipOrMoved(handle, userId);
  if (mine === null) throw notFound();
  await chargeManage(mine.id, userId);
  if (!mine.admin) {
    throw new HubError(403, 'not_an_admin', 'only an admin may do this');
  }
  return mine;
}

// The tenant ID the next organization gets instead of a random one. Only the
// /__test/ hooks set it, so a test can make the tenant object behind a new
// organization fail before the organization exists. Undefined otherwise.
let testTenantId: string | undefined;

/** Gives the next organization this isolate creates `id`. Tests use it. */
export function useTenantIdNext(id: string): void {
  testTenantId = id;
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
  assertHandle(handle);
  const did = await webDidOf(userId);
  // Every try draws a fresh ID, so a retry never meets the tenant of the try
  // before it.
  const id = testTenantId ?? newTenantId();
  testTenantId = undefined;
  try {
    await db().transaction(async (tx) => {
      await tx.insert(organizations).values({
        id,
        handle,
        name: name.trim() === '' ? handle : name.trim(),
        createdBy: userId,
      });
      // A handle another organization used to have stays with it. Read
      // after the insert: an organization renaming away from this handle
      // right now still holds it in the unique index, so the insert waits
      // until that rename commits, and this read then sees the handle it
      // retired.
      if (await isRetired(tx, handle)) throw handleTaken(handle);
      await tx
        .insert(members)
        .values({ orgId: id, userId, admin: true, grants: [] });
    });
  } catch (error) {
    if (pgCode(error) === '23505') throw handleTaken(handle);
    throw error;
  }
  // Any failure here, refused or thrown, removes the rows again, so the
  // handle is free to try once more, and the next try draws a new ID. A try
  // whose answer was lost on the way back may have created its tenant all
  // the same; that tenant object stays behind with only its first policy,
  // and nothing points at it.
  let outcome: Awaited<ReturnType<ReturnType<typeof tenantOf>['createTenant']>>;
  try {
    outcome = await tenantOf(hubEnv(), id).createTenant(
      derivePolicy([{ admin: true, grants: [], dids: [did] }])
    );
  } catch (error) {
    await db().delete(organizations).where(eq(organizations.id, id));
    throw error;
  }
  if (!outcome.ok) {
    await db().delete(organizations).where(eq(organizations.id, id));
    // A tenant already under this ID means the random ID collided with
    // one in use. The handle is free, and the next try draws a new ID.
    if (outcome.code === 'tenant_exists') {
      throw new TrustedError(
        outcome.code,
        `${handle} could not be created; try again`
      );
    }
    // The rows are gone, so the browser's route cannot look this
    // organization up to name it by handle; name it here. A HubError, so
    // the route sends this message as it is and does not rewrite it again.
    throw new HubError(
      500,
      outcome.code,
      withHandles(outcome.message, [{ id, handle }])
    );
  }
}

/**
 * Gives an organization a new handle, for one of its admins, and answers the
 * handle now in force. The tenant ID stays, so nothing in the tenant object
 * changes and it is not called. The old handle is retired: it stays with
 * this organization, which may take it back, and sends its members to the
 * new one.
 */
export async function renameOrg(
  actorId: string,
  handle: string,
  next: string
): Promise<string> {
  const { id: orgId, org: now } = await requireAdmin(handle, actorId);
  assertHandle(next);
  if (next === now) return next;
  try {
    await db().transaction(async (tx) => {
      // The lock orders this after any other change to the organization,
      // and the handle read under it is the one this rename retires, even
      // if another admin renamed it since the request began.
      const [locked] = await tx
        .select({ handle: organizations.handle })
        .from(organizations)
        .where(eq(organizations.id, orgId))
        .for('update');
      if (locked === undefined) throw notFound();
      const [actor] = await tx
        .select({ admin: members.admin })
        .from(members)
        .where(and(eq(members.orgId, orgId), eq(members.userId, actorId)));
      if (actor?.admin !== true) {
        throw new HubError(403, 'not_an_admin', 'only an admin may do this');
      }
      if (locked.handle === next) return;
      // The write comes before the read of retired handles. The unique index
      // makes two transactions that touch one handle wait for each other,
      // so the read below sees what the other one committed.
      await tx
        .update(organizations)
        .set({ handle: next })
        .where(eq(organizations.id, orgId));
      // Taking back one of its own old handles.
      await tx
        .delete(retiredHandles)
        .where(
          and(eq(retiredHandles.handle, next), eq(retiredHandles.orgId, orgId))
        );
      if (await isRetired(tx, next)) throw handleTaken(next);
      await tx.insert(retiredHandles).values({ handle: locked.handle, orgId });
    });
  } catch (error) {
    // 23505: another organization has the handle. 40P01: two organizations
    // swapping handles at once deadlock on the unique index, and Postgres
    // ends one of them; each wanted the handle the other has.
    const code = pgCode(error);
    if (code === '23505' || code === '40P01') throw handleTaken(next);
    throw error;
  }
  return next;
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
  handle: string,
  input: MemberInput
): Promise<void> {
  const { id: orgId } = await requireAdmin(handle, actorId);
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
  const isTarget = and(eq(members.orgId, orgId), eq(members.userId, targetId));
  const before = await keepingAnAdmin(
    orgId,
    actorId,
    targetId,
    !input.admin,
    async (tx) => {
      const [previous] = await tx.select().from(members).where(isTarget);
      await tx
        .insert(members)
        .values({ orgId, userId: targetId, admin: input.admin, grants })
        .onConflictDoUpdate({
          target: [members.orgId, members.userId],
          set: { admin: input.admin, grants },
        });
      return previous;
    }
  );
  try {
    await syncPolicy(orgId, actorId);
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
  await forgetOrgCredentials(orgId, await sessionIdsOf(target.id));
}

/**
 * Removes a member: revokes every credential their keys hold in the tenant,
 * then drops their keys from the policy. An organization always keeps one
 * admin.
 */
export async function removeMember(
  actorId: string,
  handle: string,
  userId: string
): Promise<void> {
  const { id: orgId } = await requireAdmin(handle, actorId);
  const [target] = await db()
    .select({ admin: members.admin })
    .from(members)
    .where(and(eq(members.orgId, orgId), eq(members.userId, userId)));
  if (target === undefined) throw notFound();
  if (target.admin) await assertAnotherAdmin(db(), orgId, userId);
  // Revoke first: if a tenant call fails, the member is still in Postgres and
  // the admin can simply try again.
  const actor = await webKeyOf(actorId);
  const tenant = tenantOf(hubEnv(), orgId);
  const service = await tenant.did();
  for (const did of await keysOf(userId)) {
    const request = {
      service,
      tenant: orgId,
      actor: actor.did,
      target: { did },
    };
    unwrap(await tenant.revoke(request, proveRevoke(actor, request)));
  }
  const [row] = await keepingAnAdmin(
    orgId,
    actorId,
    userId,
    target.admin,
    async (tx) =>
      tx
        .delete(members)
        .where(and(eq(members.orgId, orgId), eq(members.userId, userId)))
        .returning()
  );
  try {
    await syncPolicy(orgId, actorId);
  } catch (error) {
    // The tenant still lists the member's keys, so keep them a member in
    // Postgres too, and the removal stays retryable.
    if (row !== undefined) await db().insert(members).values(row);
    throw error;
  }
  await forgetOrgCredentials(orgId, await sessionIdsOf(userId));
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

// Whether `handle` is one an organization used to have.
async function isRetired(
  q: Pick<Db, 'select'>,
  handle: string
): Promise<boolean> {
  const rows = await q
    .select({ handle: retiredHandles.handle })
    .from(retiredHandles)
    .where(eq(retiredHandles.handle, handle));
  return rows.length > 0;
}

async function assertAnotherAdmin(
  q: Pick<Db, 'select'>,
  orgId: string,
  userId: string
): Promise<void> {
  const admins = await q
    .select({ userId: members.userId })
    .from(members)
    .where(and(eq(members.orgId, orgId), eq(members.admin, true)));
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
  orgId: string,
  actorId: string,
  userId: string,
  losesAdmin: boolean,
  change: (tx: Tx) => Promise<T>
): Promise<T> {
  return db().transaction(async (tx) => {
    await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .for('update');
    // The actor was an admin when the request began; another admin may have
    // demoted them since. Under the lock, that is settled.
    const [actor] = await tx
      .select({ admin: members.admin })
      .from(members)
      .where(and(eq(members.orgId, orgId), eq(members.userId, actorId)));
    if (actor?.admin !== true) {
      throw new HubError(403, 'not_an_admin', 'only an admin may do this');
    }
    if (losesAdmin) await assertAnotherAdmin(tx, orgId, userId);
    return change(tx);
  });
}

/**
 * Makes a member's browsers take a fresh credential on their next request,
 * after their grants changed.
 */
export async function refreshCredentials(
  orgId: string,
  userId: string
): Promise<void> {
  await forgetOrgCredentials(orgId, await sessionIdsOf(userId));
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

// A repository the hub serves: cut over and not withdrawn.
export const served = and(
  isNotNull(repositories.cutoverAt),
  isNull(repositories.withdrawnAt)
);

// The public reader is a worker too, but only repository visibility may
// grant or remove it. Its DID stays reserved even with no public repos.
export async function publicReaderDid(orgId: string) {
  const [reader] = await db()
    .select({ did: publicReaders.did })
    .from(publicReaders)
    .where(eq(publicReaders.orgId, orgId));
  return reader?.did;
}

/**
 * The policy Postgres calls for: an organization's members with their keys
 * and grants, and its public reader with read on each repository that is
 * public now.
 */
export async function memberPolicy(orgId: string) {
  const rows = await db()
    .select()
    .from(members)
    .where(eq(members.orgId, orgId));
  const withKeys: MemberKeys[] = [];
  for (const row of rows) {
    withKeys.push({
      admin: row.admin,
      grants: row.grants,
      dids: await keysOf(row.userId),
    });
  }
  const open = await db()
    .select({ name: repositories.name })
    .from(repositories)
    .where(
      and(
        eq(repositories.orgId, orgId),
        isNotNull(repositories.publicAt),
        served
      )
    );
  if (open.length === 0) return derivePolicy(withKeys);
  const reader = await publicReaderOf(orgId, { create: true });
  if (reader === null) throw new Error(`no public reader key for ${orgId}`);
  return derivePolicy(withKeys, {
    did: reader.did,
    repos: open.map((r) => r.name),
  });
}

/**
 * Makes a repository public or private, for an admin of its organization,
 * then updates the tenant policy: public adds the organization's public
 * reader with read over the repository, private takes that grant away.
 * Saying what already holds changes no row and still brings the policy in
 * line.
 *
 * If the policy cannot be updated, a repository that was to become public
 * goes back to private, so the page never calls public what the tenant
 * refuses. One that was to become private stays private here: the hub stops
 * reading it for outsiders at once, and the next policy update drops the
 * grant.
 */
export async function setRepoVisibility(
  actorId: string,
  handle: string,
  repo: string,
  isPublic: boolean
): Promise<void> {
  const { id: orgId } = await requireAdmin(handle, actorId);
  const isRepo = and(
    eq(repositories.orgId, orgId),
    eq(repositories.name, repo),
    served
  );
  const [row] = await db()
    .select({ publicAt: repositories.publicAt })
    .from(repositories)
    .where(isRepo);
  if (row === undefined) throw notFound();
  if ((row.publicAt !== null) === isPublic) {
    await syncPolicy(orgId, actorId);
    return;
  }
  const publicAt = isPublic ? new Date() : null;
  await db().update(repositories).set({ publicAt }).where(isRepo);
  try {
    await syncPolicy(orgId, actorId);
  } catch (error) {
    if (publicAt !== null) {
      // Only while the row still holds this save.
      await db()
        .update(repositories)
        .set({ publicAt: null })
        .where(and(isRepo, eq(repositories.publicAt, publicAt)));
    }
    throw error;
  }
}

/**
 * Brings the tenant's policy in line with Postgres, signed by the acting
 * admin's web key, and answers the policy in force once the two agree.
 *
 * Several saves can run this at once. Each round reads the policy version
 * first and Postgres after it, so a body is never older than the version it
 * names, and a save that publishes in between makes this one conflict and
 * derive again. After a publish that went through, it looks again instead of
 * returning. Another save may have changed Postgres back to what the policy
 * already said, found nothing to do and left the version alone, and the body
 * just published would then be stale with nobody left to notice. Whoever
 * published last checks last, so once the saves stop, the policy matches
 * Postgres.
 *
 * Five conflicts, or twenty rounds in all, end it with 409. Once this call
 * has published, though, its caller's save is in force in the tenant, so
 * nothing that goes wrong in a later round fails it: the caller would undo
 * in Postgres what the tenant already enforces. It answers the policy it
 * published, and whoever is still publishing does the checking.
 */
export async function syncPolicy(
  orgId: string,
  actingUserId: string
): Promise<TenantPolicy> {
  const tenant = tenantOf(hubEnv(), orgId);
  const actor = await webKeyOf(actingUserId);
  const service = await tenant.did();
  let published: TenantPolicy | undefined;
  let conflicts = 0;
  try {
    for (let round = 0; round < 20 && conflicts < 5; round++) {
      const current = unwrap(await tenant.policy());
      if (current === null) throw new Error(`${orgId} has no tenant`);
      const people = await memberPolicy(orgId);
      // Hub derives people and the public reader from Postgres. Keep the
      // signed agent and worker entries from this exact policy version.
      const reader = await publicReaderDid(orgId);
      const agents = current.members.filter(
        (m) => m.kind !== 'human' && m.subject !== reader
      );
      // A linked machine can already be a worker. End its old credentials
      // before it changes kind, so they cannot inherit the person's access.
      const humans = new Set(people.members.map((m) => m.subject));
      const members = [...people.members];
      for (const agent of agents) {
        if (!humans.has(agent.subject)) members.push(agent);
        else {
          const request = {
            service,
            tenant: orgId,
            actor: actor.did,
            target: { did: agent.subject },
          };
          unwrap(await tenant.revoke(request, proveRevoke(actor, request)));
        }
      }
      const body = { ...people, members };
      if (samePolicy(current, body)) return current;
      const change = {
        service,
        tenant: orgId,
        admin: actor.did,
        expectedVersion: current.version,
        // A grant edit must not erase the view's review and check requirements.
        policy: { ...body, landing: current.landing },
      };
      const outcome = await tenant.changePolicy(
        change,
        proveChangePolicy(actor, change)
      );
      if (outcome.ok) {
        published = outcome.value;
      } else if (outcome.code === 'conflict') {
        conflicts++;
      } else {
        throw new TrustedError(outcome.code, outcome.message);
      }
    }
    throw new HubError(409, 'conflict', 'the policy kept changing; try again');
  } catch (error) {
    if (published === undefined) throw error;
    console.error(
      `could not confirm the policy of ${orgId} after publishing version ${published.version}`,
      error
    );
    return published;
  }
}

/**
 * Brings every organization a user belongs to in line after their keys
 * changed, signed by the user's own web key where they are an admin and by
 * another admin's otherwise.
 */
export async function syncUserOrgs(userId: string): Promise<void> {
  const mine = await db()
    .select({ orgId: members.orgId, admin: members.admin })
    .from(members)
    .where(eq(members.userId, userId));
  for (const { orgId, admin } of mine) {
    let acting = admin ? userId : undefined;
    if (acting === undefined) {
      const [other] = await db()
        .select({ userId: members.userId })
        .from(members)
        .where(and(eq(members.orgId, orgId), eq(members.admin, true)));
      acting = other?.userId;
    }
    if (acting !== undefined) await syncPolicy(orgId, acting);
  }
}

/**
 * An organization's members with their emails, for its admins. `org` in the
 * answer is the handle.
 */
export async function listMembers(actorId: string, handle: string) {
  const mine = await membershipOrMoved(handle, actorId);
  if (mine !== null) await chargeManage(mine.id, actorId);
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
    .where(eq(members.orgId, mine.id))
    .orderBy(user.email);
  const repos = await db()
    .select({ name: repositories.name })
    .from(repositories)
    .where(eq(repositories.orgId, mine.id))
    .orderBy(repositories.name);
  return {
    org: mine.org,
    members: rows,
    repositories: repos.map((r) => r.name),
  };
}

/**
 * An organization's handle and name, for its admins, so the settings page
 * can show them. A member who is not an admin sees the same 404 as a
 * stranger, as on the members page.
 */
export async function orgSettings(
  actorId: string,
  handle: string
): Promise<{ org: string; name: string }> {
  const mine = await membershipOrMoved(handle, actorId);
  if (mine !== null) await chargeManage(mine.id, actorId);
  if (mine === null || !mine.admin) throw notFound();
  return { org: mine.org, name: mine.name };
}
