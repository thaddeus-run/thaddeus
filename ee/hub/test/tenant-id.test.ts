import { LocalRootKey } from '@thaddeus.run/authority';
import { Identity, ready } from '@thaddeus.run/identity';
import { decodeRecord } from '@thaddeus.run/store';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';

import {
  HubClient,
  HubRefusal,
  type HubTarget,
} from '../../../packages/cli/src/hub-client';
import { TENANT_ID } from '../src/server/orgs';
import { type CookieJar, signInByMagicLink } from './support/browser';
import { type Dev, randomHex, startDev } from './support/dev';
import {
  createOrg,
  linkKeyByHook,
  seedOrg,
  setMember,
  tenantIdOf,
  userIdOf,
  webDid,
} from './support/hub';
import { migrateRepo } from './support/migrate';
import { call, type Outcome, value } from './support/trusted';

// Every organization made from now on gets a random tenant ID, and its
// handle names nothing inside the trusted service. One made before keeps its
// handle as its ID, so what is stored today stays where it is.

let dev: Dev;
let alice: CookieJar;
let aliceKey: Identity;
let aliceWeb = '';
const ROOT_KEY = randomHex(32);
// The random part keeps the handle's bytes from occurring anywhere by chance.
const handle = `fresh-${randomHex(8)}`;
let id = '';
let service = '';
// An organization made before tenant IDs: its ID is its handle.
const legacy = `old-${randomHex(8)}`;
const readAll = [{ repo: 'web', scopes: ['read'], paths: ['**'] }];
const NOT_FOUND = '{"error":"not_found"}';
const encoder = new TextEncoder();

// A file over the 32 KiB a tenant object keeps in its own rows, so its sealed
// content goes to R2. Random hex, so no compression brings it under that.
function bigFile(): string {
  return randomHex(48 * 1024);
}

const files = (text: string) => ({
  'src/a.ts': `export const a = '${text}';\n`,
  'blob.txt': bigFile(),
});

