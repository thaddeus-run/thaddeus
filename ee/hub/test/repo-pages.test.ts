import { Identity, ready } from '@thaddeus.run/identity';
import { decodeRecord, encodeRecord } from '@thaddeus.run/store';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { type Browser, chromium, type Page } from 'playwright';

import {
  CookieJar,
  requestMagicLink,
  signInByMagicLink,
} from './support/browser';
import { codeViewIds, lineOnScreen } from './support/code-lines';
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
// One backend operation inside the tenant object `tenant`.
const probe = async (tenant: string, body: Record<string, unknown>) => {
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

// Installed in a page before its own scripts: notes each Worker the page
// starts, and by type each message sent to one and each answer it gets, so
// a test sees whether highlighting went through the pool and whether a page
// started workers at all. Runs in the browser, so it uses nothing from here.
function recordWorkers(): void {
  const messages: string[] = [];
  const started: string[] = [];
  Object.assign(window, {
    __workerMessages: messages,
    __workersStarted: started,
  });
  const Base = window.Worker;
  window.Worker = class extends Base {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options);
      started.push(new URL(url, location.href).href);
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
}

// What recordWorkers has seen in `page` so far.
async function workersSeen(
  page: Page
): Promise<{ started: string[]; messages: string[] }> {
  return page.evaluate(() => {
    const seen = window as unknown as {
      __workersStarted?: string[];
      __workerMessages?: string[];
    };
    return {
      started: seen.__workersStarted ?? [],
      messages: seen.__workerMessages ?? [],
    };
  });
}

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
      {
        'src/small.ts': small,
        'src/big.ts': big,
        'src/huge.ts': huge,
        'src/$odd/x.ts': 'export const odd = 1;\n',
      },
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
    await page.addInitScript(recordWorkers);
    await page.goto(`${dev.base}/${org}/view/tree/src/small.ts`);
    await lineOnScreen(page, /^export const small = 1;/, {
      highlighted: true,
      timeout: 60_000,
    });
    const { messages } = await workersSeen(page);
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

  test('opening a file from the tree says so until its page data is here', async () => {
    const page = await asAlice();
    await page.goto(`${dev.base}/${org}/view/tree/src/small.ts`);
    await lineOnScreen(page, /^export const small = 1;/, { timeout: 60_000 });
    const note = page.getByTestId('file-loading');
    expect(await note.count()).toBe(0);
    // The next file's page data is held back, as a slow read would hold it.
    // Of the server functions, only a page's data carries a payload.
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(/\/_serverFn\/.*payload=/, async (route) => {
      await held;
      await route.continue();
    });
    // A path the address escapes, to see it named as the tree names it.
    await page.locator('button[data-item-path="src/$odd/"]').click();
    await page.locator('button[data-item-path="src/$odd/x.ts"]').click();
    await note.getByText('Loading src/$odd/x.ts').waitFor({ timeout: 10_000 });
    // The file the page had stays under the note until the next one is here.
    await lineOnScreen(page, /^export const small = 1;/, { timeout: 5_000 });
    release();
    await note.waitFor({ state: 'detached', timeout: 30_000 });
    await lineOnScreen(page, /^export const odd = 1;/, { timeout: 60_000 });
    expect(await note.count()).toBe(0);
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

  describe('a public repository, for a visitor with no session', () => {
    // Past the 256 KiB a page carries, so the visitor's browser loads it from
    // the raw route.
    let wide = '';
    for (let i = 0; i < 6_000; i++)
      wide += `export function g${i}(x: number): number { return x + ${i}; }\n`;

    beforeAll(async () => {
      await migrateRepo(dev, aliceKey, org, 'open', [
        { 'src/one.ts': 'export const one = 1;\n', 'src/wide.ts': wide },
        { 'src/one.ts': 'export const one = 2;\n' },
      ]);
      const made = await alice.json(
        `/api/orgs/${org}/repos/open/visibility`,
        { public: true },
        { keepalive: false }
      );
      expect(made.status).toBe(204);
    }, 240_000);

    // A page with no session that records the workers it starts.
    async function asVisitor(): Promise<Page> {
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
      });
      const page = await context.newPage();
      await page.addInitScript(recordWorkers);
      return page;
    }

    // Waits until React has taken the page over and then a while longer,
    // long enough for a pool started at hydration to have made its workers.
    async function settled(page: Page): Promise<void> {
      await page.waitForFunction(
        () => document.documentElement.dataset.hydrated !== undefined,
        undefined,
        { timeout: 60_000 }
      );
      await page.waitForTimeout(3_000);
    }

    test('the file page and the change page highlight in workers', async () => {
      const page = await asVisitor();
      const raws: string[] = [];
      page.on('request', (request) => {
        const url = new URL(request.url());
        if (url.pathname.startsWith('/api/raw/'))
          raws.push(`${url.pathname}${url.search}`);
      });
      await page.goto(`${dev.base}/${org}/open/tree/src/wide.ts`);
      expect(new URL(page.url()).pathname).toBe(
        `/${org}/open/tree/src/wide.ts`
      );
      await page
        .locator('[data-file-state="full"]')
        .waitFor({ timeout: 60_000 });
      await lineOnScreen(page, /^export function g0\(x: number\)/, {
        highlighted: true,
        timeout: 30_000,
      });
      // One download, at the version the page shows, which the head script
      // started and the file view took over.
      expect(raws).toEqual([`/api/raw/${org}/open/src/wide.ts?at=2`]);
      const file = await workersSeen(page);
      expect(file.started.length).toBeGreaterThan(0);
      for (const url of file.started) expect(url).toStartWith(`${dev.base}/`);
      expect(file.messages).toContain('sent file');
      expect(file.messages).toContain('answered success file');

      await page.goto(`${dev.base}/${org}/open/changes/2`);
      expect(new URL(page.url()).pathname).toBe(`/${org}/open/changes/2`);
      await lineOnScreen(page, /^export const one = 2;/, {
        highlighted: true,
        timeout: 60_000,
      });
      const change = await workersSeen(page);
      expect(change.started.length).toBeGreaterThan(0);
      expect(change.messages).toContain('sent diff');
      expect(change.messages).toContain('answered success diff');
      await page.context().close();
    }, 180_000);

    test('a page that highlights nothing starts no worker', async () => {
      const page = await asVisitor();
      await page.goto(`${dev.base}/${org}/open/changes`);
      await page
        .getByRole('link', { name: 'version 2' })
        .waitFor({ timeout: 60_000 });
      await settled(page);
      expect((await workersSeen(page)).started).toEqual([]);
      await page.context().close();
      // Nor a member's dashboard, where the pool used to start.
      const member = await asAlice();
      await member.addInitScript(recordWorkers);
      await member.goto(`${dev.base}/`);
      await member.getByRole('heading', { name: 'Organizations' }).waitFor();
      await settled(member);
      expect((await workersSeen(member)).started).toEqual([]);
      await member.context().close();
    }, 180_000);
  });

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
  interface Change {
    files: { path: string; kind: string }[];
    hidden: number;
    parts: { start: number; count: number }[];
    lines: { additions: number; deletions: number; lines: number } | null;
  }
  interface Line {
    path: string;
    kind: string;
    binary: boolean;
    patch: string | null;
  }
  const change = async (jar: CookieJar, version: string, repo = 'app') => {
    const res = await jar.fetch(`/api/changes/${org}/${repo}/${version}`);
    const body = await res.text();
    return {
      status: res.status,
      body,
      json: res.status === 200 ? (JSON.parse(body) as Change) : null,
    };
  };
  // The lines of one part of a change.
  const part = async (
    jar: CookieJar,
    version: string,
    n: number,
    repo = 'app'
  ) => {
    const res = await jar.fetch(
      `/api/changes/${org}/${repo}/${version}?part=${n}`
    );
    const body = await res.text();
    return {
      status: res.status,
      body,
      lines:
        res.status === 200
          ? body
              .split('\n')
              .filter((l) => l !== '')
              .map((l) => JSON.parse(l) as Line)
          : [],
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

  test("version 3 shows each changed file's patch", async () => {
    const { json } = await change(alice, '3');
    expect(json?.hidden).toBe(0);
    expect(json?.parts).toEqual([{ start: 0, count: 5 }]);
    // Two one-line edits, two one-line files added and one deleted.
    expect(json?.lines).toEqual({ additions: 4, deletions: 3, lines: 7 });
    const { lines } = await part(alice, '3', 0);
    const byPath = new Map(lines.map((l) => [l.path, l]));
    expect(byPath.get('src/a.ts')).toEqual({
      path: 'src/a.ts',
      kind: 'modified',
      binary: false,
      patch:
        'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-export const a = 2;\n+export const a = 3;\n',
    });
    expect(byPath.get('src/b.ts')).toEqual({
      path: 'src/b.ts',
      kind: 'deleted',
      binary: false,
      patch:
        'diff --git a/src/b.ts b/src/b.ts\n--- a/src/b.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-b1\n',
    });
    expect(byPath.get('src/c.ts')).toMatchObject({
      kind: 'added',
      patch: expect.stringContaining('+export const c = 3;\n'),
    });
    expect([...byPath.keys()]).toEqual(json?.files.map((f) => f.path) ?? []);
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
    // The lines of the three files he may read; the hidden two add nothing.
    expect(json?.lines).toEqual({ additions: 2, deletions: 2, lines: 4 });
    expect(body).not.toContain('secret/');
    const { lines, body: patches } = await part(bob, '3', 0);
    expect(lines.map((l) => l.path)).toEqual([
      'src/a.ts',
      'src/b.ts',
      'src/c.ts',
    ]);
    expect(patches).not.toContain('secret/');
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

  test('a change with 120 files lists them all and streams them in one part', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 120; i++)
      files[`many/f${String(i).padStart(4, '0')}.txt`] = `v1 ${i}\n`;
    const changed: Record<string, string> = {};
    for (let i = 0; i < 120; i++)
      changed[`many/f${String(i).padStart(4, '0')}.txt`] = `v2 ${i}\n`;
    await migrateRepo(dev, aliceKey, org, 'many', [files, changed]);
    const { json } = await change(alice, '2', 'many');
    expect(json?.files).toHaveLength(120);
    // 120 small patches fit in the first part's 256 KiB.
    expect(json?.parts).toEqual([{ start: 0, count: 120 }]);
    const { lines } = await part(alice, '2', 0, 'many');
    expect(lines.map((l) => l.path)).toEqual(
      json?.files.map((f) => f.path) ?? []
    );
    expect(lines[50]?.patch).toContain('-v1 50\n+v2 50\n');
    expect((await part(alice, '2', 1, 'many')).status).toBe(404);
  }, 300_000);

  test('the raw route reads a file at an earlier version, inside the grant only, and audits it', async () => {
    const at = (jar: CookieJar, path: string, version: string) =>
      raw(jar, `${path}?at=${version}`);
    const b1 = await at(alice, 'src/b.ts', '1');
    expect([b1.status, b1.body]).toEqual([200, 'b1\n']);
    expect(b1.headers.get('cache-control')).toBe('private, no-store');
    expect(b1.headers.get('content-type')).toBe('application/octet-stream');
    expect(b1.headers.get('content-disposition')).toStartWith('attachment');
    expect((await at(alice, 'src/a.ts', '2')).body).toBe(
      'export const a = 2;\n'
    );
    expect((await at(bob, 'src/a.ts', '1')).body).toBe('export const a = 1;\n');
    // Deleted at 3, outside Bob's grant, before the first version or past
    // the head, in another organization, and an `at` that is no version
    // number (as the file page's `?at=` treats it): the one shared 404.
    for (const refused of [
      await at(alice, 'src/b.ts', '3'),
      await at(bob, 'secret/key.txt', '1'),
      await at(bob, 'src/a.ts', '0'),
      await at(bob, 'src/a.ts', '4'),
      await raw(bob, 'src/a.ts?at=1', beta),
      ...(await Promise.all(
        ['abc', '-1', '1.5', '01', ''].map((word) => at(bob, 'src/a.ts', word))
      )),
    ]) {
      expect([refused.status, refused.body]).toEqual([404, NOT_FOUND]);
      expect(refused.headers.get('cache-control')).toBe('private, no-store');
    }
    // Each read opens the file through custody, which records it.
    const tenant = await tenantIdOf(dev, org);
    const audit = async () =>
      (await probe(tenant, {
        op: 'list',
        prefix: `authority/audit/${tenant}/`,
      })) as string[];
    const before = new Set(await audit());
    expect((await at(bob, 'src/a.ts', '1')).status).toBe(200);
    const added = (await audit()).filter((key) => !before.has(key));
    const records = await Promise.all(
      added.map(async (key) => {
        const { value } = (await probe(tenant, { op: 'get', key })) as {
          value: string;
        };
        return decodeRecord(Buffer.from(value, 'base64')) as {
          event: string;
          outcome: string;
          paths?: string[];
        };
      })
    );
    expect(
      records
        .filter((r) => r.event === 'plaintext.read' && r.outcome === 'allow')
        .map((r) => r.paths)
    ).toEqual([['src/a.ts']]);
  });
});

describe('the change page in a browser', () => {
  let browser: Browser;
  // `n` lines of constants named `name`, each set to `value`, about 66
  // characters each, so a file rewritten whole has a patch of about
  // 2 * 66 * n bytes.
  const rewrite = (name: string, n: number, value: number) =>
    Array.from(
      { length: n },
      (_, i) => `export const ${name}_${i} = ${value}; // ${'x'.repeat(40)}\n`
    ).join('');
  // 30 numbered lines with line `changed` edited.
  const numbered = (changed = 0) =>
    Array.from({ length: 30 }, (_, i) =>
      i + 1 === changed
        ? `export const v${i + 1} = -1;\n`
        : `export const v${i + 1} = ${i + 1};\n`
    ).join('');
  // Version 2 changes six files. The first part, up to 256 KiB, holds the
  // small edit to a/context.ts and two rewrites of about 120 KB each; the
  // next file's patch would take it past that, so the second part holds
  // b/next.ts, b/tail.ts and the binary b/z.dat.
  const flow: Record<string, string>[] = [
    {
      'a/context.ts': numbered(),
      'a/pad0.ts': rewrite('pad0', 900, 1),
      'a/pad1.ts': rewrite('pad1', 900, 1),
      'b/next.ts': rewrite('next', 900, 1),
      'b/tail.ts': 'export const tail = 1;\n',
      'b/z.dat': 'head\0one',
    },
    {
      'a/context.ts': numbered(15),
      'a/pad0.ts': rewrite('pad0', 900, 2),
      'a/pad1.ts': rewrite('pad1', 900, 2),
      'b/next.ts': rewrite('next', 900, 2),
      'b/tail.ts': 'export const tail = 2;\n',
      'b/z.dat': 'head\0two',
    },
  ];
  const page = `/${org}/flow/changes/2`;

  beforeAll(async () => {
    await migrateRepo(dev, aliceKey, org, 'flow', flow);
    const res = await alice.fetch(`/api/changes/${org}/flow/2`);
    const data = await res.json<{
      files: { path: string }[];
      parts: { start: number; count: number }[];
    }>();
    expect(data.files.map((f) => f.path)).toEqual([
      'a/context.ts',
      'a/pad0.ts',
      'a/pad1.ts',
      'b/next.ts',
      'b/tail.ts',
      'b/z.dat',
    ]);
    expect(data.parts).toEqual([
      { start: 0, count: 3 },
      { start: 3, count: 3 },
    ]);
    browser = await chromium.launch();
  }, 240_000);

  afterAll(async () => {
    await browser?.close();
  });

  async function asAlice(): Promise<Page> {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const tab = await context.newPage();
    await tab.goto(
      await requestMagicLink(new CookieJar(dev.base), 'alice@hub.test')
    );
    await tab.getByRole('heading', { name: 'Organizations' }).waitFor();
    return tab;
  }

  // The parts of this change the page has asked for, in order, and when
  // each download ended (0 while it runs).
  const partsRequested = (tab: Page) =>
    tab.evaluate(() =>
      performance
        .getEntriesByType('resource')
        .filter((e) => new URL(e.name).searchParams.has('part'))
        .map((e) => ({
          part: Number(new URL(e.name).searchParams.get('part')),
          end: Math.round((e as PerformanceResourceTiming).responseEnd),
        }))
    );

  test('the first changed line is on screen and highlighted before the part finishes', async () => {
    const tab = await asAlice();
    // One load to fill the browser's cache with the page's scripts, then the
    // same page with downloads limited to 128 KiB/s, so the first part's
    // 240 KB take about two seconds.
    await tab.goto(`${dev.base}${page}`);
    await lineOnScreen(tab, /^export const v15 = -1;/, {
      highlighted: true,
      timeout: 60_000,
    });
    const cdp = await tab.context().newCDPSession(tab);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 0,
      downloadThroughput: 128 * 1024,
      uploadThroughput: -1,
    });
    await tab.goto(`${dev.base}${page}`, { waitUntil: 'commit' });
    const highlightedAt = await lineOnScreen(tab, /^export const v15 = -1;/, {
      highlighted: true,
      timeout: 60_000,
    });
    const ended = await tab.waitForFunction(
      () =>
        (
          performance
            .getEntriesByType('resource')
            .find((e) => new URL(e.name).searchParams.get('part') === '0') as
            | PerformanceResourceTiming
            | undefined
        )?.responseEnd ?? 0,
      undefined,
      { timeout: 60_000 }
    );
    const endedAt = await ended.jsonValue();
    expect(endedAt).toBeGreaterThan(1_000);
    expect(highlightedAt).toBeLessThan(endedAt);
    await tab.context().close();
  }, 180_000);

  test('one loading screen covers the page until the first files are drawn', async () => {
    // The server sends the page under its loading screen.
    expect(await (await alice.fetch(page)).text()).toContain(
      'data-testid="change-loading"'
    );
    const tab = await asAlice();
    // Every frame the page draws without its loading screen, once it has
    // had one: whether a line of code is drawn in it.
    await tab.addInitScript(() => {
      const bare: boolean[] = [];
      (window as unknown as { __bare: boolean[] }).__bare = bare;
      let covered = false;
      const frame = (): void => {
        const cover =
          document.querySelector('[data-testid="change-loading"]') !== null;
        covered ||= cover;
        if (covered && !cover) {
          bare.push(
            [...document.querySelectorAll('diffs-container')].some(
              (host) => host.shadowRoot?.querySelector('[data-line]') != null
            )
          );
        }
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    });
    // The first part is held back, so the page has its data and no file.
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    await tab.route('**/api/changes/**', async (route) => {
      if (new URL(route.request().url()).searchParams.get('part') === '0')
        await held;
      await route.continue();
    });
    await tab.goto(`${dev.base}${page}`);
    await tab.waitForSelector('html[data-hydrated]', { timeout: 60_000 });
    const screen = tab.getByTestId('change-loading');
    await screen.getByText('Loading version 2').waitFor();
    // The tree is mounted under it, with the bars and the stats, and the
    // screen is what a reader sees and clicks in the middle of each.
    await tab
      .locator('button[data-item-path="a/context.ts"]')
      .waitFor({ state: 'attached', timeout: 30_000 });
    const behind = await tab.evaluate(() => {
      const screen = document.querySelector('[data-testid="change-loading"]');
      const under = (selector: string): boolean => {
        const box = document.querySelector(selector)?.getBoundingClientRect();
        if (box === undefined || box.width === 0 || box.height === 0)
          return false;
        const hit = document.elementFromPoint(
          box.x + box.width / 2,
          box.y + box.height / 2
        );
        return screen?.contains(hit) === true;
      };
      return {
        diff: under('[data-testid="diff"]'),
        tree: under('aside'),
        stats: under('[data-testid="change-stats"]'),
        inert: screen?.nextElementSibling?.hasAttribute('inert') === true,
      };
    });
    expect(behind).toEqual({
      diff: true,
      tree: true,
      stats: true,
      inert: true,
    });
    await Bun.sleep(1_000);
    expect(await screen.count()).toBe(1);
    release();
    // It goes once the first file is drawn, and not a frame before: the
    // bars, the tree and the diff show together.
    await screen.waitFor({ state: 'detached', timeout: 30_000 });
    expect((await codeViewIds(tab))[0]).toBe('a/context.ts');
    await lineOnScreen(tab, /^export const v15 = -1;/, { timeout: 10_000 });
    const bare = await tab.evaluate(
      () => (window as unknown as { __bare: boolean[] }).__bare
    );
    expect(bare.length).toBeGreaterThan(0);
    expect(bare.filter((drawn) => !drawn)).toEqual([]);
    await tab.context().close();
  }, 180_000);

  test('opening a change from the list shows the loading screen while its page data loads', async () => {
    const tab = await asAlice();
    await tab.goto(`${dev.base}/${org}/flow/changes`);
    await tab.waitForSelector('html[data-hydrated]', { timeout: 60_000 });
    // The change's page data is held back, as a change of thousands of
    // files holds it. Of the server functions, only a page's data carries
    // a payload.
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    await tab.route(/\/_serverFn\/.*payload=/, async (route) => {
      await held;
      await route.continue();
    });
    await tab.getByRole('link', { name: 'version 2' }).click();
    const screen = tab.getByTestId('change-loading');
    await screen.getByText('Loading version 2').waitFor({ timeout: 10_000 });
    // The list is gone and no part of the change page shows yet.
    expect(await tab.getByRole('link', { name: 'version 1' }).count()).toBe(0);
    expect(await tab.getByTestId('diff').count()).toBe(0);
    release();
    await lineOnScreen(tab, /^export const v15 = -1;/, { timeout: 60_000 });
    await screen.waitFor({ state: 'detached', timeout: 10_000 });
    await tab.context().close();
  }, 180_000);

  test('the stats under the tree add up the lines of every patch', async () => {
    // One line of 30 changed with three lines of context on each side,
    // three files of 900 lines rewritten, a one-line file changed, and a
    // binary file, which has no lines.
    const data = await (
      await alice.fetch(`/api/changes/${org}/flow/2`)
    ).json<{ lines: unknown }>();
    expect(data.lines).toEqual({
      additions: 2_702,
      deletions: 2_702,
      lines: 5_410,
    });
    const tab = await asAlice();
    await tab.goto(`${dev.base}${page}`);
    await lineOnScreen(tab, /^export const v15 = -1;/, { timeout: 60_000 });
    const rows = await tab
      .getByTestId('change-stats')
      .locator('div')
      .evaluateAll((rows) =>
        rows.map((row) => [
          row.querySelector('dt')?.textContent,
          row.querySelector('dd')?.textContent,
        ])
      );
    expect(rows).toEqual([
      ['Files', '6'],
      ['Additions', '2,702'],
      ['Deletions', '2,702'],
      ['Lines', '5,410'],
    ]);
    await tab.context().close();
  }, 180_000);

  test('a change stored without lines shows them once the page has counted them', async () => {
    // The patch-size records of every repository of the organization lose
    // their lines, as a repository migrated before lines were stored holds
    // them. They go back at the end, for the tests that read their lines.
    const tenant = await tenantIdOf(dev, org);
    const keys = (
      (await probe(tenant, {
        op: 'list',
        prefix: `trusted/${tenant}/`,
      })) as string[]
    ).filter((key) => key.includes('/patch-size/'));
    const saved = new Map<string, string>();
    try {
      for (const key of keys) {
        const { value } = (await probe(tenant, { op: 'get', key })) as {
          value: string;
        };
        saved.set(key, value);
        const {
          additions: _additions,
          deletions: _deletions,
          lines: _lines,
          ...sized
        } = decodeRecord(Buffer.from(value, 'base64')) as Record<
          string,
          unknown
        >;
        await probe(tenant, {
          op: 'put',
          key,
          value: Buffer.from(encodeRecord(sized)).toString('base64'),
        });
      }
      const data = () =>
        alice
          .fetch(`/api/changes/${org}/flow/2`)
          .then((res) => res.json<{ lines: unknown }>());
      expect((await data()).lines).toBeNull();
      const rowsOf = (tab: Page) =>
        tab
          .getByTestId('change-stats')
          .locator('div')
          .evaluateAll((all) =>
            all.map((row) => [
              row.querySelector('dt')?.textContent,
              row.querySelector('dd')?.textContent,
              row.querySelector('dd .animate-spin') !== null,
            ])
          );
      const counting = [
        ['Files', '6', false],
        ['Additions', '', true],
        ['Deletions', '', true],
        ['Lines', '', true],
      ];
      const counted = [
        ['Files', '6', false],
        ['Additions', '2,702', false],
        ['Deletions', '2,702', false],
        ['Lines', '5,410', false],
      ];

      // A change that takes several slices, answered here in place of the
      // hub: the page asks again from where each slice ended, and stops
      // with a dash when a slice says a file could not be counted.
      const slices = await asAlice();
      const asked: string[] = [];
      const answers = [
        { lines: null, left: 4 },
        { lines: null, left: 1 },
        { lines: null, left: 0 },
      ];
      await slices.route(/\/api\/changes\//, async (route) => {
        if (route.request().method() !== 'POST') return route.continue();
        asked.push(new URL(route.request().url()).search);
        await route.fulfill({ json: answers[asked.length - 1] });
      });
      await slices.goto(`${dev.base}${page}`);
      const dash = slices.getByTestId('change-stats').getByText('–');
      await dash.first().waitFor({ timeout: 60_000 });
      expect(asked).toEqual(['?from=0', '?from=2', '?from=5']);
      expect(await rowsOf(slices)).toEqual([
        ['Files', '6', false],
        ['Additions', '–', false],
        ['Deletions', '–', false],
        ['Lines', '–', false],
      ]);
      await slices.context().close();
      // Nothing was counted by those answers.
      expect((await data()).lines).toBeNull();

      // The hub's own count, held back so the rows can be read while it
      // runs: each row of lines turns a spinner, with no number or dash.
      const tab = await asAlice();
      let release = (): void => undefined;
      const held = new Promise<void>((resolve) => (release = resolve));
      let counts = 0;
      await tab.route(/\/api\/changes\//, async (route) => {
        if (route.request().method() !== 'POST') return route.continue();
        counts += 1;
        await held;
        await route.continue();
      });
      await tab.goto(`${dev.base}${page}`);
      await lineOnScreen(tab, /^export const v15 = -1;/, { timeout: 60_000 });
      expect(await rowsOf(tab)).toEqual(counting);
      release();
      const stats = tab.getByTestId('change-stats');
      await stats.getByText('5,410').waitFor({ timeout: 30_000 });
      expect(await rowsOf(tab)).toEqual(counted);
      expect(counts).toBe(1);
      // The counts are stored: the page data carries them, and the page
      // opened again shows them without counting.
      expect((await data()).lines).toEqual({
        additions: 2_702,
        deletions: 2_702,
        lines: 5_410,
      });
      await tab.reload();
      await stats.getByText('5,410').waitFor({ timeout: 60_000 });
      expect(await rowsOf(tab)).toEqual(counted);
      expect(counts).toBe(1);
      await tab.context().close();
    } finally {
      for (const [key, value] of saved) {
        await probe(tenant, { op: 'put', key, value });
      }
    }
  }, 240_000);

  test('scrolling to the end loads the next part', async () => {
    const tab = await asAlice();
    await tab.goto(`${dev.base}${page}`);
    await lineOnScreen(tab, /^export const v15 = -1;/, {
      highlighted: true,
      timeout: 60_000,
    });
    // The second part is read ahead while the reader is near the top, and
    // not shown until they near the end of the first.
    await tab.waitForFunction(
      () =>
        performance
          .getEntriesByType('resource')
          .some(
            (e) =>
              new URL(e.name).searchParams.get('part') === '1' &&
              (e as PerformanceResourceTiming).responseEnd > 0
          ),
      undefined,
      { timeout: 60_000 }
    );
    expect(await tab.getByText('files 1 to 3 of 6').count()).toBe(1);
    expect((await partsRequested(tab)).map((p) => p.part)).toEqual([0, 1]);
    // Scrolling is the only way on: no button asks for the next part.
    expect(await tab.getByRole('button', { name: /next/i }).count()).toBe(0);
    // Split by default; the stacked layout puts both sides in one column.
    const layouts = () =>
      tab.evaluate(() =>
        [...document.querySelectorAll('diffs-container')].flatMap((host) =>
          [...(host.shadowRoot?.querySelectorAll('pre') ?? [])].map((pre) =>
            pre.getAttribute('data-diff-type')
          )
        )
      );
    const allOf = (type: string) =>
      tab.waitForFunction((type) => {
        const types = [...document.querySelectorAll('diffs-container')].flatMap(
          (host) =>
            [...(host.shadowRoot?.querySelectorAll('pre') ?? [])].map((pre) =>
              pre.getAttribute('data-diff-type')
            )
        );
        return types.length > 0 && types.every((t) => t === type);
      }, type);
    expect(new Set(await layouts())).toEqual(new Set(['split']));
    await tab.getByRole('button', { name: 'Stacked' }).click();
    await allOf('single');
    await tab.getByRole('button', { name: 'Split' }).click();
    await allOf('split');
    // To the end of what is loaded, in one wheel.
    const scroller = tab.getByTestId('change-scroller');
    const box = await scroller.boundingBox();
    await tab.mouse.move(
      (box?.x ?? 0) + (box?.width ?? 0) / 2,
      (box?.y ?? 0) + 200
    );
    const left = await scroller.evaluate(
      (el) => el.scrollHeight - el.scrollTop - el.clientHeight
    );
    expect(left).toBeGreaterThan(20_000);
    await tab.mouse.wheel(0, left + 1_000);
    await lineOnScreen(tab, /^export const next_0 = 2;/, {
      highlighted: true,
      timeout: 60_000,
    });
    await tab.getByTestId('change-window').waitFor({ state: 'detached' });
    await tab.context().close();
  }, 180_000);

  test('opening a file from the tree loads a window around it', async () => {
    const tab = await asAlice();
    // The read-ahead of the second part is held back here, so opening a
    // file in it has to wait for that download.
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    await tab.route('**/api/changes/**', async (route) => {
      if (new URL(route.request().url()).searchParams.get('part') === '1')
        await held;
      await route.continue();
    });
    await tab.goto(`${dev.base}${page}`);
    await lineOnScreen(tab, /^export const v15 = -1;/, {
      highlighted: true,
      timeout: 60_000,
    });
    await tab.locator('button[data-item-path="b/tail.ts"]').click();
    await Bun.sleep(500);
    // The view starts again at the file and waits for its part.
    expect(await tab.getByText('loading file 5 of 6').count()).toBe(1);
    release();
    await lineOnScreen(tab, /^export const tail = 2;/, {
      highlighted: true,
      timeout: 60_000,
    });
    // With the file at the top of the view, the reader is near the top of
    // the window, so the file before it comes back above; the file stays on
    // screen, and nothing more loads until the reader scrolls up.
    await tab.getByText('files 4 to 6 of 6', { exact: true }).waitFor();
    expect(await codeViewIds(tab)).toEqual([
      'b/next.ts',
      'b/tail.ts',
      'b/z.dat',
    ]);
    await lineOnScreen(tab, /^export const tail = 2;/, { timeout: 10_000 });
    // The binary file shows a one-line note in its place.
    await tab.locator('button[data-item-path="b/z.dat"]').click();
    await lineOnScreen(tab, /^Binary file, modified/, { timeout: 30_000 });
    await tab.context().close();
  }, 180_000);

  test('loading the page data again for the same version shows each file once', async () => {
    const tab = await asAlice();
    await tab.goto(`${dev.base}${page}`);
    await lineOnScreen(tab, /^export const v15 = -1;/, {
      highlighted: true,
      timeout: 60_000,
    });
    await tab.getByText('files 1 to 3 of 6', { exact: true }).waitFor();
    // The router loads this version's page data again, as after
    // router.invalidate() or a navigation to the same URL. The router puts
    // itself on `window.__TSR_ROUTER__` in the browser.
    await tab.evaluate(async () => {
      await (
        window as unknown as {
          __TSR_ROUTER__: { invalidate(): Promise<void> };
        }
      ).__TSR_ROUTER__.invalidate();
    });
    // The rest, after one wheel to the end.
    const scroller = tab.getByTestId('change-scroller');
    const box = await scroller.boundingBox();
    await tab.mouse.move(
      (box?.x ?? 0) + (box?.width ?? 0) / 2,
      (box?.y ?? 0) + 200
    );
    const left = await scroller.evaluate(
      (el) => el.scrollHeight - el.scrollTop - el.clientHeight
    );
    await tab.mouse.wheel(0, left + 1_000);
    await tab
      .getByTestId('change-window')
      .waitFor({ state: 'detached', timeout: 60_000 });
    expect(await tab.getByTestId('part-failed').count()).toBe(0);
    expect(await codeViewIds(tab)).toEqual([
      'a/context.ts',
      'a/pad0.ts',
      'a/pad1.ts',
      'b/next.ts',
      'b/tail.ts',
      'b/z.dat',
    ]);
    // Each part was asked for once.
    expect((await partsRequested(tab)).map((p) => p.part)).toEqual([0, 1]);
    await tab.context().close();
  }, 180_000);

  test('expanding context shows the unchanged lines', async () => {
    const tab = await asAlice();
    await tab.goto(`${dev.base}${page}`);
    await lineOnScreen(tab, /^export const v15 = -1;/, {
      highlighted: true,
      timeout: 60_000,
    });
    // The patch holds lines 12 to 18; line 1 is not in it.
    expect(
      await tab.evaluate(() =>
        [...document.querySelectorAll('diffs-container')].some((host) =>
          [...(host.shadowRoot?.querySelectorAll('[data-line]') ?? [])].some(
            (line) => line.textContent?.startsWith('export const v1 = 1;')
          )
        )
      )
    ).toBe(false);
    await tab.locator('[data-expand-button]').first().click();
    await lineOnScreen(tab, /^export const v1 = 1;/, {
      highlighted: true,
      timeout: 60_000,
    });
    // Both versions of that one file came from the raw route.
    const reads = await tab.evaluate(() =>
      performance
        .getEntriesByType('resource')
        .map((e) => new URL(e.name))
        .filter((url) => url.pathname.startsWith('/api/raw/'))
        .map((url) => `${url.pathname}${url.search}`)
        .sort()
    );
    expect(reads).toEqual([
      `/api/raw/${org}/flow/a/context.ts?at=1`,
      `/api/raw/${org}/flow/a/context.ts?at=2`,
    ]);
    await tab.context().close();
  }, 180_000);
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
