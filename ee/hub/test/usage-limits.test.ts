import type { Scope } from '@thaddeus.run/authority';
import { Identity, ready } from '@thaddeus.run/identity';
import { encodeRecord } from '@thaddeus.run/store';
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from 'bun:test';
import { spawnSync } from 'node:child_process';
import { connect } from 'node:net';
import { join } from 'node:path';
import postgres from 'postgres';

import {
  base64url,
  HubClient,
  HubRefusal,
  type HubTarget,
} from '../../../packages/cli/src/hub-client';
import { type CookieJar, signInByMagicLink } from './support/browser';
import { type Dev, startDev } from './support/dev';
import {
  createOrg,
  linkKeyByHook,
  setMember,
  tenantIdOf,
  userIdOf,
} from './support/hub';
import { migrateRepo } from './support/migrate';
import { b64, call, evict, probe as probeIn } from './support/trusted';
import {
  alarm as alarmIn,
  eventually,
  files,
  forgedStep as forgedStepIn,
  hook as hookIn,
  meter as meterIn,
  migrationOf as migrationIn,
  prepareRaw as prepareIn,
  rowOf,
  setLimit as setLimitIn,
  settled,
  setUserLimit as setUserLimitIn,
  type TransferReport,
  type Usage,
  usage as usageIn,
  usageOf as usageOfIn,
} from './support/usage';

setDefaultTimeout(60_000);

const DAY = 86_400_000;
let dev: Dev;
let sql: postgres.Sql;
let alice: CookieJar;
let bob: CookieJar;
let carol: CookieJar;
let dave: CookieJar;
let aliceId = '';
let bobId = '';
let carolId = '';
let daveId = '';
let owner: Identity;

const refusalOf = (work: Promise<unknown>) =>
  work.then(
    () => null,
    (error: unknown) => error
  );

const counted = ({ databaseSize: _, ...rest }: Usage) => rest;

function nextDaily(now: number): [number, number] {
  const midnight = (Math.floor(now / DAY) + 1) * DAY;
  return [midnight, midnight + 3_600_000];
}

interface Cell {
  text: string;
  title: string | null;
  header: boolean;
}

async function tableRows(html: string, label: string): Promise<Cell[][]> {
  const rows: Cell[][] = [];
  let cell: Cell | undefined;
  const table = `table[aria-label="${label}"] tbody`;
  await new HTMLRewriter()
    .on(`${table} tr`, {
      element() {
        rows.push([]);
      },
    })
    .on(`${table} th, ${table} td`, {
      element(e) {
        cell = {
          text: '',
          title: e.getAttribute('title'),
          header: e.tagName === 'th',
        };
        rows.at(-1)?.push(cell);
      },
      text(t) {
        if (cell !== undefined) cell.text += t.text;
      },
    })
    .transform(new Response(html))
    .text();
  return rows.map((r) => r.map((c) => ({ ...c, text: c.text.trim() })));
}

async function metersOf(html: string): Promise<Record<string, string>[]> {
  const found: Record<string, string>[] = [];
  await new HTMLRewriter()
    .on('[role="meter"]', {
      element(e) {
        found.push(Object.fromEntries(e.attributes));
      },
    })
    .transform(new Response(html))
    .text();
  return found;
}

