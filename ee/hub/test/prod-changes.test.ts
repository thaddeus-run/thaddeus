import { processFile } from '@pierre/diffs';
import { Identity, ready } from '@thaddeus.run/identity';
import { patchFor } from '@thaddeus.run/migrate';
import { address, decodeRecord, encodeRecord } from '@thaddeus.run/store';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { type Browser, chromium, type Page } from 'playwright';

import { digest, pad } from '../../../packages/migrate/src/codec';
import { PUT_LIMIT } from '../src/trusted/client';
import { seededFirstLine, seededSides } from '../src/trusted/seeded';
import {
  CookieJar,
  requestMagicLink,
  signInByMagicLink,
} from './support/browser';
import { codeViewIds, lineOnScreen } from './support/code-lines';
import type { Dev } from './support/dev';
import { createOrg, linkKeyByHook, setMember, tenantIdOf } from './support/hub';
import { migrateRepo } from './support/migrate';
import { startProd } from './support/prod';

// Change part streaming (NDJSON, Pierre parsing, grant scoping, on-demand line
// counting, corruption recovery, 8 MiB/20 MiB budgets, N+1 read batching, and
// 200-file virtualized change-window scrolling) on one shared startProd() and
// Chromium instance.
let dev: Dev;
let browser: Browser;
let alice: CookieJar;
let bob: CookieJar;
let aliceKey: Identity;
const org = `chg-${crypto.randomUUID().slice(0, 6)}`;
const NOT_FOUND = '{"error":"not_found"}';
const MiB = 1024 * 1024;

interface ChangePage {
  version: number;
  files: { path: string; kind: string }[];
  hidden: number;
  parts: { start: number; count: number }[];
  lines: { additions: number; deletions: number; lines: number } | null;
}

interface PartLine {
  path: string;
  kind: string;
  binary: boolean;
  patch: string | null;
}

function code(n: number, changed = 0): string {
  let out = '';
  for (let i = 1; i <= n; i++) {
    out +=
      i === changed
        ? `export const v${i} = -1;\n`
        : `export const v${i} = ${i};\n`;
  }
  return out;
}

const app: Record<string, string | null>[] = [
  {
    'src/a.ts': code(20),
    'src/b.ts': 'b1\n',
    'secret/key.txt': 'k1\n',
    'README.md': '# app\n',
    'bin.dat': 'head\0one',
  },
  {
    'src/a.ts': code(20, 10),
    'src/b.ts': null,
    'src/c.ts': 'export const c = 2;\n',
    'secret/key.txt': 'k2\n',
    'secret/other.txt': 'o2\n',
    'bin.dat': 'head\0two',
  },
];

async function page(
  jar: CookieJar,
  repo: string,
  version: number,
  o = org
): Promise<ChangePage> {
  const res = await jar.fetch(`/api/changes/${o}/${repo}/${version}`);
  expect(res.status).toBe(200);
  return res.json<ChangePage>();
}

async function part(
  jar: CookieJar,
  repo: string,
  version: number,
  n: number | string,
  o = org
) {
  const res = await jar.fetch(`/api/changes/${o}/${repo}/${version}?part=${n}`);
  const body = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    body,
    lines:
      res.status === 200
        ? body
            .split('\n')
            .filter((line) => line !== '')
            .map((line) => JSON.parse(line) as PartLine)
        : [],
  };
}

function expected(
  path: string,
  before: string | null | undefined,
  after: string | null | undefined
): PartLine {
  const encode = (text: string | null | undefined) =>
    text === null || text === undefined ? null : new TextEncoder().encode(text);
  const patch = patchFor(path, encode(before), encode(after));
  return { path, kind: patch.kind, binary: patch.binary, patch: patch.text };
}

function sides(
  history: Record<string, string | null>[],
  version: number,
  path: string
): [string | null, string | null] {
  const at = (v: number): string | null => {
    let text: string | null = null;
    for (const files of history.slice(0, v)) {
      if (path in files) text = files[path] ?? null;
    }
    return text;
  };
  return [at(version - 1), at(version)];
}

async function allParts(
  jar: CookieJar,
  repo: string,
  version: number,
  o = org
): Promise<PartLine[][]> {
  const data = await page(jar, repo, version, o);
  const out: PartLine[][] = [];
  let next = 0;
  for (const [n, { start, count }] of data.parts.entries()) {
    expect(start).toBe(next);
    const { status, lines } = await part(jar, repo, version, n, o);
    expect(status).toBe(200);
    expect(lines.map((l) => l.path)).toEqual(
      data.files.slice(start, start + count).map((f) => f.path)
    );
    out.push(lines);
    next = start + count;
  }
  expect(next).toBe(data.files.length);
  return out;
}

