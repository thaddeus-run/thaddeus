import { Identity, ready } from '@thaddeus.run/identity';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import postgres from 'postgres';

import { signInByMagicLink } from './support/browser';
import { type Dev, startDev } from './support/dev';
import { createOrg, linkKeyByHook, tenantIdOf } from './support/hub';
import { migrateRepo } from './support/migrate';
import { b64, probe } from './support/trusted';
import {
  alarm as alarmIn,
  eventually,
  files,
  hook as hookIn,
  meter as meterIn,
  type TransferReport,
  usage as usageIn,
} from './support/usage';

// Each day's totals are copied to Postgres by the objects' alarms: the
// tenant object writes one storage row per scope, and the organization's
// meter yesterday's transfer per payer. Both tables reference
// `organization`, so `org` is a real organization, made by Alice, with one
// migrated repository.
let dev: Dev;
let sql: postgres.Sql;
let orgId: string;
const org = `acme-${crypto.randomUUID().slice(0, 6)}`;
const DAY = 86_400_000;

beforeAll(async () => {
  await ready();
  dev = await startDev();
  sql = postgres(dev.postgres.url, { max: 1 });
  const alice = await signInByMagicLink(dev.base, 'alice@hub.test');
  expect((await createOrg(alice, org)).status).toBe(201);
  const owner = Identity.create();
  await linkKeyByHook(dev, 'alice@hub.test', owner.did);
  await migrateRepo(dev, owner, org, 'app', [files(3, 2_000)]);
  orgId = await tenantIdOf(dev, org);
}, 400_000);

afterAll(async () => {
  await sql?.end();
  await dev?.stop();
}, 30_000);

const alarm = (path: string) => alarmIn(dev, path);
const meter = <T = TransferReport>(method: string, ...args: unknown[]) =>
  meterIn<T>(dev, `org|${orgId}`, method, ...args);
const usage = () => usageIn(dev, orgId);

// Where a daily run may land: after the next 00:00 UTC and within the hour
// after it.
function nextDaily(now: number): [number, number] {
  const midnight = (Math.floor(now / DAY) + 1) * DAY;
  return [midnight, midnight + 3_600_000];
}

test("the tenant object's alarm writes one storage row per scope", async () => {
  const { next } = await alarm(`tenant/${orgId}/alarm`);
  const rows = await sql<{ scope: string; bytes: string; records: string }[]>`
    select scope, bytes, records from usage_storage_day where org = ${orgId}`;
  const counted = await usage();
  expect(counted.scopes.length).toBeGreaterThan(1);
  const byScope = (a: { scope: string }, b: { scope: string }) =>
    a.scope.localeCompare(b.scope);
  expect(
    rows
      .map((r) => ({
        scope: r.scope,
        bytes: Number(r.bytes),
        records: Number(r.records),
      }))
      .sort(byScope)
  ).toEqual(
    counted.scopes
      .map((c) => ({ scope: c.scope, bytes: c.bytes, records: c.records }))
      .sort(byScope)
  );
  // It armed the next daily run, within the hour after midnight UTC.
  const [from, to] = nextDaily(Date.now());
  expect(next).toBeGreaterThanOrEqual(from);
  expect(next).toBeLessThan(to);
});

test('running it again the same day overwrites and adds nothing', async () => {
  await probe(dev, orgId, {
    op: 'put',
    key: 'authority/extra',
    value: b64('12345'),
  });
  await alarm(`tenant/${orgId}/alarm`);
  const [row] = await sql<{ n: number; bytes: number }[]>`
    select count(*)::int as n, sum(bytes)::int as bytes
    from usage_storage_day where org = ${orgId}`;
  const counted = await usage();
  expect(row).toEqual({ n: counted.scopes.length, bytes: counted.bytes });
});

