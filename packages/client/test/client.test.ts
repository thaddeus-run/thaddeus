import { Workspace } from '@thaddeus.run/fs';
import { Identity, ready } from '@thaddeus.run/identity';
import { MemoryBackend } from '@thaddeus.run/persist';
import { createServer, type RepoPolicyRecord } from '@thaddeus.run/server';
import {
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
} from '@thaddeus.run/server/protocol';
import { beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'tsdown';

import { Client, ClientResponseError } from '../src/client';

beforeAll(ready);

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const LIMIT = 64 * 1024;

function srvFetch(opts?: Partial<Parameters<typeof createServer>[0]>) {
  const srv = createServer({ backend: new MemoryBackend(), ...opts });
  return { srv, fetch: srv.fetch.bind(srv) };
}

async function failure(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error('expected rejection');
}

function randBytes(size: number): Uint8Array {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i += 65_536) {
    crypto.getRandomValues(out.subarray(i, i + 65_536));
  }
  return out;
}

async function commitFiles(
  client: Client,
  who: Identity,
  repoName: string,
  files: ReadonlyMap<string, Uint8Array>,
  view = 'work'
) {
  const { repo } = await client.clone(repoName, new MemoryBackend());
  const ws = Workspace.open(repo.log, repo.store, {
    source: 'main',
    reader: who,
    name: view,
  });
  for (const [p, b] of files) ws.write(p, b);
  await ws.commit(who);
  return { repo, heads: [...repo.log.heads(view)] };
}

function recordPushes(
  inner: (req: Request) => Promise<Response>,
  bareLimit?: number
) {
  const log: { size: number; status: number }[] = [];
  const fetch = async (req: Request): Promise<Response> => {
    if (req.method !== 'POST' || !new URL(req.url).pathname.endsWith('/push')) {
      return inner(req);
    }
    const size = (await req.clone().arrayBuffer()).byteLength;
    const res =
      bareLimit !== undefined && size > bareLimit
        ? new Response(null, { status: 413 })
        : await inner(req);
    log.push({ size, status: res.status });
    return res;
  };
  return {
    fetch,
    ok: () => log.filter((p) => p.status === 200),
    err413: () => log.filter((p) => p.status === 413),
  };
}

