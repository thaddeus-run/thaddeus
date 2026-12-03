import { processFile } from '@pierre/diffs';
import { Identity, ready } from '@thaddeus.run/identity';
import { patchFor } from '@thaddeus.run/migrate';
import { address, decodeRecord, encodeRecord } from '@thaddeus.run/store';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chromium } from 'playwright';

import { digest, pad } from '../../../packages/migrate/src/codec';
import { PUT_LIMIT } from '../src/trusted/client';
import { seededFirstLine, seededSides } from '../src/trusted/seeded';
import {
  CookieJar,
  requestMagicLink,
  signInByMagicLink,
} from './support/browser';
import { codeViewIds } from './support/code-lines';
import type { Dev } from './support/dev';
import { createOrg, linkKeyByHook, setMember, tenantIdOf } from './support/hub';
import { migrateRepo } from './support/migrate';
import { startProd } from './support/prod';

// The change route serves a version's change as page data, the changed paths
// and their kinds with no text, and then in parts of patches streamed as
// NDJSON, one line per file. These tests read both over HTTP as a browser
// would.

let dev: Dev;
let alice: CookieJar;
let bob: CookieJar;
let aliceKey: Identity;
const org = `acme-${crypto.randomUUID().slice(0, 6)}`;
const NOT_FOUND = '{"error":"not_found"}';
const MiB = 1024 * 1024;

// `n` numbered lines of code, with line `changed` (1-based) edited.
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

// The line a part should hold for `path` between two versions, built here
// with the same patchFor the migration uses.
function expected(
  path: string,
  before: string | null | undefined,
  after: string | null | undefined
): PartLine {
  const encode = (text: string | null | undefined) =>
    text === null || text === undefined ? null : new TextEncoder().encode(text);
  const patch = patchFor(path, encode(before), encode(after));
  return {
    path,
    kind: patch.kind,
    binary: patch.binary,
    patch: patch.text,
  };
}

// The changed lines of each version of `history`: what `path` held before
// and after `version` (1-based, as the hub numbers them).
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

// Every part of a change, read the way the change page reads them: each
// part must hold exactly the files the page data gives it, from `start`,
// `count` of them, in order.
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

// One backend operation inside the tenant object of organization `handle`.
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

// The stored keys of organization `handle` that hold `kind`, such as
// `/patch/` or `/patch-size/`.
async function storedKeys(handle: string, kind: string): Promise<string[]> {
  const tenant = await tenantIdOf(dev, handle);
  const keys = (await probe(handle, {
    op: 'list',
    prefix: `trusted/${tenant}/`,
  })) as string[];
  return keys.filter((k) => k.includes(kind));
}

// Deletes every stored patch and patch size of the organization `handle`,
// as a repository migrated before patches were built has none.
async function forgetPatches(handle: string): Promise<number> {
  const patches = [
    ...(await storedKeys(handle, '/patch/')),
    ...(await storedKeys(handle, '/patch-size/')),
  ];
  for (const key of patches) await probe(handle, { op: 'delete', key });
  return patches.length;
}

// Takes the lines out of every patch-size record of `handle`/`repo`, as a
// repository migrated before lines were stored holds them. Returns how many
// records it changed.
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
      additions: _additions,
      deletions: _deletions,
      lines: _lines,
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

// One slice of counting a change's lines, as the change page asks for it,
// from file `from` of the reader's changed files.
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

// Changes the clear size of one file's stored patch at main `version` in
// `handle`/`repo`, so opening it is refused as a record changed in storage.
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

