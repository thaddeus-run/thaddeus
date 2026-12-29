import { Identity, ready } from '@thaddeus.run/identity';
import { MemoryBackend } from '@thaddeus.run/persist';
import { signRelease } from '@thaddeus.run/platform';
import { decodeRecord, encodeRecord } from '@thaddeus.run/store';
import { openSession, WorkspaceClient } from '@thaddeus.run/workspace';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { type Browser, chromium, type Page } from 'playwright';

import { Author } from '../../../packages/migrate/test/helpers';
import { createServer } from '../../../packages/server/src';
import type { WhyPage } from '../src/server/why';
import {
  CookieJar,
  requestMagicLink,
  signInByMagicLink,
} from './support/browser';
import { codeViewIds, lineOnScreen } from './support/code-lines';
import { type Dev, freePort } from './support/dev';
import { createOrg, linkKeyByHook, setMember, tenantIdOf } from './support/hub';
import { migrateFrom, migrateRepo } from './support/migrate';
import { clientDir, startProd } from './support/prod';
import { sourceAuthor } from './support/source';
import { evict } from './support/trusted';

// End-to-end production-build verification for repo browsing, changes, why
// provenance, and browser worker/streaming behavior on a shared startProd()
// instance and Chromium browser.
let dev: Dev;
let releasePort: number;
let alice: CookieJar;
let bob: CookieJar;
let carol: CookieJar;
let dave: CookieJar;
let aliceKey: Identity;
let agentKey: Identity;
const carolKey = Identity.create();
let hub: Awaited<ReturnType<typeof migrateFrom>>['hub'];
let service = '';
let tenant = '';
const org = `acme-${crypto.randomUUID().slice(0, 6)}`;
const beta = `beta-${crypto.randomUUID().slice(0, 6)}`;
const NOT_FOUND = '{"error":"not_found"}';
const MANY = 205;

