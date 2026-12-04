import { Identity, ready } from '@thaddeus.run/identity';
import { encodeRecord } from '@thaddeus.run/store';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { HubClient, HubRefusal } from '../../../packages/cli/src/hub-client';
import { formatBytes } from '../src/lib/bytes';
import { type CookieJar, signInByMagicLink } from './support/browser';
import { type Dev, startDev } from './support/dev';
import { createOrg, linkKeyByHook, tenantIdOf } from './support/hub';
import { migrateRepo } from './support/migrate';
import {
  files,
  hook as hookIn,
  migrationOf as migrationIn,
  prepareRaw as prepareIn,
  setLimit as setLimitIn,
  usageOf as usageIn,
} from './support/usage';

// The storage limit and the fixed ceiling, through the signed machine routes
// `thaddeus hub migrate` calls. Alice is an admin of `org`, and `owner` is a
// key linked to her.
let dev: Dev;
let alice: CookieJar;
let owner: Identity;
const org = `acme-${crypto.randomUUID().slice(0, 6)}`;

beforeAll(async () => {
  await ready();
  dev = await startDev();
  alice = await signInByMagicLink(dev.base, 'alice@hub.test');
  expect((await createOrg(alice, org)).status).toBe(201);
  owner = Identity.create();
  await linkKeyByHook(dev, 'alice@hub.test', owner.did);
}, 300_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

const setLimit = (handle: string, limits: { storage?: number | null }) =>
  setLimitIn(dev, handle, limits);
const usageOf = (handle: string) => usageIn(dev, handle);
const hook = (path: string) => hookIn(dev, path);
const migrationOf = (key: Identity, handle: string, repo: string) =>
  migrationIn(dev, key, handle, repo);
const prepareRaw = (key: Identity, handle: string, repo: string) =>
  prepareIn(dev, key, handle, repo);
const refusalOf = (work: Promise<unknown>) =>
  work.then(
    () => null,
    (error: unknown) => error
  );

describe('storage limit', () => {
  test('a migration that crosses the storage limit partway is refused', async () => {
    await migrateRepo(dev, owner, org, 'first', [files(4, 2_000)]);
    const used = (await usageOf(org)).bytes;
    await setLimit(org, { storage: used + 64 * 1024 });
    const refused = await refusalOf(
      migrateRepo(dev, owner, org, 'second', [files(40, 8_000)])
    );
    expect(refused).toBeInstanceOf(HubRefusal);
    expect((refused as HubRefusal).status).toBe(403);
    expect((refused as HubRefusal).code).toBe('storage_limit');
    // The CLI prints this, then "Run the same command again to pick up
    // where it stopped.", so the message says what to do besides that.
    expect((refused as HubRefusal).message).toBe(
      `this organization has reached its storage limit of ${formatBytes(used + 64 * 1024)}; ask for a higher limit. A rollback frees only a repository's sealed files and patches, not its evidence`
    );
    // It got past prepare and open: the limit was crossed by its own writes.
    const after = (await usageOf(org)).bytes;
    expect(after).toBeGreaterThan(used + 64 * 1024);
    expect(after).toBeLessThan(used + 64 * 1024 + 17 * 1024 * 1024);
  }, 120_000);

  test('reading still works at the limit', async () => {
    expect((await alice.fetch(`/api/tree/${org}/first`)).status).toBe(200);
    expect((await alice.fetch(`/api/raw/${org}/first/f0.txt`)).status).toBe(
      200
    );
  });

  test('status and rollback still work at the limit', async () => {
    const migration = await migrationOf(owner, org, 'second');
    expect(await migration.status()).not.toBeNull();
    expect((await migration.rollback()).state).toBe('rolled_back');
  });

  test('a new migration is refused at prepare, and goes through once the limit is raised', async () => {
    await setLimit(org, { storage: 1 });
    const refused = await refusalOf(
      migrateRepo(dev, owner, org, 'third', [files(2, 100)])
    );
    expect(refused).toBeInstanceOf(HubRefusal);
    expect([
      (refused as HubRefusal).status,
      (refused as HubRefusal).code,
    ]).toEqual([403, 'storage_limit']);
    // A step without a valid credential is refused for that, and learns
    // nothing about the limit.
    const hub = new HubClient(dev.base, owner);
    const { tenant } = await hub.resolve(org);
    const unsigned = await refusalOf(
      hub.step(
        { org, tenant, repo: 'first' },
        'not-a-token',
        'open',
        'edit',
        encodeRecord({ consent: 'x' })
      )
    );
    expect(unsigned).toBeInstanceOf(HubRefusal);
    expect((unsigned as HubRefusal).code).not.toBe('storage_limit');
    await setLimit(org, { storage: 1024 ** 3 });
    await migrateRepo(dev, owner, org, 'third', [files(2, 100)]);
    expect((await alice.fetch(`/api/tree/${org}/third`)).status).toBe(200);
  }, 120_000);

  test('the fixed ceiling wins over any limit', async () => {
    await hook(`tenant/${await tenantIdOf(dev, org)}/ceiling?bytes=1`);
    const refused = await refusalOf(
      migrateRepo(dev, owner, org, 'fourth', [files(2, 100)])
    );
    expect(refused).toBeInstanceOf(HubRefusal);
    expect([
      (refused as HubRefusal).status,
      (refused as HubRefusal).code,
    ]).toEqual([403, 'storage_full']);
    expect((await alice.fetch(`/api/tree/${org}/first`)).status).toBe(200);
  }, 120_000);

  test('writes wait while existing rows are sized', async () => {
    const id = await tenantIdOf(dev, org);
    await hook(`tenant/${id}/ceiling`);
    await hook(`tenant/${id}/unsize?manual=1`);
    const res = await prepareRaw(owner, org, 'fifth');
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('5');
    const body = JSON.parse(await res.text()) as { error: string };
    expect(body.error).toBe('usage_sizing');
    expect((await alice.fetch(`/api/tree/${org}/first`)).status).toBe(200);
  });
});
