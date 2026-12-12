import { ready } from '@thaddeus.run/identity';
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  initIdentity,
  loadIdentity,
} from '../../../../packages/cli/src/identity';
import { type CookieJar, signInByMagicLink } from '../support/browser';
import { type Dev, startDev } from '../support/dev';
import {
  createOrg,
  linkKeyByHook,
  setMember,
  tenantIdOf,
} from '../support/hub';
import { migrateRepo } from '../support/migrate';
import { probe } from '../support/trusted';
import {
  check,
  eventually,
  files,
  hook,
  prepareRaw,
  type Usage,
  usage,
} from '../support/usage';

setDefaultTimeout(60_000);

const hubDir = join(import.meta.dir, '../..');
const root = mkdtempSync(join(tmpdir(), 'thadhub-usage-check-'));
const ownerHome = join(root, 'alice');
const bobHome = join(root, 'bob');
const org = `acme-${crypto.randomUUID().slice(0, 6)}`;
let dev: Dev;
let alice: CookieJar;
let orgId = '';

beforeAll(async () => {
  await ready();
  dev = await startDev();
  alice = await signInByMagicLink(dev.base, 'alice@hub.test');
  await signInByMagicLink(dev.base, 'bob@hub.test');
  expect((await createOrg(alice, org)).status).toBe(201);
  expect((await setMember(alice, org, 'bob@hub.test')).status).toBe(204);
  orgId = await tenantIdOf(dev, org);
  initIdentity(ownerHome, false);
  initIdentity(bobHome, false);
  await linkKeyByHook(dev, 'alice@hub.test', loadIdentity(ownerHome).did);
  await linkKeyByHook(dev, 'bob@hub.test', loadIdentity(bobHome).did);
}, 300_000);

afterAll(async () => {
  await dev?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

function usageCheck(home: string, ...extra: string[]) {
  return spawnSync(
    'bun',
    ['scripts/usage-check.ts', dev.base, org, '--home', home, ...extra],
    { cwd: hubDir, encoding: 'utf8' }
  );
}

const counted = ({ databaseSize: _, ...rest }: Usage) => rest;

describe('hub:usage-check script', () => {
  test('agrees after migration, refuses non-admin, and repairs drift via --recount', async () => {
    await migrateRepo(dev, loadIdentity(ownerHome), org, 'app', [
      files(12, 40_000),
      files(12, 40_100),
    ]);
    const now = await usage(dev, orgId);
    const seen = await check(dev, orgId);
    expect(seen.rows).toEqual({ bytes: now.bytes, records: now.records });
    expect(seen.objectRows).toBeGreaterThan(0);
    expect(seen.bucket.orphans).toBe(0);

    const ok = usageCheck(ownerHome);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain(`counted  ${now.bytes} bytes`);
    expect(ok.stdout).not.toContain('did:key');

    const denied = usageCheck(bobHome);
    expect(denied.status).toBe(1);
    expect(denied.stderr).toContain('refused');

    // Dropping a row without updating totals is caught and fixed by --recount.
    const keys = (await probe(dev, orgId, {
      op: 'list',
      prefix: 'migrate/',
    })) as string[];
    const key = keys.find((k) => k.includes('/received/')) ?? '';
    const found = (await probe(dev, orgId, { op: 'get', key })) as {
      size: number;
    };
    await hook(dev, `tenant/${orgId}/drop-one?k=${encodeURIComponent(key)}`);
    expect(usageCheck(ownerHome).status).toBe(1);

    const recount = usageCheck(ownerHome, '--recount');
    expect(recount.status).toBe(0);
    expect(recount.stdout).toContain('recount started');
    await eventually(async () =>
      expect((await usage(dev, orgId)).sized).toBe(true)
    );
    const repaired = await check(dev, orgId);
    expect(repaired.counted.bytes).toBe(now.bytes - found.size);
    expect(repaired.rows).toEqual({
      bytes: repaired.counted.bytes,
      records: repaired.counted.records,
    });
    expect(usageCheck(ownerHome).status).toBe(0);
  }, 180_000);

  test('blocks writes during recount while keeping reads alive, and reports orphan R2 objects', async () => {
    await hook(dev, `tenant/${orgId}/recount?manual=1`);
    const refused = await prepareRaw(dev, loadIdentity(ownerHome), org, 'next');
    expect(refused.status).toBe(503);
    expect(refused.headers.get('retry-after')).toBe('5');
    expect((await alice.fetch(`/api/raw/${org}/app/f0.txt`)).status).toBe(200);
    while (!(await usage(dev, orgId)).sized) {
      await hook(dev, `tenant/${orgId}/size?rows=100`);
    }
    expect(usageCheck(ownerHome).status).toBe(0);

    const before = await usage(dev, orgId);
    await hook(dev, `tenant/${orgId}/orphan?size=70000`);
    const out = usageCheck(ownerHome);
    expect(out.status).toBe(1);
    expect(out.stdout).toContain('objects no row points at  1  70000 bytes');
    expect(counted(await usage(dev, orgId))).toEqual(counted(before));
  }, 120_000);
});
