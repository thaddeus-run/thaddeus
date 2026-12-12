import { Identity, ready } from '@thaddeus.run/identity';
import { MemoryBackend } from '@thaddeus.run/persist';
import {
  type Release,
  type ReleaseFields,
  signRelease,
} from '@thaddeus.run/platform';
import { signClaim } from '@thaddeus.run/reputation';
import { beforeAll, describe, expect, test } from 'bun:test';

import { decodeRelease, encodeClaim, encodeRelease } from '../src/dto';
import { createServer, type Server } from '../src/server';
import {
  commitLocal,
  createRepo,
  get,
  grantAgent,
  landBody,
  post,
} from './helpers';

beforeAll(ready);

class FailFirstReputationWrite extends MemoryBackend {
  #failed = false;
  override put(key: string, bytes: Uint8Array): Promise<void> {
    if (!this.#failed && key.startsWith('rep/')) {
      this.#failed = true;
      return Promise.reject(new Error('simulated reputation write failure'));
    }
    return super.put(key, bytes);
  }
}

async function seedRepo(srv: Server, owner: Identity) {
  expect((await createRepo(srv, 'r', owner)).status).toBe(201);
  const c = await commitLocal(owner, 'README.md', { content: 'release me' });
  expect((await post(srv, '/repos/r/push', c.bundle, owner)).status).toBe(200);
  const landed = await post(
    srv,
    '/repos/r/land',
    await landBody(srv.fetch, 'r', c.heads, owner),
    owner
  );
  expect(landed.status).toBe(200);
  return { heads: c.heads, commits: c.ops.map((op) => op.id) };
}

function releaseFields(
  snapshot: { heads: string[]; commits: string[] },
  tag: string,
  overrides: Partial<ReleaseFields> = {}
): ReleaseFields {
  return {
    repo: 'r',
    tag,
    view: 'main',
    at: '2026-07-09T12:00:00.000Z',
    heads: snapshot.heads,
    commits: snapshot.commits,
    notes: 'Release notes',
    artifacts: [
      {
        name: 'app.tar.gz',
        uri: 'https://cdn.example/app.tar.gz',
        sha256:
          '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
        size: 5,
        mediaType: 'application/gzip',
      },
    ],
    ...overrides,
  };
}

const createRelease = (
  srv: Server,
  release: Release,
  signer: Identity,
  claim?: string
) =>
  post(
    srv,
    '/repos/r/releases',
    {
      release: encodeRelease(release),
      ...(claim === undefined ? {} : { claim }),
    },
    signer
  );

describe('server releases', () => {
  test('DTO round-trips signatures; releases are immutable, cursor-ordered, and reject stale/missing views', async () => {
    const owner = Identity.create();
    const srv = createServer({ backend: new MemoryBackend() });
    const snapshot = await seedRepo(srv, owner);
    const v1 = signRelease(releaseFields(snapshot, 'v1'), owner);
    const v2 = signRelease(
      releaseFields(snapshot, 'v2', { at: '2026-07-09T13:00:00.000Z' }),
      owner
    );
    expect(decodeRelease(encodeRelease(v1))).toEqual(v1);

    expect((await createRelease(srv, v1, owner)).status).toBe(201);
    expect((await createRelease(srv, v2, owner)).status).toBe(201);
    const dup = await createRelease(srv, v1, owner);
    expect(dup.status).toBe(409);
    expect(await dup.text()).toContain('release tag v1 already exists');

    const listed = (await (await get(srv, '/repos/r/releases')).json()) as {
      releases: string[];
    };
    expect(listed.releases.map((w) => decodeRelease(w).tag)).toEqual([
      'v1',
      'v2',
    ]);
    const detail = (await (await get(srv, '/repos/r/releases/v1')).json()) as {
      release: string;
    };
    expect(decodeRelease(detail.release)).toEqual(v1);

    const unknown = await createRelease(
      srv,
      signRelease(
        releaseFields(snapshot, 'unknown', { view: 'missing' }),
        owner
      ),
      owner
    );
    expect(unknown.status).toBe(404);
    expect(await unknown.text()).toContain('no branch missing');

    const stale = await createRelease(
      srv,
      signRelease(
        releaseFields(snapshot, 'stale', { heads: [], commits: [] }),
        owner
      ),
      owner
    );
    expect(stale.status).toBe(409);
    expect(await stale.text()).toContain('view main changed');
  });

  test('release creator policy enforces owner-only default, delegates with revocation, and allowList', async () => {
    const owner = Identity.create();
    const delegate = Identity.create();
    const listed = Identity.create();
    const denied = Identity.create();
    const srv = createServer({ backend: new MemoryBackend() });
    const snapshot = await seedRepo(srv, owner);

    expect(
      (
        await createRelease(
          srv,
          signRelease(releaseFields(snapshot, 'denied'), denied),
          denied
        )
      ).status
    ).toBe(403);

    expect(
      (await grantAgent(srv, 'r', delegate, owner, { maxSpend: 0 })).status
    ).toBe(200);
    expect(
      (
        await post(
          srv,
          '/repos/r/policy',
          {
            policy: {
              version: 1,
              release: { creators: 'delegates', allow: [] },
            },
          },
          owner
        )
      ).status
    ).toBe(200);
    expect(
      (
        await createRelease(
          srv,
          signRelease(releaseFields(snapshot, 'delegate'), delegate),
          delegate
        )
      ).status
    ).toBe(201);

    expect(
      (await post(srv, '/repos/r/revoke', { agent: delegate.did }, owner))
        .status
    ).toBe(200);
    expect(
      (
        await createRelease(
          srv,
          signRelease(releaseFields(snapshot, 'revoked'), delegate),
          delegate
        )
      ).status
    ).toBe(403);

    expect(
      (
        await post(
          srv,
          '/repos/r/policy',
          {
            policy: {
              version: 1,
              release: { creators: 'allowList', allow: [listed.did] },
            },
          },
          owner
        )
      ).status
    ).toBe(200);
    expect(
      (
        await createRelease(
          srv,
          signRelease(releaseFields(snapshot, 'listed'), listed),
          listed
        )
      ).status
    ).toBe(201);
  });

  test('attestation failure rolls back the tag and retry records the release contribution', async () => {
    const owner = Identity.create();
    const host = Identity.create();
    const srv = createServer({ backend: new FailFirstReputationWrite(), host });
    const snapshot = await seedRepo(srv, owner);
    const release = signRelease(releaseFields(snapshot, 'retry'), owner);
    const claim = encodeClaim(
      signClaim(
        { repo: 'r', ref: release.id, kind: 'release', at: release.at },
        owner
      )
    );

    const failed = await createRelease(srv, release, owner, claim);
    expect(failed.status).toBe(500);
    expect(await failed.text()).toContain('release attestation failed');
    expect((await get(srv, '/repos/r/releases/retry')).status).toBe(404);

    expect((await createRelease(srv, release, owner, claim)).status).toBe(201);
    const profile = (await (
      await get(srv, `/reputation/${encodeURIComponent(owner.did)}`)
    ).json()) as { byKind: Record<string, number> };
    expect(profile.byKind.release).toBe(1);
  });
});
