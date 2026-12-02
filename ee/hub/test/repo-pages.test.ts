import { Identity, ready } from '@thaddeus.run/identity';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { type Browser, chromium, type Page } from 'playwright';

import {
  CookieJar,
  requestMagicLink,
  signInByMagicLink,
} from './support/browser';
import { lineOnScreen } from './support/code-lines';
import type { Dev } from './support/dev';
import { createOrg, linkKeyByHook, setMember, tenantIdOf } from './support/hub';
import { migrateFrom, migrateRepo } from './support/migrate';
import { startProd } from './support/prod';
import { sourceAuthor } from './support/source';

let dev: Dev;
let alice: CookieJar;
let bob: CookieJar;
let aliceKey: Identity;
let hub: Awaited<ReturnType<typeof migrateRepo>>['hub'];
let service = '';
const org = `acme-${crypto.randomUUID().slice(0, 6)}`;
const beta = `beta-${crypto.randomUUID().slice(0, 6)}`;
const NOT_FOUND = '{"error":"not_found"}';

const versions: Record<string, string | null>[] = [
  {
    'src/a.ts': 'export const a = 1;\n',
    'src/b.ts': 'b1\n',
    'secret/key.txt': 'k1\n',
    'README.md': '# app\n',
  },
  { 'src/a.ts': 'export const a = 2;\n', 'bin.dat': 'head\0tail' },
  {
    'src/a.ts': 'export const a = 3;\n',
    'src/b.ts': null,
    'src/c.ts': 'export const c = 3;\n',
    'secret/key.txt': 'k3\n',
    'secret/other.txt': 'o3\n',
  },
];