describe('Client core protocol and sync', () => {
  test('repo CRUD, duplicate error, page-size-1 draining, and policy round-trip', async () => {
    const a = Identity.create();
    const { srv, fetch } = srvFetch({ defaultPageSize: 1, maxPageSize: 1 });
    const c = new Client('http://t', a, fetch);

    expect(await c.createRepo('zeta')).toEqual({ name: 'zeta', owner: a.did });
    expect(((await failure(c.createRepo('zeta'))) as Error).message).toContain(
      'already exists'
    );
    await c.createRepo('alpha');
    await c.createRepo('middle');

    const page = await c.listReposPage();
    expect(page.repos.length).toBeLessThanOrEqual(1);
    expect(page.nextCursor).not.toBeNull();
    expect(await c.listRepos()).toEqual(['alpha', 'middle', 'zeta']);
    expect(await c.listReposWithOwners()).toEqual([
      { name: 'alpha', owner: a.did },
      { name: 'middle', owner: a.did },
      { name: 'zeta', owner: a.did },
    ]);

    expect((await c.getPolicy('alpha')).requireVerifiedProvenance).toBe(false);
    const policy: RepoPolicyRecord = {
      version: 1,
      restrictPaths: [
        { protect: ['src/auth/**'], allow: [a.did], name: 'auth' },
      ],
      standingQueries: [{ kind: 'forbidDeletes', name: 'no deletes' }],
      requireVerifiedProvenance: true,
      requirePassingChecks: { checkerKinds: ['ci'] },
      release: { creators: 'owner', allow: [] },
    };
    await c.setPolicy('alpha', policy);
    expect(await c.getPolicy('alpha')).toEqual(policy);
    await srv.close();
  });

  test('wire protocol sends version header, formats 426 mismatch guidance, and accepts legacy servers', async () => {
    const { srv, fetch } = srvFetch();
    const seen: (string | null)[] = [];
    const c = new Client('http://t', Identity.create(), (req) => {
      seen.push(req.headers.get(PROTOCOL_HEADER));
      return fetch(req);
    });
    await c.createRepo('acme/web');
    await c.listRepos();
    await c.getPolicy('acme/web');
    expect(seen.length).toBeGreaterThanOrEqual(3);
    expect(seen.every((v) => v === String(PROTOCOL_VERSION))).toBe(true);
    await srv.close();

    const mismatch = (ver: number) =>
      Response.json(
        {
          error: `mismatch ${ver}`,
          serverProtocol: ver,
          clientProtocol: String(PROTOCOL_VERSION),
        },
        { status: 426 }
      );
    const newerErr = (await failure(
      new Client('http://t', Identity.create(), () =>
        Promise.resolve(mismatch(PROTOCOL_VERSION + 1))
      ).listRepos()
    )) as ClientResponseError;
    expect(newerErr).toBeInstanceOf(ClientResponseError);
    expect(newerErr.status).toBe(426);
    expect(newerErr.message).toBe(
      `the server speaks thaddeus protocol ${PROTOCOL_VERSION + 1} and this CLI speaks ${PROTOCOL_VERSION}; update the CLI`
    );
    expect(newerErr.details).toMatchObject({
      serverProtocol: PROTOCOL_VERSION + 1,
    });

    const olderErr = (await failure(
      new Client('http://t', Identity.create(), () =>
        Promise.resolve(mismatch(PROTOCOL_VERSION - 1))
      ).listRepos()
    )) as ClientResponseError;
    expect(olderErr.message).toBe(
      `the server speaks thaddeus protocol ${PROTOCOL_VERSION - 1} and this CLI speaks ${PROTOCOL_VERSION}; the server is older than this CLI, so update the server or install an older CLI`
    );

    const proxyErr = (await failure(
      new Client('http://t', Identity.create(), () =>
        Promise.resolve(
          Response.json({ error: 'proxy upgrade' }, { status: 426 })
        )
      ).listRepos()
    )) as ClientResponseError;
    expect([proxyErr.status, proxyErr.message]).toEqual([426, 'proxy upgrade']);

    const legacy = new Client('http://t', Identity.create(), () =>
      Promise.resolve(
        Response.json({ repos: ['acme/web'], owners: {}, nextCursor: null })
      )
    );
    expect(await legacy.listRepos()).toEqual(['acme/web']);
  });

  test('clone uses one /pull, push/land/re-push round-trip, and pull caches remote view under alternate name', async () => {
    const a = Identity.create();
    const { fetch } = srvFetch();
    const paths: string[] = [];
    const c = new Client('http://t', a, (req) => {
      paths.push(new URL(req.url).pathname);
      return fetch(req);
    });
    await c.createRepo('r');
    paths.length = 0;

    const empty = await c.clone('r', new MemoryBackend());
    expect([...empty.heads]).toEqual([]);
    expect(empty.repo.log.materialize('main').size).toBe(0);
    expect(
      paths.filter((p) => p.includes('/pull') || p.includes('/views'))
    ).toEqual(['/repos/r/pull']);

    const { repo, heads } = await commitFiles(
      c,
      a,
      'r',
      new Map([['a.txt', enc('main')]])
    );
    const pushed = await c.push('r', repo, heads);
    expect(pushed.accepted.ops).toBeGreaterThan(0);
    expect(pushed.rejected).toEqual([]);
    expect((await c.land('r', repo, heads, 'main')).landed).toBe(true);
    expect((await c.push('r', repo, heads)).rejected).toEqual([]);
    await repo.log.repoint('main', heads);

    await c.createView('r', repo, 'feature', repo.log.heads('main'));
    const fws = Workspace.open(repo.log, repo.store, {
      source: 'main',
      reader: a,
      name: 'feat-work',
    });
    fws.write('a.txt', enc('feature'));
    await fws.commit(a);
    const fHeads = [...repo.log.heads('feat-work')];
    await repo.log.repoint('feature', fHeads);
    await c.push('r', repo, fHeads);
    expect((await c.land('r', repo, fHeads, 'feature')).landed).toBe(true);

    const mb = new MemoryBackend();
    const { repo: mirror } = await c.clone('r', mb);
    const mainRef = mirror.log.materialize('main', a).get('a.txt')!.ref!;
    expect(dec(await mirror.store.get(mainRef, a))).toBe('main');
    expect(mirror.log.hasView('feature')).toBe(false);

    const inspect = 'land/inspect/feature';
    const pulled = await c.pull('r', mirror, mb, 'feature', inspect);
    expect([...mirror.log.heads(inspect)]).toEqual([...pulled.heads]);
    expect(mirror.log.hasView('feature')).toBe(false);
    expect(mirror.headRecords.current('feature')?.id).toBe(pulled.head.id);
    const featRef = mirror.log.materialize(inspect, a).get('a.txt')!.ref!;
    expect(dec(await mirror.store.get(featRef, a))).toBe('feature');
  });

  test('batch push splits under server limit, handles bare 413, and names oversized single file', async () => {
    const a = Identity.create();
    const files = new Map<string, Uint8Array>();
    for (let i = 0; i < 20; i++) files.set(`src/f${i}.bin`, randBytes(8192));

    const smallOpts = {
      maxRequestBodyBytes: LIMIT,
      maxReputationArchiveBytes: LIMIT,
      maxFieldBytes: LIMIT,
    };
    const wire1 = recordPushes(srvFetch(smallOpts).fetch);
    const c1 = new Client('http://t', a, wire1.fetch);
    await c1.createRepo('r');
    const { repo: r1, heads: h1 } = await commitFiles(c1, a, 'r', files);
    const p1 = await c1.push('r', r1, h1);
    expect([p1.rejected.length, p1.accepted.ops, p1.accepted.objects]).toEqual([
      0, 20, 20,
    ]);
    expect(wire1.err413()).toHaveLength(1);
    expect(wire1.ok().length).toBeGreaterThan(1);
    for (const p of wire1.ok()) expect(p.size).toBeLessThanOrEqual(LIMIT);
    expect((await c1.land('r', r1, h1, 'main')).landed).toBe(true);
    const fresh = (await c1.clone('r', new MemoryBackend())).repo;
    const view = fresh.log.materialize('main', a);
    for (const [path, bytes] of files) {
      expect(await fresh.store.get(view.get(path)!.ref!, a)).toEqual(bytes);
    }

    const wire2 = recordPushes(srvFetch().fetch, LIMIT);
    const c2 = new Client('http://t', a, wire2.fetch);
    await c2.createRepo('r');
    const { repo: r2, heads: h2 } = await commitFiles(c2, a, 'r', files);
    const p2 = await c2.push('r', r2, h2);
    expect([p2.rejected.length, p2.accepted.ops]).toEqual([0, 20]);
    expect(wire2.err413().length).toBeGreaterThan(0);
    expect(wire2.ok().length).toBeGreaterThan(1);
    for (const p of wire2.ok()) expect(p.size).toBeLessThanOrEqual(LIMIT);

    const c3 = new Client('http://t', a, srvFetch(smallOpts).fetch);
    await c3.createRepo('r');
    const big = new Map([
      ['small.txt', enc('hi')],
      ['assets/big.bin', randBytes(LIMIT * 2)],
    ]);
    const { repo: r3, heads: h3 } = await commitFiles(c3, a, 'r', big);
    const err = (await failure(c3.push('r', r3, h3))) as Error;
    expect(err.message).toContain('assets/big.bin');
    expect(err.message).toContain(String(LIMIT));
  });

  test('client browser bundle does not import Node builtins', async () => {
    const outDir = await mkdtemp(join(tmpdir(), 'thaddeus-browser-'));
    try {
      await build({
        entry: ['src/index.ts'],
        outDir,
        config: false,
        dts: false,
        platform: 'browser',
        noExternal: [/.*/],
        logLevel: 'silent',
      });
      const output = await readFile(join(outDir, 'index.js'), 'utf8');
      expect(
        output.match(/(?:from\s*|import\s*\(?)["']node:[^"']*/g)
      ).toBeNull();
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }, 30_000);
});
