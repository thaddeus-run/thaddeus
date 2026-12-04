import { repositoryKey } from '@thaddeus.run/migrate';
import { and, eq, inArray } from 'drizzle-orm';

import { STORAGE_CEILING, tenantOf } from '../trusted/client';
import type { RouteGroup, TransferReport } from '../trusted/usage-meter';
import { db, hubEnv } from './context';
import {
  linkedKeys,
  members,
  organizations,
  repositories,
  user,
} from './db/schema';
import { notFound } from './errors';
import { orgLimits, userTransferLimit } from './limits';
import { chargeManage, membershipOrMoved } from './orgs';

// What the two usage pages show (spec section 7): an organization's storage
// and transfer for its admins, and a user's own transfer. Each loader reads
// the counts where they are kept, the tenant object and the usage meters,
// and puts names on them from Postgres.

/** One scope of an organization's storage: a repository or its own records. */
export interface StorageRow {
  // The scope: a repository's key digest, or 'org'.
  id: string;
  name: string;
  kind: 'repository' | 'organization' | 'removed';
  bytes: number;
  records: number;
  withdrawn: boolean;
}

/**
 * What a key row is, so the page can say so without reading its name: a
 * machine may be labelled "browser". `browser` is the user's web key,
 * `machine` a key still linked to them, `removed` the keys they unlinked,
 * and `unlinked` a key of no user, named by its DID.
 */
export type KeyKind = 'browser' | 'machine' | 'removed' | 'unlinked';

/** One key's transfer within a payer's row. */
export interface KeyRow {
  name: string;
  kind: KeyKind;
  received: number;
  sent: number;
}

/**
 * One payer's transfer over the window: a member with their keys, a removed
 * member, the public reads, or the keys that belong to no user. `id` is the
 * row's place in the table, so no user ID reaches the browser.
 */
export interface PayerRow {
  id: string;
  name: string;
  kind: 'member' | 'removed' | 'public' | 'other';
  received: number;
  sent: number;
  keys: KeyRow[];
}

/** The requests and bytes of one route group over the window. */
export interface GroupRow {
  group: RouteGroup;
  requests: number;
  received: number;
  sent: number;
}

/** Everything `/:org/settings/usage` shows. */
export interface OrgUsage {
  org: string;
  // When the organization's meter counted its first request, or null.
  since: number | null;
  storage: {
    used: number;
    limit: number;
    // False while rows written before the count are still being sized.
    sized: boolean;
    // The tenant object's SQLite size against the fixed ceiling.
    ceiling: { used: number; limit: number };
    rows: StorageRow[];
  };
  transfer: {
    used: number;
    limit: number;
    // What leaves the window at the next 00:00 UTC, and in how long.
    back: { bytes: number; seconds: number };
    rows: PayerRow[];
  };
  requests: GroupRow[];
}

/**
 * A user's transfer in one organization, or through one key. `id` is the
 * row's place in its table, so no tenant ID or key DID reaches the browser.
 */
export interface MyRow {
  id: string;
  name: string;
  // An organization the user is a member of, or 'another' for the rest; a
  // key by its KeyKind.
  kind: 'organization' | 'another' | KeyKind;
  received: number;
  sent: number;
}

/** Everything `/settings/usage` shows a user about themselves. */
export interface MyUsage {
  // When the user's meter counted their first request, or null.
  since: number | null;
  transfer: {
    used: number;
    limit: number;
    back: { bytes: number; seconds: number };
  };
  byOrganization: MyRow[];
  byKey: MyRow[];
}

// The route groups in the order the page lists them.
export const GROUPS: readonly RouteGroup[] = [
  'read',
  'raw',
  'migrate',
  'machine',
  'manage',
];

/**
 * The usage of the organization `handle`, for one of its admins. Anyone
 * else, a member who is not an admin too, gets the shared 404, as on the
 * other settings pages. A member's request is charged in group `manage`
 * and never refused by a limit.
 */
export async function orgUsage(
  actorId: string,
  handle: string
): Promise<OrgUsage> {
  const mine = await membershipOrMoved(handle, actorId);
  if (mine !== null) await chargeManage(mine.id, actorId);
  if (mine === null || !mine.admin) throw notFound();
  const orgId = mine.id;
  const env = hubEnv();
  const [stored, report, limits, repos, people] = await Promise.all([
    tenantOf(env, orgId).storageUsage(),
    env.USAGE.getByName(`org|${orgId}`).report(),
    orgLimits(orgId),
    db()
      .select({
        name: repositories.name,
        withdrawnAt: repositories.withdrawnAt,
      })
      .from(repositories)
      .where(eq(repositories.orgId, orgId)),
    db()
      .select({ userId: members.userId, email: user.email })
      .from(members)
      .innerJoin(user, eq(user.id, members.userId))
      .where(eq(members.orgId, orgId)),
  ]);
  const keys =
    people.length === 0
      ? []
      : await db()
          .select({
            did: linkedKeys.did,
            userId: linkedKeys.userId,
            machine: linkedKeys.machine,
          })
          .from(linkedKeys)
          .where(
            inArray(
              linkedKeys.userId,
              people.map((p) => p.userId)
            )
          );
  return {
    org: mine.org,
    since: report.since,
    storage: {
      used: stored.bytes,
      limit: limits.storage,
      sized: stored.sized,
      ceiling: { used: stored.databaseSize, limit: STORAGE_CEILING },
      rows: storageRows(stored.scopes, repos),
    },
    transfer: {
      used: report.used,
      limit: limits.transfer,
      back: { bytes: report.backAtMidnight, seconds: report.secondsToMidnight },
      rows: payerRows(report, people, keys),
    },
    requests: groupRows(report),
  };
}