// The production build in workerd (test/support/prod.ts), so the browser
// tests below run the same client bundle and worker script a deploy serves.
beforeAll(async () => {
  await ready();
  dev = await startProd();
  alice = await signInByMagicLink(dev.base, 'alice@hub.test');
  expect((await createOrg(alice, org)).status).toBe(201);
  aliceKey = Identity.create();
  await linkKeyByHook(dev, 'alice@hub.test', aliceKey.did);
  ({ hub, service } = await migrateRepo(dev, aliceKey, org, 'app', versions));
  expect(
    (
      await setMember(alice, org, 'bob@hub.test', [
        { repo: 'app', scopes: ['read'], paths: ['src/**'] },
      ])
    ).status
  ).toBe(204);
  bob = await signInByMagicLink(dev.base, 'bob@hub.test');
  // A second organization with its own repository, which Bob is not in.
  const carol = await signInByMagicLink(dev.base, 'carol@hub.test');
  expect((await createOrg(carol, beta)).status).toBe(201);
  const carolKey = Identity.create();
  await linkKeyByHook(dev, 'carol@hub.test', carolKey.did);
  await migrateRepo(dev, carolKey, beta, 'app', [{ 'src/a.ts': 'beta\n' }]);
}, 300_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

const tree = async (jar: CookieJar, o = org, r = 'app') => {
  const res = await jar.fetch(`/api/tree/${o}/${r}`);
  return { status: res.status, body: await res.text() };
};
const raw = async (jar: CookieJar, path: string, o = org, r = 'app') => {
  const res = await jar.fetch(`/api/raw/${o}/${r}/${path}`);
  return { status: res.status, body: await res.text(), headers: res.headers };
};

test('the dashboard names only the repositories a member holds a grant on', async () => {
  expect((await setMember(alice, org, 'dave@hub.test', [], false)).status).toBe(
    204
  );
  const dave = await signInByMagicLink(dev.base, 'dave@hub.test');
  const listed = async (jar: CookieJar) =>
    (
      JSON.parse(await (await jar.fetch('/api/orgs')).text()) as {
        org: string;
        repositories: { name: string }[];
      }[]
    )
      .find((o) => o.org === org)
      ?.repositories.map((r) => r.name);
  expect(await listed(alice)).toEqual(['app']);
  expect(await listed(bob)).toEqual(['app']);
  expect(await listed(dave)).toEqual([]);
});

describe('the file page', () => {
  test('an admin sees and reads every file', async () => {
    const listed = JSON.parse((await tree(alice)).body) as {
      entries: { path: string }[];
    };
    expect(listed.entries.map((e) => e.path).sort()).toEqual(
      [
        'README.md',
        'bin.dat',
        'secret/key.txt',
        'secret/other.txt',
        'src/a.ts',
        'src/c.ts',
      ].sort()
    );
    expect((await raw(alice, 'src/a.ts')).body).toBe('export const a = 3;\n');
    expect((await raw(alice, 'secret/key.txt')).body).toBe('k3\n');
    const page = await alice.fetch(`/${org}/app/tree/src/a.ts`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('export const a = 3;');
  });

  test('a member with src/** sees only src', async () => {
    const listed = JSON.parse((await tree(bob)).body) as {
      entries: { path: string }[];
    };
    expect(listed.entries.map((e) => e.path).sort()).toEqual([
      'src/a.ts',
      'src/c.ts',
    ]);
    expect((await raw(bob, 'src/a.ts')).status).toBe(200);
  });

  test('forbidden, missing, foreign and unknown all get the same 404', async () => {
    const answers = [
      await raw(bob, 'secret/key.txt'),
      await raw(bob, 'src/nope.ts'),
      await raw(bob, 'src/a.ts', beta),
      await raw(bob, 'src/a.ts', 'no-such-org'),
      await raw(bob, 'src/a.ts', org, 'no-such-repo'),
    ];
    for (const a of answers) {
      expect(a.status).toBe(404);
      expect(a.body).toBe(NOT_FOUND);
    }
    expect((await tree(bob, beta)).body).toBe(NOT_FOUND);
    expect((await bob.fetch(`/${org}/app/tree/secret/key.txt`)).status).toBe(
      404
    );
    expect((await bob.fetch(`/${beta}/app/tree/src/a.ts`)).status).toBe(404);
  });

  test('without a cookie a page sends to sign-in and the raw route answers 401', async () => {
    const page = await fetch(`${dev.base}/${org}/app/tree/src/a.ts`, {
      redirect: 'manual',
    });
    expect(page.status).toBe(307);
    expect(new URL(page.headers.get('location') ?? '', dev.base).pathname).toBe(
      '/sign-in'
    );
    expect(
      (await fetch(`${dev.base}/api/raw/${org}/app/src/a.ts`)).status
    ).toBe(401);
  });

  test('a binary file renders as binary and downloads as an attachment', async () => {
    const page = await alice.fetch(`/${org}/app/tree/bin.dat`);
    expect(await page.text()).toContain('Binary file');
    const res = await raw(alice, 'bin.dat');
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    expect(res.headers.get('content-disposition')).toStartWith('attachment');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });
});

describe('the file page in a browser', () => {
  let browser: Browser;
  const small = [
    'export const small = 1;',
    'export function twice(x: number): number {',
    '  return x * 2;',
    '}',
    '',
  ].join('\n');
  // Past the 256 KiB a page carries, so the browser loads it from the raw
  // route.
  let big = '';
  for (let i = 0; i < 6_000; i++)
    big += `export function f${i}(x: number): number { return x * ${i}; }\n`;
  // As many lines as the design's large file. Pierre counts 100,001 of them,
  // the last one empty, which is past its default highlighting limit.
  let huge = '';
  for (let i = 0; i < 100_000; i++) huge += `const v${i} = ${i};\n`;

  beforeAll(async () => {
    expect(big.length).toBeGreaterThan(256 * 1024);
    await migrateRepo(dev, aliceKey, org, 'view', [
      { 'src/small.ts': small, 'src/big.ts': big, 'src/huge.ts': huge },
    ]);
    browser = await chromium.launch();
  }, 240_000);

  afterAll(async () => {
    await browser?.close();
  });

  // A page in a browser signed in as Alice through a magic link, at the size
  // the performance targets use.
  async function asAlice(): Promise<Page> {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const page = await context.newPage();
    const link = await requestMagicLink(
      new CookieJar(dev.base),
      'alice@hub.test'
    );
    await page.goto(link);
    await page.getByRole('heading', { name: 'Organizations' }).waitFor();
    return page;
  }

  test('the file page highlights in a worker', async () => {
    const page = await asAlice();
    const workers: string[] = [];
    page.on('worker', (worker) => workers.push(worker.url()));
    // Notes each message the page sends a Worker and each answer it gets,
    // by type, so the test sees the file's highlight go through one.
    await page.addInitScript(() => {
      const messages: string[] = [];
      Object.assign(window, { __workerMessages: messages });
      const Base = window.Worker;
      window.Worker = class extends Base {
        constructor(url: string | URL, options?: WorkerOptions) {
          super(url, options);
          this.addEventListener('message', (event: MessageEvent) => {
            const data = event.data as { type?: string; requestType?: string };
            messages.push(`answered ${data.type} ${data.requestType}`);
          });
        }
        override postMessage(
          message: unknown,
          options?: StructuredSerializeOptions | Transferable[]
        ): void {
          messages.push(`sent ${(message as { type?: string }).type}`);
          super.postMessage(message, options as StructuredSerializeOptions);
        }
      };
    });
    await page.goto(`${dev.base}/${org}/view/tree/src/small.ts`);
    await lineOnScreen(page, /^export const small = 1;/, {
      highlighted: true,
      timeout: 60_000,
    });
    const messages = await page.evaluate(
      () =>
        (window as unknown as { __workerMessages: string[] }).__workerMessages
    );
    expect(workers.length).toBeGreaterThan(0);
    for (const url of workers) expect(url).toStartWith(`${dev.base}/`);
    expect(messages).toContain('sent file');
    expect(messages).toContain('answered success file');
    await page.context().close();
  }, 120_000);

  test('a file of 100,000 lines is highlighted', async () => {
    const page = await asAlice();
    await page.goto(`${dev.base}/${org}/view/tree/src/huge.ts`);
    // The whole file, after its first lines have been drawn as they arrived.
    await page.locator('[data-file-state="full"]').waitFor({ timeout: 60_000 });
    await lineOnScreen(page, /^const v0 = 0;/, {
      highlighted: true,
      timeout: 30_000,
    });
    await page.context().close();
  }, 120_000);

  test("a large file's first lines are highlighted before its download ends", async () => {
    const page = await asAlice();
    // One load to fill the browser's cache with the page's scripts, then the
    // same page again with downloads limited to 1 MiB/s, so the 2 MB file
    // takes about two seconds to arrive.
    await page.goto(`${dev.base}/${org}/view/tree/src/huge.ts`);
    await lineOnScreen(page, /^const v0 = 0;/, {
      highlighted: true,
      timeout: 60_000,
    });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 0,
      downloadThroughput: 1024 * 1024,
      uploadThroughput: -1,
    });
    await page.goto(`${dev.base}/${org}/view/tree/src/huge.ts`, {
      waitUntil: 'commit',
    });
    const highlightedAt = await lineOnScreen(page, /^const v0 = 0;/, {
      highlighted: true,
      timeout: 60_000,
    });
    const ended = await page.waitForFunction(
      () =>
        (
          performance
            .getEntriesByType('resource')
            .find((e) => e.name.includes('/api/raw/')) as
            | PerformanceResourceTiming
            | undefined
        )?.responseEnd ?? 0,
      undefined,
      { timeout: 60_000 }
    );
    const endedAt = await ended.jsonValue();
    expect(endedAt).toBeGreaterThan(1_000);
    expect(highlightedAt).toBeLessThan(endedAt);
    await page.context().close();
  }, 180_000);

  test('the whole file keeps where the reader scrolled its first lines', async () => {
    const page = await asAlice();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 0,
      downloadThroughput: 1024 * 1024,
      uploadThroughput: -1,
    });
    await page.goto(`${dev.base}/${org}/view/tree/src/huge.ts`, {
      waitUntil: 'commit',
    });
    await lineOnScreen(page, /^const v0 = 0;/, {
      highlighted: true,
      timeout: 60_000,
    });
    expect(await page.locator('[data-file-state="preview"]').count()).toBe(1);
    // 1,000 px is 50 lines of 20 px.
    await page.mouse.move(900, 500);
    await page.mouse.wheel(0, 1_000);
    await lineOnScreen(page, /^const v6[0-9] = /, { timeout: 10_000 });
    await page.locator('[data-file-state="full"]').waitFor({ timeout: 60_000 });
    await lineOnScreen(page, /^const v6[0-9] = /, {
      highlighted: true,
      timeout: 10_000,
    });
    expect(
      await page.evaluate(() =>
        [...document.querySelectorAll('diffs-container')].some((host) =>
          [...(host.shadowRoot?.querySelectorAll('[data-line]') ?? [])].some(
            (line) => {
              const box = line.getBoundingClientRect();
              return (
                line.textContent?.startsWith('const v0 = 0;') === true &&
                box.bottom > 0 &&
                box.top < innerHeight
              );
            }
          )
        )
      )
    ).toBe(false);
    await page.context().close();
  }, 180_000);

  test('a file edited to the same length shows its new text after in-app navigation', async () => {
    const { server, author } = await sourceAuthor(aliceKey, 'src/edit', [
      { 'src/x.ts': 'export const value = 1;\n', 'src/y.ts': 'y\n' },
    ]);
    const first = await migrateFrom(
      dev,
      aliceKey,
      org,
      'edit',
      server,
      'src/edit'
    );
    const page = await asAlice();
    await page.goto(`${dev.base}/${org}/edit/tree/src/x.ts`);
    await lineOnScreen(page, /^export const value = 1;/, {
      highlighted: true,
      timeout: 60_000,
    });
    // A new head for the same path, the same length, while the page and its
    // highlight pool stay open.
    const app = { org, tenant: await tenantIdOf(dev, org), repo: 'edit' };
    const token = await first.hub.issue(app, first.service);
    await first.hub.migration(app, token, first.service).rollback();
    await author.publish({ 'src/x.ts': 'export const value = 2;\n' });
    await migrateFrom(dev, aliceKey, org, 'edit', server, 'src/edit');
    await page.locator('button[data-item-path="src/y.ts"]').click();
    await lineOnScreen(page, /^y$/, { timeout: 60_000 });
    await page.locator('button[data-item-path="src/x.ts"]').click();
    await lineOnScreen(page, /^export const value = 2;/, {
      highlighted: true,
      timeout: 30_000,
    });
    await page.context().close();
  }, 240_000);

  test("a large file's raw request starts before hydration", async () => {
    const page = await asAlice();
    // Notes the moment the root marks the page hydrated.
    await page.addInitScript(() => {
      new MutationObserver((_, observer) => {
        if (document.documentElement.dataset.hydrated === undefined) return;
        Object.assign(window, { __hydratedAt: performance.now() });
        observer.disconnect();
      }).observe(document, {
        subtree: true,
        attributes: true,
        attributeFilter: ['data-hydrated'],
      });
    });
    await page.goto(`${dev.base}/${org}/view/tree/src/big.ts`);
    await lineOnScreen(page, /^export function f0\(x: number\)/, {
      timeout: 60_000,
    });
    const seen = await page.evaluate(() => ({
      hydratedAt: (window as unknown as { __hydratedAt?: number }).__hydratedAt,
      raw: performance
        .getEntriesByType('resource')
        .filter((e) => new URL(e.name).pathname.startsWith('/api/raw/'))
        .map((e) => ({
          start: e.startTime,
          initiator: (e as PerformanceResourceTiming).initiatorType,
        })),
    }));
    // One download of the file, begun before React took the page over.
    expect(seen.hydratedAt).toBeNumber();
    expect(seen.raw).toHaveLength(1);
    expect(seen.raw[0]?.start).toBeLessThan(seen.hydratedAt ?? 0);
    await page.context().close();
  }, 120_000);
});

