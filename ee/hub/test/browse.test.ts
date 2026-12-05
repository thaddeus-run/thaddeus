import { Identity, ready } from '@thaddeus.run/identity';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';

import { CookieJar, signInByMagicLink } from './support/browser';
import { type Dev, startDev } from './support/dev';
import {
  createOrg,
  linkKeyByHook,
  policyOf,
  setMember,
  tenantIdOf,
} from './support/hub';
import { migrateRepo } from './support/migrate';
import { evict } from './support/trusted';

// The file browser beyond a member reading the head: one version by its
// number, a grant that leaves paths out, and a repository an admin made
// public. Two organizations, three signed-in users and a visitor with no
// cookie.

let dev: Dev;
let alice: CookieJar;
let bob: CookieJar;
let carol: CookieJar;
let nobody: CookieJar;
let internal: Awaited<ReturnType<typeof migrateRepo>>;
const org = `acme-${crypto.randomUUID().slice(0, 6)}`;
const beta = `beta-${crypto.randomUUID().slice(0, 6)}`;
const NOT_FOUND = '{"error":"not_found"}';
const BIG = 'x'.repeat(300 * 1024);

const versions: Record<string, string | null>[] = [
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
];

beforeAll(async () => {
  await ready();
  dev = await startDev();
  alice = await signInByMagicLink(dev.base, 'alice@hub.test');
  expect((await createOrg(alice, org)).status).toBe(201);
  const aliceKey = Identity.create();
  await linkKeyByHook(dev, 'alice@hub.test', aliceKey.did);
  await migrateRepo(dev, aliceKey, org, 'app', versions);
  internal = await migrateRepo(dev, aliceKey, org, 'internal', [
    { 'notes.md': 'ours\n' },
  ]);
  expect(
    (
      await setMember(alice, org, 'bob@hub.test', [
        { repo: 'app', scopes: ['read'], paths: ['**'] },
      ])
    ).status
  ).toBe(204);
  bob = await signInByMagicLink(dev.base, 'bob@hub.test');
  // A second organization with a repository of the same name.
  carol = await signInByMagicLink(dev.base, 'carol@hub.test');
  expect((await createOrg(carol, beta)).status).toBe(201);
  const carolKey = Identity.create();
  await linkKeyByHook(dev, 'carol@hub.test', carolKey.did);
  await migrateRepo(dev, carolKey, beta, 'app', [{ 'src/a.ts': 'beta\n' }]);
  nobody = new CookieJar(dev.base);
}, 400_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

interface Tree {
  version: number;
  revision: string;
  at: number;
  head: number;
  entries: { path: string }[];
}
const get = async (jar: CookieJar, path: string) => {
  const res = await jar.fetch(path);
  return { status: res.status, body: await res.text(), headers: res.headers };
};
const tree = async (jar: CookieJar, query = '', o = org, r = 'app') => {
  const res = await get(jar, `/api/tree/${o}/${r}${query}`);
  return {
    ...res,
    json: res.status === 200 ? (JSON.parse(res.body) as Tree) : null,
    paths:
      res.status === 200
        ? (JSON.parse(res.body) as Tree).entries.map((e) => e.path).sort()
        : null,
  };
};
const raw = (jar: CookieJar, path: string, query = '', o = org, r = 'app') =>
  get(jar, `/api/raw/${o}/${r}/${path}${query}`);
// A fresh connection each time: under alchemy dev, a POST refused before
// its body is read leaves the connection unusable for the next request.
const visibility = (jar: CookieJar, isPublic: boolean, r = 'app', o = org) =>
  jar.json(
    `/api/orgs/${o}/repos/${r}/visibility`,
    { public: isPublic },
    { keepalive: false }
  );

interface ChangeData {
  files: { path: string; kind: string }[];
  hidden: number;
  parts: { start: number; count: number }[];
}
interface PartLine {
  path: string;
  kind: string;
  binary: boolean;
  patch: string | null;
}
// A change's page data and every one of its parts, each part's body as it
// came and parsed into its lines.
const changeOf = async (
  jar: CookieJar,
  version: number,
  r = 'app',
  headers: Record<string, string> = {}
) => {
  const page = await jar.fetch(`/api/changes/${org}/${r}/${version}`, {
    headers,
  });
  const pageText = await page.text();
  if (page.status !== 200) {
    throw new Error(`page data answered ${page.status}: ${pageText}`);
  }
  const data = JSON.parse(pageText) as ChangeData;
  const parts: { body: string; lines: PartLine[] }[] = [];
  for (let n = 0; n < data.parts.length; n++) {
    const res = await jar.fetch(
      `/api/changes/${org}/${r}/${version}?part=${n}`,
      { headers }
    );
    const body = await res.text();
    expect([n, res.status]).toEqual([n, 200]);
    expect(res.headers.get('content-type')).toContain('application/x-ndjson');
    parts.push({
      body,
      lines: body
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as PartLine),
    });
  }
  return { pageText, data, parts };
};

