import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { type Dev, startDev } from './support/dev';
import { b64, evict, probe as probeIn } from './support/trusted';
import { type Usage, usage as usageIn } from './support/usage';

// The storage count a tenant object keeps beside its records. Every write
// goes through the /__test/backend hook into DurableBackend, in workerd
// against the object's SQLite storage and the local R2.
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

// A repository's digest, as the migrator files its records under.
const R = 'a'.repeat(64);
const scope = (u: Usage, name: string) =>
  u.scopes.find((s) => s.scope === name) ?? {
    scope: name,
    bytes: 0,
    records: 0,
  };
// Opening the authority may store records of its own, so the organization's
// scope and the total are compared with what they were before the test wrote.
let base: Usage;
const sinceBase = async () => {
  const u = await usage();
  return {
    bytes: u.bytes - base.bytes,
    org: scope(u, 'org').bytes - scope(base, 'org').bytes,
    repo: scope(u, R),
  };
};

describe('storage count', () => {
  test('counts a small value, a large one and the organization scope', async () => {
    base = await usage();
    expect(base.sized).toBe(true);
    await probe({
      op: 'put',
      key: `trusted/${tenant}/${R}/content/a`,
      value: b64('hello'),
    });
    // Over 32 KiB, so it is stored in R2 and counted by its length there.
    await probe({
      op: 'put',
      key: `migrate/${tenant}/${R}/state/1`,
      fill: { size: 100_000, seed: 1 },
    });
    await probe({ op: 'put', key: 'authority/audit/x', value: b64('abc') });
    expect(await sinceBase()).toEqual({
      bytes: 100_008,
      org: 3,
      repo: { scope: R, bytes: 100_005, records: 2 },
    });
  });

  test('a replaced value counts once, at its new size', async () => {
    await probe({
      op: 'put',
      key: `trusted/${tenant}/${R}/content/a`,
      value: b64('hi'),
    });
    expect((await sinceBase()).repo).toEqual({
      scope: R,
      bytes: 100_002,
      records: 2,
    });
  });

  test('putIfAbsent on an existing key adds nothing', async () => {
    const before = await usage();
    expect(
      await probe({
        op: 'putIfAbsent',
        key: 'authority/audit/x',
        fill: { size: 50_000, seed: 2 },
      })
    ).toBe(false);
    expect(await usage()).toEqual(before);
  });

  test('a new key through putIfAbsent counts once', async () => {
    await probe({
      op: 'putIfAbsent',
      key: `trusted/${tenant}/${R}/content/b`,
      value: b64('four'),
    });
    expect((await sinceBase()).repo).toEqual({
      scope: R,
      bytes: 100_006,
      records: 3,
    });
    await probe({ op: 'delete', key: `trusted/${tenant}/${R}/content/b` });
  });

  test('a delete takes the bytes and the record away', async () => {
    await probe({ op: 'delete', key: `migrate/${tenant}/${R}/state/1` });
    expect((await sinceBase()).repo).toEqual({
      scope: R,
      bytes: 2,
      records: 1,
    });
    await probe({ op: 'delete', key: 'never/stored' });
    expect((await sinceBase()).bytes).toBe(5);
  });

  test('a key with no digest segment after it belongs to the organization', async () => {
    const before = await sinceBase();
    await probe({ op: 'put', key: `trusted/${tenant}/${R}`, value: b64('z') });
    const after = await sinceBase();
    expect(after.org - before.org).toBe(1);
    expect(after.repo).toEqual(before.repo);
    await probe({ op: 'delete', key: `trusted/${tenant}/${R}` });
  });

  test('an eviction and a restart leave the count as it was', async () => {
    const before = await usage();
    await evict(dev, tenant);
    expect(await usage()).toEqual(before);
    await dev.restart();
    expect(await usage()).toEqual(before);
  }, 300_000);
});