describe('the change page', () => {
  test('a page answers with at most 8 MiB of file text and marks the rest too large', async () => {
    // Three files of 2.8 MiB: the third passes the 8 MiB budget.
    const size = Math.round(2.8 * 1024 * 1024);
    const big = (fill: string) => fill.repeat(size);
    await migrateRepo(
      dev,
      aliceKey,
      org,
      'big',
      [
        { 'a.txt': big('a'), 'b.txt': big('b'), 'c.txt': big('c') },
        { 'a.txt': big('A'), 'b.txt': big('B'), 'c.txt': big('C') },
      ],
      { maxRequestBodyBytes: 64 * 1024 * 1024 }
    );
    const res = await alice.fetch(`/api/changes/${org}/big/2`);
    expect(res.status).toBe(200);
    const {
      texts,
    }: {
      texts: {
        path: string;
        tooLarge: boolean;
        before: string | null;
        after: string | null;
      }[];
    } = await res.json();
    expect(
      texts.map((t) => [t.path, t.tooLarge, t.after?.length ?? null])
    ).toEqual([
      ['a.txt', false, size],
      ['b.txt', false, size],
      ['c.txt', true, null],
    ]);
  }, 240_000);

  interface Change {
    files: { path: string; kind: string }[];
    hidden: number;
    texts: {
      path: string;
      before: string | null;
      after: string | null;
      kind: string;
    }[];
    pages: number;
  }
  const change = async (jar: CookieJar, version: string, page = 0) => {
    const res = await jar.fetch(
      `/api/changes/${org}/app/${version}?page=${page}`
    );
    const body = await res.text();
    return {
      status: res.status,
      body,
      json: res.status === 200 ? (JSON.parse(body) as Change) : null,
    };
  };

  test('the versions are 1 to 3', async () => {
    const res = await alice.fetch(`/api/versions/${org}/app`);
    const listed = JSON.parse(await res.text()) as { version: number }[];
    expect(listed.map((v) => v.version)).toEqual([3, 2, 1]);
    expect(await (await alice.fetch(`/${org}/app/changes`)).text()).toContain(
      'version 3'
    );
  });

  test('version 3 shows each changed file before and after', async () => {
    const { json } = await change(alice, '3');
    expect(json?.hidden).toBe(0);
    const byPath = new Map(json?.texts.map((t) => [t.path, t]));
    expect(byPath.get('src/a.ts')).toMatchObject({
      kind: 'modified',
      before: 'export const a = 2;\n',
      after: 'export const a = 3;\n',
    });
    expect(byPath.get('src/b.ts')).toMatchObject({
      kind: 'deleted',
      before: 'b1\n',
      after: null,
    });
    expect(byPath.get('src/c.ts')).toMatchObject({
      kind: 'added',
      before: null,
    });
    expect([...byPath.keys()].sort()).toEqual(
      [
        'secret/key.txt',
        'secret/other.txt',
        'src/a.ts',
        'src/b.ts',
        'src/c.ts',
      ].sort()
    );
  });

  test('a member sees only src and a count of hidden files, never their names', async () => {
    const { json, body } = await change(bob, '3');
    expect(json?.files.map((f) => f.path).sort()).toEqual([
      'src/a.ts',
      'src/b.ts',
      'src/c.ts',
    ]);
    expect(json?.hidden).toBe(2);
    expect(body).not.toContain('secret/');
    const page = await (await bob.fetch(`/${org}/app/changes/3`)).text();
    expect(page).toContain('2 files hidden');
    expect(page).not.toContain('secret/key.txt');
    expect(page).not.toContain('secret/other.txt');
  });

  test('version 1 is all additions', async () => {
    const { json } = await change(alice, '1');
    expect(json?.files.every((f) => f.kind === 'added')).toBe(true);
    expect(json?.files).toHaveLength(4);
  });

  test('version 0, a version past the head and a word are the standard 404', async () => {
    for (const v of ['0', '4', 'abc', '-1', '1.5']) {
      const res = await change(alice, v);
      expect(res.status).toBe(404);
      expect(res.body).toBe(NOT_FOUND);
    }
    expect((await alice.fetch(`/${org}/app/changes/4`)).status).toBe(404);
  });

  test('a change with 120 files lists them all and sends text 50 at a time', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 120; i++)
      files[`many/f${String(i).padStart(4, '0')}.txt`] = `v1 ${i}\n`;
    const changed: Record<string, string> = {};
    for (let i = 0; i < 120; i++)
      changed[`many/f${String(i).padStart(4, '0')}.txt`] = `v2 ${i}\n`;
    await migrateRepo(dev, aliceKey, org, 'many', [files, changed]);
    const res = await alice.fetch(`/api/changes/${org}/many/2?page=0`);
    const first = JSON.parse(await res.text()) as Change;
    expect(first.files).toHaveLength(120);
    expect(first.texts).toHaveLength(50);
    expect(first.pages).toBe(3);
    const second = JSON.parse(
      await (await alice.fetch(`/api/changes/${org}/many/2?page=1`)).text()
    ) as Change;
    expect(second.texts[0]?.path).toBe('many/f0050.txt');
    expect(second.texts[0]?.after).toBe('v2 50\n');
    const third = JSON.parse(
      await (await alice.fetch(`/api/changes/${org}/many/2?page=2`)).text()
    ) as Change;
    expect(third.texts).toHaveLength(20);
    expect(
      (await alice.fetch(`/api/changes/${org}/many/2?page=3`)).status
    ).toBe(404);
  }, 300_000);
});

describe('after rollback', () => {
  test("every one of the admin's URLs is the standard 404", async () => {
    const app = { org, tenant: await tenantIdOf(dev, org), repo: 'app' };
    const token = await hub.issue(app, service);
    await hub.migration(app, token, service).rollback();
    for (const path of [
      `/api/tree/${org}/app`,
      `/api/raw/${org}/app/src/a.ts`,
      `/api/versions/${org}/app`,
      `/api/changes/${org}/app/3`,
    ]) {
      const res = await alice.fetch(path);
      expect(res.status).toBe(404);
      expect(await res.text()).toBe(NOT_FOUND);
    }
    expect((await alice.fetch(`/${org}/app/tree/src/a.ts`)).status).toBe(404);
  });
});
