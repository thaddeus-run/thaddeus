import { processFile } from '@pierre/diffs';
import { Identity, ready } from '@thaddeus.run/identity';
import { patchFor } from '@thaddeus.run/migrate';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { PUT_LIMIT } from '../src/trusted/client';
import { type CookieJar, signInByMagicLink } from './support/browser';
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
  parts: number;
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

// Deletes every stored patch and patch size of the organization `handle`,
// as a repository migrated before patches were built has none.
async function forgetPatches(handle: string): Promise<number> {
  const tenant = await tenantIdOf(dev, handle);
  const probe = async (body: Record<string, unknown>) => {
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
  };
  const keys = (await probe({
    op: 'list',
    prefix: `trusted/${tenant}/`,
  })) as string[];
  const patches = keys.filter(
    (k) => k.includes('/patch/') || k.includes('/patch-size/')
  );
  for (const key of patches) await probe({ op: 'delete', key });
  return patches.length;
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
      parts: 1,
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
      parts: 1,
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
    expect(stored.parts).toBe(2);
    const served: PartLine[] = [];
    for (let n = 0; n < stored.parts; n++) {
      served.push(...(await part(alice, 'web', 2, n, old)).lines);
    }
    expect(served.map((l) => l.path)).toEqual(all);
    expect(served).toEqual(want);

    expect(await forgetPatches(old)).toBe(16);
    const computed = await page(alice, 'web', 2, old);
    expect(computed).toEqual({ ...stored, parts: 1 });
    const { lines } = await part(alice, 'web', 2, 0, old);
    expect(lines).toEqual([
      want[0],
      want[1],
      { path: 'c.txt', kind: 'modified', binary: false, patch: null },
      want[3],
    ]);
  }, 300_000);

  test('a 20 MiB patch is alone in its part', async () => {
    // 106,000 lines of 100 bytes on each side, rewritten: within PUT_LIMIT,
    // and a whole patch of both sides, over 20 MiB.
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
    expect(parts).toBe(3);
    const got = [];
    for (let n = 0; n < parts; n++) {
      got.push((await part(alice, 'huge', 2, n)).lines);
    }
    expect(got.map((lines) => lines.map((l) => l.path))).toEqual([
      ['a.txt'],
      ['big.txt'],
      ['c.txt'],
    ]);
    const [line] = got[1] ?? [];
    expect(Buffer.byteLength(line?.patch ?? '')).toBeGreaterThan(20 * MiB);
    expect(line).toEqual(expected('big.txt', ...sides(history, 2, 'big.txt')));
    // Pierre reads it back as one hunk of every old and every new line.
    const parsed = processFile(line?.patch ?? '', { throwOnError: true });
    expect(parsed?.hunks).toHaveLength(1);
    expect(parsed?.deletionLines).toHaveLength(106_000);
    expect(parsed?.additionLines).toHaveLength(106_000);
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
