import { signDelegation, SPEND_UNIT } from '@thaddeus.run/agent';
import { Identity, ready } from '@thaddeus.run/identity';
import { copyBackend, MemoryBackend } from '@thaddeus.run/persist';
import {
  BackendError,
  encodeRecord,
  type ExpectedValue,
  MemoryStore,
  type PutIfResult,
  scoped,
} from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';

import {
  type Bundle,
  decodeBundle,
  decodeDelegation,
  encodeDelegation,
} from '../src/dto';
import type { RepoPolicyRecord } from '../src/index';
import { normalizeRepoPolicy } from '../src/repo-policy';
import { createServer, type Server } from '../src/server';
import {
  commitLocal,
  createRepo,
  enc,
  expectRejects,
  get,
  grantAgent,
  json,
  land,
  landBody,
  post,
  push,
  signedReq,
} from './helpers';

beforeAll(ready);

interface LandResult {
  landed: boolean;
  reason?: string;
}

class FailFirstLandWrite extends MemoryBackend {
  #failed = false;
  failure?: 'meter-write' | 'meter-reply' | 'head-reply';
  override async putIfAbsent(key: string, bytes: Uint8Array): Promise<boolean> {
    if (
      this.failure === 'head-reply' &&
      !this.#failed &&
      key.includes('/head/')
    ) {
      this.#failed = true;
      await super.putIfAbsent(key, bytes);
      throw new Error(`injected ${this.failure} failure`);
    }
    return super.putIfAbsent(key, bytes);
  }
  override async putIf(
    key: string,
    bytes: Uint8Array,
    expected: ExpectedValue
  ): Promise<PutIfResult> {
    if (
      this.failure !== undefined &&
      this.failure !== 'head-reply' &&
      !this.#failed &&
      key.includes('/budget/v1/') &&
      key.endsWith('/state')
    ) {
      this.#failed = true;
      if (this.failure === 'meter-write') {
        throw new BackendError('unavailable', 'injected meter-write failure');
      }
      await super.putIf(key, bytes, expected);
      throw new Error('injected meter-reply failure');
    }
    return super.putIf(key, bytes, expected);
  }
}

const defaultPolicy = (): RepoPolicyRecord => ({
  version: 1,
  restrictPaths: [],
  standingQueries: [],
  requireVerifiedProvenance: false,
  requirePassingChecks: null,
  release: { creators: 'owner', allow: [] },
});

async function pushAndLand(
  srv: Server,
  repo: string,
  change: Awaited<ReturnType<typeof commitLocal>>,
  signer: Identity,
  owner: Identity = signer
): Promise<LandResult> {
  expect(
    (await post(srv, `/repos/${repo}/push`, change.bundle, signer)).status
  ).toBe(200);
  const res = await post(
    srv,
    `/repos/${repo}/land`,
    await landBody(srv.fetch, repo, change.heads, owner),
    owner
  );
  expect(res.status).toBe(200);
  return (await res.json()) as LandResult;
}

