import { Identity, ready } from '@thaddeus.run/identity';
import { FileBackend, MemoryBackend } from '@thaddeus.run/persist';
import {
  encodeRecord,
  type EncryptedObject,
  MemoryStore,
} from '@thaddeus.run/store';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { encodeBundle } from '../src/dto';
import { DEFAULT_QUOTAS, type QuotaConfig } from '../src/quotas';
import { createServer, type Server } from '../src/server';
import { createRepo, del, enc, get, grantAgent, post } from './helpers';

beforeAll(ready);
const tmp = mkdtempSync(join(tmpdir(), 'thaddeus-quotas-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const initial = Date.parse('2026-09-11T12:00:00Z');
const iso = (ms = initial) => new Date(ms).toISOString();

const fileBackend = () => new FileBackend(mkdtempSync(join(tmp, 'data-')));

async function makeObject(
  owner: Identity,
  text: string
): Promise<{
  object: EncryptedObject;
  bundle: ReturnType<typeof encodeBundle>;
}> {
  const store = new MemoryStore();
  const ref = await store.put(enc(text), owner);
  const encrypted = store.current(ref.plaintext_id)!;
  return {
    object: encrypted,
    bundle: encodeBundle([], [encrypted], [...store.caps(ref.plaintext_id)]),
  };
}

const push = (
  srv: Server,
  signer: Identity,
  name: string,
  bundle: ReturnType<typeof encodeBundle>,
  ms = initial
) =>
  post(srv, `/repos/${encodeURIComponent(name)}/push`, bundle, signer, {
    now: iso(ms),
  });

describe('server quotas', () => {
  test('invalid quota config fails closed and metrics avoid PII labels', async () => {
    for (const key of Object.keys(DEFAULT_QUOTAS)) {
      for (const value of [
        0,
        -1,
        1.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.MAX_SAFE_INTEGER,
        null,
        '1',
      ]) {
        expect(() =>
          createServer({
            backend: new MemoryBackend(),
            quotas: { [key]: value } as QuotaConfig,
          })
        ).toThrow();
      }
    }
    expect(() =>
      createServer({
        backend: new MemoryBackend(),
        quotas: null as unknown as QuotaConfig,
      })
    ).toThrow();

    const owner = Identity.create();
    const srv = createServer({
      backend: new MemoryBackend(),
      now: () => iso(),
      quotas: { maxRepositories: 1 },
    });
    await createRepo(srv, 'private-name', owner, iso());
    await createRepo(srv, 'private-over', owner, iso());
    const metrics = await (await get(srv, '/metrics')).text();
    expect(metrics).toContain(
      'thaddeus_quota_outcomes_total{outcome="repository_quota_exceeded"} 1'
    );
    expect(metrics).not.toContain(owner.did);
    expect(metrics).not.toContain('private-name');
  });

  test('repo quota enforces concurrency, multi-instance FileBackend atomicity, restart, and delete reclaim', async () => {
    const owner = Identity.create();
    const other = Identity.create();
    const b = fileBackend();
    const cfg = {
      backend: b,
      now: () => iso(),
      quotas: { maxRepositories: 2 },
    };
    let srv = createServer(cfg);
    const res = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        createRepo(srv, `repo-${i}`, owner, iso())
      )
    );
    expect(res.filter((r) => r.status === 201)).toHaveLength(2);
    expect(res.filter((r) => r.status === 403)).toHaveLength(6);
    expect(await res.find((r) => r.status === 403)!.json()).toEqual({
      code: 'repository_quota_exceeded',
      error: 'repository_quota_exceeded',
      quota: 'maxRepositories',
      limit: 2,
    });
    expect((await createRepo(srv, 'independent', other, iso())).status).toBe(
      201
    );

    srv = createServer(cfg);
    expect((await createRepo(srv, 'after-restart', owner, iso())).status).toBe(
      403
    );
    expect((await del(srv, '/repos/repo-0', other, iso())).status).toBe(403);
    expect((await del(srv, '/repos/repo-0', owner, iso())).status).toBe(200);
    expect((await createRepo(srv, 'after-delete', owner, iso())).status).toBe(
      201
    );
    expect(await b.list('repo/repo-0/')).toEqual([]);

    const sharedRoot = mkdtempSync(join(tmp, 'shared-'));
    const servers = Array.from({ length: 4 }, () =>
      createServer({
        backend: new FileBackend(sharedRoot),
        now: () => iso(),
        quotas: { maxRepositories: 1 },
      })
    );
    const multi = await Promise.all(
      servers.map((s, i) => createRepo(s, `shared-${i}`, owner, iso()))
    );
    expect(multi.map((r) => r.status).sort()).toEqual([201, 403, 403, 403]);
  });

  test('repo and object creation rate windows persist across restart and reset at exact expiry', async () => {
    const owner = Identity.create();
    const b = fileBackend();
    let time = initial;
    const cfg = {
      backend: b,
      now: () => iso(time),
      quotas: {
        repositoryCreationLimit: 1,
        objectCreationLimit: 1,
        creationWindowMs: 1_500,
      },
    };
    let srv = createServer(cfg);
    expect((await createRepo(srv, 'one', owner, iso(time))).status).toBe(201);
    expect((await del(srv, '/repos/one', owner, iso(time))).status).toBe(200);
    srv = createServer(cfg);
    time += 1_499;
    const rateLimited = await createRepo(srv, 'two', owner, iso(time));
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.headers.get('retry-after')).toBe('1');
    expect(await rateLimited.json()).toMatchObject({
      code: 'repository_creation_rate_limited',
    });
    time += 1;
    expect((await createRepo(srv, 'two', owner, iso(time))).status).toBe(201);

    const a = await makeObject(owner, 'a');
    const c = await makeObject(owner, 'c');
    const [first, second] = await Promise.all([
      push(srv, owner, 'two', a.bundle, time),
      push(srv, owner, 'two', c.bundle, time),
    ]);
    const race = [first, second];
    expect(race.map((r) => r.status).sort()).toEqual([200, 429]);
    expect(await race.find((r) => r.status === 429)!.json()).toMatchObject({
      code: 'object_creation_rate_limited',
    });
    const retry = first.status === 429 ? a.bundle : c.bundle;
    srv = createServer(cfg);
    expect((await push(srv, owner, 'two', retry, time)).status).toBe(429);
    time += 1_500;
    expect((await push(srv, owner, 'two', retry, time)).status).toBe(200);
  });

  test('object count/bytes aggregate across repos, inclusive byte cap, free duplicates, and delegate bills owner', async () => {
    const owner = Identity.create();
    const agent = Identity.create();
    const b = fileBackend();
    const first = await makeObject(owner, 'first');
    const second = await makeObject(owner, 'second');
    const exactBytes = encodeRecord(first.object).byteLength;
    const cfg = {
      backend: b,
      now: () => iso(),
      quotas: { maxObjects: 1, maxObjectBytes: exactBytes },
    };
    let srv = createServer(cfg);
    await createRepo(srv, 'a', owner, iso());
    await createRepo(srv, 'b', owner, iso());
    await grantAgent(srv, 'a', agent, owner, { now: iso() });

    expect((await push(srv, agent, 'a', first.bundle)).status).toBe(200);
    expect((await push(srv, owner, 'a', first.bundle)).status).toBe(200);
    const over = await push(srv, owner, 'b', second.bundle);
    expect(over.status).toBe(403);
    expect(await over.json()).toMatchObject({ code: 'object_quota_exceeded' });
    expect(await b.list('repo/b/obj/')).toEqual([]);

    // Agent's own repo uses agent's independent budget.
    const agentObj = await makeObject(agent, 'agent');
    await createRepo(srv, 'agent-own', agent, iso());
    expect((await push(srv, agent, 'agent-own', agentObj.bundle)).status).toBe(
      200
    );

    srv = createServer(cfg);
    expect((await push(srv, owner, 'b', second.bundle)).status).toBe(403);
    expect((await del(srv, '/repos/a', owner, iso())).status).toBe(200);
    expect((await push(srv, owner, 'b', first.bundle)).status).toBe(200);

    const b2 = new MemoryBackend();
    const smallSrv = createServer({
      backend: b2,
      now: () => iso(),
      quotas: { maxObjectBytes: exactBytes - 1 },
    });
    await createRepo(smallSrv, 'sized', owner, iso());
    const before = [...(await b2.list('repo/sized/'))].sort();
    const tooBig = await push(smallSrv, owner, 'sized', first.bundle);
    expect(tooBig.status).toBe(403);
    expect(await tooBig.json()).toMatchObject({
      code: 'object_bytes_quota_exceeded',
    });
    expect([...(await b2.list('repo/sized/'))].sort()).toEqual(before);
  });

  test('rejected multi-object bundle, failed object put, and failed genesis roll back cleanly', async () => {
    const owner = Identity.create();
    const b1 = new MemoryBackend();
    const s1 = createServer({
      backend: b1,
      now: () => iso(),
      quotas: { maxObjects: 1 },
    });
    await createRepo(s1, 'a', owner, iso());
    const o1 = await makeObject(owner, 'a');
    const o2 = await makeObject(owner, 'c');
    expect(
      (
        await push(s1, owner, 'a', {
          ...o1.bundle,
          objects: [...o1.bundle.objects, ...o2.bundle.objects],
          caps: [...o1.bundle.caps, ...o2.bundle.caps],
        })
      ).status
    ).toBe(403);
    expect(await b1.list('repo/a/obj/')).toEqual([]);
    expect((await push(s1, owner, 'a', o2.bundle)).status).toBe(200);

    class FailOnceBackend extends MemoryBackend {
      failPrefix = '';
      override async put(key: string, bytes: Uint8Array): Promise<void> {
        if (this.failPrefix !== '' && key.startsWith(this.failPrefix)) {
          this.failPrefix = '';
          throw new Error('private storage detail');
        }
        await super.put(key, bytes);
      }
    }
    const b2 = new FailOnceBackend();
    const s2 = createServer({
      backend: b2,
      now: () => iso(),
      quotas: {
        maxRepositories: 1,
        repositoryCreationLimit: 1,
        maxObjects: 1,
        objectCreationLimit: 1,
      },
    });
    b2.failPrefix = 'repo/';
    expect((await createRepo(s2, 'failed', owner, iso())).status).toBe(503);
    expect(await b2.list('repo/')).toEqual([]);
    expect((await createRepo(s2, 'a', owner, iso())).status).toBe(201);

    b2.failPrefix = 'repo/a/obj/';
    const failPush = await push(s2, owner, 'a', o1.bundle);
    expect(failPush.status).toBe(503);
    expect(await failPush.text()).not.toContain('private');
    expect(await b2.list('repo/a/obj/')).toEqual([]);
    expect((await push(s2, owner, 'a', o1.bundle)).status).toBe(200);
  });

  test('interrupted commit journal replays on restart and corrupt quota records fail closed', async () => {
    class InterruptedBackend extends MemoryBackend {
      interrupted = false;
      override async put(key: string, bytes: Uint8Array): Promise<void> {
        if (this.interrupted && key.startsWith('repo/a/obj/')) {
          throw new Error('storage went offline');
        }
        if (
          this.interrupted &&
          key === 'quota/v1/journal' &&
          (await this.get(key)) !== undefined
        ) {
          throw new Error('cannot publish rollback while offline');
        }
        await super.put(key, bytes);
      }
    }
    const b = new InterruptedBackend();
    const owner = Identity.create();
    const cfg = { backend: b, now: () => iso(), quotas: { maxObjects: 1 } };
    const first = createServer(cfg);
    await createRepo(first, 'a', owner, iso());
    const item = await makeObject(owner, 'interrupted');
    b.interrupted = true;
    expect((await push(first, owner, 'a', item.bundle)).status).toBe(503);
    expect(await b.get('quota/v1/journal')).toBeDefined();
    expect(await (await get(first, '/metrics')).text()).toContain(
      'thaddeus_quota_outcomes_total{outcome="quota_storage_unavailable"} 1'
    );

    b.interrupted = false;
    const restarted = createServer(cfg);
    expect((await get(restarted, '/repos')).status).toBe(200);
    expect(await b.get('quota/v1/journal')).toBeUndefined();
    expect(await b.get(`repo/a/obj/${item.object.id}`)).toBeDefined();
    const another = await makeObject(owner, 'another');
    expect((await push(restarted, owner, 'a', another.bundle)).status).toBe(
      403
    );
    expect((await del(restarted, '/repos/a', owner, iso())).status).toBe(200);
    await createRepo(restarted, 'b', owner, iso());
    expect((await push(restarted, owner, 'b', another.bundle)).status).toBe(
      200
    );

    const [ownerKey] = await b.list('quota/v1/owner/');
    await b.put(ownerKey, encodeRecord({ repositories: -1 }));
    const corrupt = await createRepo(restarted, 'after-corrupt', owner, iso());
    expect(corrupt.status).toBe(503);
    expect(await corrupt.json()).toEqual({
      code: 'quota_storage_unavailable',
      error: 'quota_storage_unavailable',
    });
    expect(await b.get('repo/after-corrupt/meta/repo')).toBeUndefined();
  });

  test('cold reads recover legacy recalls durably whether or not the object was written', async () => {
    for (const alreadyWritten of [false, true]) {
      const owner = Identity.create();
      const b = fileBackend();
      const cfg = {
        backend: b,
        now: () => iso(),
        quotas: { maxObjects: 1, objectCreationLimit: 1 },
      };
      expect(
        (await createRepo(createServer(cfg), 'recall', owner, iso())).status
      ).toBe(201);
      const store = new MemoryStore();
      const ref = await store.put(enc('recovered'), owner);
      const encrypted = store.current(ref.plaintext_id)!;
      const caps = [...store.caps(ref.plaintext_id)];
      if (alreadyWritten) {
        await b.put(`repo/recall/obj/${encrypted.id}`, encodeRecord(encrypted));
      }
      await b.put(
        `repo/recall/recall/${ref.plaintext_id}`,
        encodeRecord({
          phase: 'prepared',
          recall: { object: encrypted, caps, pending: [] },
        })
      );
      for (const key of await b.list('quota/v1/')) await b.delete(key);

      for (let restart = 0; restart < 2; restart++) {
        const srv = createServer(cfg);
        expect((await get(srv, '/repos/recall/views/main')).status).toBe(200);
        expect(await b.get(`repo/recall/obj/${encrypted.id}`)).toBeDefined();
        expect(
          await b.get(`repo/recall/recall/${ref.plaintext_id}`)
        ).toBeUndefined();
        expect(
          (
            await push(
              srv,
              owner,
              'recall',
              encodeBundle([], [encrypted], caps)
            )
          ).status
        ).toBe(200);
        const denied = await push(
          srv,
          owner,
          'recall',
          (await makeObject(owner, 'extra')).bundle
        );
        expect(denied.status).toBe(403);
        expect(await denied.json()).toMatchObject({
          code: 'object_quota_exceeded',
        });
      }
    }
  });

  test('legacy flat adoption, inspection budget cap, and cold-scan short-circuit for exhausted owners', async () => {
    const root = mkdtempSync(join(tmp, 'legacy-'));
    const owner = Identity.create();
    writeFileSync(
      join(root, encodeURIComponent('repo/legacy/meta/repo')),
      encodeRecord({ owner: owner.did })
    );
    const fb = new FileBackend(root);
    const legacySrv = createServer({
      backend: fb,
      now: () => iso(),
      quotas: { maxRepositories: 1 },
    });
    expect((await createRepo(legacySrv, 'over', owner, iso())).status).toBe(
      403
    );
    await fb.put('repo/legacy/meta/repo', encodeRecord({ owner: owner.did }));
    expect(readdirSync(root)).not.toContain(
      encodeURIComponent('repo/legacy/meta/repo')
    );
    expect(readdirSync(join(root, '.records-v1')).length).toBeGreaterThan(0);
    expect((await del(legacySrv, '/repos/legacy', owner, iso())).status).toBe(
      200
    );
    expect((await createRepo(legacySrv, 'over', owner, iso())).status).toBe(
      201
    );

    class EndlessBackend extends MemoryBackend {
      inspected = 0;
      override async openScan(prefix: string) {
        if (prefix !== 'repo/') return super.openScan(prefix);
        return {
          read: (budget: number) => {
            this.inspected += budget;
            return Promise.resolve({ keys: [], done: false });
          },
          close: () => Promise.resolve(),
        };
      }
    }
    const endless = new EndlessBackend();
    const bounded = createServer({ backend: endless, now: () => iso() });
    expect((await createRepo(bounded, 'bounded', owner, iso())).status).toBe(
      503
    );
    expect(endless.inspected).toBe(100_000);
    expect(await endless.get('repo/bounded/meta/repo')).toBeUndefined();

    class GuardedBackend extends MemoryBackend {
      guard = false;
      override async list(prefix: string): Promise<readonly string[]> {
        if (this.guard && prefix === 'repo/a/obj/') {
          throw new Error('cold object allocation must not start');
        }
        return super.list(prefix);
      }
    }
    const gb = new GuardedBackend();
    const cfg = { backend: gb, now: () => iso(), quotas: { maxObjects: 1 } };
    const warm = createServer(cfg);
    await createRepo(warm, 'a', owner, iso());
    await push(warm, owner, 'a', (await makeObject(owner, 'first')).bundle);
    gb.guard = true;
    const cold = createServer(cfg);
    const denied = await push(
      cold,
      owner,
      'a',
      (await makeObject(owner, 'over')).bundle
    );
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({
      code: 'object_quota_exceeded',
    });
  });

  test('deletion races return 404 without Retry-After and nested prefixes are preserved with bounded reads', async () => {
    for (const mutation of ['push', 'revoke'] as const) {
      class PausedBackend extends MemoryBackend {
        pause?: () => Promise<void>;
        override async get(key: string): Promise<Uint8Array | undefined> {
          const bytes = await super.get(key);
          if (key === 'repo/race/meta/repo' && this.pause !== undefined) {
            const p = this.pause;
            this.pause = undefined;
            await p();
          }
          return bytes;
        }
      }
      const b = new PausedBackend();
      const owner = Identity.create();
      const srv = createServer({ backend: b, now: () => iso() });
      await createRepo(srv, 'race', owner, iso());
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      b.pause = async () => {
        entered.resolve();
        await resume.promise;
      };
      const pending = post(
        srv,
        `/repos/race/${mutation}`,
        mutation === 'push'
          ? encodeBundle([], [], [])
          : { agent: Identity.create().did },
        owner,
        { now: iso() }
      );
      await entered.promise;
      expect((await del(srv, '/repos/race', owner, iso())).status).toBe(200);
      resume.resolve();
      const res = await pending;
      expect(res.status).toBe(404);
      expect(res.headers.get('retry-after')).toBeNull();
      expect(await b.list('repo/race/')).toEqual([]);
    }

    class ObservedBackend extends MemoryBackend {
      nestedReads = 0;
      override async get(key: string): Promise<Uint8Array | undefined> {
        if (key === 'repo/parent/child/meta/repo') this.nestedReads++;
        return super.get(key);
      }
    }
    const b = new ObservedBackend();
    const owner = Identity.create();
    const other = Identity.create();
    const srv = createServer({
      backend: b,
      now: () => iso(),
      quotas: { maxRepositories: 1, maxObjects: 1 },
    });
    await createRepo(srv, 'parent', owner, iso());
    await createRepo(srv, 'parent/child', other, iso());
    await push(
      srv,
      other,
      'parent/child',
      (await makeObject(other, 'c')).bundle
    );
    for (let i = 0; i < 100; i++) {
      await b.put(`repo/parent/child/meta/example/${i}`, encodeRecord(i));
    }
    const childKeys = [...(await b.list('repo/parent/child/'))].sort();
    b.nestedReads = 0;
    expect((await del(srv, '/repos/parent', owner, iso())).status).toBe(200);
    expect(b.nestedReads).toBeLessThanOrEqual(2);
    expect([...(await b.list('repo/parent/child/'))].sort()).toEqual(childKeys);
    expect((await createRepo(srv, 'replacement', owner, iso())).status).toBe(
      201
    );
    expect((await createRepo(srv, 'still-over', other, iso())).status).toBe(
      403
    );
  });

  test('bounded repo and registry caches evict cursors and unauthorized lookups cleanly', async () => {
    class ObservedBackend extends MemoryBackend {
      firstLoads = 0;
      override async list(prefix: string): Promise<readonly string[]> {
        if (prefix === 'repo/cache-0/grant/') this.firstLoads++;
        return super.list(prefix);
      }
    }
    const b = new ObservedBackend();
    const owner = Identity.create();
    const stranger = Identity.create();
    const cfg = {
      backend: b,
      now: () => iso(),
      quotas: { maxRepositories: 200, repositoryCreationLimit: 200 },
      defaultPageSize: 1,
      maxPageSize: 1,
    };
    const writer = createServer(cfg);
    for (let i = 0; i < 130; i++) {
      expect(
        (await createRepo(writer, `cache-${i}`, owner, iso())).status
      ).toBe(201);
    }

    const reader = createServer(cfg);
    const { nextCursor } = (await (
      await get(reader, '/repos/cache-0/views')
    ).json()) as { nextCursor: string };
    expect(nextCursor).toBeString();
    for (let i = 1; i < 130; i++) {
      expect((await get(reader, `/repos/cache-${i}/views/main`)).status).toBe(
        200
      );
    }
    const stale = await get(
      reader,
      `/repos/cache-0/views?cursor=${nextCursor}`
    );
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({
      code: 'pagination_snapshot_changed',
    });

    b.firstLoads = 0;
    const authSrv = createServer(cfg);
    const empty = encodeBundle([], [], []);
    for (let i = 0; i < 130; i++) {
      expect((await push(authSrv, stranger, `cache-${i}`, empty)).status).toBe(
        403
      );
    }
    expect(b.firstLoads).toBe(1);
    expect((await push(authSrv, stranger, 'cache-0', empty)).status).toBe(403);
    expect(b.firstLoads).toBe(2);

    await Promise.all([reader.close(), writer.close(), authSrv.close()]);
  });
});
