import {
  AuthorityError,
  type Authorization,
  proveAction,
  proveIssue,
  proveRevoke,
} from '@thaddeus.run/authority';
import { LocalCacheKey, ObjectCache } from '@thaddeus.run/cache';
import { Identity } from '@thaddeus.run/identity';
import { FileBackend } from '@thaddeus.run/persist';
import { type Backend, decodeRecord, encodeRecord } from '@thaddeus.run/store';
import { afterEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  Migrator,
  transfer,
  type TrustedObjectCache,
  verifyTrustedObject,
} from '../src';
import {
  Author,
  buildPatches,
  bytes,
  contains,
  keyless,
  readSource,
  refused,
  service,
  type Service,
  steps,
  type Steps,
  tempDir,
  tenant,
  text,
} from './helpers';

const dirs: { cleanup(): void }[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) d.cleanup();
});

const FILES = 24;
const files = (): Record<string, string> =>
  Object.fromEntries(
    Array.from({ length: FILES }, (_, i) => [
      `src/f${String(i).padStart(2, '0')}.ts`,
      `export const f${i} = ${i}; // ${'x'.repeat(i * 10)}`,
    ])
  );

// Publishes `content` in a fresh keyless repository and migrates it into
// `target` in `s`, with `readers` as members holding read on it. Returns the
// owner's steps, for rollback.
async function cutOver(
  s: Service,
  target: { tenant: string; repo: string },
  content: Record<string, string>,
  readers: Identity[]
): Promise<Steps> {
  const owner = Identity.create();
  const server = keyless();
  const name = `${target.tenant}/${target.repo}`;
  const author = await Author.create(server, owner, name);
  await author.publish(content);
  await tenant(s, target.tenant, [
    { who: owner, repos: [target.repo] },
    ...readers.map((who) => ({
      who,
      repos: [target.repo],
      scopes: ['read' as const],
    })),
  ]);
  const source = await readSource(server, owner, name);
  const token = source.consent(owner, { service: s.authority.did, ...target });
  const st = await steps(s, owner, target.tenant, target.repo);
  await s.migrator.begin(st.edit, token, source.evidence);
  await transfer(source, owner, s.migrator, st.edit, token);
  await buildPatches(s.migrator, st);
  await s.migrator.verify(st.read);
  await s.migrator.cutover(st.integrate, await source.latest());
  return st;
}

// A read authorization over the whole repository for a member.
async function reader(
  s: Service,
  who: Identity,
  target: { tenant: string; repo: string }
): Promise<Authorization> {
  const request = {
    service: s.authority.did,
    tenant: target.tenant,
    principal: who.did,
    subject: who.did,
    kind: 'human' as const,
    grants: [{ repo: target.repo, scopes: ['read' as const], paths: ['**'] }],
  };
  const { token } = await s.authority.issue(
    request,
    proveIssue(who, request, { now: s.clock.now() })
  );
  const action = {
    scope: 'read' as const,
    tenant: target.tenant,
    repo: target.repo,
    paths: ['**'],
  };
  return s.authority.authorize(
    token,
    action,
    proveAction(who, token, action, { now: s.clock.now() })
  );
}

