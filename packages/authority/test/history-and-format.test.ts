import { MemoryBackend } from '@thaddeus.run/persist';
import { decodeRecord } from '@thaddeus.run/store';
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  type AdvanceInput,
  Authority,
  describeAttribution,
  type HeadContent,
  type ServiceHeadRecord,
  type ServiceHeadRecordV1,
  type ServiceSigner,
  signActorClaim,
  verifyHeadRecord,
} from '../src';
import { headBytes } from '../src/head';
import {
  act,
  Clock,
  fileBackend,
  grant,
  Identity,
  issue,
  kmsSigner,
  landingWorld,
  member,
  policy,
  refused,
  tempDir,
  TENANT,
  use,
  world,
} from './helpers';

const v1Fixture = JSON.parse(
  readFileSync(join(import.meta.dir, 'fixtures', 'v1-chain.json'), 'utf8')
) as {
  now: number;
  seeds: Record<'service' | 'admin' | 'worker' | 'agent', number>;
  heads: [string, string];
  records: Record<string, string>;
};
const seeded = (n: number) => Identity.fromSeed(new Uint8Array(32).fill(n));

async function historyWorld(
  backend?: ReturnType<typeof fileBackend>,
  signer?: ServiceSigner
) {
  const w = await world({
    ...(backend === undefined ? {} : { backend }),
    ...(signer === undefined ? {} : { signer }),
  });
  const admin = Identity.create();
  const agent = Identity.create();
  const worker = Identity.create();
  await w.authority.createTenant(
    TENANT,
    policy(
      [admin],
      [
        member(agent, 'agent', [grant(['edit', 'read'], ['src/**'])]),
        member(worker, 'worker', [grant(['integrate'], ['src/**'])]),
      ]
    )
  );
  const workerTok = await issue(w, worker, {
    tenant: TENANT,
    kind: 'worker',
    grants: [grant(['integrate'], ['src/**'])],
  });
  const integrate = (paths: string[] = ['src/a.ts']) =>
    use(w, worker, workerTok, act('integrate', paths));
  return { w, admin, agent, worker, workerTok, integrate };
}

async function openV1Fixture() {
  const backend = new MemoryBackend();
  for (const [key, raw] of Object.entries(v1Fixture.records)) {
    await backend.put(key, new Uint8Array(Buffer.from(raw, 'base64')));
  }
  const clock = new Clock(v1Fixture.now);
  const service = seeded(v1Fixture.seeds.service);
  const authority = await Authority.open({
    backend,
    signer: service,
    now: clock.now,
  });
  return { backend, clock, service, authority };
}