describe('one version by its number', () => {
  test('the tree names the version it shows, its revision and the head', async () => {
    const head = await tree(alice);
    expect(head.json).toMatchObject({ version: 3, head: 3 });
    expect(head.json?.revision).toMatch(/^[0-9a-f]{16,}$/);
    expect(head.paths).toEqual(
      ['.env', 'README.md', 'big.txt', 'src/a.ts', 'src/auth/login.ts'].sort()
    );
    const first = await tree(alice, '?at=1');
    expect(first.json).toMatchObject({ version: 1, head: 3 });
    expect(first.json?.revision).not.toBe(head.json?.revision);
    expect(first.paths).toEqual(
      ['.env', 'README.md', 'old.txt', 'src/a.ts', 'src/auth/login.ts'].sort()
    );
    expect((await tree(alice, '?at=3')).json?.revision).toBe(
      head.json?.revision ?? ''
    );
  });

  test('a file is read as it was at that version, including one deleted since', async () => {
    expect((await raw(alice, 'src/a.ts')).body).toBe('export const a = 3;\n');
    expect((await raw(alice, 'src/a.ts', '?at=1')).body).toBe(
      'export const a = 1;\n'
    );
    expect((await raw(alice, 'old.txt', '?at=1')).body).toBe('gone later\n');
    expect((await raw(alice, 'old.txt')).status).toBe(404);
    expect((await raw(alice, 'big.txt', '?at=1')).status).toBe(404);
  });

  test('a version the repository does not have is the shared 404', async () => {
    for (const at of ['0', '4', 'abc', '-1', '1.5', '']) {
      for (const res of [
        await tree(alice, `?at=${at}`),
        await raw(alice, 'src/a.ts', `?at=${at}`),
      ]) {
        expect([at, res.status, res.body]).toEqual([at, 404, NOT_FOUND]);
      }
    }
    expect((await alice.fetch(`/${org}/app/tree/src/a.ts?at=4`)).status).toBe(
      404
    );
  });

  test('the page says which version it shows and links to that version', async () => {
    const head = await get(alice, `/${org}/app/tree/src/a.ts`);
    expect(head.status).toBe(200);
    expect(head.body).toContain('export const a = 3;');
    expect(head.body).toContain('version 3');
    expect(head.body).toContain(`/${org}/app/tree/src/a.ts?at=3`);
    const first = await get(alice, `/${org}/app/tree/src/a.ts?at=1`);
    expect(first.status).toBe(200);
    expect(first.body).toContain('export const a = 1;');
    expect(first.body).not.toContain('export const a = 3;');
    expect(first.body).toContain('version 1');
    expect(first.body).toContain('the latest is version 3');
    expect(first.body).toContain(`/api/raw/${org}/app/src/a.ts?at=1`);
    // A deleted file still opens under the version that had it.
    const old = await get(alice, `/${org}/app/tree/old.txt?at=1`);
    expect(old.body).toContain('gone later');
    expect((await alice.fetch(`/${org}/app/tree/old.txt`)).status).toBe(404);
  });

  test('a large file at an earlier version stays out of the page and comes from the raw route', async () => {
    const page = await get(alice, `/${org}/app/tree/big.txt?at=2`);
    expect(page.status).toBe(200);
    expect(page.body).not.toContain('x'.repeat(1024));
    const file = await raw(alice, 'big.txt', '?at=2');
    expect(file.body.length).toBe(BIG.length);
    expect(file.headers.get('content-disposition')).toStartWith('attachment');
  });
});

