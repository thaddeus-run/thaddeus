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

// `moonx hub:usage-check` compares a tenant object's storage count with what
// its rows and its R2 objects hold, over the signed machine route
// POST /api/trusted/:org/usage-check. The script reads a CLI home: Alice's
// holds a key linked to her, an admin of `org`; Bob's a key linked to him, a
// member who is not an admin.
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
  // Each home gets its key the way `thaddeus identity init` makes it, and
  // the hook links it as `thaddeus hub login` would.
  initIdentity(ownerHome, false);
  initIdentity(bobHome, false);
  await linkKeyByHook(dev, 'alice@hub.test', loadIdentity(ownerHome).did);
  await linkKeyByHook(dev, 'bob@hub.test', loadIdentity(bobHome).did);
}, 300_000);

afterAll(async () => {
  await dev?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

// Runs the script as `moonx hub:usage-check` would, from the hub's directory.
function usageCheck(home: string, ...extra: string[]) {
  const out = spawnSync(
    'bun',
    ['scripts/usage-check.ts', dev.base, org, '--home', home, ...extra],
    { cwd: hubDir, encoding: 'utf8' }
  );
  console.log(
    `[usage-check ${extra.join(' ')}] exit ${out.status} | ${out.stdout.trim().split('\n').join(' | ')} | ${out.stderr.trim()}`
  );
  return out;
}

// The count without the SQLite file size, which the scan's own markers
// change by a page.
const counted = ({ databaseSize: _, ...rest }: Usage) => rest;

describe('the storage check', () => {
  test('after a migration the count agrees with the rows and the bucket', async () => {
    await migrateRepo(dev, loadIdentity(ownerHome), org, 'app', [
      files(30, 50_000),
      files(30, 50_100),
    ]);
    const now = await usage(dev, orgId);
    const seen = await check(dev, orgId);
    expect(seen.counted).toEqual({
      sized: true,
      bytes: now.bytes,
      records: now.records,
    });
    expect(seen.rows).toEqual({ bytes: now.bytes, records: now.records });
    expect(seen.inlineBytes).toBe(seen.inlineCounted);
    // The files are over 32 KiB, so some values are in R2.
    expect(seen.objectRows).toBeGreaterThan(0);
    expect(seen.bucket.objects).toBe(seen.objectRows);
    expect(seen.bucket.bytes).toBe(seen.rows.bytes - seen.inlineCounted);
    expect(seen.bucket.orphans).toBe(0);
  }, 180_000);

  test('the script prints the numbers and exits 0 when they agree', async () => {
    const now = await usage(dev, orgId);
    const out = usageCheck(ownerHome);
    expect(out.status).toBe(0);
    expect(out.stdout).toContain(
      `counted  ${now.bytes} bytes  ${now.records} records`
    );
    expect(out.stdout).toContain(
      `rows  ${now.bytes} bytes  ${now.records} records`
    );
    expect(out.stdout).toContain('objects no row points at  0  0 bytes');
    expect(out.stdout).not.toContain('did:key');
    expect(out.stderr).toBe('');
  });

  test("a key that is not an admin's is refused", () => {
    const out = usageCheck(bobHome);
    expect(out.status).toBe(1);
    expect(out.stderr).toContain('refused');
    expect(out.stdout).toBe('');
    const recount = usageCheck(bobHome, '--recount');
    expect(recount.status).toBe(1);
    expect(recount.stderr).toContain('refused');
  });

  test("a count left too high by a rolled-back Worker's delete is repaired by --recount", async () => {
    const before = await usage(dev, orgId);
    // A row of the repository, deleted as a Worker from before the count
    // deletes one: the row and its value go, the totals stay.
    // A record the migration received, which no read needs once it is cut
    // over, so the repository still answers afterwards.
    const keys = (await probe(dev, orgId, {
      op: 'list',
      prefix: 'migrate/',
    })) as string[];
    let key = '';
    let found = { size: 0 };
    for (const k of keys.filter((k) => k.includes('/received/'))) {
      found = (await probe(dev, orgId, { op: 'get', key: k })) as {
        size: number;
      };
      key = k;
      if (found.size > 0) break;
    }
    expect(found.size).toBeGreaterThan(0);
    await hook(dev, `tenant/${orgId}/drop-one?k=${encodeURIComponent(key)}`);
    const drifted = await check(dev, orgId);
    expect(drifted.counted.bytes).toBe(before.bytes);
    expect(drifted.rows).toEqual({
      bytes: before.bytes - found.size,
      records: before.records - 1,
    });
    // Opening again finds nothing to size: the count stays wrong.
    expect(counted(await usage(dev, orgId))).toEqual(counted(before));
    const differs = usageCheck(ownerHome);
    expect(differs.status).toBe(1);
    expect(differs.stdout).toContain(
      `counted  ${before.bytes} bytes  ${before.records} records`
    );
    expect(differs.stdout).toContain(
      `rows  ${before.bytes - found.size} bytes  ${before.records - 1} records`
    );
    expect(differs.stdout).toContain('--recount');

    const recount = usageCheck(ownerHome, '--recount');
    expect(recount.status).toBe(0);
    expect(recount.stdout).toContain('recount started');
    await eventually(async () =>
      expect((await usage(dev, orgId)).sized).toBe(true)
    );
    const after = await check(dev, orgId);
    expect(after.counted).toEqual({
      sized: true,
      bytes: before.bytes - found.size,
      records: before.records - 1,
    });
    expect(after.rows).toEqual({
      bytes: after.counted.bytes,
      records: after.counted.records,
    });
    // Per repository, too: the scopes sum to the total again.
    const repaired = await usage(dev, orgId);
    expect(repaired.scopes.reduce((n, s) => n + s.bytes, 0)).toBe(
      repaired.bytes
    );
    expect(usageCheck(ownerHome).status).toBe(0);
  }, 120_000);

  test('while a recount runs, writes wait and reads go on', async () => {
    const before = await usage(dev, orgId);
    // The recount's own state, with the alarm held so the test sees it
    // before the scan ends and drives the scan itself.
    await hook(dev, `tenant/${orgId}/recount?manual=1`);
    const during = await usage(dev, orgId);
    expect([during.sized, during.bytes]).toEqual([false, 0]);
    const refused = await prepareRaw(dev, loadIdentity(ownerHome), org, 'next');
    expect(refused.status).toBe(503);
    expect(refused.headers.get('retry-after')).toBe('5');
    expect(await refused.text()).toContain('usage_sizing');
    expect((await alice.fetch(`/api/tree/${org}/app`)).status).toBe(200);
    expect((await alice.fetch(`/api/raw/${org}/app/f0.txt`)).status).toBe(200);
    // The test drives the scan to its end, a slice at a time.
    while (!(await usage(dev, orgId)).sized) {
      await hook(dev, `tenant/${orgId}/size?rows=100`);
    }
    // The reads above wrote audit records, which the scan counted with
    // the rest.
    const after = await check(dev, orgId);
    expect(after.counted.records).toBeGreaterThan(before.records);
    expect(after.rows).toEqual({
      bytes: after.counted.bytes,
      records: after.counted.records,
    });
    expect(usageCheck(ownerHome).status).toBe(0);
  }, 120_000);

  test('an object no row points at is reported and not counted', async () => {
    const before = await usage(dev, orgId);
    await hook(dev, `tenant/${orgId}/orphan?size=70000`);
    const seen = await check(dev, orgId);
    expect(seen.bucket.orphans).toBe(1);
    expect(seen.bucket.orphanBytes).toBe(70_000);
    expect(counted(await usage(dev, orgId))).toEqual(counted(before));
    const out = usageCheck(ownerHome);
    expect(out.status).toBe(1);
    expect(out.stdout).toContain('objects no row points at  1  70000 bytes');
  });
});
