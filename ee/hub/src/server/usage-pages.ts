import { repositoryKey } from '@thaddeus.run/migrate';
import { eq, inArray } from 'drizzle-orm';

import { STORAGE_CEILING, tenantOf } from '../trusted/client';
import type { RouteGroup, TransferReport } from '../trusted/usage-meter';
import { db, hubEnv } from './context';
import { linkedKeys, members, repositories, user } from './db/schema';
import { notFound } from './errors';
import { orgLimits } from './limits';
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

/** One key's transfer within a payer's row. */
export interface KeyRow {
  name: string;
  received: number;
  sent: number;
}

/**
 * One payer's transfer over the window: a member with their keys, a removed
 * member, the public reads, or the keys that belong to no user.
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
// the requests per group.
function payerRows(
  report: TransferReport,
  people: readonly { userId: string; email: string }[],
  keys: readonly { did: string; userId: string; machine: string }[]
): PayerRow[] {
  const machine = new Map(keys.map((k) => [k.did, k]));
  const rows = new Map<string, PayerRow>();
  // Every member has a row, the ones who transferred nothing too.
  for (const p of people) {
    rows.set(`user:${p.userId}`, {
      id: `user:${p.userId}`,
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
      row = { id: r.who, ...special, received: 0, sent: 0, keys: [] };
      rows.set(r.who, row);
    }
    row.received += r.received;
    row.sent += r.sent;
    if (row.kind !== 'member' && row.kind !== 'other') continue;
    // A member's linked key by its machine label while it is still linked
    // to them, a key of no user by its DID.
    const linked = machine.get(r.key);
    const keyName =
      row.kind === 'other'
        ? shortDid(r.key)
        : r.key === 'web'
          ? 'browser'
          : linked !== undefined && `user:${linked.userId}` === r.who
            ? linked.machine
            : 'removed key';
    let key = row.keys.find((k) => k.name === keyName);
    if (key === undefined) {
      key = { name: keyName, received: 0, sent: 0 };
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
  return [...rows.values()].sort((a, b) =>
    inOrder(
      order[a.kind] - order[b.kind],
      total(b) - total(a),
      a.name.localeCompare(b.name)
    )
  );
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