describe('history advancement and integrity', () => {
  test('head signing uses direct bytes for short records and digest signing above 4096 bytes', async () => {
    const k1 = kmsSigner();
    const s1 = await historyWorld(undefined, k1.signer);
    const shortRec = await s1.w.authority.advance(await s1.integrate(), {
      view: 'main',
      expectedVersion: null,
      revision: 'rev-1',
      changedPaths: ['src/a.ts'],
    });
    const { id: _i1, signature: _s1, ...u1 } = shortRec;
    expect(k1.lengths).toContain(headBytes(u1).length);
    verifyHeadRecord(shortRec, s1.w.authority.did);

    const k2 = kmsSigner();
    const s2 = await historyWorld(undefined, k2.signer);
    const paths = Array.from(
      { length: 300 },
      (_, i) => `src/components/module-${i}/index.ts`
    );
    const largeRec = await s2.w.authority.advance(await s2.integrate(paths), {
      view: 'main',
      expectedVersion: null,
      revision: 'rev-1',
      changedPaths: paths,
    });
    const { id: _i2, signature: _s2, ...u2 } = largeRec;
    expect(headBytes(u2).length).toBeGreaterThan(4096);
    expect(Math.max(...k2.lengths)).toBeLessThanOrEqual(4096);
    verifyHeadRecord(largeRec, s2.w.authority.did);
  });

  test('chained head records verify signatures, preserve attribution/actorClaims, and reject tampering', async () => {
    const { w, agent, worker, integrate } = await historyWorld();
    const first = await w.authority.advance(await integrate(), {
      view: 'main',
      expectedVersion: null,
      revision: 'rev-1',
      changedPaths: ['src/a.ts'],
    });
    const attr1 = describeAttribution(first);
    expect(attr1.recordedBy).toBe(w.authority.did);
    expect(attr1.requestedBy.subject).toBe(worker.did);
    expect(attr1.signedBy).toEqual([]);

    const badClaim = signActorClaim(agent, {
      tenant: TENANT,
      repo: 'app',
      view: 'main',
      version: 1,
      previous: first.id,
      revision: 'wrong',
      paths: ['src/b.ts'],
    });
    await refused(
      w.authority.advance(await integrate(['src/b.ts']), {
        view: 'main',
        expectedVersion: 0,
        revision: 'rev-2',
        changedPaths: ['src/b.ts'],
        actorClaims: [badClaim],
      }),
      'invalid_claim'
    );

    const content: HeadContent = {
      tenant: TENANT,
      repo: 'app',
      view: 'main',
      version: 1,
      previous: first.id,
      revision: 'rev-2',
      paths: ['src/b.ts'],
    };
    const second = await w.authority.advance(await integrate(['src/b.ts']), {
      view: 'main',
      expectedVersion: 0,
      revision: 'rev-2',
      changedPaths: ['src/b.ts'],
      actorClaims: [signActorClaim(agent, content)],
    });
    expect([first.version, second.version]).toEqual([0, 1]);
    expect(second.previous).toBe(first.id);
    expect(describeAttribution(second).signedBy).toEqual([agent.did]);
    verifyHeadRecord(second, w.authority.did);
    expect(await w.authority.head(TENANT, 'app', 'main')).toEqual(second);

    expect(() => {
      (second.paths as string[]).push('src/c.ts');
    }).toThrow(TypeError);
    await refused(
      () =>
        verifyHeadRecord(
          {
            ...second,
            requestedBy: {
              ...second.requestedBy,
              subject: agent.did,
              kind: 'agent',
            },
          },
          w.authority.did
        ),
      'invalid_claim'
    );
    await refused(
      () => verifyHeadRecord(second, Identity.create().did),
      'invalid_claim'
    );
  });

  test('headAt lookup, bounds, and storage-location tamper detection across versions and views', async () => {
    const { w, integrate } = await historyWorld();
    const first = await w.authority.advance(await integrate(), {
      view: 'main',
      expectedVersion: null,
      revision: 'rev-1',
      changedPaths: ['src/a.ts'],
    });
    const second = await w.authority.advance(await integrate(['src/b.ts']), {
      view: 'main',
      expectedVersion: 0,
      revision: 'rev-2',
      changedPaths: ['src/b.ts'],
    });
    await w.authority.advance(await integrate(), {
      view: 'other',
      expectedVersion: null,
      revision: 'rev-1',
      changedPaths: ['src/a.ts'],
    });

    expect(await w.authority.headAt(TENANT, 'app', 'main', 0)).toEqual(first);
    expect(await w.authority.headAt(TENANT, 'app', 'main', 1)).toEqual(second);
    expect(await w.authority.headAt(TENANT, 'app', 'main', 2)).toBeNull();
    expect(await w.authority.headAt(TENANT, 'app', 'missing', 0)).toBeNull();
    let caught: unknown;
    try {
      await w.authority.headAt(TENANT, 'app', 'main', -1);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RangeError);

    let main0Key = '';
    let main1Key = '';
    let otherKey = '';
    for (const key of [...(await w.backend.list('authority/head/'))].sort()) {
      const rec = decodeRecord(
        (await w.backend.get(key)) as Uint8Array
      ) as ServiceHeadRecord;
      if (rec.view === 'main' && rec.version === 0) main0Key = key;
      else if (rec.view === 'main' && rec.version === 1) main1Key = key;
      else otherKey = key;
    }
    const main0Bytes = (await w.backend.get(main0Key)) as Uint8Array;
    const main1Bytes = (await w.backend.get(main1Key)) as Uint8Array;
    const otherBytes = (await w.backend.get(otherKey)) as Uint8Array;

    // Plant main's v0 in other's slot, and other's v0 in other's v1 slot.
    const otherNext = otherKey.replace(/\d{12}$/, '000000000001');
    for (const [key, planted] of [
      [otherKey, main0Bytes],
      [otherNext, otherBytes],
    ] as const) {
      await w.backend.put(key, planted);
      const reopened = await w.reopen();
      await refused(
        reopened.authority.head(TENANT, 'app', 'other'),
        'invalid_claim'
      );
      expect((await reopened.authority.head(TENANT, 'app', 'main'))?.view).toBe(
        'main'
      );
      await w.backend.put(otherKey, otherBytes);
      await w.backend.delete(otherNext);
    }

    // Plant main's v1 in main's v0 slot.
    await w.backend.put(main0Key, main1Bytes);
    const reopened = await w.reopen();
    await refused(
      reopened.authority.headAt(TENANT, 'app', 'main', 0),
      'invalid_claim'
    );
  });

  test('advancement enforces integrate scope, path coverage, path canonicalization, and expectedVersion', async () => {
    const { w, agent, integrate } = await historyWorld();
    const agentTok = await issue(w, agent, {
      tenant: TENANT,
      kind: 'agent',
      grants: [grant(['edit'], ['src/**'])],
    });
    const edit = await use(w, agent, agentTok, act('edit'));
    const input = (
      changedPaths: string[],
      expectedVersion: number | null = null
    ): AdvanceInput => ({
      view: 'main',
      expectedVersion,
      revision: 'rev-1',
      changedPaths,
    });
    await refused(
      () => w.authority.advance(edit, input(['src/a.ts'])),
      'scope_denied'
    );
    await refused(integrate(['docs/a.md']), 'scope_denied');

    for (const paths of [['src/b.ts'], ['src/a.ts', 'docs/a.md']]) {
      await refused(
        w.authority.advance(await integrate(), input(paths)),
        'scope_denied'
      );
    }
    const auth = await integrate();
    await refused(
      () => w.authority.advance(auth, input(['../a.ts'])),
      'malformed'
    );
    expect(await w.authority.head(TENANT, 'app', 'main')).toBeNull();

    const rec = await w.authority.advance(
      await integrate(['src/**']),
      input(['src/b.ts', 'src/a.ts', 'src/a.ts'])
    );
    expect(rec.paths).toEqual(['src/a.ts', 'src/b.ts']);
    const denials = (await w.authority.audit(TENANT)).filter(
      (r) => r.event === 'history.advance' && r.outcome === 'deny'
    );
    expect(denials.map((r) => r.paths)).toEqual([
      ['src/b.ts'],
      ['docs/a.md', 'src/a.ts'],
    ]);

    for (const expectedVersion of [null, 1]) {
      await refused(
        w.authority.advance(
          await integrate(),
          input(['src/a.ts'], expectedVersion)
        ),
        'stale_head'
      );
    }
  });

  test('history chain and audit survive a FileBackend restart', async () => {
    const { dir, cleanup } = tempDir();
    try {
      const { w, integrate } = await historyWorld(fileBackend(dir));
      const first = await w.authority.advance(await integrate(), {
        view: 'main',
        expectedVersion: null,
        revision: 'rev-1',
        changedPaths: ['src/a.ts'],
      });
      const restarted = await w.reopen(fileBackend(dir));
      expect(await restarted.authority.head(TENANT, 'app', 'main')).toEqual(
        first
      );
      expect(
        (await restarted.authority.audit(TENANT))
          .filter((r) => r.event === 'history.advance')
          .map((r) => r.outcome)
      ).toEqual(['allow']);
    } finally {
      cleanup();
    }
  });
});