describe('a grant that leaves paths out', () => {
  const most = {
    repo: 'app',
    scopes: ['read'],
    paths: ['**'],
    except: ['.env', 'src/auth/**'],
  };

  test('before it, the member reads everything', async () => {
    expect((await raw(bob, '.env')).body).toBe('TOKEN=3\n');
    expect((await tree(bob)).paths).toContain('src/auth/login.ts');
  });

  test('saved during a session, it applies to the next request', async () => {
    expect((await setMember(alice, org, 'bob@hub.test', [most])).status).toBe(
      204
    );
    const policy = await policyOf(dev, org);
    expect(
      policy.members.filter(
        (m) =>
          JSON.stringify(m.grants) ===
          JSON.stringify([{ ...most, except: ['.env', 'src/auth/**'] }])
      )
    ).toHaveLength(1);
    expect((await tree(bob)).paths).toEqual(
      ['README.md', 'big.txt', 'src/a.ts'].sort()
    );
    expect((await raw(bob, 'src/a.ts')).body).toBe('export const a = 3;\n');
  });

  test('content, names, earlier versions and direct URLs all leave the paths out', async () => {
    for (const res of [
      await raw(bob, '.env'),
      await raw(bob, 'src/auth/login.ts'),
      await raw(bob, '.env', '?at=1'),
      await raw(bob, 'src/auth/login.ts', '?at=1'),
      // The same answer as for a path that is not there.
      await raw(bob, 'src/nope.ts'),
    ]) {
      expect([res.status, res.body]).toEqual([404, NOT_FOUND]);
    }
    expect((await tree(bob, '?at=1')).paths).toEqual(
      ['README.md', 'old.txt', 'src/a.ts'].sort()
    );
    for (const path of [
      `/${org}/app/tree/.env`,
      `/${org}/app/tree/src/auth/login.ts?at=1`,
    ]) {
      expect((await bob.fetch(path)).status).toBe(404);
    }
    const page = await get(bob, `/${org}/app/tree/src/a.ts`);
    expect(page.status).toBe(200);
    expect(page.body).not.toContain('login.ts');
    expect(page.body).not.toContain('.env');
    // The dashboard lists the repository by name, as the rail on every page
    // does, and carries no grant: a grant names what it leaves out.
    const home = await get(bob, '/');
    expect(home.status).toBe(200);
    expect(home.body).toContain(`/${org}/app/tree`);
    expect(home.body).not.toContain('src/auth');
    expect(home.body).not.toContain('login.ts');
    expect(home.body).not.toContain('.env');
  });

  test('a change counts the excluded files and names none of them', async () => {
    const res = await get(bob, `/api/changes/${org}/app/3`);
    const change = JSON.parse(res.body) as {
      files: { path: string }[];
      hidden: number;
    };
    expect(change.files.map((f) => f.path)).toEqual(['src/a.ts']);
    expect(change.hidden).toBe(2);
    expect(res.body).not.toContain('login');
    expect(res.body).not.toContain('TOKEN');
    const page = await get(bob, `/${org}/app/changes/3`);
    expect(page.body).toContain('2 files hidden');
    expect(page.body).not.toContain('login.ts');
    // The list of versions counts the same way: the two files of version 3
    // Bob may not read are a number on its line, and nothing names them.
    const list = await get(bob, `/${org}/app/changes`);
    expect(list.status).toBe(200);
    expect(list.body).toContain('and 2 you may not read');
    expect(list.body).not.toContain('login');
    expect(list.body).not.toContain('.env');
    expect(list.body).not.toContain('TOKEN');
    // The admin still sees all three.
    const all = JSON.parse(
      (await get(alice, `/api/changes/${org}/app/3`)).body
    ) as { files: unknown[]; hidden: number };
    expect([all.files.length, all.hidden]).toEqual([3, 0]);
  });

  test("a change's parts leave the excluded paths out and the page counts them hidden", async () => {
    // Version 3 changes src/a.ts, .env and src/auth/login.ts; version 1 adds
    // all five files. Bob may read neither .env nor src/auth/**.
    for (const [version, readable, hidden] of [
      [3, ['src/a.ts'], 2],
      [1, ['README.md', 'old.txt', 'src/a.ts'], 2],
    ] as const) {
      const { pageText, data, parts } = await changeOf(bob, version);
      expect(data.files.map((f) => f.path)).toEqual([...readable]);
      expect(data.hidden).toBe(hidden);
      // The parts cover exactly the readable files, in order.
      expect(
        data.parts.reduce((n, p) => {
          expect(p.start).toBe(n);
          return n + p.count;
        }, 0)
      ).toBe(readable.length);
      const streamed = parts.flatMap((p) => p.lines.map((l) => l.path));
      expect(streamed).toEqual([...readable]);
      for (const body of [pageText, ...parts.map((p) => p.body)]) {
        expect(body).not.toContain('login');
        expect(body).not.toContain('TOKEN');
        expect(body).not.toContain('.env');
      }
      // No part past the readable ones.
      const past = await get(
        bob,
        `/api/changes/${org}/app/${version}?part=${data.parts.length}`
      );
      expect([past.status, past.body]).toEqual([404, NOT_FOUND]);
    }
    const { parts } = await changeOf(bob, 3);
    expect(parts[0]?.lines[0]?.patch).toContain('+export const a = 3;');
    // The admin, with no exclusions, gets all three in the parts.
    const all = await changeOf(alice, 3);
    expect(all.data.hidden).toBe(0);
    expect(all.parts.flatMap((p) => p.lines.map((l) => l.path))).toEqual(
      ['.env', 'src/a.ts', 'src/auth/login.ts'].sort()
    );
  });

  test('the file page sizes a file inside the grant and never one it leaves out', async () => {
    // big.txt is past what the page carries: its size comes from the facts
    // stored at upload, read at the page's version.
    for (const path of [
      `/${org}/app/tree/big.txt`,
      `/${org}/app/tree/big.txt?at=2`,
    ]) {
      const page = await get(bob, path);
      expect([path, page.status]).toEqual([path, 200]);
      expect(page.body).not.toContain('x'.repeat(1024));
      // The size travels in the page data; nothing else on the page is
      // 307200.
      expect(page.body).toContain(String(BIG.length));
    }
    for (const path of [
      `/${org}/app/tree/.env?at=3`,
      `/${org}/app/tree/src/auth/login.ts?at=2`,
    ]) {
      expect([path, (await bob.fetch(path)).status]).toEqual([path, 404]);
    }
  });

  test('an exclusion that is no pattern, or that covers everything, is refused and changes nothing', async () => {
    for (const except of [['**'], ['../up'], ['a/*/b']]) {
      const res = await setMember(alice, org, 'bob@hub.test', [
        { ...most, except },
      ]);
      expect(res.status).toBe(400);
      expect(JSON.parse(await res.text())).toMatchObject({
        error: 'bad_grants',
      });
    }
    expect((await raw(bob, '.env')).status).toBe(404);
  });

  test('taken away again, the member reads the paths on the next request', async () => {
    const all = { repo: 'app', scopes: ['read'], paths: ['**'] };
    expect((await setMember(alice, org, 'bob@hub.test', [all])).status).toBe(
      204
    );
    expect((await raw(bob, '.env')).body).toBe('TOKEN=3\n');
    expect((await setMember(alice, org, 'bob@hub.test', [most])).status).toBe(
      204
    );
    expect((await raw(bob, '.env')).status).toBe(404);
  });
});