async function probe(
  handle: string,
  body: Record<string, unknown>
): Promise<unknown> {
  const tenant = await tenantIdOf(dev, handle);
  const res = await fetch(`${dev.base}/__test/backend/${tenant}`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  const out = await res.json<{
    ok: boolean;
    result?: unknown;
    error?: string;
  }>();
  if (!out.ok) throw new Error(`probe ${String(body.op)}: ${out.error}`);
  return out.result;
}

async function storedKeys(handle: string, kind: string): Promise<string[]> {
  const tenant = await tenantIdOf(dev, handle);
  const keys = (await probe(handle, {
    op: 'list',
    prefix: `trusted/${tenant}/`,
  })) as string[];
  return keys.filter((k) => k.includes(kind));
}

async function forgetPatches(handle: string): Promise<number> {
  const patches = [
    ...(await storedKeys(handle, '/patch/')),
    ...(await storedKeys(handle, '/patch-size/')),
  ];
  for (const key of patches) await probe(handle, { op: 'delete', key });
  return patches.length;
}

async function forgetLines(handle: string, repo: string): Promise<number> {
  const under = `/${digest('thaddeus.migrate.name', repo)}/patch-size/`;
  const keys = (await storedKeys(handle, '/patch-size/')).filter((k) =>
    k.includes(under)
  );
  for (const key of keys) {
    const found = (await probe(handle, { op: 'get', key })) as {
      value?: string;
    } | null;
    if (found?.value === undefined) throw new Error(`no record at ${key}`);
    const {
      additions: _a,
      deletions: _d,
      lines: _l,
      ...sized
    } = decodeRecord(Buffer.from(found.value, 'base64')) as Record<
      string,
      unknown
    >;
    await probe(handle, {
      op: 'put',
      key,
      value: Buffer.from(encodeRecord(sized)).toString('base64'),
    });
  }
  return keys.length;
}

async function count(
  jar: CookieJar,
  repo: string,
  version: number,
  o = org,
  from: number | string = 0
): Promise<{ status: number; body: unknown }> {
  const res = await jar.fetch(
    `/api/changes/${o}/${repo}/${version}?from=${from}`,
    { method: 'POST' }
  );
  return { status: res.status, body: await res.json() };
}

async function corruptPatch(
  handle: string,
  repo: string,
  version: number,
  path: string
): Promise<void> {
  const tenant = await tenantIdOf(dev, handle);
  const key = `trusted/${tenant}/${digest('thaddeus.migrate.name', repo)}/patch/${digest('thaddeus.migrate.view', 'main')}/${pad(version)}/${digest('thaddeus.migrate.path', path)}`;
  const found = (await probe(handle, { op: 'get', key })) as {
    value?: string;
  } | null;
  if (found?.value === undefined) throw new Error(`no small patch at ${key}`);
  const record = decodeRecord(Buffer.from(found.value, 'base64')) as {
    after: number;
  };
  await probe(handle, {
    op: 'put',
    key,
    value: Buffer.from(
      encodeRecord({ ...record, after: record.after + 1 })
    ).toString('base64'),
  });
}

async function asAlice(): Promise<Page> {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const tab = await context.newPage();
  await tab.goto(
    await requestMagicLink(new CookieJar(dev.base), 'alice@hub.test')
  );
  await tab.getByRole('heading', { name: 'Repositories' }).waitFor();
  return tab;
}

beforeAll(async () => {
  await ready();
  dev = await startProd();
  alice = await signInByMagicLink(dev.base, 'alice@hub.test');
  expect((await createOrg(alice, org)).status).toBe(201);
  aliceKey = Identity.create();
  await linkKeyByHook(dev, 'alice@hub.test', aliceKey.did);
  await migrateRepo(dev, aliceKey, org, 'app', app);
  expect(
    (
      await setMember(alice, org, 'bob@hub.test', [
        { repo: 'app', scopes: ['read'], paths: ['src/**'] },
      ])
    ).status
  ).toBe(204);
  bob = await signInByMagicLink(dev.base, 'bob@hub.test');
  browser = await chromium.launch();
}, 300_000);

afterAll(async () => {
  await browser?.close();
  await dev?.stop();
}, 30_000);

test('NDJSON part streaming, Pierre hunk parsing, grant scoping, and on-demand line counting', async () => {
  const paths = [
    'bin.dat',
    'secret/key.txt',
    'secret/other.txt',
    'src/a.ts',
    'src/b.ts',
    'src/c.ts',
  ];
  const full = await page(alice, 'app', 2);
  expect(full.lines).toEqual({ additions: 4, deletions: 3, lines: 13 });
  expect(full.parts).toEqual([{ start: 0, count: 6 }]);

  const first = await part(alice, 'app', 2, 0);
  expect(first.status).toBe(200);
  expect(first.headers.get('content-type')).toBe('application/x-ndjson');
  expect(first.headers.get('cache-control')).toBe('private, no-store');
  expect(first.body.endsWith('\n')).toBe(true);
  expect(first.lines).toEqual(
    paths.map((p) => expected(p, ...sides(app, 2, p)))
  );
  for (const line of first.body.split('\n').slice(0, -1)) {
    expect(Object.keys(JSON.parse(line) as object)).toEqual([
      'path',
      'kind',
      'binary',
      'patch',
    ]);
  }
  expect(first.lines[0]).toEqual({
    path: 'bin.dat',
    kind: 'modified',
    binary: true,
    patch: null,
  });

  // Pierre parses each non-binary patch back to expected hunks/lines.
  const parsed = new Map(
    first.lines
      .filter((l) => l.patch !== null)
      .map((l) => [l.path, processFile(l.patch ?? '', { throwOnError: true })])
  );
  expect(parsed.get('src/a.ts')?.hunks[0]).toMatchObject({
    deletionStart: 7,
    deletionCount: 7,
    additionStart: 7,
    additionCount: 7,
  });
  expect(parsed.get('src/c.ts')?.additionLines.join('')).toBe(
    'export const c = 2;\n'
  );
  expect(parsed.get('src/b.ts')?.deletionLines.join('')).toBe('b1\n');

  // Out-of-range part -> 404; malformed part -> 400; invalid version -> 404.
  expect(await part(alice, 'app', 2, 1)).toMatchObject({
    status: 404,
    body: NOT_FOUND,
  });
  for (const bad of ['abc', '-1', '1.5', '01', '', '1e3']) {
    const res = await part(alice, 'app', 2, bad);
    expect(res.status).toBe(400);
    expect((JSON.parse(res.body) as { error: string }).error).toBe('malformed');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  }
  for (const v of ['0', '3', 'abc']) {
    const res = await alice.fetch(`/api/changes/${org}/app/${v}?part=0`);
    expect([res.status, await res.text()]).toEqual([404, NOT_FOUND]);
  }

  // Grant-scoped view hides outside paths and counts only visible lines.
  const member = await page(bob, 'app', 2);
  expect(member).toEqual({
    version: 2,
    files: [
      { path: 'src/a.ts', kind: 'modified' },
      { path: 'src/b.ts', kind: 'deleted' },
      { path: 'src/c.ts', kind: 'added' },
    ],
    hidden: 3,
    parts: [{ start: 0, count: 3 }],
    lines: { additions: 2, deletions: 2, lines: 10 },
  });
  const bobPart = await part(bob, 'app', 2, 0);
  for (const forbidden of ['secret', 'bin.dat', 'k2', 'o2']) {
    expect(bobPart.body).not.toContain(forbidden);
  }

  // On-demand line counting over stripped patch-size records respects grants and slices.
  const one = await page(alice, 'app', 1);
  expect(await forgetLines(org, 'app')).toBeGreaterThanOrEqual(6);
  expect((await page(alice, 'app', 2)).lines).toBeNull();
  expect(await count(bob, 'app', 2)).toEqual({
    status: 200,
    body: { lines: member.lines, left: 0 },
  });
  expect(await page(bob, 'app', 2)).toEqual(member);
  expect((await page(alice, 'app', 2)).lines).toBeNull();
  expect(await count(alice, 'app', 2)).toEqual({
    status: 200,
    body: { lines: full.lines, left: 0 },
  });
  expect(await page(alice, 'app', 2)).toEqual(full);

  await forgetLines(org, 'app');
  expect(await count(alice, 'app', 2, org, 3)).toEqual({
    status: 200,
    body: { lines: null, left: 0 },
  });
  expect((await page(bob, 'app', 2)).lines).toEqual(member.lines);
  expect(await count(alice, 'app', 2, org, 0)).toEqual({
    status: 200,
    body: { lines: full.lines, left: 0 },
  });
  expect((await count(alice, 'app', 2, org, '-1')).status).toBe(400);
  expect(await count(alice, 'app', 1)).toEqual({
    status: 200,
    body: { lines: one.lines, left: 0 },
  });
  const visitor = new CookieJar(dev.base);
  expect((await count(visitor, 'app', 2)).status).toBe(401);
  expect(await count(alice, 'app', 99)).toEqual({
    status: 404,
    body: { error: 'not_found' },
  });
}, 120_000);

test('multi-part splitting and seed-patches hook enforce bounds, auth, and exact streamed patches', async () => {
  const wide = (n: number) =>
    Array.from(
      { length: 2_000 },
      (_, j) => `export const value${j} = ${n}; // ${'x'.repeat(40)}\n`
    ).join('');
  const splitHistory: Record<string, string>[] = [
    {
      'a.ts': wide(1),
      'b.ts': code(10),
      'c.ts': code(10),
      'd.ts': code(10),
      'e.ts': code(10),
    },
    {
      'a.ts': wide(2),
      'b.ts': code(10, 1),
      'c.ts': code(10, 2),
      'd.ts': code(10, 3),
      'e.ts': code(10, 4),
    },
  ];
  await migrateRepo(dev, aliceKey, org, 'split', splitHistory);
  const splitData = await page(alice, 'split', 2);
  expect(splitData.parts).toEqual([
    { start: 0, count: 1 },
    { start: 1, count: 4 },
  ]);
  expect(splitData.lines).toEqual({
    additions: 2_004,
    deletions: 2_004,
    lines: 4_000 + 5 + 6 + 7 + 8,
  });
  expect((await allParts(alice, 'split', 2)).flat()).toEqual(
    ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts'].map((p) =>
      expected(p, ...sides(splitHistory, 2, p))
    )
  );

  // seed-patches validates caller grant and line caps, then re-cuts parts from new sizes.
  const paths = ['a.ts', 'b.ts', 'c.ts', 'd.ts'];
  await migrateRepo(dev, aliceKey, org, 'seeded', [
    Object.fromEntries(paths.map((p) => [p, code(10)])),
    Object.fromEntries(paths.map((p, i) => [p, code(10, i + 1)])),
  ]);
  const seed = async (
    jar: CookieJar,
    offset: number,
    limit: number,
    lines: number
  ) => {
    const res = await jar.fetch(
      `/__test/seed-patches/${org}?repo=seeded&version=2&lines=${lines}&offset=${offset}&limit=${limit}`,
      { method: 'POST' }
    );
    return { status: res.status, body: await res.json<unknown>() };
  };
  expect(await seed(bob, 0, 4, 1_000)).toMatchObject({
    status: 400,
    body: { ok: false },
  });
  expect(await seed(alice, 0, 1, 125_001)).toMatchObject({
    status: 400,
    body: { ok: false, code: 'malformed' },
  });
  expect(await seed(alice, 0, 1, 2_100)).toMatchObject({
    status: 400,
    body: { ok: false, code: 'malformed' },
  });
  expect(await seed(alice, 0, 2, 1_000)).toEqual({
    status: 200,
    body: { ok: true, value: { seeded: 2, total: 4 } },
  });
  expect(await seed(alice, 2, 50, 1_000)).toEqual({
    status: 200,
    body: { ok: true, value: { seeded: 2, total: 4 } },
  });

  const seeded = await page(alice, 'seeded', 2);
  expect(seeded.parts).toEqual([
    { start: 0, count: 3 },
    { start: 3, count: 1 },
  ]);
  expect(seeded.lines).toEqual({
    additions: 4_000,
    deletions: 4_000,
    lines: 8_000,
  });
  const served = (await allParts(alice, 'seeded', 2)).flat();
  expect(served).toEqual(
    paths.map((p) => {
      const { before, after } = seededSides(
        { path: p, before: 'x', after: 'x' },
        1_000
      );
      const patch = patchFor(p, before, after);
      return { path: p, kind: 'modified', binary: false, patch: patch.text };
    })
  );
  expect(served[0]?.patch).toContain(`\n+${seededFirstLine('a.ts', 1_000)}\n`);
}, 300_000);

