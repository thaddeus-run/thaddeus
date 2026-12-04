import type { Identity } from '@thaddeus.run/identity';
import postgres from 'postgres';

import {
  base64url,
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

/**
 * The row of `who` in route group `group`, the first one when the payer
 * used more than one key. Undefined when there is none.
 */
export async function rowOf(
  report: TransferReport | Promise<TransferReport>,
  who: string,
  group: string
): Promise<TransferRow | undefined> {
  return (await report).rows.find((r) => r.who === who && r.group === group);
}

/** The rows of `who` in `group` summed over every key, zero when none. */
export function rowsOf(
  report: TransferReport,
  who: string,
  group: string
): { received: number; sent: number; requests: number } {
  const total = { received: 0, sent: 0, requests: 0 };
  for (const r of report.rows) {
    if (r.who !== who || r.group !== group) continue;
    total.received += r.received;
    total.sent += r.sent;
    total.requests += r.requests;
  }
  return total;
}

// A value as text for `settled` to compare, without how far it is to
// midnight, which moves with the clock.
const sameText = (value: unknown): string =>
  JSON.stringify(value, (k, v: unknown) =>
    k === 'secondsToMidnight' ? undefined : v
  );

/**
 * Reads `read` until it gives a defined value that stays the same for a
 * second, and answers it. A request's bytes reach its meters only after
 * its response ends, so a test waits for them here instead of reading the
 * meter at once. Throws after `timeout` ms.
 */
export async function settled<T>(
  read: () => Promise<T>,
  timeout = 20_000
): Promise<Exclude<T, undefined>> {
  const deadline = Date.now() + timeout;
  let last = await read();
  let since = Date.now();
  for (;;) {
    await Bun.sleep(200);
    const next = await read();
    if (next === undefined || sameText(next) !== sameText(last)) {
      last = next;
      since = Date.now();
    } else if (Date.now() - since >= 1000) {
      return next as Exclude<T, undefined>;
    }
    if (Date.now() > deadline) {
      throw new Error(`no settled value in ${timeout} ms: ${String(last)}`);
    }
  }
}

/**
 * A migration step of `org/repo` sent with a credential issued to `holder`
 * and a proof signed by `signer`. With a signer other than the holder the
 * proof is forged, and the tenant refuses it. The credential is got first;
 * the answer is a function that sends the step and answers the raw
 * Response, so a test can read the meters between the two.
 */
export async function forgedStep(
  dev: Dev,
  holder: Identity,
  signer: Identity,
  org: string,
  repo: string,
  step: string
): Promise<() => Promise<Response>> {
  const hub = new HubClient(dev.base, holder);
  const { tenant, handle } = await hub.resolve(org);
  const target = { org: handle, tenant, repo };
  const token = await hub.issue(target, await call<string>(dev, tenant, 'did'));
  const { proof } = await new HubClient(dev.base, signer).prove(
    target,
    token,
    step,
    'read'
  );
  return () =>
    fetch(`${dev.base}/api/trusted/${handle}/${repo}/migrate/${step}`, {
      method: 'POST',
      headers: {
        'x-thaddeus-token': token,
        'x-thaddeus-proof': base64url(
          new TextEncoder().encode(JSON.stringify(proof))
        ),
      },
    });
}

/**
 * Runs an object's alarm now through a test hook at /__test/<path>, such as
 * `tenant/<id>/alarm`, and answers when its next alarm is armed, in
 * milliseconds, or null.
 */
export async function alarm(
  dev: Dev,
  path: string
): Promise<{ next: number | null }> {
  const res = await fetch(`${dev.base}/__test/${path}`, { method: 'POST' });
  if (res.status !== 200) {
    throw new Error(
      `/__test/${path} answered ${res.status}: ${await res.text()}`
    );
  }
  return JSON.parse(await res.text()) as { next: number | null };
}

/** What `TenantObject.storageCheck` answers for one slice of one phase. */
export interface CheckSlice {
  readonly counted: { sized: boolean; bytes: number; records: number };
  readonly rows?: {
    bytes: number;
    records: number;
    inlineBytes: number;
    inlineCounted: number;
    objectRows: number;
    next: string | null;
  };
  readonly bucket?: {
    objects: number;
    bytes: number;
    orphans: number;
    orphanBytes: number;
    next: string | null;
  };
}

/** Both phases of a storage check, summed over their slices. */
export interface CheckTotals {
  readonly counted: { sized: boolean; bytes: number; records: number };
  readonly rows: { bytes: number; records: number };
  readonly inlineBytes: number;
  readonly inlineCounted: number;
  readonly objectRows: number;
  readonly bucket: {
    objects: number;
    bytes: number;
    orphans: number;
    orphanBytes: number;
  };
  // How many slices each phase took.
  readonly slices: { rows: number; bucket: number };
}

/**
 * Runs `TenantObject.storageCheck` through the trusted hook, both phases
 * until each answers `next: null`, and sums the slices, as
 * `moonx hub:usage-check` does over its signed route.
 */
export async function check(dev: Dev, tenant: string): Promise<CheckTotals> {
  const rows = { bytes: 0, records: 0 };
  let inlineBytes = 0;
  let inlineCounted = 0;
  let objectRows = 0;
  const bucket = { objects: 0, bytes: 0, orphans: 0, orphanBytes: 0 };
  const slices = { rows: 0, bucket: 0 };
  let counted: CheckSlice['counted'] | undefined;
  for (const phase of ['rows', 'bucket'] as const) {
    let cursor: string | null = null;
    do {
      slices[phase] += 1;
      const slice: CheckSlice = await call<CheckSlice>(
        dev,
        tenant,
        'storageCheck',
        { phase, cursor }
      );
      counted = slice.counted;
      if (slice.rows !== undefined) {
        rows.bytes += slice.rows.bytes;
        rows.records += slice.rows.records;
        inlineBytes += slice.rows.inlineBytes;
        inlineCounted += slice.rows.inlineCounted;
        objectRows += slice.rows.objectRows;
        cursor = slice.rows.next;
      } else if (slice.bucket !== undefined) {
        bucket.objects += slice.bucket.objects;
        bucket.bytes += slice.bucket.bytes;
        bucket.orphans += slice.bucket.orphans;
        bucket.orphanBytes += slice.bucket.orphanBytes;
        cursor = slice.bucket.next;
      } else {
        throw new Error(`storageCheck answered no ${phase}`);
      }
    } while (cursor !== null);
  }
  if (counted === undefined) throw new Error('storageCheck answered nothing');
  return {
    counted,
    rows,
    inlineBytes,
    inlineCounted,
    objectRows,
    bucket,
    slices,
  };
}