const withoutSession = (html: string) =>
  html.replace(/me:\$R\[\d+\]=\{id:"[^"]*"/g, 'me:{');

beforeAll(async () => {
  await ready();
  dev = await startDev();
  sql = postgres(dev.postgres.url, { max: 1 });
  [alice, bob, carol, dave] = await Promise.all(
    ['alice', 'bob', 'carol', 'dave'].map((who) =>
      signInByMagicLink(dev.base, `${who}@hub.test`)
    )
  );
  [aliceId, bobId, carolId, daveId] = await Promise.all(
    ['alice', 'bob', 'carol', 'dave'].map((who) =>
      userIdOf(dev, `${who}@hub.test`)
    )
  );
  owner = Identity.create();
  const linked = await fetch(`${dev.base}/__test/link-key`, {
    method: 'POST',
    body: JSON.stringify({
      userId: aliceId,
      did: owner.did,
      machine: 'alice-laptop',
    }),
  });
  expect(linked.status).toBe(200);
}, 300_000);

afterAll(async () => {
  await sql?.end();
  await dev?.stop();
}, 30_000);

describe('hub:limits CLI script', () => {
  const runLimits = (...args: string[]) =>
    spawnSync('bun', ['scripts/limits.ts', ...args], {
      cwd: join(import.meta.dir, '..'),
      encoding: 'utf8',
      env: {
        ...process.env,
        HUB_DB_HOST: '127.0.0.1',
        HUB_DB_PORT: String(dev.postgres.port),
        HUB_DB_NAME: dev.postgres.database,
        HUB_DB_USER: dev.postgres.user,
        HUB_DB_PASSWORD: dev.postgres.password,
      },
    });

  test('reads defaults, updates org and user limits, resets to default, and refuses bad inputs', async () => {
    const org = `lim-${crypto.randomUUID().slice(0, 6)}`;
    expect((await createOrg(alice, org)).status).toBe(201);

    const def = runLimits(org);
    expect([def.status, def.stderr]).toEqual([0, '']);
    expect(def.stdout).toContain('storage   5 GiB (default)');
    expect(def.stdout).toContain('transfer  50 GiB (default)');

    expect(runLimits(org, '--storage', '20GiB').stdout).toContain(
      'storage   5 GiB (default) -> 20 GiB'
    );
    expect(runLimits(org).stdout).toContain('transfer  50 GiB (default)');

    expect(
      runLimits('--user', 'alice@hub.test', '--transfer', '1MiB').stdout
    ).toContain('transfer  25 GiB (default) -> 1 MiB');
    expect(
      runLimits('--user', 'alice@hub.test', '--transfer', 'default').stdout
    ).toContain('transfer  1 MiB -> 25 GiB (default)');

    expect(runLimits(org, '--storage', '0').status).toBe(2);
    expect(runLimits(org, '--storage', '1.5GiB').status).toBe(2);
    expect(runLimits('no-such-org', '--storage', '1GiB').status).toBe(1);
    expect(
      runLimits(
        '--user',
        'alice@hub.test',
        '--transfer',
        '1MiB',
        '--user',
        'bob@hub.test'
      ).status
    ).toBe(2);
    expect(runLimits(org).stdout).toContain('storage   20 GiB');
  });
});

describe('storage accounting, background sizing, and limits', () => {
  test('counts SQLite, R2, overwrites, putIfAbsent, deletes, and survives eviction', async () => {
    const tenant = `su-${crypto.randomUUID().slice(0, 8)}`;
    const R = 'a'.repeat(64);
    const probe = (body: Record<string, unknown>) => probeIn(dev, tenant, body);
    const usage = () => usageIn(dev, tenant);
    const scope = (u: Usage, name: string) =>
      u.scopes.find((s) => s.scope === name) ?? {
        scope: name,
        bytes: 0,
        records: 0,
      };

    const base = await usage();
    expect(base.sized).toBe(true);
    await probe({
      op: 'put',
      key: `trusted/${tenant}/${R}/content/a`,
      value: b64('hello'),
    });
    await probe({
      op: 'put',
      key: `migrate/${tenant}/${R}/state/1`,
      fill: { size: 100_000, seed: 1 },
    });
    await probe({ op: 'put', key: 'authority/audit/x', value: b64('abc') });
    let u = await usage();
    expect(u.bytes - base.bytes).toBe(100_008);
    expect(scope(u, R)).toEqual({ scope: R, bytes: 100_005, records: 2 });

    await probe({
      op: 'put',
      key: `trusted/${tenant}/${R}/content/a`,
      value: b64('hi'),
    });
    expect(
      await probe({
        op: 'putIfAbsent',
        key: 'authority/audit/x',
        fill: { size: 50_000, seed: 2 },
      })
    ).toBe(false);
    await probe({ op: 'delete', key: `migrate/${tenant}/${R}/state/1` });
    u = await usage();
    expect(scope(u, R)).toEqual({ scope: R, bytes: 2, records: 1 });

    await evict(dev, tenant);
    expect(await usage()).toEqual(u);
  });

  test('sizes legacy unsized rows accurately with concurrent writes and rolled-back worker writes', async () => {
    const tenant = `sz-${crypto.randomUUID().slice(0, 8)}`;
    const probe = (body: Record<string, unknown>) => probeIn(dev, tenant, body);
    const usage = () => usageIn(dev, tenant);
    const hook = (path: string) => hookIn(dev, `tenant/${tenant}/${path}`);
    const key = (i: number) => `a/${String(i).padStart(2, '0')}`;
    const size = (i: number) => (i % 3 === 0 ? 40_000 : 100);

    for (let i = 0; i < 8; i++) {
      await probe({ op: 'put', key: key(i), fill: { size: size(i), seed: i } });
    }
    const before = await usage();
    await hook('unsize');
    expect((await usage()).sized).toBe(false);
    await eventually(async () => expect((await usage()).sized).toBe(true));
    expect(counted(await usage())).toEqual(counted(before));

    // Manual slices with mutations on both sides of the scan cursor.
    await hook('unsize?manual=1');
    await hook('size?rows=3');
    await probe({ op: 'put', key: key(0), value: b64('x') });
    await probe({ op: 'delete', key: key(1) });
    await probe({ op: 'put', key: key(6), value: b64('yy') });
    await probe({ op: 'put', key: 'a/zz', value: b64('zzz') });
    while (!(await usage()).sized) await hook('size?rows=3');
    const after = await usage();
    expect(after.bytes).toBe(
      before.bytes - size(0) + 1 - size(1) - size(6) + 2 + 3
    );

    // An unsized row written behind a scan restarts sizing cleanly.
    await hook(`unsize-one?k=${encodeURIComponent(key(0))}&v=four`);
    await eventually(async () => expect((await usage()).sized).toBe(true));
    expect((await usage()).bytes).toBe(after.bytes - 1 + 4);
  }, 120_000);

  test('enforces storage limit, fixed ceiling, and 503 during sizing while keeping reads and rollback working', async () => {
    const org = `slim-${crypto.randomUUID().slice(0, 6)}`;
    expect((await createOrg(alice, org)).status).toBe(201);
    const orgId = await tenantIdOf(dev, org);
    await migrateRepo(dev, owner, org, 'first', [files(4, 2_000)]);

    const used = (await usageOfIn(dev, org)).bytes;
    await setLimitIn(dev, org, { storage: used + 64 * 1024 });
    const refused = await refusalOf(
      migrateRepo(dev, owner, org, 'second', [files(40, 8_000)])
    );
    expect(refused).toBeInstanceOf(HubRefusal);
    expect([
      (refused as HubRefusal).status,
      (refused as HubRefusal).code,
    ]).toEqual([403, 'storage_limit']);

    // Reads, status, and rollback still succeed at the limit.
    expect((await alice.fetch(`/api/tree/${org}/first`)).status).toBe(200);
    const mig = await migrationIn(dev, owner, org, 'second');
    expect((await mig.rollback()).state).toBe('rolled_back');

    // Invalid credentials never leak storage_limit.
    await setLimitIn(dev, org, { storage: 1 });
    const hub = new HubClient(dev.base, owner);
    const badCred = await refusalOf(
      hub.step(
        { org, tenant: orgId, repo: 'first' },
        'not-a-token',
        'open',
        'edit',
        encodeRecord({ consent: 'x' })
      )
    );
    expect((badCred as HubRefusal).code).not.toBe('storage_limit');

    // Raising the limit unblocks writes; fixed ceiling overrides any limit.
    await setLimitIn(dev, org, { storage: 1024 ** 3 });
    await migrateRepo(dev, owner, org, 'third', [files(2, 100)]);
    await hookIn(dev, `tenant/${orgId}/ceiling?bytes=1`);
    const full = await refusalOf(
      migrateRepo(dev, owner, org, 'fourth', [files(2, 100)])
    );
    expect((full as HubRefusal).code).toBe('storage_full');

    // Unsized state returns 503 with Retry-After while reads continue.
    await hookIn(dev, `tenant/${orgId}/ceiling`);
    await hookIn(dev, `tenant/${orgId}/unsize?manual=1`);
    const sizing = await prepareIn(dev, owner, org, 'fifth');
    expect(sizing.status).toBe(503);
    expect(sizing.headers.get('retry-after')).toBe('5');
    expect((await alice.fetch(`/api/tree/${org}/first`)).status).toBe(200);
  }, 180_000);
});

describe('UsageMeter rolling window and daily Postgres snapshots', () => {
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

  test('meter aggregates rolling 30-day totals, ignores public/none, computes retryAfter, rebuilds totals, and survives eviction', async () => {
    const name = `org|${crypto.randomUUID()}`;
    const meter = <T = TransferReport>(method: string, ...args: unknown[]) =>
      meterIn<T>(dev, name, method, ...args);

    await meter('add', entry('user:a', 100));
    await meter('add', entry('user:a', 60));
    await meter('add', entry('public', 10_000));
    await meter('add', entry('none', 10_000));
    expect((await meter('report')).used).toBe(160);
    expect(await meter<Decision>('check', 161)).toMatchObject({
      allowed: true,
      used: 160,
    });

    await meter('testClock', 10 * DAY);
    await meter('add', entry('user:a', 100));
    const refused = await meter<Decision>('check', 180);
    expect(refused.allowed).toBe(false);
    expect(Math.ceil((refused.retryAfter ?? 0) / 86_400)).toBe(20);

    // Eviction preserves state and clock offset; dropping daily totals rebuilds on open.
    await meter('testEvict').catch(() => undefined);
    expect((await meter('report')).used).toBe(260);
    await meter('testForgetTotals');
    expect((await meter('report')).used).toBe(260);

    await meter('testClock', 45 * DAY);
    await meter('testAlarm');
    await meter('testClock', 0);
    expect((await meter('report')).used).toBe(0);
  });

  test('daily alarms copy storage and transfer to Postgres, prune >400d rows, and skip orphan objects', async () => {
    const org = `days-${crypto.randomUUID().slice(0, 6)}`;
    expect((await createOrg(alice, org)).status).toBe(201);
    await migrateRepo(dev, owner, org, 'app', [files(2, 2_000)]);
    const orgId = await tenantIdOf(dev, org);

    const { next } = await alarmIn(dev, `tenant/${orgId}/alarm`);
    const [from, to] = nextDaily(Date.now());
    expect(next).toBeGreaterThanOrEqual(from);
    expect(next).toBeLessThan(to);

    const countedUsage = await usageIn(dev, orgId);
    const [stored] = await sql<{ n: number; bytes: number }[]>`
      select count(*)::int as n, sum(bytes)::int as bytes
      from usage_storage_day where org = ${orgId}`;
    expect(stored).toEqual({
      n: countedUsage.scopes.length,
      bytes: countedUsage.bytes,
    });

    // Meter alarm persists yesterday's rows per payer.
    await meterIn(dev, `org|${orgId}`, 'add', {
      who: 'user:a',
      key: 'web',
      group: 'read',
      received: 1,
      sent: 9,
    });
    await meterIn(dev, `org|${orgId}`, 'testClock', DAY);
    await meterIn(dev, `org|${orgId}`, 'testAlarm');
    const trows = await sql<{ who: string; sent: string }[]>`
      select who, sent from usage_transfer_day where org = ${orgId} and who = 'user:a'`;
    expect(trows.map((r) => [r.who, Number(r.sent)])).toEqual([['user:a', 9]]);

    // Old rows >400d are pruned; orphan tenants write nothing.
    await sql`insert into usage_storage_day (org, day, scope, bytes, records)
      values (${orgId}, current_date - 401, 'org', 1, 1)`;
    await alarmIn(dev, `tenant/${orgId}/alarm`);
    expect(
      await sql`select 1 from usage_storage_day where org = ${orgId} and day < current_date - 400`
    ).toHaveLength(0);

    const lone = `lone-${crypto.randomUUID().slice(0, 6)}`;
    await probeIn(dev, lone, { op: 'put', key: 'a', value: b64('1') });
    expect((await alarmIn(dev, `tenant/${lone}/alarm`)).next).not.toBeNull();
    expect(
      await sql`select 1 from usage_storage_day where org = ${lone}`
    ).toHaveLength(0);
  }, 120_000);
});

describe('live transfer metering, machine-payer attribution, and usage pages', () => {
  const org = `xfer-${crypto.randomUUID().slice(0, 6)}`;
  const beta = `beta-${crypto.randomUUID().slice(0, 6)}`;
  const BIG = files(1, 2 * 1024 * 1024)['f0.txt'] ?? '';
  let orgId = '';
  let betaId = '';
  let service = '';

  async function sendStep(
    target: HubTarget,
    token: string,
    signer: Identity,
    step: string,
    scope: Scope,
    body: Uint8Array<ArrayBuffer> = new Uint8Array()
  ): Promise<Response> {
    const { proof } = await new HubClient(dev.base, signer).prove(
      target,
      token,
      step,
      scope,
      body
    );
    return fetch(`${dev.base}/api/trusted/${org}/app/migrate/${step}`, {
      method: 'POST',
      headers: {
        'x-thaddeus-token': token,
        'x-thaddeus-proof': base64url(
          new TextEncoder().encode(JSON.stringify(proof))
        ),
      },
      body,
      keepalive: false,
    });
  }

  test('meters web/public/HEAD/cancelled/migration traffic, enforces limits, hides limits from forged or removed callers, and renders usage pages without leaking IDs', async () => {
    expect((await createOrg(alice, org)).status).toBe(201);
    expect((await createOrg(dave, beta)).status).toBe(201);
    orgId = await tenantIdOf(dev, org);
    betaId = await tenantIdOf(dev, beta);
    service = await call<string>(dev, orgId, 'did');

    await migrateRepo(dev, owner, org, 'app', [
      { 'big.txt': BIG, 'small.txt': 'small\n' },
    ]);
    await migrateRepo(dev, owner, org, 'pub', [{ 'a.txt': 'public text\n' }]);
    await migrateRepo(dev, owner, org, 'gone', [files(2, 1_000)]);
    expect(
      (await (await migrationIn(dev, owner, org, 'gone')).rollback()).state
    ).toBe('rolled_back');
    expect(
      (
        await alice.json(
          `/api/orgs/${org}/repos/pub/visibility`,
          { public: true },
          { keepalive: false }
        )
      ).status
    ).toBe(204);
    const readApp = [{ repo: 'app', scopes: ['read'], paths: ['**'] }];
    expect((await setMember(alice, org, 'bob@hub.test', readApp)).status).toBe(
      204
    );
    expect((await setMember(alice, org, 'dave@hub.test', readApp)).status).toBe(
      204
    );

    const orgMeter = () => meterIn(dev, `org|${orgId}`, 'report');
    const userMeter = (uid: string) => meterIn(dev, `user|${uid}`, 'report');

    // Member download, HEAD (0 bytes), public read, and signed-in outsider read.
    const raw = await alice.fetch(`/api/raw/${org}/app/big.txt`);
    expect(raw.status).toBe(200);
    expect((await raw.arrayBuffer()).byteLength).toBe(BIG.length);
    const head = await alice.fetch(`/api/raw/${org}/app/big.txt`, {
      method: 'HEAD',
    });
    expect(head.status).toBe(200);
    await head.arrayBuffer();
    expect(
      (await (await bob.fetch(`/api/tree/${org}/app`)).text()).length
    ).toBeGreaterThan(0);
    expect(
      (await (await dave.fetch(`/api/tree/${org}/app`)).text()).length
    ).toBeGreaterThan(0);
    expect(
      (await (await fetch(`${dev.base}/api/raw/${org}/pub/a.txt`)).text())
        .length
    ).toBeGreaterThan(0);
    expect(
      (await (await carol.fetch(`/api/raw/${org}/pub/a.txt`)).text()).length
    ).toBeGreaterThan(0);

    const aliceRaw = await settled(async () => {
      const r = await rowOf(orgMeter(), `user:${aliceId}`, 'raw');
      return r !== undefined && r.requests >= 2 ? r : undefined;
    });
    expect(aliceRaw?.sent).toBe(BIG.length);
    expect(
      await settled(() => rowOf(orgMeter(), 'public', 'raw'))
    ).toMatchObject({
      requests: 2,
    });
    expect(
      await settled(() => rowOf(userMeter(carolId), `org:${orgId}`, 'raw'))
    ).toMatchObject({ requests: 1 });
    expect((await meterIn(dev, `org|${betaId}`, 'report')).rows).toEqual([]);

    // Early socket close is counted once and never more than file size.
    const beforeClose = await settled(() =>
      rowOf(orgMeter(), `user:${aliceId}`, 'raw')
    );
    const url = new URL(dev.base);
    await new Promise<void>((resolve, reject) => {
      const socket = connect(Number(url.port), url.hostname, () => {
        socket.write(
          `GET /api/raw/${org}/app/big.txt HTTP/1.1\r\nHost: ${url.host}\r\nCookie: ${alice.header()}\r\nConnection: close\r\n\r\n`
        );
      });
      socket.once('data', () => {
        socket.destroy();
        resolve();
      });
      socket.once('error', reject);
    });
    const afterClose = await settled(async () => {
      const r = await rowOf(orgMeter(), `user:${aliceId}`, 'raw');
      return r !== undefined && r.requests > (beforeClose?.requests ?? 0)
        ? r
        : undefined;
    });
    expect(
      (afterClose?.sent ?? 0) - (beforeClose?.sent ?? 0)
    ).toBeLessThanOrEqual(BIG.length);

    // User limit and org limit return 429 + Retry-After, redirect pages to /limit,
    // keep public reads + settings + status/rollback working, and never bill forged/expired proofs.
    await setUserLimitIn(dev, bobId, 1);
    const bobBlocked = await bob.fetch(`/api/tree/${org}/app`);
    expect(bobBlocked.status).toBe(429);
    expect((await bobBlocked.json<{ error: string }>()).error).toBe(
      'user_transfer_limit'
    );
    expect(Number(bobBlocked.headers.get('retry-after'))).toBeGreaterThan(0);
    await setUserLimitIn(dev, bobId, null);

    await setLimitIn(dev, org, { transfer: 1 });
    const orgBlocked = await alice.fetch(`/api/tree/${org}/app`);
    expect(orgBlocked.status).toBe(429);
    expect((await orgBlocked.json<{ error: string }>()).error).toBe(
      'transfer_limit'
    );
    const pageRedirect = await alice.fetch(`/${org}/app/tree/small.txt`);
    expect(pageRedirect.status).toBe(307);
    expect(pageRedirect.headers.get('location') ?? '').toContain('/limit?');
    expect((await alice.fetch(`/${org}/settings/members`)).status).toBe(200);
    expect((await fetch(`${dev.base}/api/raw/${org}/pub/a.txt`)).status).toBe(
      200
    );

    // Forged proof and expired token get 403 (never 429) and bill to `none`.
    const target: HubTarget = { org, tenant: orgId, repo: 'app' };
    const validToken = await new HubClient(dev.base, owner).issue(
      target,
      service
    );
    const expiredToken = await new HubClient(dev.base, owner).issue(
      target,
      service,
      1
    );
    await Bun.sleep(5);
    const sendForged = await forgedStepIn(
      dev,
      owner,
      Identity.create(),
      org,
      'app',
      'status'
    );
    const forged = await sendForged();
    expect(forged.status).toBe(403);
    expect((await forged.json<{ error: string }>()).error).toBe('bad_proof');
    const expRes = await sendStep(
      target,
      expiredToken,
      owner,
      'missing',
      'edit'
    );
    expect(expRes.status).toBe(403);
    expect((await expRes.json<{ error: string }>()).error).toBe('expired');
    const ownOver = await sendStep(
      target,
      validToken,
      owner,
      'missing',
      'edit'
    );
    expect(ownOver.status).toBe(429);
    await ownOver.arrayBuffer();

    // Removed member's valid token learns nothing of org transfer limit.
    const bobKey = Identity.create();
    await linkKeyByHook(dev, 'bob@hub.test', bobKey.did);
    expect(
      (
        await setMember(alice, org, 'bob@hub.test', [
          {
            repo: 'app',
            scopes: ['edit', 'execute', 'integrate', 'read', 'review'],
            paths: ['**'],
          },
        ])
      ).status
    ).toBe(204);
    const bobToken = await new HubClient(dev.base, bobKey).issue(
      target,
      service
    );
    expect(
      (
        await alice.json(
          `/api/orgs/${org}/members/${bobId}/remove`,
          {},
          { keepalive: false }
        )
      ).status
    ).toBe(204);
    const bobAfterRemove = await sendStep(
      target,
      bobToken,
      bobKey,
      'finish',
      'edit'
    );
    expect(bobAfterRemove.status).not.toBe(429);
    await bobAfterRemove.arrayBuffer();

    // Reset transfer limit and check usage pages & privacy/redaction.
    await setLimitIn(dev, org, { transfer: null });
    expect((await bob.fetch(`/${org}/settings/usage`)).status).toBe(404);
    expect((await carol.fetch(`/${org}/settings/usage`)).status).toBe(404);
    expect(
      (
        await fetch(`${dev.base}/settings/usage`, { redirect: 'manual' })
      ).headers.get('location')
    ).toContain('/sign-in');

    const orgHtml = await (await alice.fetch(`/${org}/settings/usage`)).text();
    const orgMeters = await metersOf(orgHtml);
    expect(orgMeters.map((m) => m['aria-label'])).toEqual([
      'Storage',
      'Transfer',
    ]);
    const storageRows = await tableRows(orgHtml, 'Storage by repository');
    expect(
      storageRows.find((r) => r[0]?.text.startsWith('gone'))?.[0]?.text
    ).toContain('withdrawn');
    const memberRows = await tableRows(orgHtml, 'Transfer by member');
    const memberNames = memberRows.map((r) => r[0]?.text);
    expect(memberNames).toContain('alice@hub.test');
    expect(memberNames).toContain('removed member');
    expect(memberNames).not.toContain('bob@hub.test');
    expect(orgHtml).toContain('alice-laptop');
    for (const secret of [aliceId, bobId, carolId, daveId, owner.did, orgId]) {
      expect(withoutSession(orgHtml)).not.toContain(secret);
    }

    // Rename org and verify member sees new handle while outsider sees "another organization".
    const renamed = `ren-${crypto.randomUUID().slice(0, 6)}`;
    expect(
      (await alice.json(`/api/orgs/${org}/rename`, { handle: renamed })).ok
    ).toBe(true);
    const davePage = await (await dave.fetch('/settings/usage')).text();
    expect(
      (await tableRows(davePage, 'Transfer by organization')).map(
        (r) => r[0]?.text
      )
    ).toEqual([renamed]);
    expect(davePage).not.toContain('alice@hub.test');

    const carolPage = withoutSession(
      await (await carol.fetch('/settings/usage')).text()
    );
    expect(
      (await tableRows(carolPage, 'Transfer by organization')).map(
        (r) => r[0]?.text
      )
    ).toEqual(['another organization']);
    expect(carolPage).not.toContain(org);
    expect(carolPage).not.toContain(renamed);
  }, 240_000);
});
