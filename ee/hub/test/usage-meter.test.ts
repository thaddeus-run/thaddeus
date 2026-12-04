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