test("the meter's alarm writes yesterday per payer and drops days out of the window", async () => {
  await meter('add', {
    who: 'user:a',
    key: 'web',
    group: 'read',
    received: 1,
    sent: 9,
  });
  await meter('add', {
    who: 'public',
    key: 'web',
    group: 'raw',
    received: 0,
    sent: 5,
  });
  await meter('testClock', DAY);
  const { next } = await meter<{ next: number | null }>('testAlarm');
  const rows = await sql<
    { who: string; received: string; sent: string; requests: string }[]
  >`select who, received, sent, requests from usage_transfer_day
    where org = ${orgId} and who in ('public', 'user:a') order by who`;
  expect(
    rows.map((r) => [
      r.who,
      Number(r.received),
      Number(r.sent),
      Number(r.requests),
    ])
  ).toEqual([
    ['public', 0, 5, 1],
    ['user:a', 1, 9, 1],
  ]);
  // The day written is the meter's yesterday, which its clock moved to
  // the real today.
  const [day] = await sql<{ day: string }[]>`
    select to_char(day, 'YYYY-MM-DD') as day from usage_transfer_day
    where org = ${orgId} limit 1`;
  expect(day?.day).toBe(new Date().toISOString().slice(0, 10));
  // Its next run is on the real clock.
  const [from, to] = nextDaily(Date.now());
  expect(next).toBeGreaterThanOrEqual(from);
  expect(next).toBeLessThan(to);
  // 31 days on, the alarm deletes the rows; with the clock back they would
  // be in the window again if they were still stored.
  await meter('testClock', 31 * DAY);
  await meter('testAlarm');
  await meter('testClock', 0);
  expect((await meter('report')).rows).toEqual([]);
});

test('rows older than 400 days are deleted', async () => {
  await sql`insert into usage_storage_day (org, day, scope, bytes, records)
    values (${orgId}, current_date - 401, 'org', 1, 1)`;
  await sql`insert into usage_transfer_day (org, day, who, received, sent, requests)
    values (${orgId}, current_date - 401, 'user:old', 1, 1, 1)`;
  await alarm(`tenant/${orgId}/alarm`);
  expect(
    await sql`select 1 from usage_storage_day
      where org = ${orgId} and day < current_date - 400`
  ).toHaveLength(0);
  expect(
    await sql`select 1 from usage_transfer_day
      where org = ${orgId} and day < current_date - 400`
  ).toHaveLength(0);
  // A day inside the 400 is kept.
  expect(
    await sql`select 1 from usage_storage_day
      where org = ${orgId} and day = current_date`
  ).not.toHaveLength(0);
});

test('an object with no organization row writes nothing and still arms its next run', async () => {
  // A tenant object no organization row names, as a test's own tenant or an
  // organization deleted from Postgres, and the user meter, which has no
  // table.
  const lone = `t${crypto.randomUUID().slice(0, 8)}`;
  await probe(dev, lone, { op: 'put', key: 'a', value: b64('1') });
  const { next } = await alarm(`tenant/${lone}/alarm`);
  const [from, to] = nextDaily(Date.now());
  expect(next).toBeGreaterThanOrEqual(from);
  expect(next).toBeLessThan(to);
  expect(
    await sql`select 1 from usage_storage_day where org = ${lone}`
  ).toHaveLength(0);
  // The object that keeps a test stage's emails, which every sign-in here
  // wrote to.
  expect((await alarm('tenant/~mailbox/alarm')).next).not.toBeNull();
  expect(
    await sql`select 1 from usage_storage_day where org = '~mailbox'`
  ).toHaveLength(0);
  const gone = crypto.randomUUID();
  await meterIn(dev, `org|${gone}`, 'add', {
    who: 'user:a',
    key: 'web',
    group: 'read',
    received: 0,
    sent: 1,
  });
  await meterIn(dev, `org|${gone}`, 'testClock', DAY);
  const meterRun = await meterIn<{ next: number | null }>(
    dev,
    `org|${gone}`,
    'testAlarm'
  );
  expect(meterRun.next).not.toBeNull();
  expect(
    await sql`select 1 from usage_transfer_day where org = ${gone}`
  ).toHaveLength(0);
  const user = await meterIn<{ next: number | null }>(
    dev,
    `user|${crypto.randomUUID()}`,
    'testAlarm'
  );
  expect(user.next).not.toBeNull();
});

// An organization from before the count is sized by the alarm, which then
// arms the next day's run. Without a copy when the scan ends, its first day
// would have no rows, and a recount would leave that day's rows stale.
test('when sizing ends, the alarm copies the day', async () => {
  await sql`delete from usage_storage_day where org = ${orgId}`;
  await hookIn(dev, `tenant/${orgId}/unsize`);
  await eventually(
    async () => expect((await usage()).sized).toBe(true),
    30_000
  );
  await eventually(async () => {
    const rows = await sql<{ scope: string; bytes: string }[]>`
      select scope, bytes from usage_storage_day where org = ${orgId}`;
    const now = await usage();
    expect(rows.map((r) => `${r.scope} ${Number(r.bytes)}`).sort()).toEqual(
      now.scopes.map((s) => `${s.scope} ${s.bytes}`).sort()
    );
  }, 20_000);
}, 90_000);
