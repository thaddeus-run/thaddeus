import { Identity, ready } from '@thaddeus.run/identity';
import { PATCH_FILES } from '@thaddeus.run/migrate';
import { encodeRecord } from '@thaddeus.run/store';
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from 'bun:test';
import postgres from 'postgres';

import {
  HubClient,
  HubRefusal,
  PREPARE_DOMAIN,
  RESOLVE_DOMAIN,
  signBody,
} from '../../../packages/cli/src/hub-client';
import { CookieJar, sessionOf, signInByMagicLink } from './support/browser';
import { type Dev, randomHex, startDev } from './support/dev';
import {
  createOrg,
  linkKeyByHook,
  policyOf,
  seedOrg,
  setMember,
  tenantIdOf,
} from './support/hub';
import { migrateRepo } from './support/migrate';
import {
  evidenceRecords,
  readSource,
  sourceRepo,
  transferTo,
} from './support/source';
import { evict } from './support/trusted';

setDefaultTimeout(120_000);

const NOT_FOUND = '{"error":"not_found"}';
const BIG = 'x'.repeat(300 * 1024);

let dev: Dev;
let alice: CookieJar;
let bob: CookieJar;
let carol: CookieJar;
let dave: CookieJar;
let nobody: CookieJar;
let aliceKey: Identity;
let bobKey: Identity;

const browseOrg = `brw-${randomHex(5)}`;
const betaOrg = `beta-${randomHex(5)}`;
const renFirst = `ren-${randomHex(5)}`;
const renSecond = `ren2-${randomHex(5)}`;
const neverHandle = `never-${randomHex(5)}`;
let renOrgId = '';
let renCurrent = renFirst;
const edit = { repo: 'app', scopes: ['edit'], paths: ['**'] };
const symbol = {
  repo: 'app',
  scopes: ['read'],
  paths: ['secret/**'],
  except: ['src/private/**'],
  symbols: { family: 'typescript', version: '1', ids: ['a'.repeat(64)] },
};
let internalMig: Awaited<ReturnType<typeof migrateRepo>>;

async function withSql<T>(run: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(dev.postgres.url, { max: 1 });
  try {
    return await run(sql);
  } finally {
    await sql.end();
  }
}

async function get(jar: CookieJar, path: string) {
  const res = await jar.fetch(path);
  return { status: res.status, body: await res.text(), headers: res.headers };
}

async function tree(jar: CookieJar, query = '', o = browseOrg, r = 'app') {
  const res = await get(jar, `/api/tree/${o}/${r}${query}`);
  const json =
    res.status === 200
      ? (JSON.parse(res.body) as {
          version: number;
          revision: string;
          head: number;
          entries: { path: string }[];
        })
      : null;
  return {
    ...res,
    json,
    paths: json === null ? null : json.entries.map((e) => e.path).sort(),
  };
}

const raw = (
  jar: CookieJar,
  path: string,
  query = '',
  o = browseOrg,
  r = 'app'
) => get(jar, `/api/raw/${o}/${r}/${path}${query}`);

const search = (jar: CookieJar, body: unknown, org = browseOrg) =>
  jar.json(`/api/search/${org}/app`, body, { keepalive: false });
const symbols = { kind: 'symbols', text: 'a' };

const visibility = (
  jar: CookieJar,
  isPublic: boolean,
  r = 'app',
  o = browseOrg
) =>
  jar.json(
    `/api/orgs/${o}/repos/${r}/visibility`,
    { public: isPublic },
    { keepalive: false }
  );

const rename = (jar: CookieJar, handle: string, next: string) =>
  jar.json(`/api/orgs/${handle}/rename`, { handle: next });

