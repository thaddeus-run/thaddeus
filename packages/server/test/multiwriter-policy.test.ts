import { Identity, ready } from '@thaddeus.run/identity';
import { MemoryBackend } from '@thaddeus.run/persist';
import { scoped } from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';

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
} from './helpers';

beforeAll(ready);

interface LandResult {
  landed: boolean;
  reason?: string;
}

class FailFirstLandWrite extends MemoryBackend {
  #failed = false;
  failure: 'meter-write' | 'meter-reply' | 'head-reply' = 'meter-write';
  override async putIfAbsent(key: string, bytes: Uint8Array): Promise<boolean> {
    const target = this.failure === 'head-reply' ? '/head/' : '/meter-land/';
    if (!this.#failed && key.includes(target)) {
      this.#failed = true;
      if (this.failure !== 'meter-write') await super.putIfAbsent(key, bytes);
      throw new Error(`injected ${this.failure} failure`);
    }
    return super.putIfAbsent(key, bytes);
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
    for (const backend of [new MemoryBackend(), new FailFirstLandWrite()]) {
      const owner = Identity.create();
      const agent = Identity.create();
      const srv = createServer({ backend });
      await createRepo(srv, 'r', owner);
      await grantAgent(srv, 'r', agent, owner, { maxChanges: 1 });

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
      backend.failure = failure;
      await grantAgent(srv, 'r', agent, owner, { maxSpend: 2 });
      const upload = async (path: string) => {
        const { bundle, heads } = await commitLocal(agent, path);
        expect((await push(srv, 'r', bundle, agent)).status).toBe(200);
        return heads;
      };
      const batch = [...(await upload('a')), ...(await upload('b'))];
      const submit = (heads: string[]) => json(land(srv, 'r', heads, owner));
      if (failure === 'head-reply') {
        await expectRejects(submit(batch));
      } else {
        expect(await submit(batch)).toMatchObject({ landed: true });
      }
      expect(await submit(batch)).toMatchObject({ code: 'nothing_to_land' });
      expect(await submit(await upload('c'))).toMatchObject({ landed: true });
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

  test('restart replays durable meter without stamping the current hour (P9)', async () => {
    const owner = Identity.create();
    const agent = Identity.create();
    const backend = new MemoryBackend();
    const srv = createServer({ backend });
    await createRepo(srv, 'r', owner);
    await grantAgent(srv, 'r', agent, owner, { maxChangesPerHour: 1 });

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
    expect(
      (
        await pushAndLand(
          srv2,
          'r',
          await commitLocal(agent, 'b.txt'),
          agent,
          owner
        )
      ).landed
    ).toBe(true);

    const third = await pushAndLand(
      srv2,
      'r',
      await commitLocal(agent, 'c.txt'),
      agent,
      owner
    );
    expect(third.landed).toBe(false);
    expect(third.reason?.toLowerCase()).toContain('hourly rate window');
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
