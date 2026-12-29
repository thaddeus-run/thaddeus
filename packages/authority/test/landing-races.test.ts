import { describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { type AuthorityError, type ServiceHeadRecordV2 } from '../src';
import {
  another,
  authorizeOn,
  candidate,
  changePolicy,
  holdBackend,
  type Landing,
  landingWorld,
  landInput,
  refused,
  revoke,
  runFixture,
  settle,
  spawnFixture,
  tempDir,
  TENANT,
  waitForFile,
} from './helpers';

async function readyToLand(l: Landing) {
  const evidence = await l.evidence(candidate(null));
  const auth = await l.authorize(l.integrator, 'integrate');
  return () =>
    l.w.authority.land(auth, landInput({ attempt: 'race', evidence }));
}

const json = (result: ReturnType<typeof runFixture>) =>
  JSON.parse(result.stdout.toString()) as {
    chain: { version: number; id: string; attempt: string }[];
    audit: string[];
    landed?: string;
    version?: number;
    refused?: string;
  };

async function raceProcesses(
  dir: string,
  a: string[],
  b: string[]
): Promise<{ landed?: string; refused?: string }[]> {
  const go = join(dir, 'go');
  const r1 = join(dir, 'r1');
  const r2 = join(dir, 'r2');
  const p1 = spawnFixture<{ landed?: string; refused?: string }>(
    { READY_FILE: r1, GO_FILE: go },
    ...a
  );
  await waitForFile(r1);
  const p2 = spawnFixture<{ landed?: string; refused?: string }>(
    { READY_FILE: r2, GO_FILE: go },
    ...b
  );
  await waitForFile(r2);
  writeFileSync(go, '');
  return Promise.all([p1, p2]);
}

describe('lock ordering against gates', () => {
  test('lock ordering against integrator revocation and standing veto', async () => {
    const l1 = await landingWorld();
    const land1 = await readyToLand(l1);
    const p1 = land1();
    const rev1 = revoke(l1.w, TENANT, l1.admin, { did: l1.integrator.did });
    const rec = await p1;
    await rev1;
    expect([rec.version, rec.requestedBy.principal]).toEqual([
      0,
      l1.integrator.did,
    ]);

    const l2 = await landingWorld();
    const land2 = await readyToLand(l2);
    const rev2 = revoke(l2.w, TENANT, l2.admin, { did: l2.integrator.did });
    const p2 = land2();
    await rev2;
    await refused(p2, 'revoked');
    expect(await l2.w.authority.head(TENANT, 'app', 'main')).toBeNull();

    const l3 = await landingWorld({ rules: [] });
    const vAuth3 = await l3.authorize(l3.alice, 'veto', ['src/auth/**']);
    const iAuth3 = await l3.authorize(l3.integrator, 'integrate');
    const vetoing = l3.w.authority.veto(vAuth3, { view: 'main', reason: 'no' });
    const landing3 = l3.w.authority.land(
      iAuth3,
      landInput({ attempt: 'a', changedPaths: ['src/auth/t.ts'] })
    );
    await vetoing;
    await refused(landing3, 'vetoed');

    const l4 = await landingWorld({ rules: [] });
    const vAuth4 = await l4.authorize(l4.alice, 'veto', ['src/auth/**']);
    const iAuth4 = await l4.authorize(l4.integrator, 'integrate');
    const landed4 = l4.w.authority.land(
      iAuth4,
      landInput({ attempt: 'a', changedPaths: ['src/auth/t.ts'] })
    );
    const veto4 = l4.w.authority.veto(vAuth4, { view: 'main', reason: 'no' });
    const first4 = await landed4;
    await veto4;
    expect(first4.version).toBe(0);
    await refused(
      l4.land({
        attempt: 'next',
        base: first4.id,
        revision: 'rev-2',
        changedPaths: ['src/auth/t.ts'],
      }),
      'vetoed'
    );
  });

  test('a veto tied to a review cannot follow a concurrent landing or policy change', async () => {
    for (const move of ['head', 'policy']) {
      const l = await landingWorld({ rules: [] });
      const auth = await l.authorize(l.alice, 'veto');
      const integrate = await l.authorize(l.integrator, 'integrate');
      const change =
        move === 'head'
          ? l.w.authority.land(integrate, landInput({ attempt: 'a' }))
          : changePolicy(l.w, TENANT, l.admin, 0, l.body());
      const veto = l.w.authority.veto(auth, {
        view: 'main',
        reason: 'reviewed the previous state',
        expected: { base: null, policyVersion: 0 },
      });
      await change;
      await refused(veto, 'stale_result');
      expect(await l.w.authority.vetoes(TENANT, 'app', 'main')).toEqual([]);
    }
  });

  test('lock ordering against approver revocation and policy change', async () => {
    const l1 = await landingWorld();
    const land1 = await readyToLand(l1);
    const rev1 = revoke(l1.w, TENANT, l1.admin, { did: l1.bob.did });
    const p1 = land1();
    await rev1;
    await refused(p1, 'stale_evidence');

    const l2 = await landingWorld();
    const land2 = await readyToLand(l2);
    const p2 = land2();
    const rev2 = revoke(l2.w, TENANT, l2.admin, { did: l2.bob.did });
    expect((await p2).version).toBe(0);
    await rev2;

    const l3 = await landingWorld();
    const land3 = await readyToLand(l3);
    const ch3 = changePolicy(l3.w, TENANT, l3.admin, 0, l3.body());
    const p3 = land3();
    await ch3;
    await refused(p3, 'stale_evidence');

    const l4 = await landingWorld();
    const land4 = await readyToLand(l4);
    const p4 = land4();
    const ch4 = changePolicy(l4.w, TENANT, l4.admin, 0, l4.body());
    expect((await p4).policyVersion).toBe(0);
    await ch4;
  });
});

describe('concurrent landings', () => {
  test('twenty landings from one base produce one winner; duplicate attempt bursts return one record', async () => {
    const l1 = await landingWorld({ rules: [] });
    const auths1 = await Promise.all(
      Array.from({ length: 20 }, () => l1.authorize(l1.integrator, 'integrate'))
    );
    const { won, lost } = await settle(
      auths1.map((a, i) =>
        l1.w.authority.land(
          a,
          landInput({ attempt: `a-${i}`, revision: `r-${i}` })
        )
      )
    );
    expect(won).toHaveLength(1);
    expect(lost).toEqual(Array(19).fill('stale_head'));
    expect(await l1.w.backend.list('authority/head/')).toHaveLength(1);

    const l2 = await landingWorld({ rules: [] });
    const auths2 = await Promise.all(
      Array.from({ length: 20 }, () => l2.authorize(l2.integrator, 'integrate'))
    );
    const records = await Promise.all(
      auths2.map((a) => l2.w.authority.land(a, landInput({ attempt: 'one' })))
    );
    expect(new Set(records.map((r) => r.id)).size).toBe(1);
    expect(await l2.w.backend.list('authority/head/')).toHaveLength(1);
  });

  test('contending integrators rebuild, revalidate evidence on new bases, and form one chain', async () => {
    const l = await landingWorld();
    const names = ['one', 'two', 'three', 'four', 'five'];
    let rounds = 0;
    const integrate = async (name: string, i: number) => {
      for (let round = 0; round < 20; round++) {
        rounds++;
        const base =
          (await l.w.authority.head(TENANT, 'app', 'main'))?.id ?? null;
        const c = candidate(base, `${name}-${round}`, [`src/${name}.ts`]);
        const evidence = await l.evidence(c);
        try {
          return await l.land(
            {
              attempt: name,
              base,
              revision: c.revision,
              changedPaths: [...c.paths],
              evidence,
            },
            i % 2 === 0 ? l.integrator : l.integrator2
          );
        } catch (error) {
          const code = (error as AuthorityError).code;
          if (code !== 'stale_head' && code !== 'stale_evidence') throw error;
        }
      }
      throw new Error(`${name} never landed`);
    };
    const records = await Promise.all(names.map(integrate));
    expect(rounds).toBeGreaterThan(names.length);
    const chain = [...records].sort((a, b) => a.version - b.version);
    expect(chain.map((r) => r.version)).toEqual([0, 1, 2, 3, 4]);
    expect(new Set(chain.map((r) => r.attempt)).size).toBe(5);
    for (const [i, rec] of chain.entries()) {
      expect(rec.previous).toBe(i === 0 ? null : (chain[i - 1]?.id ?? ''));
      for (const id of rec.evidence) {
        expect((await l.w.authority.evidence(TENANT, id))?.base).toBe(
          rec.previous
        );
      }
    }
  });
});

describe('two authorities racing', () => {
  test('two authorities racing from one base or stale cache never fork or double-land', async () => {
    const l1 = await landingWorld({ rules: [] });
    const b1 = await another(l1.w);
    const { won, lost } = await settle([
      l1.w.authority.land(
        await authorizeOn(l1, l1.w, l1.integrator),
        landInput({ attempt: 'a', revision: 'ra' })
      ),
      b1.authority.land(
        await authorizeOn(l1, b1, l1.integrator),
        landInput({ attempt: 'b', revision: 'rb' })
      ),
    ]);
    expect(won).toHaveLength(1);
    expect(lost).toEqual(['stale_head']);
    expect(await l1.w.backend.list('authority/head/')).toHaveLength(1);

    const l2 = await landingWorld({ rules: [] });
    const b2 = await another(l2.w);
    expect(await b2.authority.head(TENANT, 'app', 'main')).toBeNull();
    const k = await l2.land({ attempt: 'k', revision: 'rk' }, l2.integrator2);
    const a = await b2.authority.land(
      await authorizeOn(l2, b2, l2.integrator),
      landInput({ attempt: 'a', base: k.id, revision: 'ra1' })
    );
    expect([a.version, a.previous]).toEqual([1, k.id]);
    await refused(
      b2.authority.land(
        await authorizeOn(l2, b2, l2.integrator),
        landInput({ attempt: 'a', base: null, revision: 'ra0' })
      ),
      'attempt_reused'
    );
    await refused(
      l2.land({ attempt: 'a', base: a.id, revision: 'ra2' }),
      'attempt_reused'
    );
    expect(await l2.w.backend.list('authority/head/')).toHaveLength(2);
  });

  test('two authorities racing same attempt land once and reject reservation races cleanly', async () => {
    const l1 = await landingWorld({ rules: [] });
    const b1 = await another(l1.w);
    const res = await Promise.allSettled([
      l1.w.authority.land(
        await authorizeOn(l1, l1.w, l1.integrator),
        landInput({ attempt: 'same', revision: 'r' })
      ),
      b1.authority.land(
        await authorizeOn(l1, b1, l1.integrator),
        landInput({ attempt: 'same', revision: 'r' })
      ),
    ]);
    const landed = res
      .filter(
        (r): r is PromiseFulfilledResult<ServiceHeadRecordV2> =>
          r.status === 'fulfilled'
      )
      .map((r) => r.value);
    for (const r of res) {
      if (r.status === 'rejected') {
        expect((r.reason as AuthorityError).code).toBe('conflict');
      }
    }
    expect(new Set(landed.map((r) => r.id)).size).toBe(1);
    const retry = await b1.authority.land(
      await authorizeOn(l1, b1, l1.integrator),
      landInput({ attempt: 'same', revision: 'r' })
    );
    expect(retry.id).toBe(landed[0]?.id ?? '');

    const l2 = await landingWorld({ rules: [] });
    const held = holdBackend(l2.w.backend, 'putIf', 'authority/attempt/');
    const b2 = await another(l2.w, { backend: held.backend });
    const paused = b2.authority.land(
      await authorizeOn(l2, b2, l2.integrator),
      landInput({ attempt: 'same', revision: 'r' })
    );
    await held.entered;
    const rec = await l2.land({ attempt: 'same', revision: 'r' });
    held.release();
    await refused(paused, 'conflict');
    expect([
      rec.version,
      (await l2.w.backend.list('authority/head/')).length,
    ]).toEqual([0, 1]);
  });

  test('paused attempt reads or head creates reconcile cleanly with winner of same attempt', async () => {
    const l1 = await landingWorld({ rules: [] });
    const h1 = holdBackend(
      l1.w.backend,
      'getVersioned',
      'authority/attempt/',
      'after'
    );
    const b1 = await another(l1.w, { backend: h1.backend });
    const late = b1.authority.land(
      await authorizeOn(l1, b1, l1.integrator),
      landInput({ attempt: 'same', revision: 'r' })
    );
    await h1.entered;
    const rec1 = await l1.land({ attempt: 'same', revision: 'r' });
    h1.release();
    expect((await late).id).toBe(rec1.id);
    expect(await l1.w.backend.list('authority/head/')).toHaveLength(1);

    const l2 = await landingWorld({ rules: [] });
    const h2 = holdBackend(l2.w.backend, 'putIfAbsent', 'authority/head/');
    const b2 = await another(l2.w, { backend: h2.backend });
    const heldCreate = b2.authority.land(
      await authorizeOn(l2, b2, l2.integrator),
      landInput({ attempt: 'same', revision: 'r' })
    );
    await h2.entered;
    const rec2 = await l2.land({ attempt: 'same', revision: 'r' });
    h2.release();
    expect((await heldCreate).id).toBe(rec2.id);
    expect(await l2.w.backend.list('authority/head/')).toHaveLength(1);
  });
});

describe('multi-process OS landings', () => {
  test('SIGKILL after reserve or head write recovers cleanly on retry', () => {
    const d1 = tempDir();
    const d2 = tempDir();
    try {
      runFixture('land-setup', d1.dir);
      expect(runFixture('land', d1.dir, 'a-1', 'reserve').signalCode).toBe(
        'SIGKILL'
      );
      expect(json(runFixture('land-inspect', d1.dir)).chain).toEqual([]);
      const r1 = json(runFixture('land', d1.dir, 'a-1'));
      expect(r1.version).toBe(0);
      expect(json(runFixture('land-inspect', d1.dir)).chain).toEqual([
        { version: 0, id: r1.landed ?? '', attempt: 'a-1' },
      ]);

      runFixture('land-setup', d2.dir);
      expect(runFixture('land', d2.dir, 'a-1', 'record').signalCode).toBe(
        'SIGKILL'
      );
      const before = json(runFixture('land-inspect', d2.dir));
      expect(before.chain).toHaveLength(1);
      expect(before.audit).toEqual([]);
      const r2 = json(runFixture('land', d2.dir, 'a-1'));
      expect(r2.landed).toBe(before.chain[0]?.id ?? '');
      const after = json(runFixture('land-inspect', d2.dir));
      expect(after.chain).toEqual(before.chain);
      expect(after.audit).toEqual(['allow']);
    } finally {
      d1.cleanup();
      d2.cleanup();
    }
  }, 60_000);

  test('concurrent OS processes racing from one base or retrying same attempt land once', async () => {
    const d1 = tempDir();
    const d2 = tempDir();
    try {
      runFixture('land-setup', d1.dir);
      const baseRace = await raceProcesses(
        d1.dir,
        ['land', d1.dir, 'p-1'],
        ['land', d1.dir, 'p-2']
      );
      expect(baseRace.filter((r) => r.landed !== undefined)).toHaveLength(1);
      expect(baseRace.filter((r) => r.refused === 'stale_head')).toHaveLength(
        1
      );
      expect(json(runFixture('land-inspect', d1.dir)).chain).toHaveLength(1);

      runFixture('land-setup', d2.dir);
      const dupRace = await raceProcesses(
        d2.dir,
        ['land', d2.dir, 'same'],
        ['land', d2.dir, 'same']
      );
      const chain = json(runFixture('land-inspect', d2.dir)).chain;
      expect(chain).toHaveLength(1);
      for (const r of dupRace) {
        if (r.landed === undefined) expect(r.refused).toBe('conflict');
        else expect(r.landed).toBe(chain[0]?.id ?? '');
      }
    } finally {
      d1.cleanup();
      d2.cleanup();
    }
  }, 60_000);
});