/**
 * The signed-in user's own transfer over the window, against their limit,
 * by organization and by key, from their meter (`user|<id>`). It holds
 * only their requests, so nothing about anyone else is on the page. An
 * organization is named by its current handle only while the user is a
 * member of it. Any other, one whose public repository they read, one they
 * left or one that no longer exists, is "another organization", and those
 * share one row, so nobody outside an organization learns its handle after
 * a rename. A key is "browser", its machine label while it is linked to
 * this user, or "removed key". No tenant ID, user ID or key DID is in what
 * this answers. Not charged: /settings belongs to no organization.
 */
export async function myUsage(userId: string): Promise<MyUsage> {
  const env = hubEnv();
  const [report, limit, keys] = await Promise.all([
    env.USAGE.getByName(`user|${userId}`).report(),
    userTransferLimit(userId),
    db()
      .select({ did: linkedKeys.did, machine: linkedKeys.machine })
      .from(linkedKeys)
      .where(eq(linkedKeys.userId, userId)),
  ]);
  const tenants = [
    ...new Set(
      report.rows
        .map((r) => r.who)
        .filter((who) => who.startsWith('org:'))
        .map((who) => who.slice('org:'.length))
    ),
  ];
  const mine =
    tenants.length === 0
      ? []
      : await db()
          .select({ id: organizations.id, handle: organizations.handle })
          .from(members)
          .innerJoin(organizations, eq(organizations.id, members.orgId))
          .where(
            and(eq(members.userId, userId), inArray(members.orgId, tenants))
          );
  const handle = new Map(mine.map((o) => [o.id, o.handle]));
  const machine = new Map(keys.map((k) => [k.did, k.machine]));
  return {
    since: report.since,
    transfer: {
      used: report.used,
      limit,
      back: { bytes: report.backAtMidnight, seconds: report.secondsToMidnight },
    },
    byOrganization: sumBy(report, (r) => {
      const name = handle.get(r.who.slice('org:'.length));
      return name === undefined
        ? ['another', 'another organization', 'another']
        : [r.who, name, 'organization'];
    }),
    byKey: sumBy(report, (r) => {
      if (r.key === 'web') return [r.key, 'browser', 'browser'];
      const label = machine.get(r.key);
      return label === undefined
        ? [r.key, 'removed key', 'removed']
        : [r.key, label, 'machine'];
    }),
  };
}

// Sums a meter's rows into one row per group that `label` gives a row, with
// the name and kind it gives, largest first. The group stays here; each
// row's id is its place in the answer.
function sumBy(
  report: TransferReport,
  label: (
    row: TransferReport['rows'][number]
  ) => [string, string, MyRow['kind']]
): MyRow[] {
  const rows = new Map<string, Omit<MyRow, 'id'>>();
  for (const r of report.rows) {
    const [group, name, kind] = label(r);
    const row = rows.get(group) ?? { name, kind, received: 0, sent: 0 };
    row.received += r.received;
    row.sent += r.sent;
    rows.set(group, row);
  }
  return [...rows.values()]
    .sort((a, b) =>
      inOrder(
        b.received + b.sent - a.received - a.sent,
        a.name.localeCompare(b.name)
      )
    )
    .map((row, i) => ({ id: String(i), ...row }));
}

// Names each storage scope: the repository whose key digest it is, with
// whether it was withdrawn; 'org' is the organization's own records; a
// digest no repository row has any more is a removed repository. Largest
// first.
function storageRows(
  scopes: readonly { scope: string; bytes: number; records: number }[],
  repos: readonly { name: string; withdrawnAt: Date | null }[]
): StorageRow[] {
  const byDigest = new Map(repos.map((r) => [repositoryKey(r.name), r]));
  return scopes
    .map(({ scope, bytes, records }): StorageRow => {
      if (scope === 'org') {
        return {
          id: scope,
          name: 'Organization records',
          kind: 'organization',
          bytes,
          records,
          withdrawn: false,
        };
      }
      const repo = byDigest.get(scope);
      return repo === undefined
        ? {
            id: scope,
            name: 'removed repository',
            kind: 'removed',
            bytes,
            records,
            withdrawn: false,
          }
        : {
            id: scope,
            name: repo.name,
            kind: 'repository',
            bytes,
            records,
            withdrawn: repo.withdrawnAt !== null,
          };
    })
    .sort((a, b) => inOrder(b.bytes - a.bytes, a.name.localeCompare(b.name)));
}