test('corrupted, truncated, and mismatched part streams surface errors in the browser and recover on retry', async () => {
  const torn = `torn-${crypto.randomUUID().slice(0, 6)}`;
  expect((await createOrg(alice, torn)).status).toBe(201);
  const names = ['t0.txt', 't1.txt', 't2.txt', 't3.txt'];
  await migrateRepo(dev, aliceKey, torn, 'web', [
    Object.fromEntries(names.map((n) => [n, code(10)])),
    Object.fromEntries(names.map((n, i) => [n, code(10, i + 1)])),
  ]);
  for (const key of await storedKeys(torn, '/patch-size/')) {
    await probe(torn, { op: 'delete', key });
  }
  await corruptPatch(torn, 'web', 2, 't2.txt');

  // Stream aborts or stops cleanly before t2.txt.
  const res = await alice.fetch(`/api/changes/${torn}/web/2?part=0`);
  expect(res.status).toBe(200);
  const read = await res.text().then(
    (text) => ({ ok: true as const, text }),
    (error: unknown) => ({ ok: false as const, error: String(error) })
  );
  if (read.ok) {
    const whole = read.text.split('\n').filter((l) => l !== '');
    expect(whole.length).toBeLessThan(4);
    expect(whole.map((l) => (JSON.parse(l) as PartLine).path)).toEqual(
      names.slice(0, whole.length)
    );
  }

  // Browser renders partial arrival + part-failed + Retry, catches short/reordered parts, deduplicates on retry.
  const tab = await asAlice();
  await tab.goto(`${dev.base}/${torn}/web/changes/2`);
  await tab
    .getByTestId('part-failed')
    .getByText('This part of the change did not load in full.')
    .waitFor({ timeout: 60_000 });
  await tab.getByRole('button', { name: 'Retry' }).waitFor();
  expect(
    await tab.getByText(/^(loading file 1|file 1|files 1 to 2) of 4$/).count()
  ).toBe(1);

  const appPart = `/api/changes/${org}/app/2`;
  const serve = async (edit: (lines: string[]) => string[]) => {
    await tab.unroute('**/api/changes/**');
    await tab.route('**/api/changes/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname !== appPart || url.search !== '?part=0')
        return route.continue();
      const real = await route.fetch();
      const lines = (await real.text()).split('\n').filter((l) => l !== '');
      await route.fulfill({
        response: real,
        body: edit(lines)
          .map((l) => `${l}\n`)
          .join(''),
      });
    });
  };
  await serve((lines) => lines.slice(0, 2));
  await tab.goto(`${dev.base}/${org}/app/changes/2`);
  await tab
    .getByText('This part of the change did not load in full.')
    .waitFor({ timeout: 60_000 });
  expect(
    await tab.getByText('files 1 to 2 of 6', { exact: true }).count()
  ).toBe(1);
  await serve((lines) => [lines[1] ?? '', lines[0] ?? '', ...lines.slice(2)]);
  await tab.getByRole('button', { name: 'Retry' }).click();
  await tab
    .getByText('This change no longer matches the page.', { exact: false })
    .waitFor({ timeout: 60_000 });
  await tab.unroute('**/api/changes/**');
  await tab.getByRole('button', { name: 'Retry' }).click();
  await tab
    .getByTestId('change-window')
    .waitFor({ state: 'detached', timeout: 60_000 });
  expect(await tab.getByTestId('part-failed').count()).toBe(0);
  expect(await codeViewIds(tab)).toEqual(
    (await page(alice, 'app', 2)).files.map((f) => f.path)
  );
  await tab.context().close();

  // Corrupting the first file refuses the part with 404 before any line streams.
  await corruptPatch(torn, 'web', 2, 't0.txt');
  const refused = await alice.fetch(`/api/changes/${torn}/web/2?part=0`);
  expect([refused.status, await refused.text()]).toEqual([404, NOT_FOUND]);
}, 240_000);