describe('a public repository', () => {
  test('until an admin says so, nobody outside reads it', async () => {
    expect((await tree(nobody)).status).toBe(401);
    expect((await raw(nobody, 'src/a.ts')).status).toBe(401);
    const page = await nobody.fetch(`/${org}/app/tree/src/a.ts`);
    expect(page.status).toBe(307);
    expect(new URL(page.headers.get('location') ?? '', dev.base).pathname).toBe(
      '/sign-in'
    );
    expect((await tree(carol)).body).toBe(NOT_FOUND);
    expect((await carol.fetch(`/${org}/app/tree/src/a.ts`)).status).toBe(404);
  });

  test('only an admin of the organization changes it, from the site itself', async () => {
    expect((await visibility(bob, true)).status).toBe(403);
    const stranger = await visibility(carol, true);
    expect([stranger.status, await stranger.text()]).toEqual([404, NOT_FOUND]);
    expect((await visibility(nobody, true)).status).toBe(401);
    expect(
      (
        await alice.json(
          `/api/orgs/${org}/repos/app/visibility`,
          { public: true },
          { origin: 'https://evil.example', keepalive: false }
        )
      ).status
    ).toBe(403);
    expect((await visibility(alice, true, 'no-such-repo')).status).toBe(404);
    const bad = await alice.json(
      `/api/orgs/${org}/repos/app/visibility`,
      { public: 'yes' },
      { keepalive: false }
    );
    expect(bad.status).toBe(400);
    expect((await tree(nobody)).status).toBe(401);
  });

  test('made public, its policy names one reader with read on it and nothing else', async () => {
    const before = await policyOf(dev, org);
    expect(before.members.filter((m) => m.kind === 'worker')).toEqual([]);
    expect((await visibility(alice, true)).status).toBe(204);
    const after = await policyOf(dev, org);
    const workers = after.members.filter((m) => m.kind === 'worker');
    expect(workers).toHaveLength(1);
    expect(workers[0]?.grants).toEqual([
      { repo: 'app', scopes: ['read'], paths: ['**'] },
    ]);
    expect(after.admins).toEqual(before.admins);
    expect(after.members.filter((m) => m.kind !== 'worker')).toEqual(
      before.members
    );
  });

  test('anyone reads all of it without signing in, by API and by page', async () => {
    const listed = await tree(nobody);
    expect(listed.json).toMatchObject({ version: 3, head: 3 });
    expect(listed.paths).toEqual(
      ['.env', 'README.md', 'big.txt', 'src/a.ts', 'src/auth/login.ts'].sort()
    );
    const file = await raw(nobody, 'src/a.ts');
    expect(file.body).toBe('export const a = 3;\n');
    expect(file.headers.get('content-type')).toBe('application/octet-stream');
    expect(file.headers.get('content-disposition')).toStartWith('attachment');
    expect((await raw(nobody, 'old.txt', '?at=1')).body).toBe('gone later\n');
    expect(
      (
        JSON.parse(
          (await get(nobody, `/api/versions/${org}/app`)).body
        ) as unknown[]
      ).length
    ).toBe(3);
    const change = JSON.parse(
      (await get(nobody, `/api/changes/${org}/app/3`)).body
    ) as { files: unknown[]; hidden: number };
    expect([change.files.length, change.hidden]).toEqual([3, 0]);

    const page = await get(nobody, `/${org}/app/tree/src/a.ts?at=1`);
    expect(page.status).toBe(200);
    expect(page.body).toContain('export const a = 1;');
    expect(page.body).toContain('Sign in');
    expect((await nobody.fetch(`/${org}/app/changes`)).status).toBe(200);
    expect((await nobody.fetch(`/${org}/app/changes/3`)).status).toBe(200);
    // Inside a public repository a visitor gets the same 404 as anyone for
    // a path or a version it does not have.
    for (const res of [
      await raw(nobody, 'src/nope.ts'),
      await raw(nobody, 'src/a.ts', '?at=9'),
      await tree(nobody, '?at=9'),
    ]) {
      expect([res.status, res.body]).toEqual([404, NOT_FOUND]);
    }
    expect((await nobody.fetch(`/${org}/app/tree/src/nope.ts`)).status).toBe(
      404
    );
  });

  test("a visitor reads a change's parts and a large file at the page's version", async () => {
    // Public in full: the parts hold every changed file, even the ones a
    // member's grant leaves out, signed by the public reader.
    const { data, parts } = await changeOf(nobody, 3);
    expect(data.hidden).toBe(0);
    const lines = parts.flatMap((p) => p.lines);
    expect(lines.map((l) => l.path)).toEqual(
      ['.env', 'src/a.ts', 'src/auth/login.ts'].sort()
    );
    expect(lines.find((l) => l.path === '.env')?.patch).toContain('+TOKEN=3');
    // The file page sizes big.txt from its facts at version 2 and starts
    // its download from the raw route at that version.
    const page = await get(nobody, `/${org}/app/tree/big.txt?at=2`);
    expect(page.status).toBe(200);
    expect(page.body).not.toContain('x'.repeat(1024));
    expect(page.body).toContain(String(BIG.length));
    expect(page.body).toContain(`/api/raw/${org}/app/big.txt?at=2`);
    const file = await raw(nobody, 'big.txt', '?at=2');
    expect(file.body.length).toBe(BIG.length);
  });

  test("a change's parts count against a visitor's limit like any other read", async () => {
    const address = '203.0.113.70';
    const from = (path: string) =>
      fetch(`${dev.base}${path}`, { headers: { 'cf-connecting-ip': address } });
    // 119 reads, then a part as the 120th, which still answers.
    for (let i = 0; i < 119; i += 17) {
      const codes = await Promise.all(
        Array.from({ length: Math.min(17, 119 - i) }, async () => {
          const res = await from(`/api/versions/${org}/app`);
          await res.text();
          return res.status;
        })
      );
      expect(codes.every((c) => c === 200)).toBe(true);
    }
    const last = await from(`/api/changes/${org}/app/3?part=0`);
    expect(last.status).toBe(200);
    expect(await last.text()).toContain('"path":".env"');
    const over = await from(`/api/changes/${org}/app/3?part=0`);
    expect(over.status).toBe(429);
    expect(JSON.parse(await over.text())).toMatchObject({ error: 'slow_down' });
    const pageData = await from(`/api/changes/${org}/app/3`);
    expect(pageData.status).toBe(429);
    await pageData.text();
  }, 120_000);

  test("a private repository's change and its parts stay closed to a visitor, as a missing one", async () => {
    const closed = [
      `/api/changes/${org}/internal/1`,
      `/api/changes/${org}/internal/1?part=0`,
      `/api/changes/${org}/no-such-repo/1?part=0`,
      `/api/changes/${beta}/app/1`,
      `/api/changes/${beta}/app/1?part=0`,
    ];
    const answers = await Promise.all(closed.map((path) => get(nobody, path)));
    for (const [i, res] of answers.entries()) {
      expect([closed[i], res.status, res.body]).toEqual([
        closed[i],
        401,
        answers[0]?.body,
      ]);
    }
    for (const path of [
      `/${org}/internal/changes/1`,
      `/${org}/internal/tree/notes.md`,
    ]) {
      const page = await nobody.fetch(path);
      expect([path, page.status]).toEqual([path, 307]);
      expect(
        new URL(page.headers.get('location') ?? '', dev.base).pathname
      ).toBe('/sign-in');
    }
    // A signed-in outsider gets the shared 404 for it.
    const outsider = await get(carol, `/api/changes/${org}/internal/1?part=0`);
    expect([outsider.status, outsider.body]).toEqual([404, NOT_FOUND]);
  });

  test('a visitor is limited to 120 requests a minute from one address, and others are not held up', async () => {
    const from = (address: string, path = `/api/tree/${org}/app`) =>
      fetch(`${dev.base}${path}`, {
        headers: { 'cf-connecting-ip': address },
        redirect: 'manual',
      });
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) {
      const batch = await Promise.all(
        Array.from({ length: 10 }, async () => {
          const res = await from('203.0.113.50');
          await res.text();
          return res.status;
        })
      );
      codes.push(...batch);
    }
    expect(codes.filter((c) => c === 200)).toHaveLength(120);
    const over = await from('203.0.113.50');
    expect(over.status).toBe(429);
    expect(JSON.parse(await over.text())).toMatchObject({
      error: 'slow_down',
    });
    // The limit counts requests, whatever they ask for.
    const other = await from('203.0.113.50', `/api/raw/${org}/app/src/a.ts`);
    expect(other.status).toBe(429);
    await other.text();
    // A page sends them to sign in, which is what lifts the limit.
    const page = await from('203.0.113.50', `/${org}/app/tree/src/a.ts`);
    expect(page.status).toBe(307);
    expect(new URL(page.headers.get('location') ?? '', dev.base).pathname).toBe(
      '/sign-in'
    );
    expect(await page.text()).not.toContain('export const a');
    // Another address, and a signed-in user from the limited one, go on.
    expect((await from('203.0.113.51')).status).toBe(200);
    const signedIn = await carol.fetch(`/api/tree/${org}/app`, {
      headers: { 'cf-connecting-ip': '203.0.113.50' },
    });
    expect(signedIn.status).toBe(200);
  }, 120_000);

  test('no answer about it may be kept by a cache', async () => {
    for (const path of [
      `/api/tree/${org}/app`,
      `/api/raw/${org}/app/src/a.ts`,
      `/api/versions/${org}/app`,
      `/api/changes/${org}/app/3`,
      `/${org}/app/tree/src/a.ts`,
    ]) {
      const res = await nobody.fetch(path);
      expect([path, res.status]).toEqual([path, 200]);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    }
  });

  test('a user outside the organization and a member with exclusions read all of it too', async () => {
    expect((await raw(carol, '.env')).body).toBe('TOKEN=3\n');
    expect((await carol.fetch(`/${org}/app/tree/src/a.ts`)).status).toBe(200);
    expect((await raw(bob, '.env')).body).toBe('TOKEN=3\n');
    expect((await tree(bob)).paths).toContain('src/auth/login.ts');
  });

  test('nothing else opens: not its settings, another repository, or another organization', async () => {
    const settings = await nobody.fetch(`/${org}/app/settings`);
    expect(settings.status).toBe(307);
    expect((await carol.fetch(`/${org}/app/settings`)).status).toBe(404);
    expect((await get(nobody, `/api/orgs/${org}/members`)).status).toBe(401);
    expect((await tree(nobody, '', org, 'internal')).status).toBe(401);
    expect((await raw(nobody, 'notes.md', '', org, 'internal')).status).toBe(
      401
    );
    expect((await tree(carol, '', org, 'internal')).body).toBe(NOT_FOUND);
    expect((await tree(nobody, '', beta)).status).toBe(401);
    expect((await raw(nobody, 'src/a.ts', '', beta)).status).toBe(401);
    expect((await tree(bob, '', beta)).body).toBe(NOT_FOUND);
    expect((await nobody.fetch(`/${beta}/app/tree/src/a.ts`)).status).toBe(307);
    // The dashboard still lists only what a member holds a grant on.
    const mine = JSON.parse((await get(carol, '/api/orgs')).body) as {
      org: string;
    }[];
    expect(mine.map((o) => o.org)).toEqual([beta]);
  });

  test('the settings page tells the admin it is public', async () => {
    const page = await get(alice, `/${org}/app/settings`);
    expect(page.body).toContain('Make private');
    const other = await get(alice, `/${org}/internal/settings`);
    expect(other.body).toContain('Make public');
  });

  test('after a restart and an eviction it is still public, pinned versions still open and exclusions still hold', async () => {
    await dev.restart();
    await evict(dev, await tenantIdOf(dev, org));
    expect((await raw(nobody, 'src/a.ts', '?at=2')).body).toBe(
      'export const a = 2;\n'
    );
    expect((await tree(nobody)).json?.version).toBe(3);
    // Private again for a moment: Bob's exclusions were kept across it.
    expect((await visibility(alice, false)).status).toBe(204);
    expect((await raw(bob, '.env')).status).toBe(404);
    expect((await raw(bob, 'src/a.ts', '?at=1')).body).toBe(
      'export const a = 1;\n'
    );
    expect((await visibility(alice, true)).status).toBe(204);
    expect((await raw(nobody, '.env')).body).toBe('TOKEN=3\n');
  }, 400_000);

  test('made private during a session, the next request is refused and the policy drops the reader', async () => {
    expect((await raw(nobody, 'src/a.ts')).status).toBe(200);
    expect((await raw(carol, 'src/a.ts')).status).toBe(200);
    expect((await visibility(alice, false)).status).toBe(204);
    expect((await raw(nobody, 'src/a.ts')).status).toBe(401);
    expect((await tree(nobody)).status).toBe(401);
    expect((await nobody.fetch(`/${org}/app/tree/src/a.ts`)).status).toBe(307);
    expect((await raw(carol, 'src/a.ts')).body).toBe(NOT_FOUND);
    expect((await raw(bob, '.env')).status).toBe(404);
    expect((await raw(bob, 'src/a.ts')).status).toBe(200);
    const policy = await policyOf(dev, org);
    expect(policy.members.filter((m) => m.kind === 'worker')).toEqual([]);
    // Saying it twice changes nothing and is not an error.
    expect((await visibility(alice, false)).status).toBe(204);
  });

  test('a rollback takes the repository out of public reading, and it cannot be made public while withdrawn', async () => {
    expect((await visibility(alice, true, 'internal')).status).toBe(204);
    expect((await raw(nobody, 'notes.md', '', org, 'internal')).status).toBe(
      200
    );
    const target = {
      org,
      tenant: await tenantIdOf(dev, org),
      repo: 'internal',
    };
    const token = await internal.hub.issue(target, internal.service);
    await internal.hub.migration(target, token, internal.service).rollback();
    expect((await raw(nobody, 'notes.md', '', org, 'internal')).status).toBe(
      401
    );
    const sql = postgres(dev.postgres.url, { max: 1 });
    try {
      const [row] = await sql<{ public_at: Date | null }[]>`
        select public_at from repository where name = 'internal'`;
      expect(row?.public_at).toBeNull();
    } finally {
      await sql.end();
    }
    expect((await visibility(alice, true, 'internal')).status).toBe(404);
  });

  test('a save whose policy was published stays in force when the check after it fails', async () => {
    // The tenant answers the first read of its policy and fails the second:
    // the one made after the new policy is published.
    const armed = await fetch(
      `${dev.base}/__test/tenant/${await tenantIdOf(dev, org)}/fail?method=policy&after=1`,
      { method: 'POST' }
    );
    expect(armed.status).toBe(200);
    expect((await visibility(alice, true)).status).toBe(204);
    // Postgres and the tenant both say public: a visitor reads, and the
    // policy names the reader.
    expect((await tree(nobody)).status).toBe(200);
    const policy = await policyOf(dev, org);
    expect(policy.members.filter((m) => m.kind === 'worker')).toHaveLength(1);
    expect((await visibility(alice, false)).status).toBe(204);
    expect((await tree(nobody)).status).toBe(401);
  });

  test('saves made at once leave Postgres and the policy agreeing about what is public', async () => {
    // Four admins' worth of clicks at the same moment, half each way. Any
    // of them may lose the race and get 409; none may leave the repository
    // public in Postgres while the policy refuses the public reader.
    const saves = await Promise.all(
      [true, false, true, false, true, false, true, false].map((isPublic) =>
        visibility(alice, isPublic)
      )
    );
    for (const res of saves) expect([204, 409]).toContain(res.status);
    const sql = postgres(dev.postgres.url, { max: 1 });
    // Both organizations have a repository named app.
    const orgId = await tenantIdOf(dev, org);
    const isPublic = async () => {
      const [row] = await sql<{ public_at: Date | null }[]>`
        select public_at from repository
        where org = ${orgId} and name = 'app'`;
      return row?.public_at != null;
    };
    const readerGrants = async () =>
      (await policyOf(dev, org)).members
        .filter((m) => m.kind === 'worker')
        .flatMap((m) => m.grants as { repo: string }[])
        .filter((g) => g.repo === 'app').length;
    try {
      if (await isPublic()) {
        expect(await readerGrants()).toBe(1);
        expect((await tree(nobody)).status).toBe(200);
      } else {
        expect((await tree(nobody)).status).toBe(401);
      }
      // One more save each way, alone, and the two agree exactly.
      expect((await visibility(alice, true)).status).toBe(204);
      expect([await isPublic(), await readerGrants()]).toEqual([true, 1]);
      expect((await visibility(alice, false)).status).toBe(204);
      expect([await isPublic(), await readerGrants()]).toEqual([false, 0]);
    } finally {
      await sql.end();
    }
  }, 120_000);

  // Last on purpose: it uses up the organization's visitor limit, which
  // refuses every visitor of the organization for the rest of the minute.
  test('all visitors of one organization together are limited to 600 requests a minute, and its members are not held up', async () => {
    expect((await visibility(alice, true)).status).toBe(204);
    // The count starts from nothing, so its one-minute window opens with
    // the first request below and every request of this test falls in it.
    const key = `read-org|${await tenantIdOf(dev, org)}`;
    const reset = await fetch(
      `${dev.base}/__test/ratelimit/reset?k=${encodeURIComponent(key)}`,
      { method: 'POST' }
    );
    expect(reset.status).toBe(200);
    const from = async (address: string) => {
      const res = await fetch(`${dev.base}/api/tree/${org}/app`, {
        headers: { 'cf-connecting-ip': address },
      });
      await res.text();
      return res.status;
    };
    // 100 requests from each of six addresses: none reaches its own limit
    // of 120, and together they are the 600 the organization allows.
    const started = Date.now();
    const codes: number[] = [];
    for (let address = 1; address <= 6; address++) {
      for (let batch = 0; batch < 10; batch++) {
        codes.push(
          ...(await Promise.all(
            Array.from({ length: 10 }, () => from(`198.51.100.${address}`))
          ))
        );
      }
    }
    expect(codes.filter((c) => c === 200)).toHaveLength(600);
    // The next visitor is refused, from an address that never asked: the
    // limit is the organization's. This only says so within the minute.
    const refused = await from('198.51.100.7');
    expect(Date.now() - started).toBeLessThan(55_000);
    expect(refused).toBe(429);
    // Signed-in readers, a member and an outsider, are not counted, and
    // another organization's visitors have their own count.
    expect((await tree(bob)).status).toBe(200);
    expect((await raw(carol, 'src/a.ts')).status).toBe(200);
    expect((await tree(nobody, '', beta)).status).toBe(401);
  }, 240_000);
});
