import type { Identity } from '@thaddeus.run/identity';
import postgres from 'postgres';

import {
  HubClient,
  type HubMigration,
  PREPARE_DOMAIN,
  signBody,
} from '../../../../packages/cli/src/hub-client';
import type { Dev } from './dev';
import { tenantIdOf } from './hub';
import { call } from './trusted';

// Helpers for the usage tests: what a tenant object counts, and the test
// hooks that put it in a state to count from.

/** One tenant object's storage count, as `TenantObject.storageUsage` gives it. */
export interface Usage {
  readonly sized: boolean;
  readonly bytes: number;
  readonly records: number;
  readonly scopes: { scope: string; bytes: number; records: number }[];
  readonly databaseSize: number;
}

/** The storage count of the tenant object named `tenant`. */
export function usage(dev: Dev, tenant: string): Promise<Usage> {
  return call<Usage>(dev, tenant, 'storageUsage');
}

/** Posts to the test hook at /__test/<path> and expects 200. */
export async function hook(dev: Dev, path: string): Promise<void> {
  const res = await fetch(`${dev.base}/__test/${path}`, { method: 'POST' });
  if (res.status !== 200) {
    throw new Error(
      `/__test/${path} answered ${res.status}: ${await res.text()}`
    );
  }
}

/**
 * Runs `check` until it stops throwing, for state that an object's alarm
 * reaches on its own, and throws its last error after `timeout` ms.
 */
export async function eventually(
  check: () => Promise<void>,
  timeout = 60_000
): Promise<void> {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      await check();
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await Bun.sleep(250);
    }
  }
}

/** The storage count of the organization with this handle. */
export async function usageOf(dev: Dev, handle: string): Promise<Usage> {
  return usage(dev, await tenantIdOf(dev, handle));
}

/**
 * Sets an organization's limits in Postgres, as `moonx hub:limits` does.
 * A limit left out keeps its value; null clears it to the default.
 */
export async function setLimit(
  dev: Dev,
  handle: string,
  limits: { storage?: number | null; transfer?: number | null }
): Promise<void> {
  const org = await tenantIdOf(dev, handle);
  const sql = postgres(dev.postgres.url, { max: 1 });
  try {
    await sql`insert into organization_limit (org, storage_bytes, transfer_bytes)
      values (${org}, ${limits.storage ?? null}, ${limits.transfer ?? null})
      on conflict (org) do update set
        storage_bytes = ${
          limits.storage === undefined
            ? sql`organization_limit.storage_bytes`
            : sql`excluded.storage_bytes`
        },
        transfer_bytes = ${
          limits.transfer === undefined
            ? sql`organization_limit.transfer_bytes`
            : sql`excluded.transfer_bytes`
        }`;
  } finally {
    await sql.end();
  }
}

/** Sets one user's transfer limit in Postgres; null clears it. */
export async function setUserLimit(
  dev: Dev,
  userId: string,
  bytes: number | null
): Promise<void> {
  const sql = postgres(dev.postgres.url, { max: 1 });
  try {
    await sql`insert into user_limit (user_id, transfer_bytes)
      values (${userId}, ${bytes})
      on conflict (user_id) do update set transfer_bytes = excluded.transfer_bytes`;
  } finally {
    await sql.end();
  }
}

/**
 * One version of `n` files named f0.txt onward, each `size` bytes of random
 * text, so no two files share content and none compresses.
 */
export function files(n: number, size: number): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < n; i++) {
    const bytes = crypto.getRandomValues(new Uint8Array(Math.ceil(size / 2)));
    out[`f${i}.txt`] = Buffer.from(bytes).toString('hex').slice(0, size);
  }
  return out;
}

/**
 * The migration of `org/repo` for the linked key `key`, made as migrateFrom
 * makes one but without preparing it again: a credential under the
 * tenant's service DID. For the steps a CLI runs on a migration it started
 * earlier, such as status and rollback.
 */
export async function migrationOf(
  dev: Dev,
  key: Identity,
  org: string,
  repo: string
): Promise<HubMigration> {
  const hub = new HubClient(dev.base, key);
  const { tenant, handle } = await hub.resolve(org);
  const target = { org: handle, tenant, repo };
  const service = await call<string>(dev, tenant, 'did');
  return hub.migration(target, await hub.issue(target, service), service);
}

/**
 * A prepare request for `org/repo` signed by `key`, as HubClient.prepare
 * sends it, answered as the raw Response, so a test can read its status
 * and headers.
 */
export async function prepareRaw(
  dev: Dev,
  key: Identity,
  org: string,
  repo: string
): Promise<Response> {
  const { tenant, handle } = await new HubClient(dev.base, key).resolve(org);
  const body = new TextEncoder().encode(
    JSON.stringify({
      did: key.did,
      org: handle,
      tenant,
      repo,
      source: { server: 'http://keyless.test', repo: `src/${repo}` },
      at: Date.now(),
    })
  );
  return fetch(`${dev.base}/api/trusted/${handle}/${repo}/migrate/prepare`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-thaddeus-signature': signBody(key, PREPARE_DOMAIN, body),
    },
    body,
  });
}

/** One day of a meter's rows, summed over the transfer window. */
export interface TransferRow {
  readonly who: string;
  readonly key: string;
  readonly group: string;
  readonly received: number;
  readonly sent: number;
  readonly requests: number;
}

/** What `UsageMeter.report` answers. */
export interface TransferReport {
  readonly since: number | null;
  readonly used: number;
  readonly backAtMidnight: number;
  readonly secondsToMidnight: number;
  readonly rows: TransferRow[];
}

/**
 * Calls one method of the usage meter named `name` (`org|<tenant ID>` or
 * `user|<user ID>`) through the /__test/meter hook, with its arguments as a
 * JSON array, and answers its JSON result.
 */
export async function meter<T = TransferReport>(
  dev: Dev,
  name: string,
  method: string,
  ...args: unknown[]
): Promise<T> {
  const res = await fetch(
    `${dev.base}/__test/meter/${encodeURIComponent(name)}/${method}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(args),
    }
  );
  if (res.status !== 200) {
    throw new Error(
      `meter ${method} answered ${res.status}: ${await res.text()}`
    );
  }
  return JSON.parse(await res.text()) as T;
}