test('oversized patches and no-patches fallback obey 8 MiB and 20 MiB budgets without reading oversized content', async () => {
  // 1. Without stored patches, three 2.8 MiB rewrites cross the 8 MiB side budget -> c.txt omitted.
  const old = `old-${crypto.randomUUID().slice(0, 6)}`;
  expect((await createOrg(alice, old)).status).toBe(201);
  const size = Math.round(2.8 * MiB);
  const oldHistory: Record<string, string>[] = [
    {
      'a.txt': 'a'.repeat(size),
      'b.txt': 'b'.repeat(size),
      'c.txt': 'c'.repeat(size),
      'small.txt': code(10),
    },
    {
      'a.txt': 'A'.repeat(size),
      'b.txt': 'B'.repeat(size),
      'c.txt': 'C'.repeat(size),
      'small.txt': code(10, 5),
    },
  ];
  await migrateRepo(dev, aliceKey, old, 'web', oldHistory, {
    maxRequestBodyBytes: 64 * MiB,
  });
  const wantOld = ['a.txt', 'b.txt', 'c.txt', 'small.txt'].map((p) =>
    expected(p, ...sides(oldHistory, 2, p))
  );
  const stored = await page(alice, 'web', 2, old);
  expect(stored.parts).toEqual([
    { start: 0, count: 1 },
    { start: 1, count: 3 },
  ]);
  expect((await allParts(alice, 'web', 2, old)).flat()).toEqual(wantOld);
  expect(await forgetPatches(old)).toBe(16);
  expect((await page(alice, 'web', 2, old)).lines).toBeNull();
  expect(await count(alice, 'web', 2, old)).toEqual({
    status: 200,
    body: { lines: stored.lines, left: 0 },
  });
  expect((await allParts(alice, 'web', 2, old))[0]).toEqual([
    wantOld[0],
    wantOld[1],
    { path: 'c.txt', kind: 'modified', binary: false, patch: null },
    wantOld[3],
  ]);

  // 2. 20 MiB whole rewrite is isolated in its part and skipped without reading /content/.
  const big = (fill: string) => `${fill.repeat(99)}\n`.repeat(106_000);
  expect(big('x').length).toBeLessThanOrEqual(PUT_LIMIT);
  await migrateRepo(
    dev,
    aliceKey,
    org,
    'huge',
    [
      { 'a.txt': 'a1\n', 'big.txt': big('x'), 'c.txt': 'c1\n' },
      { 'a.txt': 'a2\n', 'big.txt': big('y'), 'c.txt': 'c2\n' },
    ],
    { maxRequestBodyBytes: 64 * MiB }
  );
  expect((await page(alice, 'huge', 2)).parts).toEqual([
    { start: 0, count: 1 },
    { start: 1, count: 1 },
    { start: 2, count: 1 },
  ]);
  await probe(org, { op: 'watchReads' });
  expect(await allParts(alice, 'huge', 2)).toEqual([
    [expected('a.txt', 'a1\n', 'a2\n')],
    [{ path: 'big.txt', kind: 'modified', binary: false, patch: null }],
    [expected('c.txt', 'c1\n', 'c2\n')],
  ]);
  const hugeReads = (await probe(org, { op: 'reads' })) as string[];
  expect(hugeReads.filter((k) => k.includes('/content/'))).toEqual([]);

  // 3. Exact 8 MiB boundary: 8 MiB + 1 skipped via content-facts; exact 8 MiB streamed & parsed by Pierre.
  const CAP = 8 * MiB;
  const sized = (fill: string, n: number) => {
    const lines = `${fill.repeat(99)}\n`.repeat(Math.floor(n / 100));
    return lines + fill.repeat(n - lines.length);
  };
  const capHistory: Record<string, string>[] = [
    {
      'a.txt': 'a1\n',
      'over.txt': sized('o', CAP + 1),
      'under.txt': sized('u', CAP),
    },
  ];
  await migrateRepo(dev, aliceKey, org, 'cap', capHistory, {
    maxRequestBodyBytes: 64 * MiB,
  });
  expect((await page(alice, 'cap', 1)).parts).toEqual([
    { start: 0, count: 1 },
    { start: 1, count: 1 },
    { start: 2, count: 1 },
  ]);
  await probe(org, { op: 'watchReads' });
  const over = await part(alice, 'cap', 1, 1);
  const overReads = (await probe(org, { op: 'reads' })) as string[];
  expect(over.lines).toEqual([
    { path: 'over.txt', kind: 'added', binary: false, patch: null },
  ]);
  expect(overReads.filter((k) => k.includes('/content-facts/'))).toHaveLength(
    1
  );
  expect(overReads.filter((k) => k.includes('/content/'))).toEqual([]);

  const [underLine] = (await part(alice, 'cap', 1, 2)).lines;
  expect(underLine).toEqual(
    expected('under.txt', null, capHistory[0]?.['under.txt'])
  );
  const parsed = processFile(underLine?.patch ?? '', { throwOnError: true });
  expect(parsed?.hunks).toHaveLength(1);
  expect(parsed?.additionLines).toHaveLength(Math.ceil(CAP / 100));
}, 300_000);

