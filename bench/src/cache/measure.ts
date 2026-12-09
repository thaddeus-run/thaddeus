import {
  Authority,
  type Authorization,
  KeyCustody,
  LocalRootKey,
  proveAction,
  proveIssue,
} from '@thaddeus.run/authority';
import { LocalCacheKey, ObjectCache } from '@thaddeus.run/cache';
import { Client } from '@thaddeus.run/client';
import { Identity, ready } from '@thaddeus.run/identity';
import {
  Migrator,
  PATCH_FILES,
  Source,
  transfer,
  verifyTrustedObject,
} from '@thaddeus.run/migrate';
import { MemoryBackend } from '@thaddeus.run/persist';
import { createServer } from '@thaddeus.run/server';
import type { Backend, ReplayNonceBackend } from '@thaddeus.run/store';

type Origin = Backend & ReplayNonceBackend;

import { join } from 'node:path';

import { percentile } from '../stats';

// The shared object cache measurement (THA-70): N agents read every file of
// one cut-over revision through the trusted service, with no cache, with a
// cold cache, with a warm memory tier, and after a restart with a warm disk
// tier. It counts what reaches the origin backend and times every read.

export interface CacheMeasureOptions {
  readonly agents: number;
  readonly files: number;
  readonly size: number;
  /** The origin: a FileBackend directory or an S3Backend. */
  readonly origin: Origin;
  readonly originName: string;
  /** An empty directory for the disk tier. */
  readonly cacheDir: string;
  readonly log: (line: string) => void;
}

export interface OriginCount {
  readonly gets: number;
  readonly bytes: number;
  /** Gets of sealed content and revision records, which a cache may hold. */
  readonly immutableGets: number;
  readonly immutableBytes: number;
  readonly puts: number;
}

export interface PassResult {
  // 'none-again' repeats 'none' after the cached passes, so a change in
  // the store between passes (audit records pile up) shows apart from the
  // cache.
  readonly name: 'none' | 'cold' | 'warm-memory' | 'warm-disk' | 'none-again';
  readonly reads: number;
  readonly wallMs: number;
  readonly readMs: { p50: number; p95: number; max: number; mean: number };
  readonly origin: OriginCount;
  readonly cache?: {
    readonly memoryHits: number;
    readonly diskHits: number;
    readonly misses: number;
    readonly joined: number;
  };
}

/**
 * The same four states timed on the object fetch alone: each agent gets
 * every sealed content and revision record, from the origin directly or
 * through the cache, with no authorization, state lookup or decryption.
 */
export interface ObjectPassResult {
  readonly name: 'origin' | 'cold' | 'warm-memory' | 'warm-disk';
  readonly gets: number;
  readonly wallMs: number;
  readonly getMs: { p50: number; p95: number; max: number; mean: number };
  readonly origin: OriginCount;
}

export interface CacheMeasureResult {
  readonly agents: number;
  readonly files: number;
  readonly size: number;
  readonly origin: string;
  readonly startedAt: string;
  readonly passes: PassResult[];
  readonly objects: ObjectPassResult[];
}

const isImmutable = (key: string): boolean =>
  /^trusted\/[^/]+\/[0-9a-f]{64}\/(content|revision)\//.test(key);

// Counts every get and put the service and the cache make on the origin.
class Counted {
  gets = 0;
  bytes = 0;
  immutableGets = 0;
  immutableBytes = 0;
  puts = 0;
  readonly backend: Origin;