beforeAll(async () => {
  await ready();
  // The production build, which leaves out Vite's dev server: the large
  // migrations below need the memory.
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
}, 300_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

describe('the parts of a change', () => {
  test('a part streams one line per file with its patch', async () => {
    const paths = [
      'bin.dat',
      'secret/key.txt',
      'secret/other.txt',
      'src/a.ts',
      'src/b.ts',
      'src/c.ts',
    ];
    expect(await page(alice, 'app', 2)).toEqual({
      version: 2,
      files: [
        { path: 'bin.dat', kind: 'modified' },
        { path: 'secret/key.txt', kind: 'modified' },
        { path: 'secret/other.txt', kind: 'added' },
        { path: 'src/a.ts', kind: 'modified' },
        { path: 'src/b.ts', kind: 'deleted' },
        { path: 'src/c.ts', kind: 'added' },
      ],
      hidden: 0,
      parts: [{ start: 0, count: 6 }],
      // One line of 20 changed with its context, a one-line edit, two
      // one-line files added and one deleted; the binary file has no lines.
      lines: { additions: 4, deletions: 3, lines: 13 },
    });
    const first = await part(alice, 'app', 2, 0);
    expect(first.status).toBe(200);
    expect(first.headers.get('content-type')).toBe('application/x-ndjson');
    expect(first.headers.get('cache-control')).toBe('private, no-store');
    expect(first.body.endsWith('\n')).toBe(true);
    expect(first.lines).toEqual(
      paths.map((path) => expected(path, ...sides(app, 2, path)))
    );
    // Each line holds exactly these fields, in this order.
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

    // A part past the last is the shared 404; a part that is not a whole
    // number is malformed.
    const past = await part(alice, 'app', 2, 1);
    expect([past.status, past.body]).toEqual([404, NOT_FOUND]);
    for (const bad of ['abc', '-1', '1.5', '01', '', '1e3']) {
      const res = await part(alice, 'app', 2, bad);
      expect(res.status).toBe(400);
      expect((JSON.parse(res.body) as { error: string }).error).toBe(
        'malformed'
      );
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    }
    // Version 0, one past the head and a word stay the shared 404.
    for (const v of ['0', '3', 'abc']) {
      const res = await alice.fetch(`/api/changes/${org}/app/${v}?part=0`);
      expect([res.status, await res.text()]).toEqual([404, NOT_FOUND]);
    }
  });

  test("a part never names a path outside the viewer's grant and the page reports the hidden count", async () => {
    // Alice's one part holds secret/ and bin.dat beside src/. Bob reads
    // src/** only: his page names src/ alone and counts the other three.
    const mine = await page(bob, 'app', 2);
    expect(mine).toEqual({
      version: 2,
      files: [
        { path: 'src/a.ts', kind: 'modified' },
        { path: 'src/b.ts', kind: 'deleted' },
        { path: 'src/c.ts', kind: 'added' },
      ],
      hidden: 3,
      parts: [{ start: 0, count: 3 }],
      // The lines of his three files; the hidden three add nothing.
      lines: { additions: 2, deletions: 2, lines: 10 },
    });
    const only = await part(bob, 'app', 2, 0);
    expect(only.status).toBe(200);
    expect(only.lines.map((l) => l.path)).toEqual([
      'src/a.ts',
      'src/b.ts',
      'src/c.ts',
    ]);
    for (const name of ['secret', 'bin.dat', 'k2', 'o2']) {
      expect(only.body).not.toContain(name);
    }
    const past = await part(bob, 'app', 2, 1);
    expect([past.status, past.body]).toEqual([404, NOT_FOUND]);
    const html = await (await bob.fetch(`/${org}/app/changes/2`)).text();
    expect(html).toContain('3 files hidden');
    expect(html).not.toContain('secret/');
  });

  test('a change stored without lines is counted on request, each reader over the files they may read', async () => {
    const before = await page(alice, 'app', 2);
    const member = await page(bob, 'app', 2);
    const one = await page(alice, 'app', 1);
    expect(one.lines).not.toBeNull();
    expect(before.lines).toEqual({ additions: 4, deletions: 3, lines: 13 });
    // Versions 1 and 2 of app: every changed file of each has a record.
    expect(await forgetLines(org, 'app')).toBeGreaterThanOrEqual(6);
    // The sizes are untouched, so the parts are cut as before.
    expect(await page(alice, 'app', 2)).toEqual({ ...before, lines: null });
    expect(await page(bob, 'app', 2)).toEqual({ ...member, lines: null });

    // Bob may read src/** only: his count covers his three files and
    // stores them, and leaves the three he may not read uncounted.
    expect(await count(bob, 'app', 2)).toEqual({
      status: 200,
      body: { lines: member.lines, left: 0 },
    });
    expect(await page(bob, 'app', 2)).toEqual(member);
    expect((await page(alice, 'app', 2)).lines).toBeNull();

    // Alice's count takes the rest. The page data is then what it was
    // when the migration stored the lines.
    expect(await count(alice, 'app', 2)).toEqual({
      status: 200,
      body: { lines: before.lines, left: 0 },
    });
    expect(await page(alice, 'app', 2)).toEqual(before);
    // A counted change answers the same, and the parts still stream.
    expect(await count(alice, 'app', 2)).toEqual({
      status: 200,
      body: { lines: before.lines, left: 0 },
    });
    expect((await part(alice, 'app', 2, 0)).lines.length).toBe(6);

    // A slice starts where the page says the one before it ended: from
    // the fourth of six files it counts the last three, and the first
    // three stay uncounted until a slice from the start takes them.
    await forgetLines(org, 'app');
    expect(await count(alice, 'app', 2, org, 3)).toEqual({
      status: 200,
      body: { lines: null, left: 0 },
    });
    expect((await page(bob, 'app', 2)).lines).toEqual(member.lines);
    expect(await count(alice, 'app', 2, org, 0)).toEqual({
      status: 200,
      body: { lines: before.lines, left: 0 },
    });
    // A place past the last file counts nothing, and one that is no whole
    // number is refused.
    expect(await count(alice, 'app', 2, org, 7)).toEqual({
      status: 200,
      body: { lines: before.lines, left: 0 },
    });
    expect((await count(alice, 'app', 2, org, '-1')).status).toBe(400);
    // Version 1 lost its lines with version 2, and gets them back too.
    expect((await page(alice, 'app', 1)).lines).toBeNull();
    expect(await count(alice, 'app', 1)).toEqual({
      status: 200,
      body: { lines: one.lines, left: 0 },
    });
    expect(await page(alice, 'app', 1)).toEqual(one);

    // Counting is refused as reading is: a visitor is asked to sign in,
    // and a version that does not exist is the shared 404.
    const visitor = new CookieJar(dev.base);
    expect((await visitor.fetch(`/api/changes/${org}/app/2`)).status).toBe(401);
    expect((await count(visitor, 'app', 2)).status).toBe(401);
    expect(await count(alice, 'app', 99)).toEqual({
      status: 404,
      body: { error: 'not_found' },
    });
  }, 120_000);

  test('page data lists start and count per part matching the lines each part streams', async () => {
    // One rewrite of about 280 KB, past the first part's 256 KiB alone, then
    // four small edits that share the next part.
    const wide = (n: number) =>
      Array.from(
        { length: 2_000 },
        (_, j) => `export const value${j} = ${n}; // ${'x'.repeat(40)}\n`
      ).join('');
    const history: Record<string, string>[] = [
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
    await migrateRepo(dev, aliceKey, org, 'split', history);
    const data = await page(alice, 'split', 2);
    expect(data.parts).toEqual([
      { start: 0, count: 1 },
      { start: 1, count: 4 },
    ]);
    // The lines of all five patches, from the records the parts are cut
    // from: a.ts rewrites 2,000 lines; each small edit changes one line,
    // with the three lines after it, and up to three before it, as context.
    expect(data.lines).toEqual({
      additions: 2_004,
      deletions: 2_004,
      lines: 4_000 + 5 + 6 + 7 + 8,
    });
    const parts = await allParts(alice, 'split', 2);
    expect(parts.flat()).toEqual(
      ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts'].map((path) =>
        expected(path, ...sides(history, 2, path))
      )
    );
  }, 300_000);

  test("the seed-patches hook replaces a version's patches with seeded text that the page data and parts serve", async () => {
    const paths = ['a.ts', 'b.ts', 'c.ts', 'd.ts'];
    const history: Record<string, string>[] = [
      Object.fromEntries(paths.map((p) => [p, code(10)])),
      Object.fromEntries(paths.map((p, i) => [p, code(10, i + 1)])),
    ];
    await migrateRepo(dev, aliceKey, org, 'seeded', history);
    expect((await page(alice, 'seeded', 2)).parts).toEqual([
      { start: 0, count: 4 },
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
    // Bob may read src/** of app only, so his session cannot edit this
    // repository.
    expect(await seed(bob, 0, 4, 1_000)).toMatchObject({
      status: 400,
      body: { ok: false },
    });
    // One call generates at most 125,000 lines a side.
    expect(await seed(alice, 0, 1, 125_001)).toMatchObject({
      status: 400,
      body: { ok: false, code: 'malformed' },
    });
    // A rewrite of 2,100 lines needs 4,200 edits, past the cap, so the
    // patches step would store it whole; seeding refuses it.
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

    // Each seeded patch is about 77 KB, so the first part's 256 KiB holds
    // three of them, and the sizes stored with them cut the change anew.
    const seeded = await page(alice, 'seeded', 2);
    expect(seeded.parts).toEqual([
      { start: 0, count: 3 },
      { start: 3, count: 1 },
    ]);
    // The lines stored with them are the seeded text's: four files, each
    // 1,000 lines rewritten.
    expect(seeded.lines).toEqual({
      additions: 4_000,
      deletions: 4_000,
      lines: 8_000,
    });
    const served = (await allParts(alice, 'seeded', 2)).flat();
    expect(served).toEqual(
      paths.map((path) => {
        const { before, after } = seededSides(
          { path, before: 'x', after: 'x' },
          1_000
        );
        const patch = patchFor(path, before, after);
        return { path, kind: 'modified', binary: false, patch: patch.text };
      })
    );
    expect(served[0]?.patch).toContain(
      `\n+${seededFirstLine('a.ts', 1_000)}\n`
    );
  }, 300_000);

  test('a part whose stored patch is corrupted fails where the page can see it', async () => {
    const torn = `torn-${crypto.randomUUID().slice(0, 6)}`;
    expect((await createOrg(alice, torn)).status).toBe(201);
    const names = ['t0.txt', 't1.txt', 't2.txt', 't3.txt'];
    await migrateRepo(dev, aliceKey, torn, 'web', [
      Object.fromEntries(names.map((n) => [n, code(10)])),
      Object.fromEntries(names.map((n, i) => [n, code(10, i + 1)])),
    ]);
    // Without size records, as for patches built before sizes were stored,
    // each file is opened in a batch of its own. t2.txt's patch is refused
    // when opened, after t0.txt and t1.txt have gone out.
    for (const key of await storedKeys(torn, '/patch-size/')) {
      await probe(torn, { op: 'delete', key });
    }
    await corruptPatch(torn, 'web', 2, 't2.txt');
    const data = await page(alice, 'web', 2, torn);
    expect(data.parts).toEqual([{ start: 0, count: 4 }]);

    const res = await alice.fetch(`/api/changes/${torn}/web/2?part=0`);
    expect(res.status).toBe(200);
    const read = await res.text().then(
      (text) => ({ ok: true as const, text }),
      (error: unknown) => ({ ok: false as const, error: String(error) })
    );
    const whole = read.ok
      ? read.text.split('\n').filter((line) => line !== '')
      : [];
    console.log(
      `[torn part] ${read.ok ? `ended after ${whole.length} of 4 lines` : `read failed: ${read.error}`}`
    );
    // Either the read fails, or it ends short of the page data's count with
    // only whole lines for the files before t2.txt.
    if (read.ok) {
      expect(whole.length).toBeLessThan(4);
      expect(whole.map((line) => (JSON.parse(line) as PartLine).path)).toEqual(
        names.slice(0, whole.length)
      );
    }

    // The page says the part did not load and offers to try again. The
    // files whose lines arrived whole before the failure stay shown, and
    // t2.txt and t3.txt do not show.
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext();
      const tab = await context.newPage();
      await tab.goto(
        await requestMagicLink(new CookieJar(dev.base), 'alice@hub.test')
      );
      await tab.getByRole('heading', { name: 'Organizations' }).waitFor();
      await tab.goto(`${dev.base}/${torn}/web/changes/2`);
      await tab
        .getByTestId('part-failed')
        .getByText('This part of the change did not load in full.')
        .waitFor({ timeout: 60_000 });
      await tab.getByRole('button', { name: 'Retry' }).waitFor();
      expect(
        await tab
          .getByText(/^(loading file 1|file 1|files 1 to 2) of 4$/)
          .count()
      ).toBe(1);

      // A part that ends cleanly but short, or that holds other files than
      // the page data gives it, fails the same way; a retry that gets the
      // whole part shows it.
      const appPart = `/api/changes/${org}/app/2`;
      const serve = async (edit: (lines: string[]) => string[]) => {
        await tab.unroute('**/api/changes/**');
        await tab.route('**/api/changes/**', async (route) => {
          const url = new URL(route.request().url());
          if (url.pathname !== appPart || url.search !== '?part=0') {
            await route.continue();
            return;
          }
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
      // The two files that arrived whole stay shown.
      expect(
        await tab.getByText('files 1 to 2 of 6', { exact: true }).count()
      ).toBe(1);
      await serve((lines) => [
        lines[1] ?? '',
        lines[0] ?? '',
        ...lines.slice(2),
      ]);
      await tab.getByRole('button', { name: 'Retry' }).click();
      await tab
        .getByText('This change no longer matches the page.', { exact: false })
        .waitFor({ timeout: 60_000 });
      expect(
        await tab.getByText('files 1 to 2 of 6', { exact: true }).count()
      ).toBe(1);
      await tab.unroute('**/api/changes/**');
      await tab.getByRole('button', { name: 'Retry' }).click();
      // The status line goes once all six files are shown, and each is in
      // the view once: the retry skipped the two that had arrived.
      await tab
        .getByTestId('change-window')
        .waitFor({ state: 'detached', timeout: 60_000 });
      expect(await tab.getByTestId('part-failed').count()).toBe(0);
      const files = (await page(alice, 'app', 2)).files.map((f) => f.path);
      expect(files).toHaveLength(6);
      expect(await codeViewIds(tab)).toEqual(files);
    } finally {
      await browser.close();
    }

    // With the first file's patch refused too, the part is refused before
    // any of it is sent.
    await corruptPatch(torn, 'web', 2, 't0.txt');
    const refused = await alice.fetch(`/api/changes/${torn}/web/2?part=0`);
    expect([refused.status, await refused.text()]).toEqual([404, NOT_FOUND]);
  }, 300_000);

  test('a version migrated without patches still serves parts', async () => {
    // Three files of 2.8 MiB, rewritten, and one small edit. With stored
    // patches every file shows its patch. Without them the parts are
    // computed from both versions under the 8 MiB budget per side, so the
    // third large file is too large to show.
    const old = `old-${crypto.randomUUID().slice(0, 6)}`;
    expect((await createOrg(alice, old)).status).toBe(201);
    const size = Math.round(2.8 * MiB);
    const history: Record<string, string>[] = [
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
    await migrateRepo(dev, aliceKey, old, 'web', history, {
      maxRequestBodyBytes: 64 * MiB,
    });
    const all = ['a.txt', 'b.txt', 'c.txt', 'small.txt'];
    const want = all.map((path) => expected(path, ...sides(history, 2, path)));

    const stored = await page(alice, 'web', 2, old);
    // a.txt's 5.6 MiB patch is past the first part's 256 KiB, so it is
    // alone there; the rest fit in 16 MiB.
    expect(stored.parts).toEqual([
      { start: 0, count: 1 },
      { start: 1, count: 3 },
    ]);
    const served = (await allParts(alice, 'web', 2, old)).flat();
    expect(served.map((l) => l.path)).toEqual(all);
    expect(served).toEqual(want);

    expect(await forgetPatches(old)).toBe(16);
    const computed = await page(alice, 'web', 2, old);
    // Three whole patches of one long line a side, and one line of ten
    // changed.
    expect(stored.lines).toEqual({ additions: 4, deletions: 4, lines: 14 });
    // Without the records, the page has no lines to add up and says so
    // rather than count some of the files.
    expect(computed).toEqual({
      ...stored,
      parts: [{ start: 0, count: 4 }],
      lines: null,
    });
    // Counting builds each file's patch as the migration would have and
    // stores its lines. No size is stored, so the parts stay as they were
    // cut, and the files are served as before.
    expect(await count(alice, 'web', 2, old)).toEqual({
      status: 200,
      body: { lines: stored.lines, left: 0 },
    });
    expect(await page(alice, 'web', 2, old)).toEqual({
      ...computed,
      lines: stored.lines,
    });
    const [lines] = await allParts(alice, 'web', 2, old);
    expect(lines).toEqual([
      want[0],
      want[1],
      { path: 'c.txt', kind: 'modified', binary: false, patch: null },
      want[3],
    ]);
  }, 300_000);

  test('a 20 MiB whole patch is alone in its part and too large to show', async () => {
    // 106,000 lines of 100 bytes on each side, rewritten: within PUT_LIMIT,
    // and a whole patch of both sides, over 20 MiB. Its sides pass 8 MiB
    // together, so the part never opens them.
    const big = (fill: string) => `${fill.repeat(99)}\n`.repeat(106_000);
    expect(big('x').length).toBeLessThanOrEqual(PUT_LIMIT);
    const history: Record<string, string>[] = [
      { 'a.txt': 'a1\n', 'big.txt': big('x'), 'c.txt': 'c1\n' },
      { 'a.txt': 'a2\n', 'big.txt': big('y'), 'c.txt': 'c2\n' },
    ];
    await migrateRepo(dev, aliceKey, org, 'huge', history, {
      maxRequestBodyBytes: 64 * MiB,
    });
    const { parts } = await page(alice, 'huge', 2);
    expect(parts).toEqual([
      { start: 0, count: 1 },
      { start: 1, count: 1 },
      { start: 2, count: 1 },
    ]);
    await probe(org, { op: 'watchReads' });
    const got = await allParts(alice, 'huge', 2);
    const reads = (await probe(org, { op: 'reads' })) as string[];
    expect(got).toEqual([
      [expected('a.txt', 'a1\n', 'a2\n')],
      [{ path: 'big.txt', kind: 'modified', binary: false, patch: null }],
      [expected('c.txt', 'c1\n', 'c2\n')],
    ]);
    // Only a.txt's and c.txt's sides were opened, for their diffs at
    // migration; serving the parts opened no file at all.
    const bigDir = `/content/${digest('thaddeus.migrate.path', 'big.txt')}/`;
    expect(reads.filter((k) => k.includes(bigDir))).toEqual([]);
    expect(reads.filter((k) => k.includes('/content/'))).toEqual([]);
  }, 300_000);

  test('an added file over 8 MiB shows as too large without being opened, and one of 8 MiB shows its patch', async () => {
    // READ_AT_BUDGET: the most bytes a whole patch's two sides may hold
    // together. `n` bytes of 100-byte lines of `fill`, the last one short.
    const CAP = 8 * MiB;
    const sized = (fill: string, n: number) => {
      const lines = `${fill.repeat(99)}\n`.repeat(Math.floor(n / 100));
      return lines + fill.repeat(n - lines.length);
    };
    const history: Record<string, string>[] = [
      {
        'a.txt': 'a1\n',
        'over.txt': sized('o', CAP + 1),
        'under.txt': sized('u', CAP),
      },
    ];
    await migrateRepo(dev, aliceKey, org, 'cap', history, {
      maxRequestBodyBytes: 64 * MiB,
    });
    // Each large patch is past the first part's 256 KiB, and the two would
    // pass 16 MiB together, so each is alone in its part.
    const { parts } = await page(alice, 'cap', 1);
    expect(parts).toEqual([
      { start: 0, count: 1 },
      { start: 1, count: 1 },
      { start: 2, count: 1 },
    ]);
    const dirOf = (path: string) =>
      `/content/${digest('thaddeus.migrate.path', path)}/`;

    await probe(org, { op: 'watchReads' });
    const over = await part(alice, 'cap', 1, 1);
    const overReads = (await probe(org, { op: 'reads' })) as string[];
    expect(over.status).toBe(200);
    expect(over.lines).toEqual([
      { path: 'over.txt', kind: 'added', binary: false, patch: null },
    ]);
    // Its stored facts were read, and its content never was.
    expect(overReads.filter((k) => k.includes('/content-facts/'))).toHaveLength(
      1
    );
    expect(overReads.filter((k) => k.includes(dirOf('over.txt')))).toEqual([]);
    expect(overReads.filter((k) => k.includes('/content/'))).toEqual([]);

    await probe(org, { op: 'watchReads' });
    const under = await part(alice, 'cap', 1, 2);
    const underReads = (await probe(org, { op: 'reads' })) as string[];
    expect(under.status).toBe(200);
    const [line] = under.lines;
    expect(line).toEqual(
      expected('under.txt', null, history[0]?.['under.txt'])
    );
    expect(Buffer.byteLength(line?.patch ?? '')).toBeGreaterThan(CAP);
    expect(
      underReads.filter((k) => k.includes(dirOf('under.txt')))
    ).toHaveLength(1);
    // Pierre reads it back as one hunk that adds every line.
    const parsed = processFile(line?.patch ?? '', { throwOnError: true });
    expect(parsed?.hunks).toHaveLength(1);
    expect(parsed?.additionLines).toHaveLength(Math.ceil(CAP / 100));
    expect(parsed?.deletionLines).toEqual([]);
  }, 300_000);

  test("a part of added and deleted files opens each by its id and reads the version's file list once", async () => {
    // Version 1 adds 60 files and gone.txt; version 2 changes gone.txt and
    // version 3 deletes it. Every patch of version 1 and 3 is stored whole
    // and built from the file when the part is served.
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

    // Every key the tenant object reads while it serves the part.
    await probe(org, { op: 'watchReads' });
    const added = await part(alice, 'adds', 1, 0);
    const reads = (await probe(org, { op: 'reads' })) as string[];
    expect(added.status).toBe(200);
    expect(added.lines).toEqual(
      data.files.map((f) => expected(f.path, ...sides(history, 1, f.path)))
    );
    // The part request runs `changes` twice, once to cut the parts and once
    // to list this part's files, and each reads the file lists of versions
    // 1 and 0. Opening each file by its path alone also read version 1's
    // list once per file: 65 reads here.
    expect(
      reads.filter((k) => k.includes('/revision/')).length
    ).toBeLessThanOrEqual(4);
    // One content record per file, and the service head records read to
    // find the version do not grow with the files either.
    expect(reads.filter((k) => k.includes('/content/'))).toHaveLength(61);
    expect(
      reads.filter((k) => k.startsWith('authority/head/')).length
    ).toBeLessThan(names.length);

    // A deleted file's patch is its old side, opened the same way.
    const deleted = await part(alice, 'adds', 3, 0);
    expect(deleted.lines).toEqual([expected('gone.txt', 'two\n', null)]);

    // The sealed bytes of `one\n` stored under the id of `two\n` decrypt
    // for gone.txt but do not hash to that id, so the part is refused.
    const tenant = await tenantIdOf(dev, org);
    const dir = `trusted/${tenant}/${digest('thaddeus.migrate.name', 'adds')}/content/${digest('thaddeus.migrate.path', 'gone.txt')}/`;
    const id = (text: string) => address(new TextEncoder().encode(text));
    const one = (await probe(org, {
      op: 'get',
      key: `${dir}${id('one\n')}`,
    })) as { value?: string } | null;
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
  }, 300_000);

  test("Pierre parses each line's patch back into the file's hunks", async () => {
    const { lines } = await part(alice, 'app', 2, 0);
    const parsed = new Map(
      lines
        .filter((l) => l.patch !== null)
        .map((l) => [
          l.path,
          processFile(l.patch ?? '', { throwOnError: true }),
        ])
    );
    expect([...parsed.keys()]).toEqual([
      'secret/key.txt',
      'secret/other.txt',
      'src/a.ts',
      'src/b.ts',
      'src/c.ts',
    ]);
    for (const [path, file] of parsed) expect(file?.name).toBe(path);
    // One hunk around line 10 with three lines of context on each side.
    const a = parsed.get('src/a.ts');
    expect(a?.hunks).toHaveLength(1);
    expect(a?.hunks[0]).toMatchObject({
      deletionStart: 7,
      deletionCount: 7,
      deletionLines: 1,
      additionStart: 7,
      additionCount: 7,
      additionLines: 1,
    });
    expect(a?.deletionLines).toContain('export const v10 = 10;\n');
    expect(a?.additionLines).toContain('export const v10 = -1;\n');
    // An added file is every new line, a deleted one every old line.
    expect(parsed.get('src/c.ts')?.additionLines.join('')).toBe(
      'export const c = 2;\n'
    );
    expect(parsed.get('src/c.ts')?.deletionLines).toEqual([]);
    expect(parsed.get('src/b.ts')?.deletionLines.join('')).toBe('b1\n');
    expect(parsed.get('src/b.ts')?.additionLines).toEqual([]);
  });
});