// A backend that records the key of every get.
function counting(backend: Backend): { backend: Backend; gets: string[] } {
  const gets: string[] = [];
  const proxy = new Proxy(backend, {
    get(target, prop) {
      if (prop === 'get') {
        return (key: string) => {
          gets.push(key);
          return target.get(key);
        };
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { backend: proxy, gets };
}

const isContent = (key: string) => /\/content\//.test(key);
const isRevision = (key: string) => /\/revision\//.test(key);

// A migrator over `s` with its own counted backend, and an object cache over
// the same backend whose origin reads are counted apart.
async function cachedMigrator(s: Service) {
  const reads = counting(s.backend);
  const fetched: string[] = [];
  const cache = await ObjectCache.open({
    source: (name) => {
      fetched.push(name);
      return s.backend.get(name);
    },
    verify: verifyTrustedObject,
  });
  const migrator = new Migrator({
    authority: s.authority,
    custody: s.custody,
    backend: reads.backend,
    now: s.clock.now,
    contentCache: cache,
  });
  return { migrator, cache, fetched, gets: reads.gets };
}

const ACME = { tenant: 'acme', repo: 'web' };

describe('a migrator reading through a shared object cache', () => {
  test('many agents reading one revision fetch each file from the backend once', async () => {
    const s = await service();
    const agents = Array.from({ length: 6 }, () => Identity.create());
    const content = files();
    await cutOver(s, ACME, content, agents);
    const paths = Object.keys(content).sort();

    // No cache: every read goes to the backend for the revision and the file.
    const plain = counting(s.backend);
    const uncached = new Migrator({
      authority: s.authority,
      custody: s.custody,
      backend: plain.backend,
      now: s.clock.now,
    });
    for (const agent of agents) {
      const auth = await reader(s, agent, ACME);
      for (const path of paths) {
        expect(text(await uncached.readAt(auth, 'main', 1, path))).toBe(
          content[path] ?? ''
        );
      }
    }
    expect(plain.gets.filter(isContent)).toHaveLength(agents.length * FILES);
    expect(plain.gets.filter(isRevision)).toHaveLength(agents.length * FILES);

    // One shared cache: the agents read at once, each file once from the
    // backend; everything else is a hit or joins a fill in flight.
    const { migrator, cache, fetched, gets } = await cachedMigrator(s);
    const auths = await Promise.all(agents.map((a) => reader(s, a, ACME)));
    const read = await Promise.all(
      auths.map(async (auth) => {
        const out: string[] = [];
        for (const path of paths) {
          out.push(text(await migrator.readAt(auth, 'main', 1, path)));
        }
        return out;
      })
    );
    for (const out of read) expect(out).toEqual(paths.map((p) => content[p]));
    expect(gets.filter(isContent)).toHaveLength(0);
    expect(gets.filter(isRevision)).toHaveLength(0);
    expect(fetched.filter(isContent)).toHaveLength(FILES);
    expect(fetched.filter(isRevision)).toHaveLength(1);
    const stats = cache.stats();
    expect(stats.misses).toBe(FILES + 1);
    expect(stats.memoryHits + stats.joined + stats.misses).toBe(
      2 * agents.length * FILES
    );
    // Mutable records are never cached: the migration state is read from
    // the backend on every read.
    expect(
      gets.filter((k) => k.startsWith('migrate/acme/')).length
    ).toBeGreaterThanOrEqual(agents.length * FILES);
  });

  test('a revoked agent gets nothing from a warm cache, and others still read', async () => {
    const s = await service();
    const [kept, revoked] = [Identity.create(), Identity.create()];
    const content = files();
    await cutOver(s, ACME, content, [kept, revoked]);
    const { migrator, cache } = await cachedMigrator(s);
    const keptAuth = await reader(s, kept, ACME);
    const revokedAuth = await reader(s, revoked, ACME);
    await migrator.readAt(revokedAuth, 'main', 1, 'src/f01.ts');
    await migrator.readAt(keptAuth, 'main', 1, 'src/f01.ts');

    const request = {
      service: s.authority.did,
      tenant: 'acme',
      actor: revoked.did,
      target: { did: revoked.did },
    };
    await s.authority.revoke(
      request,
      proveRevoke(revoked, request, { now: s.clock.now() })
    );
    const before = cache.stats();
    const error = await migrator
      .readAt(revokedAuth, 'main', 1, 'src/f01.ts')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AuthorityError);
    expect((error as AuthorityError).code).toBe('revoked');
    // Refused before the cache was asked.
    const after = cache.stats();
    expect(after.memoryHits + after.misses + after.joined).toBe(
      before.memoryHits + before.misses + before.joined
    );
    expect(text(await migrator.readAt(keptAuth, 'main', 1, 'src/f01.ts'))).toBe(
      content['src/f01.ts'] ?? ''
    );
    expect(cache.stats().memoryHits).toBe(after.memoryHits + 2);
  });

  test('a second tenant with the same file shares no entry, and a response holds no tenant or key', async () => {
    const s = await service();
    const acmeAgent = Identity.create();
    const betaAgent = Identity.create();
    const shared = 'API_TOKEN=s3cr3t-shared-value';
    await cutOver(
      s,
      ACME,
      { 'config/app.env': shared, 'src/acme-only.ts': 'acme' },
      [acmeAgent]
    );
    const BETA = { tenant: 'beta', repo: 'web' };
    await cutOver(s, BETA, { 'config/app.env': shared }, [betaAgent]);
    const { migrator, cache, fetched } = await cachedMigrator(s);
    const acmeAuth = await reader(s, acmeAgent, ACME);
    const betaAuth = await reader(s, betaAgent, BETA);

    expect(
      text(await migrator.readAt(acmeAuth, 'main', 1, 'config/app.env'))
    ).toBe(shared);
    const acmeNames = [...fetched];
    fetched.length = 0;
    // Same repository name, same path, same bytes: beta still misses, and
    // asks the backend only for beta's own names.
    expect(
      text(await migrator.readAt(betaAuth, 'main', 1, 'config/app.env'))
    ).toBe(shared);
    expect(fetched.length).toBe(2);
    expect(fetched.every((name) => name.startsWith('trusted/beta/'))).toBe(
      true
    );
    expect(acmeNames.every((name) => name.startsWith('trusted/acme/'))).toBe(
      true
    );
    expect(cache.stats().misses).toBe(4);
    // A beta credential reaches only beta's tree.
    await refused(
      migrator.readAt(betaAuth, 'main', 1, 'src/acme-only.ts'),
      'not_in_evidence'
    );
    expect(fetched.some((name) => name.startsWith('trusted/acme/'))).toBe(
      false
    );

    // What the cache answers is the record as stored: sealed, with no
    // tenant, key or plaintext in it.
    const contentName = acmeNames.find(isContent) ?? '';
    const answer = (await cache.get(contentName)) ?? new Uint8Array();
    expect(answer.byteLength).toBeGreaterThan(0);
    for (const needle of ['acme', 'beta', shared]) {
      expect(contains([answer], bytes(needle))).toBe(false);
    }
    expect(contains([answer], s.rootBytes)).toBe(false);
  });

  test('only sealed content and revisions pass the verifier; every mutable record is refused', async () => {
    const s = await service();
    await cutOver(s, ACME, files(), []);
    const kinds = { accepted: new Set<string>(), refused: new Set<string>() };
    for (const key of await s.backend.list('')) {
      const value = (await s.backend.get(key)) ?? new Uint8Array();
      const kind = key
        .split('/')
        .slice(0, key.startsWith('trusted/') ? 4 : 2)
        .join('/');
      const label = kind.replace(/\/[0-9a-f]{64}/g, '/<digest>');
      const ok = verifyTrustedObject(key, value);
      expect(ok).toBe(
        key.startsWith('trusted/') && (isContent(key) || isRevision(key))
      );
      (ok ? kinds.accepted : kinds.refused).add(label);
    }
    expect([...kinds.accepted].sort()).toEqual([
      'trusted/acme/<digest>/content',
      'trusted/acme/<digest>/revision',
    ]);
    for (const mutable of [
      'authority/head',
      'authority/policy',
      'authority/key',
      'migrate/acme',
    ]) {
      expect(kinds.refused).toContain(mutable);
    }

    // A record that names another path, or a revision whose entries were
    // edited, is refused under its name.
    const contentKey = (await s.backend.list('trusted/')).find(isContent) ?? '';
    const record = decodeRecord(
      (await s.backend.get(contentKey)) ?? new Uint8Array()
    ) as Record<string, unknown>;
    expect(
      verifyTrustedObject(
        contentKey,
        encodeRecord({ ...record, path: 'other.ts' })
      )
    ).toBe(false);
    // The revision of the version that holds files; version 0 is empty.
    let revisionKey = '';
    let revision = { entries: [] as [string, string][] };
    for (const k of (await s.backend.list('trusted/')).filter(isRevision)) {
      const r = decodeRecord((await s.backend.get(k)) ?? new Uint8Array()) as {
        entries: [string, string][];
      };
      if (r.entries.length > 0) [revisionKey, revision] = [k, r];
    }
    expect(revision.entries).toHaveLength(FILES);
    expect(
      verifyTrustedObject(
        revisionKey,
        encodeRecord({ ...revision, entries: revision.entries.slice(1) })
      )
    ).toBe(false);
  });

  test('a cached record that does not open is evicted and read again from the backend', async () => {
    const s = await service();
    const agent = Identity.create();
    const content = files();
    await cutOver(s, ACME, content, [agent]);
    const auth = await reader(s, agent, ACME);
    const keys = await s.backend.list('trusted/');
    const records = new Map<string, Record<string, unknown>>();
    for (const k of keys.filter(isContent)) {
      records.set(
        k,
        decodeRecord((await s.backend.get(k)) ?? new Uint8Array()) as Record<
          string,
          unknown
        >
      );
    }
    const nameOf = (path: string) =>
      [...records].find(([, r]) => r.path === path)?.[0] ?? '';

    // A cache that hands out whatever `serve` says for a name.
    const evicted: string[] = [];
    let serve: (name: string) => Promise<Uint8Array | undefined> = (name) =>
      s.backend.get(name);
    const fake: TrustedObjectCache = {
      get: (name) => serve(name),
      evict: async (name) => {
        evicted.push(name);
      },
    };
    const migrator = new Migrator({
      authority: s.authority,
      custody: s.custody,
      backend: s.backend,
      now: s.clock.now,
      contentCache: fake,
    });

    // Ciphertext that no longer opens.
    const target = nameOf('src/f03.ts');
    serve = async (name) => {
      if (name !== target) return s.backend.get(name);
      const r = records.get(name) as { sealed: { ciphertext: Uint8Array } };
      const ciphertext = r.sealed.ciphertext.slice();
      ciphertext[0] = (ciphertext[0] ?? 0) ^ 1;
      return encodeRecord({ ...r, sealed: { ...r.sealed, ciphertext } });
    };
    expect(text(await migrator.readAt(auth, 'main', 1, 'src/f03.ts'))).toBe(
      content['src/f03.ts'] ?? ''
    );
    expect(evicted).toEqual([target]);

    // Another file's record served under this name.
    const other = nameOf('src/f04.ts');
    serve = async (name) =>
      s.backend.get(name === nameOf('src/f05.ts') ? other : name);
    expect(text(await migrator.readAt(auth, 'main', 1, 'src/f05.ts'))).toBe(
      content['src/f05.ts'] ?? ''
    );
    expect(evicted).toEqual([target, nameOf('src/f05.ts')]);

    // A cache whose evict fails still lets the backend read go ahead.
    const failing: TrustedObjectCache = {
      get: (name) => serve(name),
      evict: () => Promise.reject(new Error('evict failed')),
    };
    const stubborn = new Migrator({
      authority: s.authority,
      custody: s.custody,
      backend: s.backend,
      now: s.clock.now,
      contentCache: failing,
    });
    serve = async (name) =>
      s.backend.get(name === nameOf('src/f07.ts') ? other : name);
    expect(text(await stubborn.readAt(auth, 'main', 1, 'src/f07.ts'))).toBe(
      content['src/f07.ts'] ?? ''
    );

    // A cache that fails outright costs only the cache.
    serve = async () => {
      throw new Error('cache disk gone');
    };
    expect(text(await migrator.readAt(auth, 'main', 1, 'src/f06.ts'))).toBe(
      content['src/f06.ts'] ?? ''
    );
  });

  test('steps that prove what the backend holds do not read a warm cache', async () => {
    const s = await service();
    const agent = Identity.create();
    const st = await cutOver(s, ACME, files(), [agent]);
    const { migrator, cache } = await cachedMigrator(s);
    const cachedSteps = new Migrator({
      authority: s.authority,
      custody: s.custody,
      backend: s.backend,
      now: s.clock.now,
      contentCache: cache,
    });
    const auth = await reader(s, agent, ACME);
    for (const path of Object.keys(files())) {
      await migrator.readAt(auth, 'main', 1, path);
    }
    const lost = (await s.backend.list('trusted/acme/')).find(isContent) ?? '';
    await s.backend.delete(lost);
    // The cache still holds the file, but export reads the backend.
    expect(await cache.get(lost)).toBeDefined();
    await refused(cachedSteps.export(st.read), 'incomplete');
  });

  test('a credential revoked while the cache answers is refused without evicting', async () => {
    const s = await service();
    const agent = Identity.create();
    const content = files();
    await cutOver(s, ACME, content, [agent]);
    const auth = await reader(s, agent, ACME);
    const evicted: string[] = [];
    let revokeNext = false;
    const fake: TrustedObjectCache = {
      get: async (name) => {
        if (revokeNext && isContent(name)) {
          revokeNext = false;
          const request = {
            service: s.authority.did,
            tenant: 'acme',
            actor: agent.did,
            target: { did: agent.did },
          };
          await s.authority.revoke(
            request,
            proveRevoke(agent, request, { now: s.clock.now() })
          );
        }
        return s.backend.get(name);
      },
      evict: async (name) => {
        evicted.push(name);
      },
    };
    const migrator = new Migrator({
      authority: s.authority,
      custody: s.custody,
      backend: s.backend,
      now: s.clock.now,
      contentCache: fake,
    });
    revokeNext = true;
    const error = await migrator
      .readAt(auth, 'main', 1, 'src/f02.ts')
      .catch((e: unknown) => e);
    expect((error as AuthorityError).code).toBe('revoked');
    // Key custody refused it; the record was fine, so nothing was evicted
    // and nothing was read again.
    expect(evicted).toEqual([]);
  });

  test('after rollback a warm cache serves nothing', async () => {
    const s = await service();
    const agent = Identity.create();
    const st = await cutOver(s, ACME, files(), [agent]);
    const { migrator, cache } = await cachedMigrator(s);
    const auth = await reader(s, agent, ACME);
    await migrator.readAt(auth, 'main', 1, 'src/f00.ts');
    await s.migrator.rollback(st.integrate);
    const before = cache.stats();
    await refused(
      migrator.readAt(auth, 'main', 1, 'src/f00.ts'),
      'wrong_state'
    );
    await refused(
      migrator.readContent(auth, {
        path: 'src/f00.ts',
        contentId: 'a'.repeat(64),
      }),
      'wrong_state'
    );
    const after = cache.stats();
    expect(after.memoryHits + after.misses).toBe(
      before.memoryHits + before.misses
    );
  });

  test('a restarted service reads from the disk tier, and a rotted entry is read again from the backend', async () => {
    const data = tempDir();
    const cacheDir = tempDir();
    dirs.push(data, cacheDir);
    const s = await service({ backend: new FileBackend(data.dir) });
    const agent = Identity.create();
    const content = files();
    await cutOver(s, ACME, content, [agent]);
    const key = LocalCacheKey.generate();
    const openCache = (svc: Service, fetched: string[], memoryBytes?: number) =>
      ObjectCache.open({
        source: (name) => {
          fetched.push(name);
          return svc.backend.get(name);
        },
        verify: verifyTrustedObject,
        ...(memoryBytes === undefined ? {} : { memoryBytes }),
        disk: { dir: cacheDir.dir, maxBytes: 64 * 1024 * 1024, cipher: key },
      });
    const readAll = async (svc: Service, cache: ObjectCache) => {
      const migrator = new Migrator({
        authority: svc.authority,
        custody: svc.custody,
        backend: svc.backend,
        now: svc.clock.now,
        contentCache: cache,
      });
      const auth = await reader(svc, agent, ACME);
      for (const path of Object.keys(content)) {
        expect(text(await migrator.readAt(auth, 'main', 1, path))).toBe(
          content[path] ?? ''
        );
      }
    };
    const first: string[] = [];
    const cold = await openCache(s, first);
    await readAll(s, cold);
    await cold.close();
    expect(first).toHaveLength(FILES + 1);

    const restarted = await s.reopen();
    const second: string[] = [];
    const warm = await openCache(restarted, second, 0);
    await readAll(restarted, warm);
    expect(second).toHaveLength(0);
    // Every read after the first of each name hits disk: memory is off.
    expect(warm.stats().diskHits).toBe(2 * FILES);
    await warm.close();

    // Rot one entry on disk.
    const root = join(cacheDir.dir, 'v1');
    const shard = readdirSync(root).find((d) => d !== 'staging') ?? '';
    const entry = join(root, shard, readdirSync(join(root, shard))[0] ?? '');
    const rotted = readFileSync(entry);
    rotted[rotted.byteLength - 1] = (rotted[rotted.byteLength - 1] ?? 0) ^ 1;
    writeFileSync(entry, rotted);
    const third: string[] = [];
    const again = await openCache(restarted, third);
    await readAll(restarted, again);
    expect(again.stats().corrupt).toBe(1);
    expect(third).toHaveLength(1);
    await again.close();
  });
});