test('added/deleted part batching avoids N+1 revision reads and rejects content hash tampering', async () => {
  const names = Array.from(
    { length: 60 },
    (_, i) => `w/f${String(i).padStart(2, '0')}.txt`
  );
  const history: Record<string, string | null>[] = [
    {
      ...Object.fromEntries(names.map((n, i) => [n, `line ${i}\n`])),
      'gone.txt': 'one\n',
    },
    { 'gone.txt': 'two\n' },
    { 'gone.txt': null },
  ];
  await migrateRepo(dev, aliceKey, org, 'adds', history);
  const data = await page(alice, 'adds', 1);
  expect(data.parts).toEqual([{ start: 0, count: 61 }]);

  await probe(org, { op: 'watchReads' });
  const added = await part(alice, 'adds', 1, 0);
  const reads = (await probe(org, { op: 'reads' })) as string[];
  expect(added.lines).toEqual(
    data.files.map((f) => expected(f.path, ...sides(history, 1, f.path)))
  );
  expect(
    reads.filter((k) => k.includes('/revision/')).length
  ).toBeLessThanOrEqual(4);
  expect(reads.filter((k) => k.includes('/content/'))).toHaveLength(61);
  expect(
    reads.filter((k) => k.startsWith('authority/head/')).length
  ).toBeLessThan(names.length);

  expect((await part(alice, 'adds', 3, 0)).lines).toEqual([
    expected('gone.txt', 'two\n', null),
  ]);

  // Swapping sealed bytes under another contentId fails hash verification with 404.
  const tenant = await tenantIdOf(dev, org);
  const dir = `trusted/${tenant}/${digest('thaddeus.migrate.name', 'adds')}/content/${digest('thaddeus.migrate.path', 'gone.txt')}/`;
  const id = (text: string) => address(new TextEncoder().encode(text));
  const one = (await probe(org, {
    op: 'get',
    key: `${dir}${id('one\n')}`,
  })) as {
    value?: string;
  } | null;
  if (one?.value === undefined) throw new Error('no content record of one');
  const record = decodeRecord(Buffer.from(one.value, 'base64')) as Record<
    string,
    unknown
  >;
  await probe(org, {
    op: 'put',
    key: `${dir}${id('two\n')}`,
    value: Buffer.from(
      encodeRecord({ ...record, contentId: id('two\n') })
    ).toString('base64'),
  });
  const refused = await alice.fetch(`/api/changes/${org}/adds/3?part=0`);
  expect([refused.status, await refused.text()]).toEqual([404, NOT_FOUND]);
}, 240_000);