// Sums the meter's rows per payer and key and names them, as the members
// page names people: every current member by email, with their browser and
// linked machines; a payer who is no longer a member as "removed member",
// without their keys; then the public reads and the keys of no user.
// Requests that failed authentication are left out here, and counted in
// the requests per group. Rows are found by payer here, and each row's id
// is its place in the answer, so no user ID leaves this function.
function payerRows(
  report: TransferReport,
  people: readonly { userId: string; email: string }[],
  keys: readonly { did: string; userId: string; machine: string }[]
): PayerRow[] {
  const machine = new Map(keys.map((k) => [k.did, k]));
  const rows = new Map<string, Omit<PayerRow, 'id'>>();
  // Each payer's key rows by the key itself, since two machines may share a
  // label and a machine may be labelled "browser". The key never leaves
  // this function; a row shows only its name.
  const keyRows = new Map<string, Map<string, PayerRow['keys'][number]>>();
  // Every member has a row, the ones who transferred nothing too.
  for (const p of people) {
    rows.set(`user:${p.userId}`, {
      name: p.email,
      kind: 'member',
      received: 0,
      sent: 0,
      keys: [],
    });
  }
  for (const r of report.rows) {
    if (r.who === 'none') continue;
    let row = rows.get(r.who);
    if (row === undefined) {
      const special =
        r.who === 'public'
          ? { name: 'Public reads', kind: 'public' as const }
          : r.who === 'other'
            ? { name: 'Other keys', kind: 'other' as const }
            : { name: 'removed member', kind: 'removed' as const };
      row = { ...special, received: 0, sent: 0, keys: [] };
      rows.set(r.who, row);
    }
    row.received += r.received;
    row.sent += r.sent;
    if (row.kind !== 'member' && row.kind !== 'other') continue;
    // A member's linked key by its machine label while it is still linked
    // to them, a key of no user by its DID.
    const linked = machine.get(r.key);
    const theirs =
      linked !== undefined && `user:${linked.userId}` === r.who
        ? linked
        : undefined;
    // A member's key that is no longer linked to them. Told by the link,
    // not by the name: a machine may be labelled "removed key".
    const removed =
      row.kind === 'member' && r.key !== 'web' && theirs === undefined;
    const keyKind: KeyKind =
      row.kind === 'other'
        ? 'unlinked'
        : r.key === 'web'
          ? 'browser'
          : removed
            ? 'removed'
            : 'machine';
    const keyName =
      keyKind === 'unlinked'
        ? shortDid(r.key)
        : keyKind === 'browser'
          ? 'browser'
          : (theirs?.machine ?? 'removed key');
    const mine = keyRows.get(r.who) ?? new Map();
    keyRows.set(r.who, mine);
    // A member's removed keys share one row; every other key has its own.
    const identity = removed ? '' : r.key;
    let key = mine.get(identity);
    if (key === undefined) {
      key = { name: keyName, kind: keyKind, received: 0, sent: 0 };
      mine.set(identity, key);
      row.keys.push(key);
    }
    key.received += r.received;
    key.sent += r.sent;
  }
  const total = (r: { received: number; sent: number }) => r.received + r.sent;
  const order = { member: 0, removed: 1, public: 2, other: 3 };
  for (const row of rows.values()) {
    row.keys.sort((a, b) =>
      inOrder(total(b) - total(a), a.name.localeCompare(b.name))
    );
  }
  return [...rows.values()]
    .sort((a, b) =>
      inOrder(
        order[a.kind] - order[b.kind],
        total(b) - total(a),
        a.name.localeCompare(b.name)
      )
    )
    .map((row, i) => ({ id: String(i), ...row }));
}

// The requests and bytes per route group, every group listed, the ones
// that failed authentication and the public reads too.
export function groupRows(report: TransferReport): GroupRow[] {
  return GROUPS.map((group) => {
    const row: GroupRow = { group, requests: 0, received: 0, sent: 0 };
    for (const r of report.rows) {
      if (r.group !== group) continue;
      row.requests += r.requests;
      row.received += r.received;
      row.sent += r.sent;
    }
    return row;
  });
}

// A sort comparison over several keys: the first that differs decides.
function inOrder(...comparisons: number[]): number {
  return comparisons.find((c) => c !== 0) ?? 0;
}

// A key's DID cut to its start and end, as the keys page shows one.
function shortDid(did: string): string {
  return did.length > 24 ? `${did.slice(0, 14)}…${did.slice(-6)}` : did;
}
