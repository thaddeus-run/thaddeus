import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { type Dev, startDev } from './support/dev';
import { b64, probe as probeIn } from './support/trusted';
import {
  eventually,
  hook as hookIn,
  type Usage,
  usage as usageIn,
} from './support/usage';

// Organizations on production hold rows written before the storage count
// existed. A tenant object sizes them itself, a slice at a time in its
// alarm. `unsize` puts an object back in that state: every row without a
// size, no totals, no `sized` marker. With `manual=1` the alarm stays off
// and the test drives the scan one slice at a time with `size`.
let dev: Dev;
const tenant = `t${crypto.randomUUID().slice(0, 8)}`;

beforeAll(async () => {
  dev = await startDev();
}, 300_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

const probe = (body: Record<string, unknown>) => probeIn(dev, tenant, body);
const usage = () => usageIn(dev, tenant);
const hook = (path: string) => hookIn(dev, `tenant/${tenant}/${path}`);
// What the count says, without the SQLite file size, which a scan's own
// markers may change by a page.
const counted = ({ databaseSize: _, ...rest }: Usage) => rest;

// Keys under a/ sort before every key the authority writes, so the test
// knows which of its rows the first slice of four has passed.
const key = (i: number) => `a/${String(i).padStart(2, '0')}`;
// Every third value is over 32 KiB, so it is in R2 and sized by `head`.
const size = (i: number) => (i % 3 === 0 ? 40_000 : 100);

describe('sizing rows written before the count', () => {
  test('an object written before the count is sized to the same totals', async () => {
    for (let i = 0; i < 12; i++) {
      await probe({ op: 'put', key: key(i), fill: { size: size(i), seed: i } });
    }
    const before = await usage();
    expect(before.sized).toBe(true);
    expect(before.records).toBeGreaterThanOrEqual(12);
    await hook('unsize');
    const unsized = await usage();
    expect(unsized.sized).toBe(false);
    expect(unsized.bytes).toBe(0);
    await eventually(async () => expect((await usage()).sized).toBe(true));
    expect(counted(await usage())).toEqual(counted(before));
  }, 120_000);

  test('writes on both sides of the cursor are counted once', async () => {
    const before = await usage();
    await hook('unsize?manual=1');
    await hook('size?rows=4');
    // Behind the cursor, which is at a/03: these change the totals at once.
    await probe({ op: 'put', key: key(0), value: b64('x') });
    await probe({ op: 'delete', key: key(1) });
    // Ahead of it: the scan has to pick these up itself.
    await probe({ op: 'put', key: key(10), value: b64('yy') });
    await probe({ op: 'delete', key: key(11) });
    await probe({ op: 'put', key: 'a/zz', value: b64('zzz') });
    expect((await usage()).sized).toBe(false);
    while (!(await usage()).sized) await hook('size?rows=4');
    const after = await usage();
    expect(after.bytes).toBe(
      before.bytes - size(0) + 1 - size(1) - size(10) + 2 - size(11) + 3
    );
    expect(after.records).toBe(before.records - 1);
  }, 120_000);

  test('a row with no size, as a rolled-back Worker writes one, starts the scan again', async () => {
    const before = await usage();
    expect(before.sized).toBe(true);
    // The old Worker replaces a/05, 100 bytes, with five bytes and no size,
    // and leaves the totals alone; the object then opens again.
    await hook(`unsize-one?k=${encodeURIComponent(key(5))}&v=seven`);
    await eventually(async () => expect((await usage()).sized).toBe(true));
    const after = await usage();
    expect(after.bytes).toBe(before.bytes - size(5) + 5);
    expect(after.records).toBe(before.records);
  }, 120_000);

  test('such a row behind the cursor of a scan in progress starts it again too', async () => {
    const before = await usage();
    await hook('unsize?manual=1');
    await hook('size?rows=4');
    // a/00 holds 'x' since the test above; the scan has counted it.
    await hook(`unsize-one?k=${encodeURIComponent(key(0))}&v=four`);
    await eventually(async () => expect((await usage()).sized).toBe(true));
    const after = await usage();
    expect(after.bytes).toBe(before.bytes - 1 + 4);
    expect(after.records).toBe(before.records);
  }, 120_000);
});