async function signedPost(
  path: string,
  domain: string,
  body: unknown,
  signer: Identity
) {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  const res = await fetch(`${dev.base}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-thaddeus-signature': signBody(signer, domain, bytes),
    },
    body: bytes,
    keepalive: false,
  });
  return { status: res.status, body: await res.text() };
}

beforeAll(async () => {
  await ready();
  dev = await startDev();
  [alice, bob, carol] = await Promise.all(
    ['alice', 'bob', 'carol'].map((who) =>
      signInByMagicLink(dev.base, `${who}@hub.test`)
    )
  );
  nobody = new CookieJar(dev.base);
  aliceKey = Identity.create();
  bobKey = Identity.create();
  await linkKeyByHook(dev, 'alice@hub.test', aliceKey.did);
  await linkKeyByHook(dev, 'bob@hub.test', bobKey.did);

  const mkOrg = async (jar: CookieJar, handle: string) => {
    const res = await createOrg(jar, handle);
    await res.text();
    expect(res.status).toBe(201);
  };
  await mkOrg(alice, browseOrg);
  await migrateRepo(dev, aliceKey, browseOrg, 'app', [
    {
      'src/a.ts': 'export const a = 1;\n',
      'src/auth/login.ts': 'login one\n',
      '.env': 'TOKEN=1\n',
      'README.md': '# app\n',
      'old.txt': 'gone later\n',
    },
    { 'src/a.ts': 'export const a = 2;\n', 'old.txt': null, 'big.txt': BIG },
    {
      'src/a.ts': 'export const a = 3;\n',
      'src/auth/login.ts': 'login three\n',
      '.env': 'TOKEN=3\n',
    },
  ]);
  internalMig = await migrateRepo(dev, aliceKey, browseOrg, 'internal', [
    { 'notes.md': 'ours\n' },
  ]);
  expect(
    (
      await setMember(alice, browseOrg, 'bob@hub.test', [
        { repo: 'app', scopes: ['read'], paths: ['**'] },
      ])
    ).status
  ).toBe(204);

  await mkOrg(carol, betaOrg);
  const carolKey = Identity.create();
  await linkKeyByHook(dev, 'carol@hub.test', carolKey.did);
  await migrateRepo(dev, carolKey, betaOrg, 'app', [
    {
      'src/a.ts': 'beta\n',
      'src/private/b.ts': 'excluded\n',
      'secret/c.ts': 'symbol only\n',
    },
  ]);
  const email = 'dave@hub.test';
  const read = { repo: 'app', scopes: ['read'], paths: ['src/**'] };
  expect((await setMember(carol, betaOrg, email, [read, symbol])).status).toBe(
    204
  );
  expect((await setMember(alice, browseOrg, email, [edit])).status).toBe(204);
  dave = await signInByMagicLink(dev.base, email);

  await mkOrg(alice, renFirst);
  renOrgId = await tenantIdOf(dev, renFirst);
  await migrateRepo(dev, aliceKey, renFirst, 'web', [
    { 'src/a.ts': "export const a = 'one';\n" },
    { 'src/a.ts': "export const a = 'two';\n" },
  ]);
  expect(
    (
      await setMember(alice, renFirst, 'carol@hub.test', [
        { repo: 'web', scopes: ['read'], paths: ['**'] },
      ])
    ).status
  ).toBe(204);
}, 400_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

async function directory(jar: CookieJar): Promise<unknown> {
  const res = await get(jar, '/api/orgs');
  expect(res.status).toBe(200);
  return JSON.parse(res.body) as unknown;
}

// Both tenants have an app. Dave may only read the one in beta.
const beta = {
  org: betaOrg,
  name: betaOrg,
  admin: false,
  repositories: [{ name: 'app' }],
};
const browse = {
  org: browseOrg,
  name: browseOrg,
  admin: false,
  repositories: [],
};

test('THA-59: repository discovery follows read grants per tenant and survives a rebuild', async () => {
  const email = 'dave@hub.test';
  const inspect = `/api/workspaces/${betaOrg}/app?directory=1`;
  expect((await dave.fetch(inspect)).status).toBe(200);
  expect((await tree(dave, '', betaOrg)).paths).toEqual(['src/a.ts']);
  const internal = { repo: 'internal', scopes: ['read'], paths: ['**'] };
  expect(
    (await setMember(alice, browseOrg, email, [edit, symbol, internal])).status
  ).toBe(204);
  expect(await directory(dave)).toEqual([
    beta,
    { ...browse, repositories: [{ name: 'internal' }] },
  ]);
  expect((await setMember(alice, browseOrg, email, [edit])).status).toBe(204);
  expect(await directory(dave)).toEqual([beta, browse]);
  await withSql((sql) => sql`reindex index concurrently repository_served_idx`);
  expect(await directory(dave)).toEqual([beta, browse]);
});

test('THA-60, THA-76: private search follows the current grant in each tenant', async () => {
  const email = 'dave@hub.test';
  const grant = { repo: 'app', scopes: ['read'], paths: ['**'] };
  expect((await setMember(alice, browseOrg, email, [grant])).status).toBe(204);
  const code = { kind: 'code', text: 'export', limit: 1 };
  const first = await search(dave, code);
  expect(first.status).toBe(200);
  expect(first.headers.get('cache-control')).toBe('private, no-store');
  const page = await first.json<{ next: unknown }>();
  expect(page).toMatchObject({
    revision: (await tree(dave)).json?.revision,
    version: 3,
    scope: 'repository',
    index: 'direct',
    rows: [{ path: 'src/a.ts', line: 1, text: 'export const a = 3;' }],
  });
  expect(page.next).not.toBeNull();
  expect(await (await search(dave, symbols)).json()).toMatchObject({
    index: 'current',
    coverage: { supported: 2 },
    rows: [{ path: 'src/a.ts', locator: { name: 'a' } }],
  });
  // The same session can read app/src/a.ts in both tenants.
  expect(await (await search(dave, symbols, betaOrg)).json()).toMatchObject({
    coverage: { supported: 1 },
    rows: [],
  });
  const betaCode = { kind: 'code', text: 'a' };
  expect(await (await search(dave, betaCode, betaOrg)).json()).toMatchObject({
    rows: [{ path: 'src/a.ts', text: 'beta' }],
    scanned: { files: 1, bytes: 5 },
    skipped: [],
    next: null,
  });
  expect(
    (await search(dave, { ...code, after: page.next }, betaOrg)).status
  ).toBe(409);
  const narrower = { ...grant, except: ['src/a.ts'] };
  expect((await setMember(alice, browseOrg, email, [narrower])).status).toBe(
    204
  );
  expect((await search(dave, { ...code, after: page.next })).status).toBe(409);
  expect(await (await search(dave, symbols)).json()).toMatchObject({
    scope: 'restricted',
    coverage: { supported: 1 },
    rows: [],
  });
  expect(await (await search(dave, code)).json()).toMatchObject({ rows: [] });
  for (const bad of [
    { text: '' },
    { limit: 201 },
    { kind: 'history' },
    { after: {} },
  ]) {
    expect((await search(dave, { ...code, ...bad })).status).toBe(400);
  }
  expect((await setMember(alice, browseOrg, email, [edit])).status).toBe(204);
  for (const refusal of [
    await search(dave, symbols),
    await search(dave, code),
    await search(carol, symbols),
  ]) {
    expect([refusal.status, await refusal.text()]).toEqual([404, NOT_FOUND]);
  }
});

describe('versioned browsing and path exclusions', () => {
  test('reads pinned versions, deleted files, large files, and rejects invalid versions', async () => {
    const head = await tree(alice);
    const v1 = await tree(alice, '?at=1');
    expect(head.json).toMatchObject({ version: 3, head: 3 });
    expect(v1.json).toMatchObject({ version: 1, head: 3 });
    expect(v1.json?.revision).not.toBe(head.json?.revision);
    expect((await raw(alice, 'src/a.ts')).body).toBe('export const a = 3;\n');
    expect((await raw(alice, 'old.txt', '?at=1')).body).toBe('gone later\n');
    expect((await raw(alice, 'old.txt')).status).toBe(404);

    for (const bad of ['0', '4', 'abc', '-1']) {
      const res = await tree(alice, `?at=${bad}`);
      expect([res.status, res.body]).toEqual([404, NOT_FOUND]);
    }

    const page = await get(alice, `/${browseOrg}/app/tree/big.txt?at=2`);
    expect(page.status).toBe(200);
    expect(page.body).not.toContain('x'.repeat(1024));
    expect((await raw(alice, 'big.txt', '?at=2')).body.length).toBe(BIG.length);
  });

  test('path exclusions hide excluded files across tree, raw, pages, changes, and parts', async () => {
    const most = {
      repo: 'app',
      scopes: ['read'],
      paths: ['**'],
      except: ['.env', 'src/auth/**'],
    };
    expect((await raw(bob, '.env')).body).toBe('TOKEN=3\n');
    expect(
      (await setMember(alice, browseOrg, 'bob@hub.test', [most])).status
    ).toBe(204);

    // Invalid exclusion patterns are refused without weakening existing exclusions.
    for (const except of [['**'], ['../up'], ['a/*/b']]) {
      expect(
        (
          await setMember(alice, browseOrg, 'bob@hub.test', [
            { ...most, except },
          ])
        ).status
      ).toBe(400);
    }

    expect((await tree(bob)).paths).toEqual([
      'README.md',
      'big.txt',
      'src/a.ts',
    ]);
    for (const res of [
      await raw(bob, '.env'),
      await raw(bob, 'src/auth/login.ts', '?at=1'),
      await raw(bob, 'src/nope.ts'),
    ]) {
      expect([res.status, res.body]).toEqual([404, NOT_FOUND]);
    }
    expect((await bob.fetch(`/${browseOrg}/app/tree/.env`)).status).toBe(404);
    const fileHtml = await get(bob, `/${browseOrg}/app/tree/src/a.ts`);
    expect(fileHtml.status).toBe(200);
    const homeHtml = await get(bob, '/');
    expect(homeHtml.status).toBe(200);
    expect(homeHtml.body).toContain(`/${browseOrg}/app/tree`);
    for (const html of [fileHtml.body, homeHtml.body]) {
      for (const secret of ['login.ts', '.env', 'src/auth']) {
        expect(html).not.toContain(secret);
      }
    }

    const change = await get(bob, `/api/changes/${browseOrg}/app/3`);
    const parsed = JSON.parse(change.body) as {
      files: { path: string }[];
      hidden: number;
    };
    expect(parsed.files.map((f) => f.path)).toEqual(['src/a.ts']);
    expect(parsed.hidden).toBe(2);
    expect(change.body).not.toContain('login');
    expect(change.body).not.toContain('TOKEN');

    const part = await get(bob, `/api/changes/${browseOrg}/app/3?part=0`);
    expect(part.status).toBe(200);
    expect(part.body).not.toContain('login');
    expect(part.body).not.toContain('.env');
  });
});

describe('public repositories', () => {
  test('visibility changes enforce admin/CSRF auth, expose only the public repo with no-store, and drop reader when made private or rolled back', async () => {
    expect((await tree(nobody)).status).toBe(401);
    expect((await tree(carol)).body).toBe(NOT_FOUND);
    expect((await visibility(bob, true)).status).toBe(403);
    expect((await visibility(carol, true)).status).toBe(404);
    expect(
      (
        await alice.json(
          `/api/orgs/${browseOrg}/repos/app/visibility`,
          { public: true },
          { origin: 'https://evil.example', keepalive: false }
        )
      ).status
    ).toBe(403);

    expect((await visibility(alice, true)).status).toBe(204);
    const workers = (await policyOf(dev, browseOrg)).members.filter(
      (m) => m.kind === 'worker'
    );
    expect(workers).toHaveLength(1);
    expect(workers[0]?.grants).toEqual([
      { repo: 'app', scopes: ['read'], paths: ['**'] },
    ]);

    const pubRaw = await raw(nobody, 'src/a.ts', '?at=1');
    expect(pubRaw.status).toBe(200);
    expect(pubRaw.body).toBe('export const a = 1;\n');
    expect(pubRaw.headers.get('cache-control')).toBe('private, no-store');
    expect(
      await (await search(nobody, { ...symbols, at: 1 })).json()
    ).toMatchObject({
      version: 1,
      head: 3,
      scope: 'public',
      rows: [{ path: 'src/a.ts' }],
    });
    expect((await raw(carol, '.env')).body).toBe('TOKEN=3\n');

    // Sibling private repos, other orgs, and settings stay closed.
    expect(
      (await raw(nobody, 'notes.md', '', browseOrg, 'internal')).status
    ).toBe(401);
    expect((await tree(nobody, '', betaOrg)).status).toBe(401);
    expect((await carol.fetch(`/${browseOrg}/app/settings`)).status).toBe(404);

    // Concurrent visibility toggles keep Postgres and policy consistent.
    const toggles = await Promise.all(
      [true, false, true, false].map((flag) => visibility(alice, flag))
    );
    for (const r of toggles) expect([204, 409]).toContain(r.status);

    // Making private drops the worker reader and restores Bob's exclusions.
    expect((await visibility(alice, false)).status).toBe(204);
    expect((await search(nobody, symbols)).status).toBe(401);
    expect((await raw(nobody, 'src/a.ts')).status).toBe(401);
    expect((await raw(bob, '.env')).status).toBe(404);
    expect(
      (await policyOf(dev, browseOrg)).members.filter(
        (m) => m.kind === 'worker'
      )
    ).toEqual([]);

    // Rollback withdraws a public repo and blocks re-publishing it.
    expect((await visibility(alice, true, 'internal')).status).toBe(204);
    const target = {
      org: browseOrg,
      tenant: await tenantIdOf(dev, browseOrg),
      repo: 'internal',
    };
    const token = await internalMig.hub.issue(target, internalMig.service);
    await internalMig.hub
      .migration(target, token, internalMig.service)
      .rollback();
    expect(
      (await raw(nobody, 'notes.md', '', browseOrg, 'internal')).status
    ).toBe(401);
    expect((await visibility(alice, true, 'internal')).status).toBe(404);
  });

  test('visitor IP rate limit caps anonymous reads at 120/min without blocking other IPs or signed-in users', async () => {
    expect((await visibility(alice, true)).status).toBe(204);
    const ip = '203.0.113.50';
    const from = (address: string, path = `/api/tree/${browseOrg}/app`) =>
      fetch(`${dev.base}${path}`, {
        headers: { 'cf-connecting-ip': address },
        redirect: 'manual',
      });
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) {
      codes.push(
        ...(await Promise.all(
          Array.from({ length: 10 }, async () => {
            const res = await from(ip);
            await res.text();
            return res.status;
          })
        ))
      );
    }
    expect(codes.filter((c) => c === 200)).toHaveLength(120);
    const over = await from(ip, `/api/changes/${browseOrg}/app/3?part=0`);
    expect(over.status).toBe(429);
    await over.text();
    // RateLimiter DO persists its count across Durable Object eviction.
    const evicted = await fetch(
      `${dev.base}/__test/ratelimit/evict?k=${encodeURIComponent(`read|${ip}`)}`,
      { method: 'POST' }
    );
    expect(evicted.status).toBe(200);
    const afterEvict = await from(ip);
    expect(afterEvict.status).toBe(429);
    await afterEvict.text();
    expect((await from('203.0.113.51')).status).toBe(200);
    expect(
      (
        await carol.fetch(`/api/tree/${browseOrg}/app`, {
          headers: { 'cf-connecting-ip': ip },
        })
      ).status
    ).toBe(200);
  });

  test('org-wide visitor rate limit caps anonymous reads at 600/min without blocking signed-in readers or other orgs', async () => {
    const capOrg = `orgcap-${randomHex(4)}`;
    expect((await createOrg(alice, capOrg)).status).toBe(201);
    await migrateRepo(dev, aliceKey, capOrg, 'app', [
      { 'src/a.ts': 'export const a = 1;\n' },
    ]);
    expect(
      (
        await setMember(alice, capOrg, 'bob@hub.test', [
          { repo: 'app', scopes: ['read'], paths: ['**'] },
        ])
      ).status
    ).toBe(204);
    expect(
      (
        await alice.json(
          `/api/orgs/${capOrg}/repos/app/visibility`,
          { public: true },
          { keepalive: false }
        )
      ).status
    ).toBe(204);

    const key = `read-org|${await tenantIdOf(dev, capOrg)}`;
    expect(
      (
        await fetch(
          `${dev.base}/__test/ratelimit/reset?k=${encodeURIComponent(key)}`,
          { method: 'POST' }
        )
      ).status
    ).toBe(200);

    const from = async (address: string) => {
      const res = await fetch(`${dev.base}/api/tree/${capOrg}/app`, {
        headers: { 'cf-connecting-ip': address },
      });
      await res.text();
      return res.status;
    };
    const started = Date.now();
    const codes: number[] = [];
    for (let addr = 1; addr <= 6; addr++) {
      for (let batch = 0; batch < 10; batch++) {
        codes.push(
          ...(await Promise.all(
            Array.from({ length: 10 }, () => from(`198.51.100.${addr}`))
          ))
        );
      }
    }
    expect(codes.filter((c) => c === 200)).toHaveLength(600);
    const refused = await from('198.51.100.7');
    expect(Date.now() - started).toBeLessThan(55_000);
    expect(refused).toBe(429);
    // Signed-in member and outsider are unaffected; another org keeps its own boundary.
    expect((await tree(bob, '', capOrg)).status).toBe(200);
    expect((await raw(carol, 'src/a.ts', '', capOrg)).status).toBe(200);
    expect((await tree(nobody, '', betaOrg)).status).toBe(401);
  }, 240_000);
});

describe('organization handle rename', () => {
  test('validates permissions/handles, preserves tenant ID & credentials, redirects members, and hides old handle from outsiders', async () => {
    expect((await rename(bob, renFirst, `x-${randomHex(4)}`)).status).toBe(404);
    expect((await rename(carol, renFirst, `x-${randomHex(4)}`)).status).toBe(
      403
    );
    for (const bad of ['Upper', '-dash', 'api', '']) {
      expect((await rename(alice, renFirst, bad)).status).toBe(400);
    }
    expect((await rename(alice, renFirst, betaOrg)).status).toBe(409);

    const sessionId = (await sessionOf(alice))?.session.id ?? '';
    expect((await raw(alice, 'src/a.ts', '', renFirst, 'web')).status).toBe(
      200
    );
    const credBefore = await withSql(
      (sql) =>
        sql`select token from session_credential where session_id = ${sessionId} and org = ${renOrgId}`
    );

    const renamed = await rename(alice, renFirst, renSecond);
    expect([renamed.status, JSON.parse(await renamed.text())]).toEqual([
      200,
      { handle: renSecond },
    ]);
    renCurrent = renSecond;

    expect(await tenantIdOf(dev, renSecond)).toBe(renOrgId);
    expect((await raw(alice, 'src/a.ts', '', renSecond, 'web')).body).toBe(
      "export const a = 'two';\n"
    );
    const credAfter = await withSql(
      (sql) =>
        sql`select token from session_credential where session_id = ${sessionId} and org = ${renOrgId}`
    );
    expect([...credAfter]).toEqual([...credBefore]);

    // Old handle 308-redirects members with query preserved and no-store; writes get 404.
    const redir = await alice.fetch(`/api/raw/${renFirst}/web/src/a.ts?at=1`);
    expect([redir.status, redir.headers.get('location')]).toEqual([
      308,
      `/api/raw/${renSecond}/web/src/a.ts?at=1`,
    ]);
    expect(redir.headers.get('cache-control')).toBe('private, no-store');
    // An open Search tab still posts the query to the retired handle.
    const oldSearch = `/api/search/${renFirst}/web`;
    const found = await fetch(dev.base + oldSearch, {
      method: 'POST',
      headers: {
        origin: dev.base,
        cookie: alice.header(),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ kind: 'code', text: 'one', at: 1 }),
      keepalive: false,
    });
    expect(found.url).toBe(`${dev.base}/api/search/${renSecond}/web`);
    expect(await found.json()).toMatchObject({
      version: 1,
      rows: [{ path: 'src/a.ts', text: "export const a = 'one';" }],
    });
    const hidden = await bob.json(oldSearch, symbols, { keepalive: false });
    expect([hidden.status, await hidden.text()]).toEqual([404, NOT_FOUND]);
    // A saved inspector link must stay on the same file and comparison.
    const selection = new URLSearchParams({
      workspace: randomHex(16),
      path: 'src/a.ts',
      from: 'previous',
    });
    const moved = await alice.fetch(`/${renFirst}/web/workspaces?${selection}`);
    expect([moved.status, moved.headers.get('location')]).toEqual([
      308,
      `/${renSecond}/web/workspaces?${selection}`,
    ]);
    expect((await setMember(alice, renFirst, 'erin@hub.test', [])).status).toBe(
      404
    );

    // Non-members and anonymous visitors see identical responses for retired vs never-existed handles.
    const bobOld = await get(bob, `/api/raw/${renFirst}/web/src/a.ts`);
    const bobNone = await get(bob, `/api/raw/${neverHandle}/web/src/a.ts`);
    expect([bobOld.status, bobOld.body]).toEqual([404, NOT_FOUND]);
    expect([bobOld.status, bobOld.body]).toEqual([
      bobNone.status,
      bobNone.body,
    ]);
    expect(
      (await nobody.fetch(`/api/raw/${renFirst}/web/src/a.ts`)).status
    ).toBe(401);

    // Retired handle stays reserved for original org and cannot be taken by another org.
    expect((await createOrg(bob, renFirst)).status).toBe(409);
    expect(await new HubClient(dev.base, aliceKey).resolve(renFirst)).toEqual({
      tenant: renOrgId,
      handle: renSecond,
    });
    const bobResolve = await signedPost(
      `/api/trusted/${renFirst}/resolve`,
      RESOLVE_DOMAIN,
      { did: bobKey.did, org: renFirst, at: Date.now() },
      bobKey
    );
    expect([bobResolve.status, bobResolve.body]).toEqual([404, NOT_FOUND]);
  });

  test('handles concurrent rename races, mid-migration rename recovery, and legacy org rename without leaking old handle', async () => {
    // Concurrent rename vs create race leaves no overlap between active and retired handles.
    for (let i = 0; i < 3; i++) {
      const next = `race-${randomHex(5)}`;
      const [r, c] = await Promise.all([
        rename(alice, renCurrent, next),
        createOrg(bob, next),
      ]);
      if (r.status === 200) {
        expect(c.status).toBe(409);
        renCurrent = next;
      } else {
        expect([r.status, c.status]).toEqual([409, 201]);
      }
      await r.arrayBuffer();
      await c.arrayBuffer();
    }
    const overlap = await withSql(
      (sql) =>
        sql`select organization.handle from organization join retired_handle on retired_handle.handle = organization.handle`
    );
    expect([...overlap]).toEqual([]);

    // Mid-migration rename fails old handle with 404 and resumes cleanly after resolve.
    const leaving = renCurrent;
    const next = `mov-${randomHex(5)}`;
    const src = await sourceRepo(aliceKey, 'src/moving', [
      { 'src/m1.ts': 'm1\n', 'src/m2.ts': 'm2\n' },
    ]);
    const hub = new HubClient(dev.base, aliceKey);
    const read = await readSource(src, aliceKey, 'src/moving');
    const t1 = { org: leaving, tenant: renOrgId, repo: 'moving' };
    const svc1 = await hub.prepare(t1, { server: src.url, repo: 'src/moving' });
    const mig1 = hub.migration(t1, await hub.issue(t1, svc1), svc1);
    const c1 = read.consent(aliceKey, {
      service: svc1,
      tenant: renOrgId,
      repo: 'moving',
    });
    await mig1.open(c1);
    await mig1.evidence(evidenceRecords(read.evidence));
    await mig1.finish();
    await transferTo(read, aliceKey, mig1, c1, { limit: 1 });

    expect((await rename(alice, leaving, next)).status).toBe(200);
    renCurrent = next;
    const failed = await mig1.missing().then(
      () => null,
      (e: unknown) => e
    );
    expect((failed as HubRefusal).status).toBe(404);

    const t2 = { org: next, tenant: renOrgId, repo: 'moving' };
    const svc2 = await hub.prepare(t2, { server: src.url, repo: 'src/moving' });
    const mig2 = hub.migration(t2, await hub.issue(t2, svc2), svc2);
    const c2 = read.consent(aliceKey, {
      service: svc2,
      tenant: renOrgId,
      repo: 'moving',
    });
    await mig2.open(c2);
    await mig2.evidence(evidenceRecords(read.evidence));
    expect((await mig2.finish()).missing).toBe(1);
    await transferTo(read, aliceKey, mig2, c2);
    while (!(await mig2.patches(PATCH_FILES)).done);
    await mig2.verify();
    await mig2.cutover(await read.latest());
    expect((await raw(alice, 'src/m2.ts', '', next, 'moving')).body).toBe(
      'm2\n'
    );

    // Legacy org keeps its tenant ID after rename, returns 426 to old CLI, and never leaks legacy ID.
    const legacy = `old-${randomHex(5)}`;
    const legNew = `new-${randomHex(5)}`;
    await seedOrg(dev, {
      id: legacy,
      handle: legacy,
      adminEmail: 'alice@hub.test',
    });
    await migrateRepo(dev, aliceKey, legacy, 'web', [{ 'a.ts': 'legacy\n' }]);
    expect((await rename(alice, legacy, legNew)).status).toBe(200);
    expect(await tenantIdOf(dev, legNew)).toBe(legacy);
    const oldCli = await signedPost(
      `/api/trusted/${legNew}/web2/migrate/prepare`,
      PREPARE_DOMAIN,
      {
        did: aliceKey.did,
        org: legNew,
        repo: 'web2',
        source: { server: dev.base, repo: 'src/web2' },
        at: Date.now(),
      },
      aliceKey
    );
    expect(oldCli.status).toBe(426);
    const anonRefusal = await fetch(`${dev.base}/api/trusted/${legNew}/issue`, {
      method: 'POST',
      body: new Uint8Array(
        encodeRecord({ request: { tenant: 'x' }, proof: {} })
      ),
      keepalive: false,
    });
    const anonText = await anonRefusal.text();
    expect(anonRefusal.status).toBe(403);
    expect(anonText).not.toContain(legacy);
  });

  test('public visibility, exclusions, and retired-handle redirects survive restart and eviction', async () => {
    await dev.restart();
    await evict(dev, await tenantIdOf(dev, browseOrg));
    expect(await (await search(nobody, symbols)).json()).toMatchObject({
      version: 3,
      index: 'current',
      rows: [{ path: 'src/a.ts' }],
    });
    expect(await directory(dave)).toEqual([beta, browse]);
    expect((await raw(nobody, 'src/a.ts', '?at=2')).body).toBe(
      'export const a = 2;\n'
    );
    expect((await visibility(alice, false)).status).toBe(204);
    expect((await raw(bob, '.env')).status).toBe(404);
    const revoked = await search(dave, symbols);
    expect([revoked.status, await revoked.text()]).toEqual([404, NOT_FOUND]);

    const moved = await alice.fetch(`/api/raw/${renFirst}/web/src/a.ts`);
    expect([moved.status, moved.headers.get('location')]).toEqual([
      308,
      `/api/raw/${renCurrent}/web/src/a.ts`,
    ]);
  }, 300_000);
});