describe('multi-writer enforcement and repo policy', () => {
  test('a basic backend can land owner changes but refuses delegation', async () => {
    const memory = new MemoryBackend();
    const backend = {
      get: memory.get.bind(memory),
      put: memory.put.bind(memory),
      list: memory.list.bind(memory),
      openScan: memory.openScan.bind(memory),
      delete: memory.delete.bind(memory),
      consumeNonce: memory.consumeNonce.bind(memory),
    };
    const srv = createServer({ backend });
    const owner = Identity.create();
    await createRepo(srv, 'r', owner);
    // CLI push first lists members to wrap the content keys.
    expect(await json(get(srv, '/repos/r/grants'))).toMatchObject({
      grants: [],
      nextCursor: null,
    });
    const agent = Identity.create();
    const legacy = signDelegation(
      { agent: agent.did, paths: ['**'], maxChanges: 3, maxSpend: 3 },
      owner
    );
    await memory.put(`repo/r/grant/${agent.did}`, encodeRecord(legacy));
    expect(await json(get(srv, '/repos/r/grants'))).toMatchObject({
      grants: [encodeDelegation(legacy)],
    });
    const delegated = await commitLocal(agent, 'delegated');
    expect(
      (await post(srv, '/repos/r/push', delegated.bundle, agent)).status
    ).toBe(503);
    const change = await commitLocal(owner, 'owned');
    expect((await pushAndLand(srv, 'r', change, owner)).landed).toBe(true);
    const peer = createServer({ backend });
    const pulled = await get(peer, '/repos/r/pull?view=main');
    expect(
      decodeBundle((await pulled.json()) as Bundle).ops.map((op) => op.id)
    ).toEqual(change.heads);
    const grant = await grantAgent(peer, 'r', agent, owner);
    expect(grant.status).toBe(503);
    expect(await grant.json()).toMatchObject({
      code: 'budget_storage_unavailable',
    });
    expect(
      (await post(peer, '/repos/r/revoke', { agent: agent.did }, owner)).status
    ).toBe(200);
    expect(
      await json(get(createServer({ backend }), '/repos/r/grants'))
    ).toMatchObject({ grants: [] });
  });

  test('delegate scope, cold-cache revoke race, and post-revoke denial', async () => {
    const owner = Identity.create();
    const agent = Identity.create();
    const backend = new MemoryBackend();
    const srv = createServer({ backend });
    await createRepo(srv, 'r', owner);
    await grantAgent(srv, 'r', agent, owner, { paths: ['src/**'] });

    expect(
      (
        await pushAndLand(
          srv,
          'r',
          await commitLocal(agent, 'src/x.rs'),
          agent,
          owner
        )
      ).landed
    ).toBe(true);

    const blocked = await pushAndLand(
      srv,
      'r',
      await commitLocal(agent, 'docs/y.md'),
      agent,
      owner
    );
    expect(blocked.landed).toBe(false);
    expect(blocked.reason?.toLowerCase()).toContain('scope');

    const racing = await commitLocal(agent, 'src/race.rs');
    await post(srv, '/repos/r/push', racing.bundle, agent);

    // Cold-cache concurrent revoke and land must serialize coherently.
    const cold = createServer({ backend });
    const concurrentLand = await landBody(cold.fetch, 'r', racing.heads, owner);
    const [revokeRes, landRes] = await Promise.all([
      post(cold, '/repos/r/revoke', { agent: agent.did }, owner),
      post(cold, '/repos/r/land', concurrentLand, owner),
    ]);
    expect(revokeRes.status).toBe(200);
    expect(landRes.status).toBe(200);
    expect(typeof ((await landRes.json()) as LandResult).landed).toBe(
      'boolean'
    );

    const after = await post(
      cold,
      '/repos/r/land',
      await landBody(cold.fetch, 'r', racing.heads, owner),
      owner
    );
    expect(((await after.json()) as LandResult).landed).toBe(false);
    expect(
      (
        await post(
          cold,
          '/repos/r/push',
          (
            await commitLocal(agent, 'src/z.rs')
          ).bundle,
          agent
        )
      ).status
    ).toBe(403);
  });

  test('durable maxChanges budget survives restart and recovers failed meter-delta writes', async () => {
    const lostReply = new FailFirstLandWrite();
    for (const backend of [new MemoryBackend(), lostReply]) {
      const owner = Identity.create();
      const agent = Identity.create();
      const srv = createServer({ backend });
      await createRepo(srv, 'r', owner);
      await grantAgent(srv, 'r', agent, owner, { maxChanges: 1 });
      if (backend === lostReply) lostReply.failure = 'meter-reply';

      expect(
        (
          await pushAndLand(
            srv,
            'r',
            await commitLocal(agent, 'a.txt'),
            agent,
            owner
          )
        ).landed
      ).toBe(true);

      const srv2 = createServer({ backend });
      const over = await pushAndLand(
        srv2,
        'r',
        await commitLocal(agent, 'b.txt'),
        agent,
        owner
      );
      expect(over.landed).toBe(false);
      expect(over.reason?.toLowerCase()).toContain('budget');
    }
  });

  test('THA-25: maxSpend counts a batch once across retry and restart', async () => {
    for (const failure of [
      'meter-write',
      'meter-reply',
      'head-reply',
    ] as const) {
      const owner = Identity.create();
      const agent = Identity.create();
      const backend = new FailFirstLandWrite();
      const srv = createServer({ backend });
      await createRepo(srv, 'r', owner);
      await grantAgent(srv, 'r', agent, owner, { maxSpend: 2 });
      backend.failure = failure;
      const upload = async (path: string) => {
        const { bundle, heads } = await commitLocal(agent, path);
        expect((await push(srv, 'r', bundle, agent)).status).toBe(200);
        return heads;
      };
      const batch = [...(await upload('a')), ...(await upload('b'))];
      const submit = (heads: string[]) => land(srv, 'r', heads, owner);
      if (failure === 'head-reply') {
        await expectRejects(submit(batch));
      } else if (failure === 'meter-write') {
        // Storage unavailable fails closed with 503; retry succeeds cleanly.
        const failed = await submit(batch);
        expect(failed.status).toBe(503);
        expect((await failed.json()) as Record<string, unknown>).toMatchObject({
          code: 'budget_storage_unavailable',
        });
        expect(await json(submit(batch))).toMatchObject({ landed: true });
      } else {
        expect(await json(submit(batch))).toMatchObject({ landed: true });
      }
      expect(await json(submit(batch))).toMatchObject({
        code: 'nothing_to_land',
      });
      expect(await json(submit(await upload('c')))).toMatchObject({
        landed: true,
      });
      const last = await upload('d');
      for (const server of [srv, createServer({ backend })]) {
        expect(await json(land(server, 'r', last, owner))).toMatchObject({
          landed: false,
          code: 'delegation_denied',
          reason: `agent ${agent.did} is over its spend budget`,
        });
      }
    }
  });

  test('THA-116: only the winning signed successor spends allowance across replicas', async () => {
    const backend = new MemoryBackend();
    const owner = Identity.create();
    const agent = Identity.create();
    const srv = createServer({ backend });
    await createRepo(srv, 'r', owner);
    await grantAgent(srv, 'r', agent, owner, {
      maxChanges: 2,
      maxSpend: 2,
      maxChangesPerHour: 2,
    });
    const changes = [
      await commitLocal(agent, 'a'),
      await commitLocal(agent, 'b'),
    ];
    for (const c of changes)
      expect((await push(srv, 'r', c.bundle, agent)).status).toBe(200);
    const peer = createServer({ backend });
    const bodies = await Promise.all(
      [srv, peer].map((server, i) =>
        landBody(server.fetch, 'r', changes[i].heads, owner)
      )
    );
    const replies = await Promise.all(
      [srv, peer].map((server, i) =>
        post(server, '/repos/r/land', bodies[i], owner)
      )
    );
    expect(replies.map((r) => r.status).sort((a, b) => a - b)).toEqual([
      200, 409,
    ]);
    const fresh = createServer({ backend });
    const path = `/repos/r/grants/${encodeURIComponent(agent.did)}/budget`;
    expect(
      await json(fresh.fetch(signedReq('GET', path, owner)))
    ).toMatchObject({
      used: { lifetimeChanges: 1, lifetimeSpend: 1, windowChanges: 1 },
    });
    expect(
      await json(
        land(
          fresh,
          'r',
          changes[replies.findIndex((r) => r.status === 409)].heads,
          owner
        )
      )
    ).toMatchObject({ landed: true });
  });

  test('THA-116: a peer upload and land during cold open is pullable immediately', async () => {
    const backend = new MemoryBackend();
    const writer = createServer({ backend });
    const owner = Identity.create();
    const agent = Identity.create();
    await createRepo(writer, 'r', owner);
    await grantAgent(writer, 'r', agent, owner);
    const change = await commitLocal(agent, 'a', { content: 'peer upload' });
    // Separate backend handles keep the two servers' local quota locks independent.
    let published = false;
    const reader = createServer({
      backend: {
        ...scoped(backend, ''),
        consumeNonce: backend.consumeNonce.bind(backend),
        async list(prefix) {
          if (!published && prefix.endsWith('/land-effects/')) {
            published = true;
            expect(
              (await pushAndLand(writer, 'r', change, agent, owner)).landed
            ).toBe(true);
          }
          return backend.list(prefix);
        },
      },
    });
    expect(await json(get(reader, '/repos/r/views/main'))).toMatchObject({
      head: { version: 1 },
    });
    const pull = await get(reader, '/repos/r/pull?view=main');
    expect(pull.status).toBe(200);
    const { ops, objects, caps } = decodeBundle((await pull.json()) as Bundle);
    expect(ops.map((op) => op.id)).toEqual(change.heads);
    const store = new MemoryStore();
    await store.ingest(objects[0], caps);
    expect(await store.get(ops[0].payload!, agent)).toEqual(enc('peer upload'));
  });

  test('THA-116: an interrupted head write restores allowance before a different successor', async () => {
    class CatchingUp extends MemoryBackend {
      finishHead?: () => Promise<boolean>;
      override async list(prefix: string) {
        if (prefix.endsWith('/land-effects/')) await this.finishHead?.();
        return super.list(prefix);
      }
    }
    const catchingUp = new CatchingUp();
    const beforeHead = new MemoryBackend();
    const beforePublication = new MemoryBackend();
    class Interrupted extends MemoryBackend {
      fail = false;
      override async putIf(
        key: string,
        bytes: Uint8Array,
        expected: ExpectedValue
      ) {
        if (
          this.fail &&
          key.includes('/land-effects/') &&
          'version' in expected
        ) {
          await copyBackend(this, beforePublication);
        }
        return super.putIf(key, bytes, expected);
      }
      override async putIfAbsent(key: string, bytes: Uint8Array) {
        if (this.fail && key.includes('/head/')) {
          this.fail = false;
          await copyBackend(this, beforeHead);
          await copyBackend(this, catchingUp);
          catchingUp.finishHead = () => catchingUp.putIfAbsent(key, bytes);
          throw new BackendError('unavailable', 'head write failed');
        }
        return super.putIfAbsent(key, bytes);
      }
    }
    const backend = new Interrupted();
    const owner = Identity.create();
    const agent = Identity.create();
    const srv = createServer({ backend });
    await createRepo(srv, 'r', owner);
    await grantAgent(srv, 'r', agent, owner, { maxSpend: 1 });
    const change = await commitLocal(agent, 'a');
    await push(srv, 'r', change.bundle, agent);
    backend.fail = true;
    await expectRejects(land(srv, 'r', change.heads, owner), BackendError);
    // Cold opens on the two crash snapshots must cancel an incomplete
    // reservation but finish the fully authorized publication exactly once.
    const later = new Date(Date.now() + 61_000).toISOString();
    for (const [snapshot, version] of [
      [beforePublication, 0],
      [beforeHead, 1],
      [catchingUp, 1],
    ] as const) {
      const recovered = createServer({
        backend: snapshot,
        now: () => (snapshot === catchingUp ? new Date().toISOString() : later),
      });
      expect(await json(get(recovered, '/repos/r/views/main'))).toMatchObject({
        head: { version },
      });
      const path = `/repos/r/grants/${encodeURIComponent(agent.did)}/budget`;
      expect(
        await json(
          recovered.fetch(signedReq('GET', path, owner, undefined, later))
        )
      ).toMatchObject({ used: { lifetimeSpend: version } });
      if (version === 0)
        expect(
          await json(land(recovered, 'r', change.heads, owner, {}, later))
        ).toMatchObject({ landed: true });
    }
    const fresh = createServer({ backend });
    expect(
      (await pushAndLand(fresh, 'r', await commitLocal(owner, 'other'), owner))
        .landed
    ).toBe(true);
    expect(await json(land(fresh, 'r', change.heads, owner))).toMatchObject({
      landed: true,
    });
  });

  test.each([false, true])(
    'THA-116: late write after timeout with expired=%s',
    async (expired) => {
      let now = Date.now();
      const clock = () => new Date(now).toISOString();
      class Late extends MemoryBackend {
        timeout = false;
        complete?: () => Promise<boolean>;
        override async putIfAbsent(key: string, bytes: Uint8Array) {
          if (this.timeout && key.includes('/head/')) {
            this.timeout = false;
            this.complete = () => super.putIfAbsent(key, bytes);
            if (expired) now += 1_000;
            throw new Error('head write timed out');
          }
          return super.putIfAbsent(key, bytes);
        }
      }
      const backend = new Late();
      const srv = createServer({ backend, now: clock });
      const owner = Identity.create();
      const agent = Identity.create();
      await createRepo(srv, 'r', owner);
      const grant = signDelegation(
        {
          agent: agent.did,
          paths: ['**'],
          maxChanges: 1,
          maxSpend: 1,
          not_after: new Date(now + 1000).toISOString(),
        },
        owner
      );
      await post(
        srv,
        '/repos/r/grants',
        { delegation: encodeDelegation(grant) },
        owner
      );
      const change = await commitLocal(agent, 'late');
      await push(srv, 'r', change.bundle, agent);
      backend.timeout = true;
      await expectRejects(land(srv, 'r', change.heads, owner));
      expect(await backend.complete!()).toBe(false);
      const fresh = createServer({ backend, now: clock });
      expect(await json(get(fresh, '/repos/r/views/main'))).toMatchObject({
        head: { version: expired ? 0 : 1 },
      });
      const path = `/repos/r/grants/${encodeURIComponent(agent.did)}/budget`;
      expect(
        await json(fresh.fetch(signedReq('GET', path, owner)))
      ).toMatchObject({
        used: {
          lifetimeChanges: expired ? 0 : 1,
          lifetimeSpend: expired ? 0 : 1,
        },
      });
      if (expired) {
        await grantAgent(fresh, 'r', agent, owner, {
          maxSpend: 1,
          now: clock(),
        });
        expect(
          await json(land(fresh, 'r', change.heads, owner, {}, clock()))
        ).toMatchObject({ landed: true });
        const reopened = createServer({ backend, now: clock });
        expect(await json(get(reopened, '/repos/r/views/main'))).toMatchObject({
          head: { version: 1 },
        });
        expect(
          await json(
            reopened.fetch(signedReq('GET', path, owner, undefined, clock()))
          )
        ).toMatchObject({ used: { lifetimeSpend: 1 } });
      }
    }
  );

  test('THA-116: failed journal writes and recovery return 503, and a refused batch refunds both authors', async () => {
    class Interrupted extends MemoryBackend {
      fault?: 'journal' | 'recovery' | 'second';
      charges = 0;
      override async list(prefix: string) {
        if (this.fault === 'recovery' && prefix.includes('/land-effects/'))
          throw new Error('outbox unavailable');
        return super.list(prefix);
      }
      override async putIf(
        key: string,
        bytes: Uint8Array,
        expected: ExpectedValue
      ) {
        if (this.fault === 'journal' && key.includes('/land-effects/'))
          throw new Error('outbox unavailable');
        const result = await super.putIf(key, bytes, expected);
        if (
          this.fault === 'second' &&
          key.endsWith('/state') &&
          ++this.charges === 2
        ) {
          this.failRead = true;
          throw new Error('lost charge response');
        }
        return result;
      }
      failRead = false;
      override async getVersioned(key: string) {
        if (this.failRead && key.endsWith('/state')) {
          this.failRead = false;
          throw new Error('charge readback failed');
        }
        return super.getVersioned(key);
      }
    }
    const backend = new Interrupted();
    const srv = createServer({ backend });
    const owner = Identity.create();
    await createRepo(srv, 'r', owner);
    const agents = [Identity.create(), Identity.create()];
    const heads: string[] = [];
    for (const agent of agents) {
      await grantAgent(srv, 'r', agent, owner, { maxSpend: 1 });
      const change = await commitLocal(agent, String(heads.length));
      await push(srv, 'r', change.bundle, agent);
      heads.push(...change.heads);
    }
    const body = await landBody(srv.fetch, 'r', heads, owner);
    for (const fault of ['journal', 'second', 'recovery'] as const) {
      backend.fault = fault;
      const response = await post(srv, '/repos/r/land', body, owner);
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        code: 'budget_storage_unavailable',
      });
    }
    const fresh = createServer({ backend });
    expect((await get(fresh, '/repos/r/views/main')).status).toBe(503);
    backend.fault = undefined;
    for (const agent of agents) {
      const path = `/repos/r/grants/${encodeURIComponent(agent.did)}/budget`;
      expect(
        await json(fresh.fetch(signedReq('GET', path, owner)))
      ).toMatchObject({
        used: { lifetimeChanges: 0, lifetimeSpend: 0, windowChanges: 0 },
      });
    }
    expect(await json(post(fresh, '/repos/r/land', body, owner))).toMatchObject(
      { landed: true }
    );
    for (const agent of agents) {
      const path = `/repos/r/grants/${encodeURIComponent(agent.did)}/budget`;
      expect(
        await json(fresh.fetch(signedReq('GET', path, owner)))
      ).toMatchObject({
        used: { lifetimeChanges: 1, lifetimeSpend: 1, windowChanges: 1 },
      });
    }
  });

  test.each(['preflight', 'reservation', 'charged', 'journal', 'dispatch'])(
    'THA-116: expiry at %s blocks publication',
    async (stage) => {
      let now = Date.parse('2026-12-20T12:00:00Z');
      const clock = () => new Date(now).toISOString();
      const interrupted = new MemoryBackend();
      class Delayed extends MemoryBackend {
        delay = false;
        reserving = false;
        override async putIf(
          key: string,
          bytes: Uint8Array,
          expected: ExpectedValue
        ) {
          if (key.includes('/land-effects/')) this.reserving = true;
          const stalled =
            this.delay &&
            key.includes('/land-effects/') &&
            ((stage === 'journal' && 'absent' in expected) ||
              (stage === 'dispatch' && 'version' in expected));
          if (stalled) {
            this.delay = false;
            now += 1000;
          }
          const result = await super.putIf(key, bytes, expected);
          if (stalled) await copyBackend(this, interrupted);
          if (this.delay && stage === 'charged' && key.endsWith('/state')) {
            this.delay = false;
            now += 1000;
          }
          return result;
        }
        override async getVersioned(key: string) {
          const value = await super.getVersioned(key);
          if (
            this.delay &&
            key.endsWith('/state') &&
            ((stage === 'preflight' && !this.reserving) ||
              (stage === 'reservation' && this.reserving))
          ) {
            this.delay = false;
            now += 1000;
          }
          return value;
        }
      }
      const backend = new Delayed();
      const owner = Identity.create();
      const agent = Identity.create();
      const srv = createServer({ backend, now: clock });
      await createRepo(srv, 'r', owner, clock());
      const delegation = signDelegation(
        {
          agent: agent.did,
          paths: ['**'],
          maxChanges: 1,
          maxSpend: 1,
          not_after: new Date(now + 1000).toISOString(),
        },
        owner
      );
      await post(
        srv,
        '/repos/r/grants',
        { delegation: encodeDelegation(delegation) },
        owner,
        clock()
      );
      const change = await commitLocal(agent, 'a');
      expect((await push(srv, 'r', change.bundle, agent, clock())).status).toBe(
        200
      );
      backend.delay = true;
      expect(
        await json(land(srv, 'r', change.heads, owner, {}, clock()))
      ).toMatchObject({ landed: false, budgetCode: 'expired' });
      const path = `/repos/r/grants/${encodeURIComponent(agent.did)}/budget`;
      expect(
        await json(srv.fetch(signedReq('GET', path, owner, undefined, clock())))
      ).toMatchObject({
        used: { lifetimeSpend: 0 },
        checkpoint: {
          seq: stage === 'charged' || stage === 'dispatch' ? 2 : 0,
        },
      });
      if (stage === 'journal' || stage === 'dispatch') {
        now += 61_000;
        const cold = createServer({ backend: interrupted, now: clock });
        expect(await json(get(cold, '/repos/r/views/main'))).toMatchObject({
          head: { version: 0 },
        });
        expect(
          await json(
            cold.fetch(signedReq('GET', path, owner, undefined, clock()))
          )
        ).toMatchObject({
          used: { lifetimeSpend: 0 },
        });
      }
    }
  );

  test('THA-116: bounded grant pages include an activated replacement after a failed projection', async () => {
    class Counting extends MemoryBackend {
      reads = 0;
      interrupt?: 'activation' | 'projection';
      override async putIf(
        key: string,
        bytes: Uint8Array,
        expected: ExpectedValue
      ) {
        if (this.interrupt === 'activation' && key.endsWith('/state'))
          this.interrupt = 'projection';
        if (this.interrupt === 'projection' && key.includes('/grant/'))
          throw new Error('interrupted grant projection');
        return super.putIf(key, bytes, expected);
      }
      override async getVersioned(key: string) {
        if (key.endsWith('/state')) this.reads++;
        return super.getVersioned(key);
      }
    }
    const backend = new Counting();
    const srv = createServer({ backend });
    const owner = Identity.create();
    await createRepo(srv, 'r', owner);
    for (let i = 0; i < 3; i++)
      await grantAgent(srv, 'r', Identity.create(), owner);
    const agent = Identity.create();
    await grantAgent(srv, 'r', agent, owner);
    backend.interrupt = 'activation';
    expect(
      (await grantAgent(srv, 'r', agent, owner, { maxSpend: 1 })).status
    ).toBe(503);
    const fresh = createServer({ backend });
    let cursor: string | null = null;
    const seen = new Map<string, number>();
    do {
      backend.reads = 0;
      const page: { grants: string[]; nextCursor: string | null } = await json(
        get(
          fresh,
          '/repos/r/grants?limit=1' +
            (cursor === null ? '' : '&cursor=' + cursor)
        )
      );
      expect(backend.reads).toBeLessThanOrEqual(1);
      for (const grant of page.grants.map(decodeDelegation))
        seen.set(grant.agent, grant.maxSpend);
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(seen.get(agent.did)).toBe(1);
    expect(seen.size).toBe(4);
  });

  test('THA-116: rolling hourly rate window survives restart and reopens after one hour', async () => {
    const owner = Identity.create();
    const agent = Identity.create();
    const backend = new MemoryBackend();
    let nowMs = Date.parse('2026-12-20T12:00:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const srv = createServer({ backend, now: clock });
    await createRepo(srv, 'r', owner, clock());
    await grantAgent(srv, 'r', agent, owner, {
      maxChangesPerHour: 1,
      now: clock(),
    });

    const first = await commitLocal(agent, 'a.txt');
    expect(
      (await post(srv, '/repos/r/push', first.bundle, agent, clock())).status
    ).toBe(200);
    expect(
      await json(
        post(
          srv,
          '/repos/r/land',
          await landBody(srv.fetch, 'r', first.heads, owner),
          owner,
          clock()
        )
      )
    ).toMatchObject({ landed: true });

    // Fresh server after restart still enforces the active rolling window.
    const srv2 = createServer({ backend, now: clock });
    const second = await commitLocal(agent, 'b.txt');
    expect(
      (await post(srv2, '/repos/r/push', second.bundle, agent, clock())).status
    ).toBe(200);
    expect(
      await json(
        post(
          srv2,
          '/repos/r/land',
          await landBody(srv2.fetch, 'r', second.heads, owner),
          owner,
          clock()
        )
      )
    ).toMatchObject({
      landed: false,
      code: 'delegation_denied',
      budgetCode: 'rate_window_exceeded',
    });

    // Advancing past one hour reopens the rolling window cleanly.
    nowMs += 3_600_000;
    expect(
      await json(
        post(
          srv2,
          '/repos/r/land',
          await landBody(srv2.fetch, 'r', second.heads, owner),
          owner,
          clock()
        )
      )
    ).toMatchObject({ landed: true });
  });

  test('THA-116: unverified spend rejected, expiry/revocation enforced across replicas, audit API redacts private content, and outage fails closed', async () => {
    class OutageBackend extends MemoryBackend {
      offline = false;
      override async getVersioned(key: string) {
        if (this.offline && key.includes('/budget/v1/')) {
          throw new BackendError('unavailable', 'backend partitioned');
        }
        return super.getVersioned(key);
      }
    }
    const owner = Identity.create();
    const agent = Identity.create();
    const stranger = Identity.create();
    const backend = new OutageBackend();
    let nowMs = Date.parse('2026-12-20T10:00:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const srvA = createServer({ backend, now: clock });
    const srvB = createServer({ backend, now: clock });
    await createRepo(srvA, 'r', owner, clock());

    const delegation = signDelegation(
      {
        agent: agent.did,
        paths: ['private-dir/**'],
        maxChanges: 3,
        maxSpend: 2,
        maxChangesPerHour: 2,
        not_before: '2026-12-20T10:05:00.000Z',
        not_after: '2026-12-20T11:00:00.000Z',
        spendUnit: SPEND_UNIT,
      },
      owner
    );
    expect(
      (
        await post(
          srvA,
          '/repos/r/grants',
          { delegation: encodeDelegation(delegation) },
          owner,
          clock()
        )
      ).status
    ).toBe(200);

    // Before not_before: peer replica rejects push with 403 not_yet_valid.
    const secretChange = await commitLocal(agent, 'private-dir/secret.env', {
      content: 'TOP_SECRET_PAYLOAD',
    });
    const earlyPush = await post(
      srvB,
      '/repos/r/push',
      secretChange.bundle,
      agent,
      clock()
    );
    expect(earlyPush.status).toBe(403);
    expect(await earlyPush.json()).toMatchObject({ code: 'not_yet_valid' });

    // Enter validity window.
    nowMs = Date.parse('2026-12-20T10:05:00.000Z');
    expect(
      (await post(srvA, '/repos/r/push', secretChange.bundle, agent, clock()))
        .status
    ).toBe(200);

    // Server refuses client-reported spend/cost/meter without verifiable evidence.
    for (const field of ['spend', 'cost', 'meter'] as const) {
      const badBody = await landBody(
        srvA.fetch,
        'r',
        secretChange.heads,
        owner,
        'main',
        { [field]: 0 }
      );
      const badRes = await post(srvA, '/repos/r/land', badBody, owner, clock());
      expect(badRes.status).toBe(400);
      expect(await badRes.json()).toMatchObject({ code: 'unverified_spend' });
    }

    // Legitimate land consumes atomically; budget audit API enforces auth & privacy.
    expect(
      await json(
        post(
          srvA,
          '/repos/r/land',
          await landBody(srvA.fetch, 'r', secretChange.heads, owner),
          owner,
          clock()
        )
      )
    ).toMatchObject({ landed: true });

    const budgetPath = `/repos/r/grants/${encodeURIComponent(agent.did)}/budget`;
    expect((await get(srvB, budgetPath)).status).toBe(401);
    expect(
      (
        await srvB.fetch(
          signedReq('GET', budgetPath, stranger, undefined, clock())
        )
      ).status
    ).toBe(403);
    expect(
      (
        await srvB.fetch(
          signedReq(
            'GET',
            `/repos/r/grants/${encodeURIComponent(stranger.did)}/budget`,
            owner,
            undefined,
            clock()
          )
        )
      ).status
    ).toBe(404);

    // Both owner and delegate can inspect authoritative budget on peer replica.
    for (const viewer of [owner, agent]) {
      const res = await srvB.fetch(
        signedReq('GET', budgetPath, viewer, undefined, clock())
      );
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toMatchObject({
        repo: 'r',
        agent: agent.did,
        eligible: true,
        used: { lifetimeChanges: 1, lifetimeSpend: 1, windowChanges: 1 },
        remaining: { lifetimeChanges: 2, lifetimeSpend: 1, windowChanges: 1 },
        expiry: { status: 'active', notAfter: '2026-12-20T11:00:00.000Z' },
      });
      expect((body.checkpoint as { seq: number }).seq).toBe(1);
      expect((body.events as unknown[]).length).toBe(1);
      const text = JSON.stringify(body);
      expect(text).not.toContain('TOP_SECRET_PAYLOAD');
      expect(text).not.toContain('secret.env');
      expect(text).not.toContain('private-dir');
    }

    // Backend partition fails closed with 503 on push and budget read.
    backend.offline = true;
    const offlinePush = await post(
      srvB,
      '/repos/r/push',
      (await commitLocal(agent, 'private-dir/p.txt')).bundle,
      agent,
      clock()
    );
    expect(offlinePush.status).toBe(503);
    expect(await offlinePush.json()).toMatchObject({
      code: 'budget_storage_unavailable',
    });
    expect(
      (
        await srvB.fetch(
          signedReq('GET', budgetPath, owner, undefined, clock())
        )
      ).status
    ).toBe(503);
    backend.offline = false;

    // Past not_after: push fails 403 expired; audit explains expiry.
    nowMs = Date.parse('2026-12-20T11:00:00.000Z');
    const expPush = await post(
      srvB,
      '/repos/r/push',
      (await commitLocal(agent, 'private-dir/late.txt')).bundle,
      agent,
      clock()
    );
    expect(expPush.status).toBe(403);
    expect(await expPush.json()).toMatchObject({ code: 'expired' });
    const expReport = (await (
      await srvB.fetch(signedReq('GET', budgetPath, owner, undefined, clock()))
    ).json()) as Record<string, unknown>;
    expect(expReport).toMatchObject({
      eligible: false,
      rejectionCode: 'expired',
      expiry: { status: 'expired', expiresInMs: 0 },
    });

    // Revocation on srvA immediately propagates to srvB.
    expect(
      (
        await post(
          srvA,
          '/repos/r/revoke',
          { agent: agent.did },
          owner,
          clock()
        )
      ).status
    ).toBe(200);
    const grantsOnB = (await (await get(srvB, '/repos/r/grants')).json()) as {
      grants: unknown[];
    };
    expect(grantsOnB.grants).toHaveLength(0);
    const revReport = (await (
      await srvB.fetch(signedReq('GET', budgetPath, owner, undefined, clock()))
    ).json()) as Record<string, unknown>;
    expect(revReport).toMatchObject({
      revoked: true,
      eligible: false,
      rejectionCode: 'revoked',
    });
  });

  test('policy CRUD, durability, validation, release normalization, and corrupt fail-closed', async () => {
    const owner = Identity.create();
    const other = Identity.create();
    const backend = new MemoryBackend();
    const srv = createServer({ backend });
    await createRepo(srv, 'r', owner);

    expect(
      (
        (await (await get(srv, '/repos/r/policy')).json()) as {
          policy: unknown;
        }
      ).policy
    ).toEqual(defaultPolicy());

    const updated = { ...defaultPolicy(), requireVerifiedProvenance: true };
    expect(
      (await post(srv, '/repos/r/policy', { policy: updated }, other)).status
    ).toBe(403);
    expect(
      (await post(srv, '/repos/r/policy', { policy: updated }, owner)).status
    ).toBe(200);

    const srv2 = createServer({ backend });
    expect(
      (
        (await (await get(srv2, '/repos/r/policy')).json()) as {
          policy: RepoPolicyRecord;
        }
      ).policy.requireVerifiedProvenance
    ).toBe(true);

    for (const invalid of [
      {
        ...defaultPolicy(),
        standingQueries: [
          { kind: 'forbidPaths' as const, paths: ['*.env'], name: 'env' },
        ],
      },
      {
        ...defaultPolicy(),
        restrictPaths: [
          { protect: ['src/*.ts'], allow: [owner.did], name: 'glob' },
        ],
      },
    ]) {
      const res = await post(
        srv,
        '/repos/r/policy',
        { policy: invalid },
        owner
      );
      expect(res.status).toBe(400);
      expect(await res.text()).toContain('supports only exact paths');
    }
    const emptyAllow = await post(
      srv,
      '/repos/r/policy',
      {
        policy: {
          ...defaultPolicy(),
          restrictPaths: [{ protect: ['src/**'], allow: [], name: 'lockout' }],
        },
      },
      owner
    );
    expect(emptyAllow.status).toBe(400);
    expect(await emptyAllow.text()).toContain(
      'restrictPaths.allow must not be empty'
    );

    const legacy = {
      version: 1,
      restrictPaths: [],
      standingQueries: [],
      requireVerifiedProvenance: false,
      requirePassingChecks: null,
    };
    expect(normalizeRepoPolicy(legacy).release).toEqual({
      creators: 'owner',
      allow: [],
    });
    expect(
      normalizeRepoPolicy({
        ...legacy,
        release: { creators: 'delegates', allow: [] },
      }).release
    ).toEqual({ creators: 'delegates', allow: [] });
    expect(
      normalizeRepoPolicy({
        ...legacy,
        release: { creators: 'allowList', allow: ['did:key:zListed'] },
      }).release
    ).toEqual({ creators: 'allowList', allow: ['did:key:zListed'] });
    expect(() =>
      normalizeRepoPolicy({
        ...legacy,
        release: { creators: 'everyone', allow: [] },
      })
    ).toThrow('release.creators');
    expect(() =>
      normalizeRepoPolicy({
        ...legacy,
        release: { creators: 'allowList', allow: [1] },
      })
    ).toThrow('release.allow');

    await scoped(backend, 'repo/r/').put('meta/policy', enc('not json'));
    const badRead = await get(srv, '/repos/r/policy');
    expect(badRead.status).toBe(500);
    expect(await badRead.text()).toContain('stored repo policy is invalid');

    const change = await commitLocal(owner, 'ok.txt');
    expect(
      (await post(srv, '/repos/r/push', change.bundle, owner)).status
    ).toBe(200);
    const badLand = await post(
      srv,
      '/repos/r/land',
      await landBody(srv.fetch, 'r', change.heads, owner),
      owner
    );
    expect(badLand.status).toBe(500);
    expect(await badLand.text()).toContain('stored repo policy is invalid');
  });

  test('restrictPaths blocks untrusted protected edits live without restart', async () => {
    const owner = Identity.create();
    const delegate = Identity.create();
    const srv = createServer({ backend: new MemoryBackend() });
    await createRepo(srv, 'r', owner);
    await grantAgent(srv, 'r', delegate, owner);
    await post(
      srv,
      '/repos/r/policy',
      {
        policy: {
          ...defaultPolicy(),
          restrictPaths: [
            {
              protect: ['src/auth/**'],
              allow: [owner.did],
              name: 'no untrusted auth edits',
            },
          ],
        },
      },
      owner
    );

    const blocked = await pushAndLand(
      srv,
      'r',
      await commitLocal(delegate, 'src/auth/login.rs'),
      delegate,
      owner
    );
    expect(blocked.landed).toBe(false);
    expect(blocked.reason).toContain('no untrusted auth edits');

    const allowed = await pushAndLand(
      srv,
      'r',
      await commitLocal(delegate, 'docs/readme.md'),
      delegate,
      owner
    );
    expect(allowed.landed).toBe(true);
  });

  test('verified provenance and passing checker gates are policy-controlled', async () => {
    const owner = Identity.create();
    const ci = Identity.create();
    const srv = createServer({ backend: new MemoryBackend() });
    await createRepo(srv, 'r', owner);

    await post(
      srv,
      '/repos/r/policy',
      { policy: { ...defaultPolicy(), requireVerifiedProvenance: true } },
      owner
    );
    const noWhy = await pushAndLand(
      srv,
      'r',
      await commitLocal(owner, 'a.txt'),
      owner
    );
    expect(noWhy.landed).toBe(false);
    expect(noWhy.reason).toContain('verified provenance');
    expect(
      (
        await pushAndLand(
          srv,
          'r',
          await commitLocal(owner, 'b.txt', { provenanceKind: 'human' }),
          owner
        )
      ).landed
    ).toBe(true);

    await post(
      srv,
      '/repos/r/policy',
      {
        policy: {
          ...defaultPolicy(),
          requirePassingChecks: { checkerKinds: ['ci'] },
        },
      },
      owner
    );
    const humanOnly = await pushAndLand(
      srv,
      'r',
      await commitLocal(owner, 'c.txt', { provenanceKind: 'human' }),
      owner
    );
    expect(humanOnly.landed).toBe(false);
    expect(humanOnly.reason).toContain('verified check from ci');
    expect(
      (
        await pushAndLand(
          srv,
          'r',
          await commitLocal(owner, 'd.txt', {
            provenanceKind: 'ci',
            provenanceActor: ci,
          }),
          owner
        )
      ).landed
    ).toBe(true);
  });

  test('standing queries forbid deletes and forbidden path globs', async () => {
    const owner = Identity.create();
    const srv = createServer({ backend: new MemoryBackend() });
    await createRepo(srv, 'r', owner);
    await post(
      srv,
      '/repos/r/policy',
      {
        policy: {
          ...defaultPolicy(),
          standingQueries: [
            { kind: 'forbidDeletes', name: 'no deletes' },
            { kind: 'forbidPaths', paths: ['secrets/**'], name: 'no secrets' },
          ],
        },
      },
      owner
    );

    const deleted = await pushAndLand(
      srv,
      'r',
      await commitLocal(owner, 'old.txt', { delete: true }),
      owner
    );
    expect(deleted.landed).toBe(false);
    expect(deleted.reason).toContain('no deletes');

    const secret = await pushAndLand(
      srv,
      'r',
      await commitLocal(owner, 'secrets/token.txt'),
      owner
    );
    expect(secret.landed).toBe(false);
    expect(secret.reason).toContain('no secrets');
  });
});