// One backend operation inside the tenant object named `name`.
async function probe<T>(
  name: string,
  body: Record<string, unknown>
): Promise<T> {
  const res = await fetch(`${dev.base}/__test/backend/${name}`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  const out = await res.json<{ ok: boolean; result?: T; error?: string }>();
  if (!out.ok) throw new Error(`probe ${String(body.op)}: ${out.error}`);
  return out.result as T;
}

interface Found {
  readonly rows: number;
  readonly objects: number;
  readonly hits: { at: string; needle: number }[];
}

// Where each needle occurs in the rows and nonces of the object named
// `name`, and in every object in R2.
function find(name: string, needles: string[]): Promise<Found> {
  return probe<Found>(name, {
    op: 'find',
    needles: needles.map((n) => btoa(n)),
  });
}

// The key of every object in R2, listed from inside the object named `name`.
async function r2Keys(name: string): Promise<string[]> {
  const objects = await probe<{ key: string }[]>(name, { op: 'objects' });
  return objects.map((o) => o.key);
}

async function refusal(work: Promise<unknown>): Promise<HubRefusal> {
  try {
    await work;
  } catch (error) {
    if (error instanceof HubRefusal) return error;
    throw error;
  }
  throw new Error('the hub did not refuse');
}

beforeAll(async () => {
  await ready();
  dev = await startDev({ env: { HUB_ROOT_KEY: ROOT_KEY } });
  alice = await signInByMagicLink(dev.base, 'alice@hub.test');
  aliceWeb = await webDid(dev, await userIdOf(dev, 'alice@hub.test'));
  aliceKey = Identity.create();
  await linkKeyByHook(dev, 'alice@hub.test', aliceKey.did);
}, 300_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

describe('a new organization', () => {
  test('gets a random tenant ID, which names everything the trusted service keeps for it', async () => {
    expect((await createOrg(alice, handle)).status).toBe(201);
    id = await tenantIdOf(dev, handle);
    expect(id).toMatch(TENANT_ID);
    ({ service } = await migrateRepo(dev, aliceKey, handle, 'web', [
      files('one'),
      files('two'),
    ]));

    const found = await find(id, [handle, id]);
    console.log(
      `[tenant id] ${found.rows} rows and ${found.objects} R2 objects searched`
    );
    expect(found.rows).toBeGreaterThan(10);
    expect(found.objects).toBeGreaterThan(0);
    expect(found.hits.filter((h) => h.needle === 0)).toEqual([]);
    expect(found.hits.filter((h) => h.needle === 1).length).toBeGreaterThan(0);

    const keys = await r2Keys(id);
    expect(keys.filter((k) => k.startsWith(`${id}/`)).length).toBeGreaterThan(
      0
    );
    expect(keys.filter((k) => k.startsWith(`${handle}/`))).toEqual([]);

    const policy = value(
      await call<Outcome<{ admins: string[] } | null>>(dev, id, 'policy')
    );
    expect(policy?.admins).toEqual(
      expect.arrayContaining([aliceWeb, aliceKey.did])
    );
    expect(value(await call<Outcome>(dev, handle, 'policy'))).toBeNull();
  });

  test('its data key is wrapped for the tenant ID and not for the handle', async () => {
    const [key] = await probe<string[]>(id, {
      op: 'list',
      prefix: `authority/key/${id}/`,
    });
    if (key === undefined) throw new Error('no data key record');
    const stored = await probe<{ value: string }>(id, { op: 'get', key });
    const { wrapped } = decodeRecord(Buffer.from(stored.value, 'base64')) as {
      wrapped: Uint8Array;
    };
    const root = LocalRootKey.fromBytes(Buffer.from(ROOT_KEY, 'hex'));
    const context = (tenant: string) =>
      encoder.encode(
        JSON.stringify(['thaddeus.authority.data-key.v1', tenant, 'web', 1])
      );
    const opens = (tenant: string) =>
      root.unwrap(wrapped, context(tenant)).then(
        () => 'opened',
        () => 'refused'
      );
    expect(await opens(id)).toBe('opened');
    expect(await opens(handle)).toBe('refused');
  });

  test('its admin reads it through the pages, and a member of another organization gets the shared 404', async () => {
    const tree = await alice.fetch(`/api/tree/${handle}/web`);
    expect(tree.status).toBe(200);
    const { entries } = JSON.parse(await tree.text()) as {
      entries: { path: string }[];
    };
    expect(entries.map((e) => e.path).sort()).toEqual(['blob.txt', 'src/a.ts']);
    const raw = await alice.fetch(`/api/raw/${handle}/web/src/a.ts`);
    expect(raw.status).toBe(200);
    expect(await raw.text()).toBe("export const a = 'two';\n");

    const carol = await signInByMagicLink(dev.base, 'carol@hub.test');
    expect((await createOrg(carol, `other-${randomHex(4)}`)).status).toBe(201);
    for (const path of [
      `/api/tree/${handle}/web`,
      `/api/raw/${handle}/web/src/a.ts`,
    ]) {
      const res = await carol.fetch(path);
      expect([path, res.status, await res.text()]).toEqual([
        path,
        404,
        NOT_FOUND,
      ]);
    }
  });

  test("no JSON the admin's browser gets names the tenant ID", async () => {
    for (const path of [
      '/api/orgs',
      `/api/orgs/${handle}/members`,
      `/api/tree/${handle}/web`,
    ]) {
      const res = await alice.fetch(path);
      const text = await res.text();
      expect([path, res.status]).toEqual([path, 200]);
      expect(text).not.toContain(id);
    }
  });

  test('a removed member asking a machine route is refused by handle, never by tenant ID', async () => {
    expect(
      (await setMember(alice, handle, 'bob@hub.test', readAll)).status
    ).toBe(204);
    const bobKey = Identity.create();
    await linkKeyByHook(dev, 'bob@hub.test', bobKey.did);
    const bobHub = new HubClient(dev.base, bobKey);
    const target: HubTarget = { org: handle, tenant: id, repo: 'web' };
    expect(await bobHub.resolve(handle)).toEqual({ tenant: id, handle });
    const bobId = await userIdOf(dev, 'bob@hub.test');
    expect(
      (
        await alice.fetch(`/api/orgs/${handle}/members/${bobId}/remove`, {
          method: 'POST',
        })
      ).status
    ).toBe(204);
    const refused = await refusal(bobHub.issue(target, service));
    expect([refused.status, refused.code]).toEqual([403, 'not_a_member']);
    expect(refused.message).toContain(handle);
    expect(refused.message).not.toContain(id);
  });

  test('a machine naming another tenant ID is refused without either ID', async () => {
    const foreign = `org-${randomHex(18)}`;
    const refused = await refusal(
      new HubClient(dev.base, aliceKey).issue(
        { org: handle, tenant: foreign, repo: 'web' },
        service
      )
    );
    expect([refused.status, refused.code]).toEqual([403, 'wrong_tenant']);
    expect(refused.message).toContain(handle);
    expect(refused.message).not.toContain(id);
    expect(refused.message).not.toContain(foreign);
  });

  test('a refusal the browser gets names the handle, never the tenant ID', async () => {
    // Dave is a member whom Postgres alone calls an admin, so the tenant
    // refuses the policy change he signs.
    expect(
      (await setMember(alice, handle, 'dave@hub.test', readAll)).status
    ).toBe(204);
    const dave = await signInByMagicLink(dev.base, 'dave@hub.test');
    const daveId = await userIdOf(dev, 'dave@hub.test');
    const sql = postgres(dev.postgres.url, { max: 1 });
    try {
      await sql`update member set admin = true where org = ${id} and user_id = ${daveId}`;
      const res = await setMember(dave, handle, 'erin@hub.test', readAll);
      const body = JSON.parse(await res.text()) as {
        error: string;
        message: string;
      };
      expect([res.status, body.error]).toEqual([500, 'not_an_admin']);
      expect(body.message).toContain(handle);
      expect(body.message).not.toContain(id);
    } finally {
      await sql`update member set admin = false where org = ${id} and user_id = ${daveId}`;
      await sql.end();
    }
  });
});

describe('an organization made before tenant IDs', () => {
  test('keeps its handle as the name of its tenant object and its R2 keys', async () => {
    await seedOrg(dev, {
      id: legacy,
      handle: legacy,
      adminEmail: 'alice@hub.test',
    });
    await migrateRepo(dev, aliceKey, legacy, 'web', [files('old')]);
    const raw = await alice.fetch(`/api/raw/${legacy}/web/src/a.ts`);
    expect(raw.status).toBe(200);
    expect(await raw.text()).toBe("export const a = 'old';\n");

    expect(await tenantIdOf(dev, legacy)).toBe(legacy);
    const policy = value(
      await call<Outcome<{ admins: string[] } | null>>(dev, legacy, 'policy')
    );
    expect(policy?.admins).toContain(aliceWeb);
    expect((await find(legacy, [legacy])).hits.length).toBeGreaterThan(0);
    expect(
      (await r2Keys(legacy)).filter((k) => k.startsWith(`${legacy}/`)).length
    ).toBeGreaterThan(0);
  });
});