beforeAll(async () => {
  await ready();
  releasePort = await freePort();
  dev = await startProd({
    env: { HUB_RELEASE_ORIGINS: `http://127.0.0.1:${releasePort}` },
  });
  alice = await signInByMagicLink(dev.base, 'alice@hub.test');
  expect((await createOrg(alice, org)).status).toBe(201);
  aliceKey = Identity.create();
  agentKey = Identity.create();
  await linkKeyByHook(dev, 'alice@hub.test', aliceKey.did);

  const { server, author } = await sourceAuthor(aliceKey, 'src/app', []);
  await author.publish(
    {
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'b1\n',
      'secret/key.txt': 'k1\n',
      'README.md': '# app\n',
    },
    'main',
    { intent: 'start the app', task: 'THA-1' }
  );
  await author.publish(
    { 'src/a.ts': 'export const a = 2;\n', 'secret/key.txt': 'k2\n' },
    'main',
    {
      intent: 'rotate the key and bump a',
      actorKind: 'agent:fixer@1',
      actor: agentKey,
    }
  );
  await author.publish({
    'src/a.ts': 'export const a = 3;\n',
    'src/b.ts': null,
    'src/c.ts': 'export const c = 3;\n',
    'secret/key.txt': 'k3\n',
    'secret/other.txt': 'o3\n',
    'bin.dat': 'head\0tail',
  });
  await author.publish({ 'secret/key.txt': 'k4\n' }, 'main', {
    intent: 'secret rotation note',
    actor: carolKey,
  });
  const many: Record<string, string> = {};
  for (let i = 0; i < MANY; i++) {
    many[`many/f${String(i).padStart(3, '0')}.txt`] = `${i}\n`;
  }
  await author.publish(many, 'main', { intent: 'add many files' });
  ({ hub, service } = await migrateFrom(
    dev,
    aliceKey,
    org,
    'app',
    server,
    'src/app'
  ));
  tenant = await tenantIdOf(dev, org);

  expect(
    (
      await setMember(alice, org, 'bob@hub.test', [
        { repo: 'app', scopes: ['read'], paths: ['src/**'] },
      ])
    ).status
  ).toBe(204);
  bob = await signInByMagicLink(dev.base, 'bob@hub.test');
  expect((await setMember(alice, org, 'dave@hub.test', [], false)).status).toBe(
    204
  );
  dave = await signInByMagicLink(dev.base, 'dave@hub.test');

  carol = await signInByMagicLink(dev.base, 'carol@hub.test');
  expect((await createOrg(carol, beta)).status).toBe(201);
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

const why = async (jar: CookieJar, version: string | number, query = '') => {
  const res = await jar.fetch(`/api/why/${org}/app/${version}${query}`);
  const body = await res.text();
  return {
    status: res.status,
    body,
    page: res.status === 200 ? (JSON.parse(body) as WhyPage) : null,
  };
};

// One backend operation inside a tenant object.
const probe = async (body: Record<string, unknown>, t = tenant) => {
  const res = await fetch(`${dev.base}/__test/backend/${t}`, {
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

const keysUnder = async (part: string) =>
  ((await probe({ op: 'list', prefix: 'migrate/' })) as string[]).filter((k) =>
    k.includes(part)
  );

// Tamper a stored provenance claim's intent in storage and return a restorer.
async function alterClaim(
  version: number,
  path: string,
  intent: string
): Promise<() => Promise<void>> {
  const op = (await why(alice, version)).page?.operations.find(
    (o) => o.path === path
  );
  if (op === undefined) throw new Error(`no operation on ${path}`);
  for (const key of await keysUnder('/evidence/provenance/')) {
    const got = (await probe({ op: 'get', key })) as { value: string };
    const bytes = Uint8Array.from(atob(got.value), (c) => c.charCodeAt(0));
    const stored = decodeRecord(bytes) as {
      record: { op: string; intent: string };
    };
    if (stored.record.op !== op.id) continue;
    const altered = encodeRecord({
      ...stored,
      record: { ...stored.record, intent },
    });
    await probe({
      op: 'put',
      key,
      value: btoa(String.fromCharCode(...altered)),
    });
    return async () => {
      await probe({ op: 'put', key, value: got.value });
    };
  }
  throw new Error(`no stored claim on ${op.id}`);
}

// Records Worker instances and highlight messages posted inside a browser page.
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

test('production build serves health and hashed client scripts without Vite dev client', async () => {
  expect(
    JSON.parse(await (await fetch(`${dev.base}/api/health`)).text())
  ).toEqual({ ok: true });
  const html = await (await fetch(`${dev.base}/sign-in`)).text();
  const scripts = [...html.matchAll(/<script[^>]*\ssrc="([^"]+)"/g)].map(
    (m) => m[1] ?? ''
  );
  expect(scripts.length).toBeGreaterThan(0);
  for (const src of scripts) {
    expect(src).toMatch(/^\/assets\/[\w.-]+-[\w-]{8}\.js$/);
    expect(existsSync(join(clientDir, src))).toBe(true);
    expect((await fetch(`${dev.base}${src}`)).status).toBe(200);
  }
  expect(html).not.toContain('/@vite/client');
});

test('dashboard, tree, raw, historical ?at=, binary headers, audit log, and grant/tenant isolation', async () => {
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

  const alicePaths = (
    JSON.parse((await tree(alice)).body) as { entries: { path: string }[] }
  ).entries.map((e) => e.path);
  expect(alicePaths).toHaveLength(MANY + 6);
  for (const p of [
    'README.md',
    'bin.dat',
    'secret/key.txt',
    'src/a.ts',
    'src/c.ts',
  ])
    expect(alicePaths).toContain(p);
  expect(alicePaths).not.toContain('src/b.ts');
  expect((await raw(alice, 'src/a.ts')).body).toBe('export const a = 3;\n');
  expect((await raw(alice, 'secret/key.txt')).body).toBe('k4\n');
  const filePage = await alice.fetch(`/${org}/app/tree/src/a.ts`);
  expect(filePage.status).toBe(200);
  expect(await filePage.text()).toContain('export const a = 3;');

  // Binary download headers and page marker.
  expect(
    await (await alice.fetch(`/${org}/app/tree/bin.dat`)).text()
  ).toContain('Binary file');
  const bin = await raw(alice, 'bin.dat');
  expect(bin.headers.get('content-type')).toBe('application/octet-stream');
  expect(bin.headers.get('content-disposition')).toStartWith('attachment');
  expect(bin.headers.get('x-content-type-options')).toBe('nosniff');

  // Grant scoping and indistinguishable 404 across forbidden, missing, foreign, unknown.
  const bobPaths = (
    JSON.parse((await tree(bob)).body) as { entries: { path: string }[] }
  ).entries
    .map((e) => e.path)
    .sort();
  expect(bobPaths).toEqual(['src/a.ts', 'src/c.ts']);
  expect((await raw(bob, 'src/a.ts')).status).toBe(200);
  for (const denied of [
    await raw(bob, 'secret/key.txt'),
    await raw(bob, 'src/nope.ts'),
    await raw(bob, 'src/a.ts', beta),
    await raw(bob, 'src/a.ts', 'no-such-org'),
    await raw(bob, 'src/a.ts', org, 'no-such-repo'),
    await tree(bob, beta),
  ]) {
    expect([denied.status, denied.body]).toEqual([404, NOT_FOUND]);
  }
  expect((await bob.fetch(`/${org}/app/tree/secret/key.txt`)).status).toBe(404);
  expect((await bob.fetch(`/${beta}/app/tree/src/a.ts`)).status).toBe(404);

  // Unauthenticated browser page redirects to /sign-in; raw API answers 401.
  const anonPage = await fetch(`${dev.base}/${org}/app/tree/src/a.ts`, {
    redirect: 'manual',
  });
  expect(anonPage.status).toBe(307);
  expect(
    new URL(anonPage.headers.get('location') ?? '', dev.base).pathname
  ).toBe('/sign-in');
  expect((await fetch(`${dev.base}/api/raw/${org}/app/src/a.ts`)).status).toBe(
    401
  );

  // Historical ?at= reads inside grant, refuses outside/deleted/invalid, and audits.
  const at = (jar: CookieJar, path: string, version: string) =>
    raw(jar, `${path}?at=${version}`);
  const b1 = await at(alice, 'src/b.ts', '1');
  expect([b1.status, b1.body]).toEqual([200, 'b1\n']);
  expect(b1.headers.get('cache-control')).toBe('private, no-store');
  expect(b1.headers.get('content-disposition')).toStartWith('attachment');
  expect((await at(bob, 'src/a.ts', '1')).body).toBe('export const a = 1;\n');
  for (const refused of [
    await at(alice, 'src/b.ts', '3'),
    await at(bob, 'secret/key.txt', '1'),
    await at(bob, 'src/a.ts', '0'),
    await at(bob, 'src/a.ts', '6'),
    await raw(bob, 'src/a.ts?at=1', beta),
    ...(await Promise.all(
      ['abc', '-1', '1.5', '01', ''].map((w) => at(bob, 'src/a.ts', w))
    )),
  ]) {
    expect([refused.status, refused.body]).toEqual([404, NOT_FOUND]);
    expect(refused.headers.get('cache-control')).toBe('private, no-store');
  }
  const audit = async () =>
    (await probe({
      op: 'list',
      prefix: `authority/audit/${tenant}/`,
    })) as string[];
  const before = new Set(await audit());
  expect((await at(bob, 'src/a.ts', '1')).status).toBe(200);
  const added = (await audit()).filter((k) => !before.has(k));
  const records = await Promise.all(
    added.map(async (key) => {
      const { value } = (await probe({ op: 'get', key })) as { value: string };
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

test('versions list, change patches, 205-file single part, grant hiding, and invalid version 404s', async () => {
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
  const change = async (jar: CookieJar, version: string) => {
    const res = await jar.fetch(`/api/changes/${org}/app/${version}`);
    const body = await res.text();
    return {
      status: res.status,
      body,
      json: res.status === 200 ? (JSON.parse(body) as Change) : null,
    };
  };
  const part = async (jar: CookieJar, version: string, n: number) => {
    const res = await jar.fetch(`/api/changes/${org}/app/${version}?part=${n}`);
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

  const listed = JSON.parse(
    await (await alice.fetch(`/api/versions/${org}/app`)).text()
  ) as { version: number }[];
  expect(listed.map((v) => v.version)).toEqual([5, 4, 3, 2, 1]);

  // Version list HTML enforces grant scoping and hides admin email from members.
  const aliceList = await (await alice.fetch(`/${org}/app/changes`)).text();
  expect(aliceList).toContain('version 5');
  expect(aliceList).toContain('secret rotation note');
  const bobList = await (await bob.fetch(`/${org}/app/changes`)).text();
  expect(bobList).toContain('rotate the key and bump a');
  expect(bobList).not.toContain('secret rotation note');
  expect(bobList).not.toContain('secret/');
  expect(bobList).not.toContain('alice@hub.test');

  // Version 1 is all additions; version 3 has modified/deleted/added + binary.
  const v1 = await change(alice, '1');
  expect(v1.json?.files.every((f) => f.kind === 'added')).toBe(true);
  expect(v1.json?.files).toHaveLength(4);

  const v3 = await change(alice, '3');
  expect(v3.json?.hidden).toBe(0);
  expect(v3.json?.parts).toEqual([{ start: 0, count: 6 }]);
  expect(v3.json?.lines).toEqual({ additions: 4, deletions: 3, lines: 7 });
  const v3Lines = new Map(
    (await part(alice, '3', 0)).lines.map((l) => [l.path, l])
  );
  expect(v3Lines.get('src/a.ts')?.patch).toContain(
    '-export const a = 2;\n+export const a = 3;\n'
  );
  expect(v3Lines.get('src/b.ts')).toMatchObject({
    kind: 'deleted',
    patch: expect.stringContaining('-b1\n'),
  });
  expect(v3Lines.get('src/c.ts')).toMatchObject({
    kind: 'added',
    patch: expect.stringContaining('+export const c = 3;\n'),
  });

  // Member sees only src/** and hidden count, never secret paths.
  const bobV3 = await change(bob, '3');
  expect(bobV3.json?.files.map((f) => f.path).sort()).toEqual([
    'src/a.ts',
    'src/b.ts',
    'src/c.ts',
  ]);
  expect(bobV3.json?.hidden).toBe(3);
  expect(bobV3.json?.lines).toEqual({ additions: 2, deletions: 2, lines: 4 });
  expect(bobV3.body).not.toContain('secret/');
  const bobPart = await part(bob, '3', 0);
  expect(bobPart.body).not.toContain('secret/');
  const bobHtml = await (await bob.fetch(`/${org}/app/changes/3`)).text();
  expect(bobHtml).toContain('3 files hidden');
  expect(bobHtml).not.toContain('secret/key.txt');

  // Version 5 streams all 205 small additions in a single part.
  const v5 = await change(alice, '5');
  expect(v5.json?.files).toHaveLength(MANY);
  expect(v5.json?.parts).toEqual([{ start: 0, count: MANY }]);
  const v5Part = await part(alice, '5', 0);
  expect(v5Part.lines).toHaveLength(MANY);
  expect(v5Part.lines[50]?.patch).toContain('+50\n');
  expect((await part(alice, '5', 1)).status).toBe(404);

  for (const bad of ['0', '6', 'abc', '-1', '1.5']) {
    const res = await change(alice, bad);
    expect([res.status, res.body]).toEqual([404, NOT_FOUND]);
  }
  expect((await alice.fetch(`/${org}/app/changes/6`)).status).toBe(404);
});

test('/api/why: provenance, agent & foreign keys, grant filtering, pagination, index rebuild/evict, tampered claim, and public visibility', async () => {
  // v1: human claim + task + verified source.
  const w1 = await why(alice, 1);
  expect(w1.status).toBe(200);
  expect(w1.page?.recorded.kind).toBe('human');
  expect(w1.page?.recorded.requestedBy).toEqual({
    did: aliceKey.did,
    role: 'machine',
    name: 'alice@hub.test',
    machine: 'test',
  });
  expect(w1.page?.recorded.signedBy).toEqual([]);
  expect(w1.page?.source).toMatchObject({
    status: 'verified',
    version: 1,
    owner: { did: aliceKey.did },
  });
  expect(w1.page?.operations.map((o) => o.path).sort()).toEqual([
    'README.md',
    'secret/key.txt',
    'src/a.ts',
    'src/b.ts',
  ]);
  expect(w1.page?.operations[0]?.claims[0]).toMatchObject({
    status: 'verified',
    actorKind: 'human',
    intent: 'start the app',
    task: 'THA-1',
  });

  // v2: agent claim with unknown key; v3: unexplained; v4: foreign org key stays unknown.
  const w2 = await why(alice, 2);
  expect(w2.page?.operations).toHaveLength(2);
  expect(w2.page?.operations[0]?.claims[0]).toMatchObject({
    status: 'verified',
    actorKind: 'agent:fixer@1',
    actor: { did: agentKey.did, role: null, name: null, machine: null },
  });
  const w3 = await why(alice, 3);
  expect(w3.page?.operations).toEqual([]);
  expect(w3.page?.unexplained).toBe(6);
  const w4 = await why(alice, 4);
  expect(w4.page?.operations[0]?.claims[0]?.actor).toEqual({
    did: carolKey.did,
    role: null,
    name: null,
    machine: null,
  });
  expect(w4.page?.operations[0]?.author.role).toBe('machine');

  // Member grant filtering + admin email redaction.
  const bobW1 = await why(bob, 1);
  expect(bobW1.page?.operations.map((o) => o.path).sort()).toEqual([
    'src/a.ts',
    'src/b.ts',
  ]);
  expect(bobW1.page?.hidden).toBe(2);
  expect(bobW1.body).not.toContain('secret/key.txt');
  const bobW4 = await why(bob, 4);
  expect(bobW4.page?.operations).toEqual([]);
  expect(bobW4.page?.hidden).toBe(1);
  expect(bobW4.body).not.toContain('secret rotation note');
  expect(bobW4.page?.recorded.requestedBy).toEqual({
    did: aliceKey.did,
    role: 'machine',
    name: null,
    machine: null,
  });

  // Refusals: foreign org, member without grant, visitor, invalid version/from.
  expect(await why(carol, 1)).toMatchObject({ status: 404, body: NOT_FOUND });
  expect(await why(dave, 1)).toMatchObject({ status: 404, body: NOT_FOUND });
  const visitor = new CookieJar(dev.base);
  expect((await why(visitor, 1)).status).toBe(401);
  expect((await visitor.fetch(`/api/why/${org}/nope/1`)).status).toBe(401);
  expect((await carol.fetch(`/api/why/${beta}/app/1`)).status).toBe(200);
  expect((await alice.fetch(`/api/why/${beta}/app/1`)).status).toBe(404);
  for (const bad of ['0', '7', 'abc', '01', '-1']) {
    expect(await why(alice, bad)).toMatchObject({
      status: 404,
      body: NOT_FOUND,
    });
  }
  for (const from of ['-1', 'x', '1.5']) {
    expect((await why(alice, 1, `?from=${from}`)).status).toBe(400);
  }

  // Pagination across 205 operations.
  const p0 = await why(alice, 5);
  const p1 = await why(alice, 5, '?from=200');
  expect(p0.page?.operations).toHaveLength(200);
  expect(p1.page?.operations).toHaveLength(MANY - 200);
  expect(
    new Set(
      [...(p0.page?.operations ?? []), ...(p1.page?.operations ?? [])].map(
        (o) => o.path
      )
    ).size
  ).toBe(MANY);
  expect((await why(alice, 5, `?from=${MANY}`)).page?.operations).toEqual([]);

  // Lazy index rebuild after deletion and persistence across DO eviction.
  const index = (await keysUnder('/why/')).sort();
  expect(index).toHaveLength(7);
  for (const key of index) await probe({ op: 'delete', key });
  expect(await keysUnder('/why/')).toEqual([]);
  expect((await why(alice, 2)).page).toEqual(w2.page);
  expect((await keysUnder('/why/')).sort()).toEqual(index);
  await evict(dev, tenant);
  expect((await why(alice, 2)).page).toEqual(w2.page);
  expect((await keysUnder('/why/')).sort()).toEqual(index);

  // Tampered claim signature surfaces unverified while op & source remain verified.
  const restore = await alterClaim(4, 'secret/key.txt', 'nothing to see');
  try {
    const tampered = await why(alice, 4);
    expect(tampered.page?.operations[0]?.claims[0]).toMatchObject({
      intent: 'nothing to see',
      status: 'unverified',
    });
    expect(tampered.page?.operations[0]?.status).toBe('verified');
    expect(tampered.page?.source?.status).toBe('verified');
  } finally {
    await restore();
  }
  expect((await why(alice, 4)).page?.operations[0]?.claims[0]?.status).toBe(
    'verified'
  );

  // Public repository exposes why to visitors and non-members without member names.
  expect(
    (
      await alice.json(`/api/orgs/${org}/repos/app/visibility`, {
        public: true,
      })
    ).status
  ).toBe(204);
  try {
    const pub = await why(new CookieJar(dev.base), 1);
    expect(pub.status).toBe(200);
    expect(pub.page?.operations).toHaveLength(4);
    expect(pub.page?.recorded.requestedBy).toEqual({
      did: aliceKey.did,
      role: 'machine',
      name: null,
      machine: null,
    });
    expect((await why(carol, 1)).page?.recorded.requestedBy.name).toBeNull();
  } finally {
    expect(
      (
        await alice.json(`/api/orgs/${org}/repos/app/visibility`, {
          public: false,
        })
      ).status
    ).toBe(204);
  }
  expect((await why(new CookieJar(dev.base), 1)).status).toBe(401);
});

test('THA-52: only whole-repository readers see live signed releases and damaged tags never pass', async () => {
  const backend = new MemoryBackend();
  const api = createServer({
    backend,
    defaultPageSize: 1,
    maxPageSize: 50,
    paginationCursorCapacity: 2,
    maxFieldBytes: 512 * 1024,
  });
  const listener = Bun.serve({
    hostname: '127.0.0.1',
    port: releasePort,
    fetch: api.fetch.bind(api),
  });
  const source = { url: listener.url.origin, fetch: api.fetch.bind(api) };
  const repo = 'src/shipping';
  const path = `/${org}/shipping/releases`;
  const detail = `${path}?tag=v1`;
  try {
    const author = await Author.create(source, aliceKey, repo);
    const heads = await author.publish({ 'app.ts': 'ship me' });
    await migrateFrom(dev, aliceKey, org, 'shipping', source, repo);
    expect(await (await alice.fetch(path)).text()).toContain('No releases yet');
    const signed = signRelease(
      {
        repo,
        tag: 'v1',
        view: 'main',
        at: new Date().toISOString(),
        heads,
        commits: heads,
        notes: 'Private shipping notes',
        artifacts: [
          {
            name: 'linux.tar',
            uri: 'https://downloads.example/linux.tar',
            sha256: 'a'.repeat(64),
            size: 42,
            mediaType: 'application/x-tar',
          },
        ],
      },
      aliceKey
    );
    await author.client.createRelease(repo, signed);
    for (const tag of ['preview/2', '1', '1.0'])
      await author.client.createRelease(
        repo,
        signRelease(
          { ...signed, tag, notes: 'Version ' + tag, artifacts: [] },
          aliceKey
        )
      );
    expect(await (await alice.fetch(`${path}?tag=1.0`)).text()).toContain(
      'Version 1.0'
    );
    const list = await (await alice.fetch(path)).text();
    expect(list).toContain('preview/2');
    expect(list).toContain('v1');
    const html = await (await alice.fetch(detail)).text();
    for (const text of [
      '[verified]',
      signed.id,
      signed.signed_by,
      'Private shipping notes',
      'linux.tar',
      'a'.repeat(64),
    ])
      expect(html).toContain(text);
    for (const grant of [
      { paths: ['**'] },
      { paths: ['**'], except: ['secret/**'] },
      { paths: ['app.ts'] },
    ]) {
      expect(
        (
          await setMember(alice, org, 'dave@hub.test', [
            { repo: 'shipping', scopes: ['read'], ...grant },
          ])
        ).status
      ).toBe(204);
      const read = await dave.fetch(detail);
      const allowed = grant.paths[0] === '**' && grant.except === undefined;
      expect(read.status).toBe(allowed ? 200 : 404);
      expect((await read.text()).includes('Private shipping notes')).toBe(
        allowed
      );
    }
    expect((await setMember(alice, org, 'dave@hub.test', [])).status).toBe(204);
    for (const reader of [dave, carol]) {
      for (const url of [path, detail]) {
        const denied = await reader.fetch(url);
        expect(denied.status).toBe(404);
        expect(await denied.text()).not.toMatch(
          /linux\.tar|preview\/2|Private shipping notes/
        );
      }
    }
    // One full page alone exceeds 4 MiB. The source also defaults to
    // one history entry per request and has only two cursor slots.
    for (let i = 0; i < 20; i++)
      await author.client.createRelease(
        repo,
        signRelease(
          { ...signed, tag: `build-${i}`, notes: 'x'.repeat(210_000) },
          aliceKey
        )
      );
    for (let i = 0; i < 32; i++)
      await author.land(await author.commit({ [`part-${i}.ts`]: String(i) }));
    expect(await (await alice.fetch(path)).text()).toContain('More tags');
    expect(await (await alice.fetch(detail)).text()).toContain(signed.id);
    await backend.put(
      `repo/${repo}/meta/releases/v1`,
      encodeRecord({
        ...signed,
        notes: 'Altered release notes',
      })
    );
    const damaged = await (await alice.fetch(detail)).text();
    expect(damaged).toContain('[unverified]');
    expect(damaged).not.toContain('Altered release notes');
    expect((await alice.fetch(`${path}?tag=missing`)).status).toBe(404);
    await author.client.deleteRepo(repo);
    const replacement = await Author.create(source, aliceKey, repo);
    await replacement.publish({ 'app.ts': 'unrelated' });
    expect(await (await alice.fetch(path)).text()).toContain(
      'Could not load releases'
    );
  } finally {
    await listener.stop(true);
    await api.close();
  }
  expect(await (await alice.fetch(path)).text()).toContain(
    'Could not load releases'
  );
}, 60_000);

describe('browser pages', () => {
  let browser: Browser;

  const rewrite = (name: string, n: number, value: number) =>
    Array.from(
      { length: n },
      (_, i) => `export const ${name}_${i} = ${value}; // ${'x'.repeat(40)}\n`
    ).join('');

  const numbered = (changed = 0) =>
    Array.from({ length: 30 }, (_, i) =>
      i + 1 === changed
        ? `export const v${i + 1} = -1;\n`
        : `export const v${i + 1} = ${i + 1};\n`
    ).join('');

  const flowPage = `/${org}/flow/changes/2`;

  beforeAll(async () => {
    let big = '';
    for (let i = 0; i < 6_000; i++)
      big += `export function f${i}(x: number): number { return x * ${i}; }\n`;
    let huge = '';
    for (let i = 0; i < 100_000; i++) huge += `const v${i} = ${i};\n`;
    await migrateRepo(dev, aliceKey, org, 'view', [
      {
        'src/small.ts':
          'export const small = 1;\nexport function twice(x: number): number { return x * 2; }\n',
        'src/big.ts': big,
        'src/huge.ts': huge,
        'src/$odd/x.ts': 'export const odd = 1;\n',
      },
    ]);

    await migrateRepo(dev, aliceKey, org, 'open', [
      { 'src/one.ts': 'export const one = 1;\n', 'src/wide.ts': big },
      { 'src/one.ts': 'export const one = 2;\n' },
    ]);
    expect(
      (
        await alice.json(
          `/api/orgs/${org}/repos/open/visibility`,
          { public: true },
          { keepalive: false }
        )
      ).status
    ).toBe(204);

    await migrateRepo(dev, aliceKey, org, 'flow', [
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
    ]);

    browser = await chromium.launch();
  }, 300_000);

  afterAll(async () => {
    await browser?.close();
  });

  async function signedIn(email = 'alice@hub.test'): Promise<Page> {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const page = await context.newPage();
    await page.goto(await requestMagicLink(new CookieJar(dev.base), email));
    await page.getByRole('heading', { name: 'Repositories' }).waitFor();
    return page;
  }

  test('THA-60: search a public repository by code and symbol and follow the pinned file', async () => {
    const page = await browser.newPage();
    try {
      await page.goto(`${dev.base}/${org}/open/tree?at=1`);
      await page.getByRole('link', { name: 'Search', exact: true }).click();
      await page.getByLabel('Text', { exact: true }).fill('const one');
      await page.getByRole('button', { name: 'Search code' }).click();
      await page.getByText('export const one = 1;', { exact: false }).waitFor();
      await page.getByRole('button', { name: 'Symbols' }).click();
      await page.getByLabel('Symbol name').fill('one');
      await page.getByRole('button', { name: 'Find symbol' }).click();
      await page.getByText('Index current').waitFor();
      expect(
        await page
          .getByText('Revision', { exact: true })
          .locator('..')
          .innerText()
      ).toMatch(/[a-f0-9]{64}/);
      await page.getByRole('link', { name: /src\/one\.ts.*Line 1/ }).click();
      await page.waitForURL(`**/${org}/open/tree/src/one.ts?at=1`);
      expect(await page.getByTestId('version').innerText()).toContain(
        'Version 1'
      );
    } finally {
      await page.close();
    }
  }, 90_000);

  test('THA-154: a public repository keeps workspace files private and refreshes the authorized diff until revoked', async () => {
    const page = await signedIn();
    const repo = 'open';
    const key = Identity.create();
    const url = `${dev.base}/api/trusted/${org}`;
    const { token } = await openSession({
      url,
      tenant,
      service,
      principal: aliceKey,
      subject: key.did,
      grants: [{ repo, scopes: ['read', 'edit'], paths: ['**'] }],
    });
    const client = new WorkspaceClient({ url, tenant, repo, key, token });
    const { id } = await client.create({ name: 'Change one' });
    const path = 'src/one.ts';
    const edit = (value: number, seq: number) =>
      client.write(
        id,
        [
          {
            kind: 'write',
            path,
            bytes: new TextEncoder().encode(`export const one = ${value};\n`),
          },
        ],
        { expect: { seq } }
      );
    try {
      await page.goto(`${dev.base}/${org}/${repo}/tree/${path}`);
      await page.getByRole('link', { name: 'Workspaces' }).click();
      const did = await page.getByTestId('web-key').locator('code').innerText();
      await client.share(id, [{ did, scopes: ['read'], paths: ['src/**'] }], 0);
      await edit(3, 0);
      await client.checkpoint(id, 'third');
      const detail = `/api/workspaces/${org}/${repo}?workspace=${id}&path=${path}`;
      expect((await fetch(dev.base + detail)).status).toBe(401);
      expect(await (await bob.fetch(detail)).text()).toBe(NOT_FOUND);
      const reader = await signedIn('bob@hub.test');
      try {
        await reader.goto(`${dev.base}/${org}/${repo}/tree/${path}`);
        await reader
          .getByRole('link', { name: 'Files', exact: true })
          .waitFor();
        expect(
          await reader.getByRole('link', { name: 'Workspaces' }).count()
        ).toBe(0);
      } finally {
        await reader.context().close();
      }

      await page.getByRole('link', { name: 'Change one' }).click();
      await page.getByRole('link', { name: path }).click();
      await lineOnScreen(page, /export const one = 3;/, { timeout: 20000 });
      const updates: number[] = [];
      page.on('response', (res) => {
        if (res.url().includes('/api/workspaces/')) updates.push(res.status());
      });
      await edit(4, 1);
      await lineOnScreen(page, /export const one = 4;/, { timeout: 20000 });
      expect(updates).toContain(200);
      expect(updates).not.toContain(409);
      await page.getByRole('link', { name: 'Last save' }).click();
      // The old comparison still shows the same path while Last save loads.
      await page
        .getByRole('link', { name: path })
        .and(page.locator('a[href*="from=previous"]'))
        .click();
      await page.reload();
      await lineOnScreen(page, /export const one = 3;/, { timeout: 20000 });
      await client.write(
        id,
        [
          {
            kind: 'write',
            path: 'src/other.ts',
            bytes: new TextEncoder().encode('export {}'),
          },
        ],
        { expect: { seq: 2 } }
      );
      await page.getByRole('button', { name: 'Refresh' }).click();
      await page.getByRole('link', { name: 'src/other.ts' }).waitFor();
      expect(await page.locator('diffs-container').count()).toBe(0);
      await page.getByRole('link', { name: 'src/other.ts' }).click();
      await lineOnScreen(page, /export \{\}/, { timeout: 20000 });
      await page.getByText('third', { exact: true }).waitFor();
      await client.share(id, [], 1);
      await page.getByRole('alert').waitFor();
      expect(await page.locator('diffs-container').count()).toBe(0);
      expect(await page.getByText('third', { exact: true }).count()).toBe(0);
    } finally {
      await page.context().close();
    }
  }, 120_000);

  test('file page: worker highlight, pre-hydration raw fetch, progressive 100k-line scroll, and tree loading note', async () => {
    // 1. Small file highlights through the worker pool; escaped tree path shows loading note.
    const page = await signedIn();
    const workers: string[] = [];
    page.on('worker', (w) => workers.push(w.url()));
    await page.addInitScript(recordWorkers);
    await page.goto(`${dev.base}/${org}/view/tree/src/small.ts`);
    await lineOnScreen(page, /^export const small = 1;/, {
      highlighted: true,
      timeout: 60_000,
    });
    const seen = await workersSeen(page);
    expect(workers.length).toBeGreaterThan(0);
    for (const url of workers) expect(url).toStartWith(`${dev.base}/`);
    expect(seen.messages).toContain('sent file');
    expect(seen.messages).toContain('answered success file');

    const note = page.getByTestId('file-loading');
    expect(await note.count()).toBe(0);
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(/\/_serverFn\/.*payload=/, async (route) => {
      await held;
      await route.continue();
    });
    await page.locator('button[data-item-path="src/$odd/"]').click();
    await page.locator('button[data-item-path="src/$odd/x.ts"]').click();
    await note.getByText('Loading src/$odd/x.ts').waitFor({ timeout: 10_000 });
    await lineOnScreen(page, /^export const small = 1;/, { timeout: 5_000 });
    release();
    await note.waitFor({ state: 'detached', timeout: 30_000 });
    await lineOnScreen(page, /^export const odd = 1;/, { timeout: 60_000 });
    await page.context().close();

    // 2. Large file (>256 KiB) starts raw fetch before hydration.
    const bigPage = await signedIn();
    await bigPage.addInitScript(() => {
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
    await bigPage.goto(`${dev.base}/${org}/view/tree/src/big.ts`);
    await lineOnScreen(bigPage, /^export function f0\(x: number\)/, {
      timeout: 60_000,
    });
    const timing = await bigPage.evaluate(() => ({
      hydratedAt: (window as unknown as { __hydratedAt?: number }).__hydratedAt,
      raw: performance
        .getEntriesByType('resource')
        .filter((e) => new URL(e.name).pathname.startsWith('/api/raw/'))
        .map((e) => e.startTime),
    }));
    expect(timing.hydratedAt).toBeNumber();
    expect(timing.raw).toHaveLength(1);
    expect(timing.raw[0]).toBeLessThan(timing.hydratedAt ?? 0);
    await bigPage.context().close();

    // 3. 100k-line file under 1 MiB/s throttle highlights preview before download ends and keeps scroll into full.
    const hugePage = await signedIn();
    await hugePage.goto(`${dev.base}/${org}/view/tree/src/huge.ts`);
    await lineOnScreen(hugePage, /^const v0 = 0;/, {
      highlighted: true,
      timeout: 60_000,
    });
    const cdp = await hugePage.context().newCDPSession(hugePage);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 0,
      downloadThroughput: 1024 * 1024,
      uploadThroughput: -1,
    });
    await hugePage.goto(`${dev.base}/${org}/view/tree/src/huge.ts`, {
      waitUntil: 'commit',
    });
    const highlightedAt = await lineOnScreen(hugePage, /^const v0 = 0;/, {
      highlighted: true,
      timeout: 60_000,
    });
    expect(await hugePage.locator('[data-file-state="preview"]').count()).toBe(
      1
    );
    await hugePage.mouse.move(900, 500);
    await hugePage.mouse.wheel(0, 1_000);
    await lineOnScreen(hugePage, /^const v6[0-9] = /, { timeout: 10_000 });
    await hugePage
      .locator('[data-file-state="full"]')
      .waitFor({ timeout: 60_000 });
    await lineOnScreen(hugePage, /^const v6[0-9] = /, {
      highlighted: true,
      timeout: 10_000,
    });
    const endedAt = await (
      await hugePage.waitForFunction(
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
      )
    ).jsonValue();
    expect(endedAt).toBeGreaterThan(1_000);
    expect(highlightedAt).toBeLessThan(endedAt);
    await hugePage.context().close();
  }, 240_000);

  test('public visitor highlighting, idle pages start no workers, and same-length edit invalidation', async () => {
    const settled = async (page: Page) => {
      await page.waitForFunction(
        () => document.documentElement.dataset.hydrated !== undefined,
        undefined,
        { timeout: 60_000 }
      );
      await page.waitForTimeout(1_500);
    };

    // Visitor highlights public file & change in workers with one raw download.
    const visitorCtx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const visitor = await visitorCtx.newPage();
    await visitor.addInitScript(recordWorkers);
    const raws: string[] = [];
    visitor.on('request', (req) => {
      const u = new URL(req.url());
      if (u.pathname.startsWith('/api/raw/'))
        raws.push(`${u.pathname}${u.search}`);
    });
    await visitor.goto(`${dev.base}/${org}/open/tree/src/wide.ts`);
    await visitor
      .locator('[data-file-state="full"]')
      .waitFor({ timeout: 60_000 });
    await lineOnScreen(visitor, /^export function f0\(x: number\)/, {
      highlighted: true,
      timeout: 30_000,
    });
    expect(raws).toEqual([`/api/raw/${org}/open/src/wide.ts?at=2`]);
    const fileWorkers = await workersSeen(visitor);
    expect(fileWorkers.started.length).toBeGreaterThan(0);
    expect(fileWorkers.messages).toContain('sent file');
    expect(fileWorkers.messages).toContain('answered success file');

    await visitor.goto(`${dev.base}/${org}/open/changes/2`);
    await lineOnScreen(visitor, /^export const one = 2;/, {
      highlighted: true,
      timeout: 60_000,
    });
    expect((await workersSeen(visitor)).messages).toContain(
      'answered success diff'
    );
    await visitorCtx.close();

    // Non-highlighting pages (changes list for visitor, dashboard for member) start 0 workers.
    const idleCtx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const idle = await idleCtx.newPage();
    await idle.addInitScript(recordWorkers);
    await idle.goto(`${dev.base}/${org}/open/changes`);
    await idle
      .getByRole('link', { name: 'version 2' })
      .waitFor({ timeout: 60_000 });
    await settled(idle);
    expect((await workersSeen(idle)).started).toEqual([]);
    await idleCtx.close();

    const member = await signedIn();
    await member.addInitScript(recordWorkers);
    await member.goto(`${dev.base}/`);
    await member.getByRole('heading', { name: 'Repositories' }).waitFor();
    await settled(member);
    expect((await workersSeen(member)).started).toEqual([]);
    await member.context().close();

    // Same-length edit after rollback + re-migration refreshes cached highlight view.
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
    const tab = await signedIn();
    await tab.goto(`${dev.base}/${org}/edit/tree/src/x.ts`);
    await lineOnScreen(tab, /^export const value = 1;/, {
      highlighted: true,
      timeout: 60_000,
    });
    const target = { org, tenant, repo: 'edit' };
    const token = await first.hub.issue(target, first.service);
    await first.hub.migration(target, token, first.service).rollback();
    await author.publish({ 'src/x.ts': 'export const value = 2;\n' });
    await migrateFrom(dev, aliceKey, org, 'edit', server, 'src/edit');
    await tab.locator('button[data-item-path="src/y.ts"]').click();
    await lineOnScreen(tab, /^y$/, { timeout: 60_000 });
    await tab.locator('button[data-item-path="src/x.ts"]').click();
    await lineOnScreen(tab, /^export const value = 2;/, {
      highlighted: true,
      timeout: 30_000,
    });
    await tab.context().close();
  }, 240_000);

  test('change page: streaming highlight, loading cover with no bare frames, and on-demand line counting', async () => {
    // 1. Throttled first part highlights first changed line before part download finishes.
    const streamTab = await signedIn();
    await streamTab.goto(`${dev.base}${flowPage}`);
    await lineOnScreen(streamTab, /^export const v15 = -1;/, {
      highlighted: true,
      timeout: 60_000,
    });
    const cdp = await streamTab.context().newCDPSession(streamTab);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 0,
      downloadThroughput: 128 * 1024,
      uploadThroughput: -1,
    });
    await streamTab.goto(`${dev.base}${flowPage}`, { waitUntil: 'commit' });
    const highlightedAt = await lineOnScreen(
      streamTab,
      /^export const v15 = -1;/,
      {
        highlighted: true,
        timeout: 60_000,
      }
    );
    const endedAt = await (
      await streamTab.waitForFunction(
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
      )
    ).jsonValue();
    expect(endedAt).toBeGreaterThan(1_000);
    expect(highlightedAt).toBeLessThan(endedAt);
    await streamTab.context().close();

    // 2. Loading screen covers SSR and client list navigation without bare frames.
    expect(await (await alice.fetch(flowPage)).text()).toContain(
      'data-testid="change-loading"'
    );
    const coverTab = await signedIn();
    await coverTab.addInitScript(() => {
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
    let releasePart = (): void => undefined;
    const heldPart = new Promise<void>((r) => (releasePart = r));
    await coverTab.route('**/api/changes/**', async (route) => {
      if (new URL(route.request().url()).searchParams.get('part') === '0')
        await heldPart;
      await route.continue();
    });
    await coverTab.goto(`${dev.base}${flowPage}`);
    await coverTab.waitForSelector('html[data-hydrated]', { timeout: 60_000 });
    const screen = coverTab.getByTestId('change-loading');
    await screen.getByText('Loading version 2').waitFor();
    await coverTab
      .locator('button[data-item-path="a/context.ts"]')
      .waitFor({ state: 'attached', timeout: 30_000 });
    expect(
      await coverTab.evaluate(() => {
        const cover = document.querySelector('[data-testid="change-loading"]');
        const under = (sel: string): boolean => {
          const b = document.querySelector(sel)?.getBoundingClientRect();
          if (b === undefined || b.width === 0 || b.height === 0) return false;
          return (
            cover?.contains(
              document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)
            ) === true
          );
        };
        return {
          diff: under('[data-testid="diff"]'),
          tree: under('aside'),
          stats: under('[data-testid="change-stats"]'),
          inert: cover?.nextElementSibling?.hasAttribute('inert') === true,
        };
      })
    ).toEqual({ diff: true, tree: true, stats: true, inert: true });
    releasePart();
    await screen.waitFor({ state: 'detached', timeout: 30_000 });
    expect((await codeViewIds(coverTab))[0]).toBe('a/context.ts');
    const bare = await coverTab.evaluate(
      () => (window as unknown as { __bare: boolean[] }).__bare
    );
    expect(bare.length).toBeGreaterThan(0);
    expect(bare.filter((drawn) => !drawn)).toEqual([]);

    // Navigating from changes list holds loading screen while serverFn loads.
    await coverTab.unroute('**/api/changes/**');
    await coverTab.goto(`${dev.base}/${org}/flow/changes`);
    await coverTab.waitForSelector('html[data-hydrated]', { timeout: 60_000 });
    let releaseFn = (): void => undefined;
    const heldFn = new Promise<void>((r) => (releaseFn = r));
    await coverTab.route(/\/_serverFn\/.*payload=/, async (route) => {
      await heldFn;
      await route.continue();
    });
    await coverTab.getByRole('link', { name: 'version 2' }).click();
    await screen.getByText('Loading version 2').waitFor({ timeout: 10_000 });
    expect(await coverTab.getByTestId('diff').count()).toBe(0);
    releaseFn();
    await lineOnScreen(coverTab, /^export const v15 = -1;/, {
      timeout: 60_000,
    });
    await screen.waitFor({ state: 'detached', timeout: 10_000 });
    await coverTab.context().close();

    // 3. Stats rows + on-demand line counting (multi-slice dash fallback, spinner, persist).
    const keys = (
      (await probe({ op: 'list', prefix: `trusted/${tenant}/` })) as string[]
    ).filter((k) => k.includes('/patch-size/'));
    const saved = new Map<string, string>();
    try {
      for (const key of keys) {
        const { value } = (await probe({ op: 'get', key })) as {
          value: string;
        };
        saved.set(key, value);
        const {
          additions: _a,
          deletions: _d,
          lines: _l,
          ...sized
        } = decodeRecord(Buffer.from(value, 'base64')) as Record<
          string,
          unknown
        >;
        await probe({
          op: 'put',
          key,
          value: Buffer.from(encodeRecord(sized)).toString('base64'),
        });
      }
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
      const counted = [
        ['Files', '6', false],
        ['Additions', '2,702', false],
        ['Deletions', '2,702', false],
        ['Lines', '5,410', false],
      ];

      // Multi-slice mock returning null finishes with dashes.
      const slices = await signedIn();
      const asked: string[] = [];
      const replies = [
        { lines: null, left: 4 },
        { lines: null, left: 1 },
        { lines: null, left: 0 },
      ];
      await slices.route(/\/api\/changes\//, async (route) => {
        if (route.request().method() !== 'POST') return route.continue();
        asked.push(new URL(route.request().url()).search);
        await route.fulfill({ json: replies[asked.length - 1] });
      });
      await slices.goto(`${dev.base}${flowPage}`);
      await slices.getByTestId('change-stats').getByText('–').first().waitFor({
        timeout: 60_000,
      });
      expect(asked).toEqual(['?from=0', '?from=2', '?from=5']);
      await slices.context().close();

      // Real count spins while held, populates stats, and persists across reload without recounting.
      const countTab = await signedIn();
      let releaseCount = (): void => undefined;
      const heldCount = new Promise<void>((r) => (releaseCount = r));
      let counts = 0;
      await countTab.route(/\/api\/changes\//, async (route) => {
        if (route.request().method() !== 'POST') return route.continue();
        counts += 1;
        await heldCount;
        await route.continue();
      });
      await countTab.goto(`${dev.base}${flowPage}`);
      await lineOnScreen(countTab, /^export const v15 = -1;/, {
        timeout: 60_000,
      });
      expect(await rowsOf(countTab)).toEqual([
        ['Files', '6', false],
        ['Additions', '', true],
        ['Deletions', '', true],
        ['Lines', '', true],
      ]);
      releaseCount();
      await countTab.getByTestId('change-stats').getByText('5,410').waitFor({
        timeout: 30_000,
      });
      expect(await rowsOf(countTab)).toEqual(counted);
      expect(counts).toBe(1);
      await countTab.reload();
      await countTab.getByTestId('change-stats').getByText('5,410').waitFor({
        timeout: 60_000,
      });
      expect(counts).toBe(1);
      await countTab.context().close();
    } finally {
      for (const [key, value] of saved) await probe({ op: 'put', key, value });
    }
  }, 240_000);

  test('change page: scroll loads next part, split/stacked toggle, tree jump, router invalidation, and expand context', async () => {
    const partsRequested = (tab: Page) =>
      tab.evaluate(() =>
        performance
          .getEntriesByType('resource')
          .filter((e) => new URL(e.name).searchParams.has('part'))
          .map((e) => Number(new URL(e.name).searchParams.get('part')))
      );

    // 1. Read-ahead part 1, split/stacked toggle, expand context, router.invalidate(), and wheel to end.
    const tab = await signedIn();
    await tab.goto(`${dev.base}${flowPage}`);
    await lineOnScreen(tab, /^export const v15 = -1;/, {
      highlighted: true,
      timeout: 60_000,
    });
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
    expect(await tab.getByRole('button', { name: /next/i }).count()).toBe(0);

    // Layout toggle split <-> stacked.
    const allLayout = (type: string) =>
      tab.waitForFunction((want) => {
        const types = [...document.querySelectorAll('diffs-container')].flatMap(
          (host) =>
            [...(host.shadowRoot?.querySelectorAll('pre') ?? [])].map((pre) =>
              pre.getAttribute('data-diff-type')
            )
        );
        return types.length > 0 && types.every((t) => t === want);
      }, type);
    await allLayout('split');
    await tab.getByRole('button', { name: 'Stacked' }).click();
    await allLayout('single');
    await tab.getByRole('button', { name: 'Split' }).click();
    await allLayout('split');

    // Expand context fetches both historical versions via /api/raw/.
    await tab.locator('[data-expand-button]').first().click();
    await lineOnScreen(tab, /^export const v1 = 1;/, {
      highlighted: true,
      timeout: 60_000,
    });
    const rawReads = await tab.evaluate(() =>
      performance
        .getEntriesByType('resource')
        .map((e) => new URL(e.name))
        .filter((u) => u.pathname.startsWith('/api/raw/'))
        .map((u) => `${u.pathname}${u.search}`)
        .sort()
    );
    expect(rawReads).toEqual([
      `/api/raw/${org}/flow/a/context.ts?at=1`,
      `/api/raw/${org}/flow/a/context.ts?at=2`,
    ]);

    // router.invalidate() + scroll to end renders all 6 files once with no duplicate part fetches.
    await tab.evaluate(async () => {
      await (
        window as unknown as { __TSR_ROUTER__: { invalidate(): Promise<void> } }
      ).__TSR_ROUTER__.invalidate();
    });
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
    expect(await tab.getByTestId('part-failed').count()).toBe(0);
    expect(await codeViewIds(tab)).toEqual([
      'a/context.ts',
      'a/pad0.ts',
      'a/pad1.ts',
      'b/next.ts',
      'b/tail.ts',
      'b/z.dat',
    ]);
    expect(await partsRequested(tab)).toEqual([0, 1]);
    await tab.context().close();

    // 2. Tree jump to file in held part 1 waits for it, anchors window, and renders binary note.
    const jumpTab = await signedIn();
    let release = (): void => undefined;
    const held = new Promise<void>((r) => (release = r));
    await jumpTab.route('**/api/changes/**', async (route) => {
      if (new URL(route.request().url()).searchParams.get('part') === '1')
        await held;
      await route.continue();
    });
    await jumpTab.goto(`${dev.base}${flowPage}`);
    await lineOnScreen(jumpTab, /^export const v15 = -1;/, {
      highlighted: true,
      timeout: 60_000,
    });
    await jumpTab.locator('button[data-item-path="b/tail.ts"]').click();
    await jumpTab.getByText('loading file 5 of 6').waitFor({ timeout: 10_000 });
    release();
    await lineOnScreen(jumpTab, /^export const tail = 2;/, {
      highlighted: true,
      timeout: 60_000,
    });
    await jumpTab.getByText('files 4 to 6 of 6', { exact: true }).waitFor();
    expect(await codeViewIds(jumpTab)).toEqual([
      'b/next.ts',
      'b/tail.ts',
      'b/z.dat',
    ]);
    await jumpTab.locator('button[data-item-path="b/z.dat"]').click();
    await lineOnScreen(jumpTab, /^Binary file, modified/, { timeout: 30_000 });
    await jumpTab.context().close();
  }, 240_000);

  test('why page: verification dialog, member omission, unexplained & tampered claim, pagination, retry, and lazy version list', async () => {
    // 1. Alice: navigate from /changes/2 -> /why/2, inspect trust dialog & agent claims.
    const tab = await signedIn('alice@hub.test');
    await tab.goto(`${dev.base}/${org}/app/changes/2`);
    await tab.waitForSelector('html[data-hydrated]', { timeout: 60_000 });
    await tab.getByRole('link', { name: 'Why', exact: true }).click();
    await tab.waitForURL(`${dev.base}/${org}/app/why/2`);
    const recorded = tab.getByTestId('recorded');
    await recorded.getByText('Recorded by ThadHub').waitFor();
    expect(await recorded.getByTestId('requested-by').innerText()).toContain(
      'alice@hub.test, machine test'
    );
    expect(await recorded.getByTestId('signed-by').innerText()).toBe(
      'Nobody. No person or agent signed this version.'
    );
    expect(
      await recorded
        .getByTestId('requested-by')
        .locator('[data-trust]')
        .innerText()
    ).toBe('[attributed]');
    await tab
      .getByRole('button', {
        name: '[verified] the owner’s signature: details',
      })
      .click();
    const card = tab.getByRole('dialog', {
      name: '[verified] the owner’s signature',
    });
    await card.waitFor();
    const facts = await card.innerText();
    for (const line of [
      'Signed by',
      'ThadHub, on its server, when it built this page',
      'The owner’s signature over the version',
      'The server the record came from could have held back newer records.',
    ]) {
      expect(facts).toContain(line);
    }
    await tab.keyboard.press('Escape');
    await card.waitFor({ state: 'hidden' });
    const claims = tab.getByTestId('claim');
    expect(await claims.count()).toBe(2);
    expect(await claims.first().innerText()).toContain('agent:fixer@1');

    // Unexplained version 3 + paginated version 5 ("Show more").
    await tab.goto(`${dev.base}/${org}/app/why/3`);
    expect(await tab.getByTestId('why-empty').innerText()).toBe(
      'Nobody signed a why for this version.'
    );
    expect(await tab.getByTestId('unexplained').innerText()).toBe(
      '6 other operations in this version carry no why.'
    );
    await tab.goto(`${dev.base}/${org}/app/why/5`);
    await tab.waitForSelector('html[data-hydrated]', { timeout: 60_000 });
    expect(await tab.getByTestId('operation').count()).toBe(200);
    const more = tab.getByTestId('why-more');
    expect(await more.innerText()).toBe(`Show more (${MANY - 200} left)`);
    await more.click();
    await more.waitFor({ state: 'detached', timeout: 30_000 });
    expect(await tab.getByTestId('operation').count()).toBe(MANY);

    // Loading state + 500 error with Try again from /changes.
    await tab.goto(`${dev.base}/${org}/app/changes`);
    await tab.waitForSelector('html[data-hydrated]', { timeout: 60_000 });
    let mode: 'hold' | 'fail' | 'pass' = 'hold';
    let release = (): void => undefined;
    const held = new Promise<void>((r) => (release = r));
    await tab.route(/\/_serverFn\/.*payload=/, async (route) => {
      if (mode === 'hold') {
        await held;
        await route.fulfill({ status: 500, body: 'down' });
      } else if (mode === 'fail') {
        await route.fulfill({ status: 500, body: 'down' });
      } else {
        await route.continue();
      }
    });
    await tab
      .getByRole('listitem')
      .filter({ hasText: 'version 2' })
      .getByRole('link', { name: 'Why' })
      .click();
    await tab
      .getByTestId('why-loading')
      .getByText('Loading why version 2 changed')
      .waitFor({ timeout: 10_000 });
    mode = 'fail';
    release();
    const failed = tab.getByTestId('why-failed');
    await failed.waitFor({ timeout: 30_000 });
    expect(await failed.getByRole('alert').innerText()).toBe(
      'The records of this version could not be read.'
    );
    mode = 'pass';
    await failed.getByRole('button', { name: 'Try again' }).click();
    await tab.getByTestId('recorded').waitFor({ timeout: 30_000 });
    expect(await tab.getByTestId('claim').count()).toBe(2);
    await tab.unroute(/\/_serverFn\/.*payload=/);

    // Tampered claim renders [unverified].
    const restore = await alterClaim(4, 'secret/key.txt', 'nothing to see');
    try {
      await tab.goto(`${dev.base}/${org}/app/why/4`);
      const claim = tab.getByTestId('claim');
      await claim.waitFor();
      expect(await claim.getAttribute('data-trust')).toBe('unverified');
      expect(await claim.innerText()).toContain(
        'This signature does not check out. Nobody vouches for what this record says.'
      );
    } finally {
      await restore();
    }
    await tab.context().close();

    // 2. Bob sees only src/**, [omitted] badge, and never secret paths.
    const bobTab = await signedIn('bob@hub.test');
    await bobTab.goto(`${dev.base}/${org}/app/why/1`);
    await bobTab.getByTestId('why').waitFor();
    expect(await bobTab.getByTestId('operation').count()).toBe(2);
    expect(await bobTab.getByTestId('why-hidden').innerText()).toBe(
      '2 operations on paths you cannot read are hidden.'
    );
    expect(
      await bobTab
        .locator('[data-trust="omitted"]')
        .getByRole('button')
        .innerText()
    ).toBe('[omitted]');
    expect(await bobTab.content()).not.toContain('secret/key.txt');
    await bobTab.goto(`${dev.base}/${org}/app/why/4`);
    expect(await bobTab.getByTestId('why-empty').innerText()).toBe(
      'Nobody signed a why for this version.'
    );
    expect(await bobTab.getByTestId('why-hidden').innerText()).toBe(
      '1 operation on paths you cannot read is hidden.'
    );
    await bobTab.context().close();

    // 3. Lazy version-list loading on a 30-version repo + failure retry.
    await migrateRepo(
      dev,
      aliceKey,
      org,
      'long',
      Array.from({ length: 30 }, (_, i) => ({ 'count.txt': `${i}\n` }))
    );
    let asked = 0;
    let down = false;
    const openLong = async (): Promise<Page> => {
      const p = await signedIn('alice@hub.test');
      await p.setViewportSize({ width: 1280, height: 420 });
      await p.route(/\/_serverFn\/.*payload=/, async (route) => {
        if (!decodeURIComponent(route.request().url()).includes('versions'))
          return route.continue();
        asked += 1;
        if (down) await route.fulfill({ status: 500, body: 'down' });
        else await route.continue();
      });
      await p.goto(`${dev.base}/${org}/long/changes`);
      await p.waitForSelector('html[data-hydrated]', { timeout: 60_000 });
      return p;
    };
    const row = (p: Page, v: number) =>
      p.getByRole('listitem').filter({
        has: p.getByRole('link', { name: `version ${v}`, exact: true }),
      });
    const none = 'Nobody signed a why for this version.';
    const longTab = await openLong();
    await row(longTab, 30).getByText(none).waitFor();
    await row(longTab, 15).getByText(none).waitFor({ timeout: 30_000 });
    expect(asked).toBe(1);
    expect(await row(longTab, 1).getByText(none).count()).toBe(0);
    await longTab
      .locator('.scroller')
      .evaluate((el) => el.scrollTo(0, el.scrollHeight));
    await row(longTab, 1).getByText(none).waitFor({ timeout: 30_000 });
    expect(asked).toBe(3);
    expect(await row(longTab, 1).innerText()).toContain('+1');
    await longTab.context().close();

    down = true;
    const retryTab = await openLong();
    await retryTab
      .getByText('These lines could not be loaded.')
      .waitFor({ timeout: 30_000 });
    down = false;
    await retryTab.getByRole('button', { name: 'Try again' }).click();
    await row(retryTab, 20).getByText(none).waitFor({ timeout: 30_000 });
    await retryTab.context().close();
  }, 240_000);
});

test('rollback removes every repo URL and tenant storage survives production restart', async () => {
  const target = { org, tenant, repo: 'app' };
  const token = await hub.issue(target, service);
  await hub.migration(target, token, service).rollback();
  for (const path of [
    `/api/tree/${org}/app`,
    `/api/raw/${org}/app/src/a.ts`,
    `/api/versions/${org}/app`,
    `/api/changes/${org}/app/3`,
    `/api/why/${org}/app/1`,
  ]) {
    const res = await alice.fetch(path);
    expect([res.status, await res.text()]).toEqual([404, NOT_FOUND]);
  }
  expect((await alice.fetch(`/${org}/app/tree/src/a.ts`)).status).toBe(404);

  const put = await fetch(`${dev.base}/__test/tenant/acme/put?k=a&v=1`, {
    method: 'POST',
  });
  expect(put.status).toBe(200);
  await dev.restart();
  const res = await fetch(`${dev.base}/__test/tenant/acme/get?k=a`);
  expect(await res.text()).toBe('1');
}, 300_000);