  constructor(origin: Origin) {
    this.backend = new Proxy(origin, {
      get: (target, prop) => {
        if (prop === 'get') {
          return async (key: string) => {
            const value = await target.get(key);
            const n = value?.byteLength ?? 0;
            this.gets += 1;
            this.bytes += n;
            if (isImmutable(key)) {
              this.immutableGets += 1;
              this.immutableBytes += n;
            }
            return value;
          };
        }
        if (prop === 'put' || prop === 'putIfAbsent' || prop === 'putIf') {
          const method = Reflect.get(target, prop, target) as
            | ((...args: unknown[]) => unknown)
            | undefined;
          return method === undefined
            ? undefined
            : (...args: unknown[]) => {
                this.puts += 1;
                return method.apply(target, args);
              };
        }
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    });
  }

  snapshot(): OriginCount {
    return {
      gets: this.gets,
      bytes: this.bytes,
      immutableGets: this.immutableGets,
      immutableBytes: this.immutableBytes,
      puts: this.puts,
    };
  }
}

const minus = (a: OriginCount, b: OriginCount): OriginCount => ({
  gets: a.gets - b.gets,
  bytes: a.bytes - b.bytes,
  immutableGets: a.immutableGets - b.immutableGets,
  immutableBytes: a.immutableBytes - b.immutableBytes,
  puts: a.puts - b.puts,
});

// A file's text: its index, then filler up to `size` bytes.
function fileText(i: number, size: number): string {
  const head = `export const f${i} = ${i};\n`;
  return (head + '/'.repeat(Math.max(0, size - head.length))).slice(0, size);
}

export async function measureCache(
  options: CacheMeasureOptions
): Promise<CacheMeasureResult> {
  await ready();
  const startedAt = new Date().toISOString();
  const { log } = options;
  const counted = new Counted(options.origin);

  // A keyless repository with the files, published by its owner.
  log(`cache: publishing ${options.files} files of ${options.size} bytes`);
  const owner = Identity.create();
  const keyless = createServer({ backend: new MemoryBackend() });
  const url = 'http://keyless.bench';
  const client = new Client(url, owner, keyless.fetch.bind(keyless));
  const name = 'acme/web';
  await client.createRepo(name);
  const { repo } = await client.clone(name, new MemoryBackend());
  repo.log.fork('work', 'main');
  const paths: string[] = [];
  for (let i = 0; i < options.files; i += 1) {
    const path = `src/f${String(i).padStart(5, '0')}.ts`;
    paths.push(path);
    await repo.log.write(
      'work',
      path,
      new TextEncoder().encode(fileText(i, options.size)),
      owner
    );
  }
  const heads = [...repo.log.heads('work')];
  await client.push(name, repo, heads, []);
  const landed = await client.land(name, repo, heads, 'main');
  if (!landed.landed) throw new Error('the owner could not land the files');

  // The trusted service over the counted origin, and the migration.
  log(`cache: migrating into the trusted service on ${options.originName}`);
  const service = Identity.create();
  const authority = await Authority.open({
    backend: counted.backend,
    signer: service,
  });
  const custody = new KeyCustody({
    authority,
    backend: counted.backend,
    root: LocalRootKey.fromBytes(crypto.getRandomValues(new Uint8Array(32))),
  });
  const migrator = (contentCache?: ObjectCache) =>
    new Migrator({
      authority,
      custody,
      backend: counted.backend,
      ...(contentCache === undefined ? {} : { contentCache }),
    });
  const agents = Array.from({ length: options.agents }, () =>
    Identity.create()
  );
  await authority.createTenant('acme', {
    admins: [Identity.create().did],
    members: [
      {
        subject: owner.did,
        kind: 'human',
        grants: [
          { repo: 'web', scopes: ['read', 'edit', 'integrate'], paths: ['**'] },
        ],
      },
      ...agents.map((a) => ({
        subject: a.did,
        kind: 'agent' as const,
        grants: [{ repo: 'web', scopes: ['read' as const], paths: ['**'] }],
      })),
    ],
  });
  const authorize = async (
    who: Identity,
    kind: 'human' | 'agent',
    scopes: ('read' | 'edit' | 'integrate')[],
    scope: 'read' | 'edit' | 'integrate'
  ): Promise<Authorization> => {
    const request = {
      service: authority.did,
      tenant: 'acme',
      principal: who.did,
      subject: who.did,
      kind,
      grants: [{ repo: 'web', scopes, paths: ['**'] }],
    };
    const { token } = await authority.issue(request, proveIssue(who, request));
    const action = { scope, tenant: 'acme', repo: 'web', paths: ['**'] };
    return authority.authorize(token, action, proveAction(who, token, action));
  };
  const all: ('read' | 'edit' | 'integrate')[] = ['read', 'edit', 'integrate'];
  const edit = await authorize(owner, 'human', all, 'edit');
  const read = await authorize(owner, 'human', all, 'read');
  const integrate = await authorize(owner, 'human', all, 'integrate');
  const source = await Source.read(client, name, { server: url });
  const token = source.consent(owner, {
    service: authority.did,
    tenant: 'acme',
    repo: 'web',
  });
  const steps = migrator();
  await steps.begin(edit, token, source.evidence);
  await transfer(source, owner, steps, edit, token);
  while (!(await steps.patches(read, edit, PATCH_FILES)).done) {
    // Each call builds the next slice of patches.
  }
  await steps.verify(read);
  await steps.cutover(integrate, await source.latest());

  // One pass: every agent reads every file at the head, the agents at once
  // and each agent's reads one after another.
  const pass = async (
    label: PassResult['name'],
    m: Migrator,
    cache?: ObjectCache
  ): Promise<PassResult> => {
    const auths = await Promise.all(
      agents.map((a) => authorize(a, 'agent', ['read'], 'read'))
    );
    const before = counted.snapshot();
    const cacheBefore = cache?.stats();
    const timing = await timeAgents(auths, paths, async (auth, path) => {
      const bytes = await m.read(auth, 'main', path);
      if (bytes.byteLength !== options.size) {
        throw new Error(`${path} read ${bytes.byteLength} bytes`);
      }
    });
    const origin = minus(counted.snapshot(), before);
    const result: PassResult = {
      name: label,
      reads: timing.count,
      wallMs: timing.wallMs,
      readMs: timing.ms,
      origin,
      ...(cache === undefined || cacheBefore === undefined
        ? {}
        : {
            cache: {
              memoryHits: cache.stats().memoryHits - cacheBefore.memoryHits,
              diskHits: cache.stats().diskHits - cacheBefore.diskHits,
              misses: cache.stats().misses - cacheBefore.misses,
              joined: cache.stats().joined - cacheBefore.joined,
            },
          }),
    };
    log(
      `cache: ${label.padEnd(11)} ${result.reads} reads in ${result.wallMs} ms, ` +
        `p50 ${result.readMs.p50} ms, p95 ${result.readMs.p95} ms, ` +
        `origin ${origin.gets} gets (${origin.immutableGets} content/revision, ${origin.immutableBytes} bytes)`
    );
    return result;
  };

  const cacheKey = LocalCacheKey.generate();
  const openCache = (dir: string) =>
    ObjectCache.open({
      source: (key) => counted.backend.get(key),
      verify: verifyTrustedObject,
      memoryBytes: 256 * 1024 * 1024,
      disk: { dir, maxBytes: 4 * 1024 * 1024 * 1024, cipher: cacheKey },
    });
  const serviceDir = join(options.cacheDir, 'service');
  const passes: PassResult[] = [];
  passes.push(await pass('none', migrator()));
  const cache = await openCache(serviceDir);
  passes.push(await pass('cold', migrator(cache), cache));
  passes.push(await pass('warm-memory', migrator(cache), cache));
  await cache.close();
  const restarted = await openCache(serviceDir);
  passes.push(await pass('warm-disk', migrator(restarted), restarted));
  await restarted.close();
  passes.push(await pass('none-again', migrator()));

  // The object fetch alone, over every sealed content and revision record.
  const names = (await counted.backend.list('trusted/')).filter(isImmutable);
  const objectPass = async (
    label: ObjectPassResult['name'],
    get: (name: string) => Promise<Uint8Array | undefined>
  ): Promise<ObjectPassResult> => {
    const before = counted.snapshot();
    const timing = await timeAgents(agents, names, async (_agent, name) => {
      if ((await get(name)) === undefined) throw new Error(`${name} missing`);
    });
    const origin = minus(counted.snapshot(), before);
    log(
      `cache: objects ${label.padEnd(11)} ${timing.count} gets in ${timing.wallMs} ms, ` +
        `p50 ${timing.ms.p50} ms, p95 ${timing.ms.p95} ms, origin ${origin.gets} gets`
    );
    return {
      name: label,
      gets: timing.count,
      wallMs: timing.wallMs,
      getMs: timing.ms,
      origin,
    };
  };
  const objectsDir = join(options.cacheDir, 'objects');
  const objects: ObjectPassResult[] = [];
  objects.push(await objectPass('origin', (n) => counted.backend.get(n)));
  const objectCache = await openCache(objectsDir);
  objects.push(await objectPass('cold', (n) => objectCache.get(n)));
  objects.push(await objectPass('warm-memory', (n) => objectCache.get(n)));
  await objectCache.close();
  const reopened = await openCache(objectsDir);
  objects.push(await objectPass('warm-disk', (n) => reopened.get(n)));
  await reopened.close();
  return {
    agents: options.agents,
    files: options.files,
    size: options.size,
    origin: options.originName,
    startedAt,
    passes,
    objects,
  };
}

// Runs `one` for every item, each agent going through the items in order
// and the agents at once, and times every call.
async function timeAgents<A, T>(
  agents: readonly A[],
  items: readonly T[],
  one: (agent: A, item: T) => Promise<void>
): Promise<{
  count: number;
  wallMs: number;
  ms: { p50: number; p95: number; max: number; mean: number };
}> {
  const times: number[] = [];
  const started = performance.now();
  await Promise.all(
    agents.map(async (agent) => {
      for (const item of items) {
        const t = performance.now();
        await one(agent, item);
        times.push(performance.now() - t);
      }
    })
  );
  const wallMs = performance.now() - started;
  const sorted = [...times].sort((a, b) => a - b);
  return {
    count: times.length,
    wallMs: round(wallMs),
    ms: {
      p50: round(percentile(sorted, 50)),
      p95: round(percentile(sorted, 95)),
      max: round(sorted.at(-1) ?? 0),
      mean: round(times.reduce((a, b) => a + b, 0) / times.length),
    },
  };
}

const round = (ms: number): number => Math.round(ms * 1000) / 1000;