describe('head record format compatibility', () => {
  test('checked-in v1 history verifies, preserves actor claims, and continues cleanly into v2', async () => {
    const { backend, clock, service, authority } = await openV1Fixture();
    const tip = await authority.head(TENANT, 'app', 'main');
    expect([tip?.v, tip?.id]).toEqual([1, v1Fixture.heads[1]]);
    expect((await authority.headAt(TENANT, 'app', 'main', 0))?.id).toBe(
      v1Fixture.heads[0]
    );
    verifyHeadRecord(tip as ServiceHeadRecord, service.did);
    expect(describeAttribution(tip as ServiceHeadRecord).signedBy).toEqual([
      seeded(v1Fixture.seeds.agent).did,
    ]);

    const worker = seeded(v1Fixture.seeds.worker);
    const w = { authority, clock } as Parameters<typeof issue>[0];
    const token = await issue(w, worker, {
      tenant: TENANT,
      kind: 'worker',
      grants: [grant(['integrate'])],
    });
    const rec = await authority.land(
      await use(w, worker, token, act('integrate', ['**'])),
      {
        view: 'main',
        attempt: 'after-v1',
        base: v1Fixture.heads[1],
        revision: 'rev-3',
        changedPaths: ['src/c.ts'],
      }
    );
    expect(rec).toMatchObject({
      v: 2,
      version: 2,
      previous: v1Fixture.heads[1],
    });
    for (const [key, raw] of Object.entries(v1Fixture.records)) {
      expect(
        Buffer.from((await backend.get(key)) as Uint8Array).toString('base64')
      ).toBe(raw);
    }
    const reopened = await Authority.open({
      backend,
      signer: service,
      now: clock.now,
    });
    expect((await reopened.head(TENANT, 'app', 'main'))?.id).toBe(rec.id);
    expect((await reopened.headAt(TENANT, 'app', 'main', 1))?.v).toBe(1);
  });

  test('v1 and v2 head record signatures reject format confusion and field tampering', async () => {
    const { backend, service } = await openV1Fixture();
    const key = Object.keys(v1Fixture.records).find((k) =>
      k.endsWith('/000000000001')
    ) as string;
    const v1 = decodeRecord(
      (await backend.get(key)) as Uint8Array
    ) as ServiceHeadRecordV1;
    verifyHeadRecord(v1, service.did);
    await refused(
      () =>
        verifyHeadRecord(
          { ...v1, attempt: 'forged', evidence: [] } as ServiceHeadRecord,
          service.did
        ),
      'invalid_claim'
    );
    await refused(
      () =>
        verifyHeadRecord(
          {
            ...v1,
            v: 2,
            attempt: 'forged',
            evidence: [],
          } as ServiceHeadRecord,
          service.did
        ),
      'invalid_claim'
    );

    const l = await landingWorld({ rules: [] });
    const v2 = await l.land({ attempt: 'signed' });
    verifyHeadRecord(v2, l.w.authority.did);
    await refused(
      () => verifyHeadRecord({ ...v2, attempt: 'other' }, l.w.authority.did),
      'invalid_claim'
    );
    await refused(
      () =>
        verifyHeadRecord(
          { ...v2, evidence: ['ab'.repeat(32)] },
          l.w.authority.did
        ),
      'invalid_claim'
    );
  });
});
