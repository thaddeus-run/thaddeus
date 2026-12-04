import { afterAll, beforeAll, expect, test } from 'bun:test';

import { type Dev, startDev } from './support/dev';
import { meter as meterIn, type TransferReport } from './support/usage';

// The UsageMeter object counts transfer in a rolling window of the current
// UTC day and the 29 before it, one row per day, payer, key and route
// group. Day arithmetic moves the meter's clock through its test hook; no
// test waits for a real midnight.
let dev: Dev;
const name = `org|${crypto.randomUUID()}`;
const DAY = 86_400_000;

beforeAll(async () => {
  dev = await startDev();
}, 300_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

const meter = <T = TransferReport>(
  object: string,
  method: string,
  ...args: unknown[]
) => meterIn<T>(dev, object, method, ...args);

interface Decision {
  allowed: boolean;
  used: number;
  retryAfter: number | null;
}

const entry = (who: string, bytes: number) => ({
  who,
  key: 'web',
  group: 'read',
  received: 0,
  sent: bytes,
});

test('adds requests to one row per day, payer, key and group', async () => {
  await meter(name, 'add', entry('user:a', 100));
  await meter(name, 'add', entry('user:a', 50));
  await meter(name, 'add', {
    ...entry('user:a', 7),
    key: 'did:key:z1',
    group: 'migrate',
    received: 3,
  });
  const report = await meter(name, 'report');
  expect(report.used).toBe(160);
  expect(report.rows).toContainEqual({
    who: 'user:a',
    key: 'web',
    group: 'read',
    received: 0,
    sent: 150,
    requests: 2,
  });
  expect(report.rows).toContainEqual({
    who: 'user:a',
    key: 'did:key:z1',
    group: 'migrate',
    received: 3,
    sent: 7,
    requests: 1,
  });
});

test('public reads and failed authentication never count toward the limit', async () => {
  await meter(name, 'add', entry('public', 10_000));
  await meter(name, 'add', entry('none', 10_000));
  expect(await meter<Decision>(name, 'check', 161)).toEqual({
    allowed: true,
    used: 160,
    retryAfter: null,
  });
  expect((await meter(name, 'report')).used).toBe(160);
});

test('at the limit it refuses until the day that holds the bytes leaves the window', async () => {
  const refused = await meter<Decision>(name, 'check', 160);
  expect(refused.allowed).toBe(false);
  expect(refused.retryAfter).toBeGreaterThan(29 * 86_400);
  expect(refused.retryAfter).toBeLessThanOrEqual(30 * 86_400);
  await meter(name, 'testClock', 29 * DAY);
  expect((await meter<Decision>(name, 'check', 160)).allowed).toBe(false);
  // On the window's last day, its bytes are the ones back at midnight.
  expect((await meter(name, 'report')).backAtMidnight).toBe(160);
  await meter(name, 'testClock', 30 * DAY);
  expect(await meter<Decision>(name, 'check', 160)).toEqual({
    allowed: true,
    used: 0,
    retryAfter: null,
  });
  await meter(name, 'testClock', 0);
});

test('retryAfter names the first midnight that brings the sum under the limit', async () => {
  const two = `org|${crypto.randomUUID()}`;
  await meter(two, 'add', entry('user:a', 100));
  await meter(two, 'testClock', 10 * DAY);
  await meter(two, 'add', entry('user:a', 100));
  // Limit 150: day 0 has to leave, which happens 20 midnights from day 10.
  const refused = await meter<Decision>(two, 'check', 150);
  expect(refused.allowed).toBe(false);
  expect(Math.ceil((refused.retryAfter ?? 0) / 86_400)).toBe(20);
});

test('an evicted meter keeps its count and its clock', async () => {
  // How far it is to midnight moves with the real clock between the calls.
  const counted = ({ secondsToMidnight: _, ...rest }: TransferReport) => rest;
  const before = await meter(name, 'report');
  expect(before.used).toBe(160);
  await meter(name, 'testEvict').catch(() => undefined);
  expect(counted(await meter(name, 'report'))).toEqual(counted(before));
  // The clock offset is kept in storage too, so a day test survives it.
  await meter(name, 'testClock', 30 * DAY);
  await meter(name, 'testEvict').catch(() => undefined);
  expect((await meter(name, 'report')).used).toBe(0);
  await meter(name, 'testClock', 0);
});

test('the report says since when it counts', async () => {
  const { since } = await meter(name, 'report');
  const today = Math.floor(Date.now() / DAY) * DAY;
  expect(since).toBe(today);
  const fresh = await meter(`user|${crypto.randomUUID()}`, 'report');
  expect(fresh).toMatchObject({ since: null, used: 0, rows: [] });
});

// The meter keeps one total a day of the bytes a limit counts, so a check
// reads at most 30 rows however many payers, keys and groups a day holds.
// testDump shows the totals as `charged {"day":…,"bytes":…}` lines.
const totalsOf = async (object: string): Promise<Map<number, number>> => {
  const lines = await meter<string[]>(object, 'testDump');
  const totals = new Map<number, number>();
  for (const line of lines) {
    if (!line.startsWith('charged ')) continue;
    const row = JSON.parse(line.slice('charged '.length)) as {
      day: number;
      bytes: number;
    };
    totals.set(row.day, row.bytes);
  }
  return totals;
};

test('the daily totals hold what each day charged, and the alarm drops old days with their rows', async () => {
  const user = `user|${crypto.randomUUID()}`;
  const today = Math.floor(Date.now() / DAY);
  const day = (offset: number) => async () => {
    await meter(user, 'testClock', offset * DAY);
  };
  await day(-40)();
  await meter(user, 'add', entry('org:a', 1_000));
  await day(-5)();
  await meter(user, 'add', entry('org:a', 200));
  await meter(user, 'add', { ...entry('org:b', 30), received: 7 });
  await day(0)();
  await meter(user, 'add', entry('org:a', 4));
  // Counted but charged to nobody, so in no total.
  await meter(user, 'add', entry('public', 50_000));
  await meter(user, 'add', entry('none', 50_000));
  expect(await totalsOf(user)).toEqual(
    new Map([
      [today - 40, 1_000],
      [today - 5, 237],
      [today, 4],
    ])
  );
  expect((await meter(user, 'report')).used).toBe(241);
  expect((await meter<Decision>(user, 'check', 241)).used).toBe(241);
  await meter(user, 'testAlarm');
  expect(await totalsOf(user)).toEqual(
    new Map([
      [today - 5, 237],
      [today, 4],
    ])
  );
  const dump = await meter<string[]>(user, 'testDump');
  expect(
    dump.filter(
      (l) => l.startsWith('transfer ') && l.includes(`"day":${today - 40}`)
    )
  ).toEqual([]);
});

test('a meter that has rows and no daily totals rebuilds them when it opens', async () => {
  const user = `user|${crypto.randomUUID()}`;
  await meter(user, 'testClock', -3 * DAY);
  await meter(user, 'add', entry('org:a', 500));
  await meter(user, 'add', entry('public', 9_000));
  await meter(user, 'testClock', 0);
  await meter(user, 'add', { ...entry('org:b', 20), received: 5 });
  const before = await meter(user, 'report');
  expect(before.used).toBe(525);
  const totals = await totalsOf(user);
  expect(totals.size).toBe(2);
  // A meter from before the totals: the rows stay, the totals go. The
  // marker is written with the drop, so it shows the drop happened.
  await meter(user, 'testForgetTotals');
  const dump = await meter<string[]>(user, 'testDump');
  expect(dump).toContain('meta {"k":"forgot","v":1}');
  expect(dump.some((l) => l.startsWith('transfer '))).toBe(true);
  expect(await totalsOf(user)).toEqual(totals);
  expect((await meter(user, 'report')).used).toBe(525);
  expect(await meter<Decision>(user, 'check', 525)).toMatchObject({
    allowed: false,
    used: 525,
  });
});