describe('200-file virtualized change window', () => {
  const SEED = 2_000;
  const FILES = 200;
  const paths = Array.from(
    { length: FILES },
    (_, i) => `w/f${String(i).padStart(3, '0')}.ts`
  );
  const escape = (text: string) =>
    text.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const firstLine = (path: string) =>
    new RegExp(`^${escape(seededFirstLine(path, SEED))}`);
  const lastLine = (path: string) =>
    new RegExp(
      `^${escape(`export const seed_${SEED - 1} = ${2 * SEED - 1}; // ${path}`)}`
    );

  beforeAll(async () => {
    await migrateRepo(dev, aliceKey, org, 'wide', [
      Object.fromEntries(paths.map((p) => [p, code(10)])),
      Object.fromEntries(paths.map((p, i) => [p, code(10, (i % 10) + 1)])),
    ]);
    for (let offset = 0; offset < FILES; ) {
      const res = await alice.fetch(
        `/__test/seed-patches/${org}?repo=wide&version=2&lines=${SEED}&offset=${offset}&limit=50`,
        { method: 'POST' }
      );
      const body = await res.json<{ value?: { seeded: number } }>();
      expect(res.status).toBe(200);
      offset += body.value?.seeded ?? FILES;
    }
    const data = await page(alice, 'wide', 2);
    expect(data.parts.length).toBeGreaterThanOrEqual(4);
    expect(data.parts[0]).toEqual({ start: 0, count: 1 });
  }, 300_000);

  const edges = (tab: Page) =>
    tab.getByTestId('change-scroller').evaluate((el) => {
      const items = (
        window as unknown as {
          __INSTANCE?: { items?: { item: { id: string } }[] };
        }
      ).__INSTANCE?.items;
      return {
        first: items?.[0]?.item.id ?? '',
        last: items?.at(-1)?.item.id ?? '',
        top: el.scrollTop,
        left: el.scrollHeight - el.scrollTop - el.clientHeight,
      };
    });

  const hover = async (tab: Page) => {
    const box = await tab.getByTestId('change-scroller').boundingBox();
    await tab.mouse.move(
      (box?.x ?? 0) + (box?.width ?? 0) / 2,
      (box?.y ?? 0) + 200
    );
  };

  const wheelToEnd = async (tab: Page) => {
    await hover(tab);
    const { left, last } = await edges(tab);
    await tab.mouse.wheel(0, left);
    return last;
  };

  const wheelToTop = async (tab: Page) => {
    await hover(tab);
    const { top, first } = await edges(tab);
    await tab.mouse.wheel(0, -top);
    return first;
  };

  const held = async (tab: Page) => {
    const ids = await codeViewIds(tab);
    const first = paths.indexOf(ids[0] ?? '');
    if (ids.length > 0)
      expect(ids).toEqual(paths.slice(first, first + ids.length));
    expect(ids.length).toBeLessThanOrEqual(76);
    return ids;
  };

  test('held part auto-draws when arriving at end, and tree search jumps to a far file outside window', async () => {
    const tab = await asAlice();
    let asked = false;
    let release = (): void => undefined;
    const gate = new Promise<void>((r) => (release = r));
    await tab.route('**/api/changes/**', async (route) => {
      if (new URL(route.request().url()).searchParams.get('part') === '1') {
        asked = true;
        await gate;
      }
      await route.continue();
    });
    await tab.goto(`${dev.base}/${org}/wide/changes/2`);
    await lineOnScreen(tab, firstLine(paths[0] ?? ''), {
      highlighted: true,
      timeout: 60_000,
    });
    for (let i = 0; i < 600 && !asked; i++) await Bun.sleep(100);
    expect(asked).toBe(true);
    expect(await codeViewIds(tab)).toEqual([paths[0]]);
    await wheelToEnd(tab);
    await tab
      .getByText('Loading the rest of the change…')
      .waitFor({ timeout: 30_000 });
    await lineOnScreen(tab, lastLine(paths[0] ?? ''), { timeout: 30_000 });
    release();
    await lineOnScreen(tab, firstLine(paths[1] ?? ''), {
      highlighted: true,
      timeout: 15_000,
    });

    // Jumping via tree search to file 190 opens a bounded window around it without part 1.
    await tab.unroute('**/api/changes/**');
    const target = paths[190] ?? '';
    await tab.getByPlaceholder('Search').fill('f190.ts');
    await tab.locator(`button[data-item-path="${target}"]`).click();
    await lineOnScreen(tab, firstLine(target), {
      highlighted: true,
      timeout: 60_000,
    });
    const ids = await held(tab);
    expect(ids).toContain(target);
    expect(ids).not.toContain(paths[1]);
    await tab.context().close();
  }, 240_000);

  test('scrolling to the last file and back to the first keeps window bounded with every file once', async () => {
    const tab = await asAlice();
    await tab.goto(`${dev.base}/${org}/wide/changes/2`);
    await lineOnScreen(tab, firstLine(paths[0] ?? ''), {
      highlighted: true,
      timeout: 60_000,
    });

    let dropped = false;
    for (let step = 0; step < 60; step++) {
      await held(tab);
      const last = await wheelToEnd(tab);
      if (last === paths.at(-1)) break;
      await tab.waitForFunction(
        (prev) =>
          (
            window as unknown as {
              __INSTANCE?: { items?: { item: { id: string } }[] };
            }
          ).__INSTANCE?.items?.at(-1)?.item.id !== prev,
        last,
        { timeout: 60_000, polling: 100 }
      );
      const after = await held(tab);
      await lineOnScreen(tab, lastLine(last), { timeout: 10_000 });
      if (after[0] !== paths[0]) dropped = true;
      expect(await tab.getByRole('button', { name: /next/i }).count()).toBe(0);
    }
    expect(dropped).toBe(true);
    await wheelToEnd(tab);
    await lineOnScreen(tab, lastLine(paths.at(-1) ?? ''), {
      highlighted: true,
      timeout: 30_000,
    });
    const bottomIds = await held(tab);
    expect(bottomIds.at(-1)).toBe(paths.at(-1));
    expect(bottomIds[0]).not.toBe(paths[0]);
    expect(await tab.getByTestId('change-window').textContent()).toBe(
      `files ${paths.indexOf(bottomIds[0] ?? '') + 1} to 200 of 200`
    );

    // Scroll back up to file 0 and verify anchor stability and uniqueness.
    for (let step = 0; step < 60; step++) {
      await held(tab);
      const first = await wheelToTop(tab);
      if (first === paths[0]) break;
      await tab.waitForFunction(
        (prev) =>
          (
            window as unknown as {
              __INSTANCE?: { items?: { item: { id: string } }[] };
            }
          ).__INSTANCE?.items?.[0]?.item.id !== prev,
        first,
        { timeout: 60_000, polling: 100 }
      );
      await lineOnScreen(tab, firstLine(first), { timeout: 10_000 });
    }
    await wheelToTop(tab);
    await lineOnScreen(tab, firstLine(paths[0] ?? ''), {
      highlighted: true,
      timeout: 30_000,
    });
    expect((await held(tab))[0]).toBe(paths[0]);
    await tab.context().close();
  }, 300_000);
});
