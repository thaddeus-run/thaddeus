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

const FILES = 6;
const files = (): Record<string, string> =>
  Object.fromEntries(
    Array.from({ length: FILES }, (_, i) => [
      `src/f${String(i).padStart(2, '0')}.ts`,
      `export const f${i} = ${i}; // ${'x'.repeat(i * 10)}`,
    ])
  );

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
  test('dedups concurrent reads, verifies only immutable trusted objects, and enforces revocation, export bypass, and rollback', async () => {
    const s = await service();
    const agents = Array.from({ length: 4 }, () => Identity.create());
    const [kept, revoked] = agents as [Identity, Identity];
    const content = files();
    const st = await cutOver(s, ACME, content, agents);
    const paths = Object.keys(content).sort();

    // Shared cache fetches each file and revision once across concurrent agents.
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
    expect(
      gets.filter((k) => k.startsWith('migrate/acme/')).length
    ).toBeGreaterThanOrEqual(agents.length * FILES);

    // Only immutable sealed content and revisions pass verifyTrustedObject.
    for (const key of await s.backend.list('')) {
      const val = (await s.backend.get(key)) ?? new Uint8Array();
      expect(verifyTrustedObject(key, val)).toBe(
        key.startsWith('trusted/') && (isContent(key) || isRevision(key))
      );
    }
    const contentKey = (await s.backend.list('trusted/')).find(isContent) ?? '';
    expect(contentKey).not.toBe('');
    const contentRec = decodeRecord(
      (await s.backend.get(contentKey)) ?? new Uint8Array()
    ) as Record<string, unknown>;
    expect(
      verifyTrustedObject(
        contentKey,
        encodeRecord({ ...contentRec, path: 'other.ts' })
      )
    ).toBe(false);
    const revKeys = (await s.backend.list('trusted/')).filter(isRevision);
    let checkedRevs = 0;
    for (const k of revKeys) {
      const r = decodeRecord((await s.backend.get(k)) ?? new Uint8Array()) as {
        entries: [string, string][];
      };
      if (r.entries.length > 0) {
        checkedRevs += 1;
        expect(
          verifyTrustedObject(
            k,
            encodeRecord({ ...r, entries: r.entries.slice(1) })
          )
        ).toBe(false);
      }
    }
    expect(checkedRevs).toBeGreaterThan(0);

    // Revoked agent is refused before touching the warm cache; others still hit it.
    const revReq = {
      service: s.authority.did,
      tenant: 'acme',
      actor: revoked.did,
      target: { did: revoked.did },
    };
    await s.authority.revoke(
      revReq,
      proveRevoke(revoked, revReq, { now: s.clock.now() })
    );
    const beforeRev = cache.stats();
    const revErr = await migrator
      .readAt(auths[1], 'main', 1, 'src/f01.ts')
      .catch((e: unknown) => e);
    expect(revErr).toBeInstanceOf(AuthorityError);
    expect((revErr as AuthorityError).code).toBe('revoked');
    const afterRev = cache.stats();
    expect(afterRev.memoryHits + afterRev.misses + afterRev.joined).toBe(
      beforeRev.memoryHits + beforeRev.misses + beforeRev.joined
    );
    expect(text(await migrator.readAt(auths[0], 'main', 1, 'src/f01.ts'))).toBe(
      content['src/f01.ts'] ?? ''
    );
    expect(cache.stats().memoryHits).toBe(afterRev.memoryHits + 2);

    // Proof steps (export) read backend directly, ignoring a warm cache.
    const cachedSteps = new Migrator({
      authority: s.authority,
      custody: s.custody,
      backend: s.backend,
      now: s.clock.now,
      contentCache: cache,
    });
    const savedBytes = (await s.backend.get(contentKey))!;
    await s.backend.delete(contentKey);
    expect(await cache.get(contentKey)).toBeDefined();
    await refused(cachedSteps.export(st.read), 'incomplete');
    await s.backend.put(contentKey, savedBytes);

    // Rollback refuses reads before asking the warm cache.
    await s.migrator.rollback(st.integrate);
    const beforeRb = cache.stats();
    await refused(
      migrator.readAt(auths[0], 'main', 1, 'src/f00.ts'),
      'wrong_state'
    );
    await refused(
      migrator.readContent(auths[0], {
        path: 'src/f00.ts',
        contentId: 'a'.repeat(64),
      }),
      'wrong_state'
    );
    const afterRb = cache.stats();
    expect(afterRb.memoryHits + afterRb.misses).toBe(
      beforeRb.memoryHits + beforeRb.misses
    );
    expect(kept.did).toBeTruthy();
  });

  test('isolates tenants with identical content and never exposes tenant, key, or plaintext in cache entries', async () => {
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
    expect(
      text(await migrator.readAt(betaAuth, 'main', 1, 'config/app.env'))
    ).toBe(shared);
    expect(fetched.length).toBe(2);
    expect(fetched.every((n) => n.startsWith('trusted/beta/'))).toBe(true);
    expect(acmeNames.every((n) => n.startsWith('trusted/acme/'))).toBe(true);
    expect(cache.stats().misses).toBe(4);
    await refused(
      migrator.readAt(betaAuth, 'main', 1, 'src/acme-only.ts'),
      'not_in_evidence'
    );
    expect(fetched.some((n) => n.startsWith('trusted/acme/'))).toBe(false);

    const contentName = acmeNames.find(isContent) ?? '';
    const answer = (await cache.get(contentName)) ?? new Uint8Array();
    expect(answer.byteLength).toBeGreaterThan(0);
    for (const needle of ['acme', 'beta', shared]) {
      expect(contains([answer], bytes(needle))).toBe(false);
    }
    expect(contains([answer], s.rootBytes)).toBe(false);
  });

  test('evicts corrupt/swapped entries, tolerates cache/evict faults, skips eviction on mid-read revocation, and survives disk-tier restart and rot', async () => {
    const data = tempDir();
    const cacheDir = tempDir();
    dirs.push(data, cacheDir);
    const s = await service({ backend: new FileBackend(data.dir) });
    const agent = Identity.create();
    const doomed = Identity.create();
    const content = files();
    await cutOver(s, ACME, content, [agent, doomed]);
    const auth = await reader(s, agent, ACME);
    const doomedAuth = await reader(s, doomed, ACME);

    const records = new Map<string, Record<string, unknown>>();
    for (const k of (await s.backend.list('trusted/')).filter(isContent)) {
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

    const evicted: string[] = [];
    let serve: (name: string) => Promise<Uint8Array | undefined> = (n) =>
      s.backend.get(n);
    const fake: TrustedObjectCache = {
      get: (n) => serve(n),
      evict: async (n) => {
        evicted.push(n);
      },
    };
    const m = new Migrator({
      authority: s.authority,
      custody: s.custody,
      backend: s.backend,
      now: s.clock.now,
      contentCache: fake,
    });

    // Corrupt ciphertext and swapped record both evict and fall back to backend.
    const f1 = nameOf('src/f01.ts');
    serve = async (n) => {
      if (n !== f1) return s.backend.get(n);
      const r = records.get(n) as { sealed: { ciphertext: Uint8Array } };
      const ciphertext = r.sealed.ciphertext.slice();
      ciphertext[0] = (ciphertext[0] ?? 0) ^ 1;
      return encodeRecord({ ...r, sealed: { ...r.sealed, ciphertext } });
    };
    expect(text(await m.readAt(auth, 'main', 1, 'src/f01.ts'))).toBe(
      content['src/f01.ts'] ?? ''
    );
    const f2 = nameOf('src/f02.ts');
    const f3 = nameOf('src/f03.ts');
    serve = async (n) => s.backend.get(n === f3 ? f2 : n);
    expect(text(await m.readAt(auth, 'main', 1, 'src/f03.ts'))).toBe(
      content['src/f03.ts'] ?? ''
    );
    expect(evicted).toEqual([f1, f3]);

    // Failing evict and failing cache.get both fall back cleanly.
    const stubborn = new Migrator({
      authority: s.authority,
      custody: s.custody,
      backend: s.backend,
      now: s.clock.now,
      contentCache: {
        get: (n) => serve(n),
        evict: () => Promise.reject(new Error('evict failed')),
      },
    });
    expect(text(await stubborn.readAt(auth, 'main', 1, 'src/f03.ts'))).toBe(
      content['src/f03.ts'] ?? ''
    );
    serve = async () => {
      throw new Error('cache disk gone');
    };
    expect(text(await m.readAt(auth, 'main', 1, 'src/f04.ts'))).toBe(
      content['src/f04.ts'] ?? ''
    );

    // Mid-read revocation refuses without evicting the healthy entry.
    evicted.length = 0;
    let revokeOnce = true;
    serve = async (n) => {
      if (revokeOnce && isContent(n)) {
        revokeOnce = false;
        const req = {
          service: s.authority.did,
          tenant: 'acme',
          actor: doomed.did,
          target: { did: doomed.did },
        };
        await s.authority.revoke(
          req,
          proveRevoke(doomed, req, { now: s.clock.now() })
        );
      }
      return s.backend.get(n);
    };
    const revErr = await m
      .readAt(doomedAuth, 'main', 1, 'src/f02.ts')
      .catch((e: unknown) => e);
    expect((revErr as AuthorityError).code).toBe('revoked');
    expect(evicted).toEqual([]);

    // Disk-tier cache serves across restart and recovers from on-disk rot.
    const key = LocalCacheKey.generate();
    const openCache = (svc: Service, fetched: string[], memoryBytes?: number) =>
      ObjectCache.open({
        source: (name) => {
          fetched.push(name);
          return svc.backend.get(name);
        },
        verify: verifyTrustedObject,
        ...(memoryBytes === undefined ? {} : { memoryBytes }),
        disk: { dir: cacheDir.dir, maxBytes: 16 * 1024 * 1024, cipher: key },
      });
    const readAll = async (svc: Service, cache: ObjectCache) => {
      const cm = new Migrator({
        authority: svc.authority,
        custody: svc.custody,
        backend: svc.backend,
        now: svc.clock.now,
        contentCache: cache,
      });
      const a = await reader(svc, agent, ACME);
      for (const path of Object.keys(content)) {
        expect(text(await cm.readAt(a, 'main', 1, path))).toBe(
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
    expect(warm.stats().diskHits).toBe(2 * FILES);
    await warm.close();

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
