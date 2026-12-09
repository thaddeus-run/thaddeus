import { describe, expect, test } from 'bun:test';

import {
  Authority,
  type AuthorityError,
  type ServiceHeadRecordV2,
} from '../src';
import { changePolicy, refused, revoke, use } from './helpers';
import {
  candidate,
  type Landing,
  landingWorld,
  TENANT,
} from './landing-helpers';

async function settle<T>(
  promises: Promise<T>[]
): Promise<{ won: T[]; lost: string[] }> {
  const results = await Promise.allSettled(promises);
  const won: T[] = [];
  const lost: string[] = [];
  for (const result of results) {
    if (result.status === 'fulfilled') won.push(result.value);
    else lost.push((result.reason as AuthorityError).code);
  }
  return { won, lost };
}

// Starts a landing of the first candidate on `main` with its evidence
// already recorded, so the next call can race it.
async function readyToLand(l: Landing) {
  const evidence = await l.evidence(candidate(null));
  const authorization = await l.authorize(l.integrator, 'integrate');
  return () =>
    l.w.authority.land(authorization, {
      view: 'main',
      attempt: 'race',
      base: null,
      revision: 'rev-1',
      changedPaths: ['src/a.ts'],
      evidence,
    });
}

describe('landing against revocation and policy changes', () => {
  test('a landing that enters the lock before the integrator is revoked lands', async () => {
    const l = await landingWorld();
    const land = await readyToLand(l);
    const landing = land();
    const revoking = revoke(l.w, TENANT, l.admin, { did: l.integrator.did });
    const record = await landing;
    await revoking;
    expect(record.version).toBe(0);
    // The record names the credential that is now revoked.
    expect(record.requestedBy.principal).toBe(l.integrator.did);
  });

  test('a revocation that enters the lock first refuses the landing', async () => {
    const l = await landingWorld();
    const land = await readyToLand(l);
    const revoking = revoke(l.w, TENANT, l.admin, { did: l.integrator.did });
    const landing = land();
    await revoking;
    await refused(landing, 'revoked');
    expect(await l.w.authority.head(TENANT, 'app', 'main')).toBeNull();
  });

  test('revoking an approver: before the landing refuses it, after leaves it', async () => {
    const l = await landingWorld();
    const land = await readyToLand(l);
    const revoking = revoke(l.w, TENANT, l.admin, { did: l.bob.did });
    const landing = land();
    await revoking;
    await refused(landing, 'stale_evidence');

    const m = await landingWorld();
    const landM = await readyToLand(m);
    const landed = landM();
    const revoked = revoke(m.w, TENANT, m.admin, { did: m.bob.did });
    expect((await landed).version).toBe(0);
    await revoked;
  });

  test('a policy change: before the landing makes its evidence stale, after leaves it', async () => {
    const l = await landingWorld();
    const land = await readyToLand(l);
    const changing = changePolicy(l.w, TENANT, l.admin, 0, l.body());
    const landing = land();
    await changing;
    await refused(landing, 'stale_evidence');

    const m = await landingWorld();
    const landM = await readyToLand(m);
    const landed = landM();
    const changed = changePolicy(m.w, TENANT, m.admin, 0, m.body());
    expect((await landed).policyVersion).toBe(0);
    await changed;
  });
});

describe('concurrent landings', () => {
  test('twenty landings from one base: exactly one wins', async () => {
    const l = await landingWorld({ rules: [] });
    const authorizations = await Promise.all(
      Array.from({ length: 20 }, () => l.authorize(l.integrator, 'integrate'))
    );
    const { won, lost } = await settle(
      authorizations.map((authorization, i) =>
        l.w.authority.land(authorization, {
          view: 'main',
          attempt: `a-${i}`,
          base: null,
          revision: `rev-${i}`,
          changedPaths: ['src/a.ts'],
        })
      )
    );
    expect(won).toHaveLength(1);
    expect(lost).toEqual(Array(19).fill('stale_head'));
    expect(await l.w.backend.list('authority/head/')).toHaveLength(1);
  });

  test('contending integrators each rebuild, revalidate and land exactly once', async () => {
    const l = await landingWorld();
    const names = ['one', 'two', 'three', 'four', 'five'];
    let rounds = 0;
    const integrate = async (name: string, i: number) => {
      for (let round = 0; round < 20; round++) {
        rounds++;
        const tip = await l.w.authority.head(TENANT, 'app', 'main');
        const base = tip?.id ?? null;
        const c = candidate(base, `${name}-${round}`, [`src/${name}.ts`]);
        const evidence = await l.evidence(c);
        try {
          return await l.land(
            {
              attempt: name,
              base,
              revision: c.revision,
              changedPaths: c.paths as string[],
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
    // The race really happened: some rounds lost.
    expect(rounds).toBeGreaterThan(names.length);
    const chain = [...records].sort((a, b) => a.version - b.version);
    expect(chain.map((r) => r.version)).toEqual([0, 1, 2, 3, 4]);
    expect(new Set(chain.map((r) => r.attempt)).size).toBe(5);
    for (const [i, record] of chain.entries()) {
      expect(record.previous).toBe(i === 0 ? null : (chain[i - 1]?.id ?? ''));
      // Every cited piece of evidence was recorded on the base it landed on.
      for (const id of record.evidence) {
        expect((await l.w.authority.evidence(TENANT, id))?.base).toBe(
          record.previous
        );
      }
    }
  });

  test('twenty tries of one attempt land it once and all get its record', async () => {
    const l = await landingWorld({ rules: [] });
    const authorizations = await Promise.all(
      Array.from({ length: 20 }, () => l.authorize(l.integrator, 'integrate'))
    );
    const records = await Promise.all(
      authorizations.map((authorization) =>
        l.w.authority.land(authorization, {
          view: 'main',
          attempt: 'one',
          base: null,
          revision: 'rev-1',
          changedPaths: ['src/a.ts'],
        })
      )
    );
    expect(new Set(records.map((r) => r.id)).size).toBe(1);
    expect(await l.w.backend.list('authority/head/')).toHaveLength(1);
  });
});

describe('two authorities over one backend', () => {
  async function pair() {
    const l = await landingWorld({ rules: [] });
    const second = await Authority.open({
      backend: l.w.backend,
      signer: l.w.service,
      now: l.w.clock.now,
    });
    const other = { ...l.w, authority: second };
    const action = {
      scope: 'integrate' as const,
      tenant: TENANT,
      repo: 'app',
      paths: ['**'],
    };
    const token = l.tokens.get(l.integrator.did) ?? '';
    const onFirst = () => use(l.w, l.integrator, token, action);
    const onSecond = () => use(other, l.integrator, token, action);
    return { l, second, onFirst, onSecond };
  }

  const input = (attempt: string, base: string | null, revision: string) => ({
    view: 'main',
    attempt,
    base,
    revision,
    changedPaths: ['src/a.ts'],
  });

  test('landings from one base through both: exactly one wins', async () => {
    const { l, second, onFirst, onSecond } = await pair();
    const { won, lost } = await settle([
      l.w.authority.land(await onFirst(), input('a', null, 'ra')),
      second.land(await onSecond(), input('b', null, 'rb')),
    ]);
    expect(won).toHaveLength(1);
    expect(lost).toEqual(['stale_head']);
    expect(await l.w.backend.list('authority/head/')).toHaveLength(1);
  });

  test('one attempt through both lands once', async () => {
    const { l, second, onFirst, onSecond } = await pair();
    const results = await Promise.allSettled([
      l.w.authority.land(await onFirst(), input('same', null, 'r')),
      second.land(await onSecond(), input('same', null, 'r')),
    ]);
    const landed = results
      .filter(
        (r): r is PromiseFulfilledResult<ServiceHeadRecordV2> =>
          r.status === 'fulfilled'
      )
      .map((r) => r.value);
    // A try that lost the reservation race is told to retry; it never
    // lands a second record.
    for (const r of results) {
      if (r.status === 'rejected') {
        expect((r.reason as AuthorityError).code).toBe('conflict');
      }
    }
    expect(new Set(landed.map((r) => r.id)).size).toBe(1);
    expect(await l.w.backend.list('authority/head/')).toHaveLength(1);
    // The retry gets the record from whichever authority it reaches.
    const retry = await second.land(await onSecond(), input('same', null, 'r'));
    expect(retry.id).toBe(landed[0]?.id ?? '');
  });

  test('a try that missed the reservation still finds its attempt once landed', async () => {
    const l = await landingWorld({ rules: [] });
    // The second authority's backend pauses right after its first read of
    // the attempt's reservation, so another try can land in between.
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached = () => {};
    const atGate = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let paused = false;
    const backend = l.w.backend;
    const held = new Proxy(backend, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== 'function') return value;
        const call = (...args: unknown[]) =>
          (value as (...a: unknown[]) => unknown).apply(target, args);
        if (prop !== 'getVersioned') return call;
        return async (...args: unknown[]) => {
          const result = await call(...args);
          if (!paused && String(args[0]).startsWith('authority/attempt/')) {
            paused = true;
            reached();
            await gate;
          }
          return result;
        };
      },
    });
    const second = await Authority.open({
      backend: held,
      signer: l.w.service,
      now: l.w.clock.now,
    });
    const action = {
      scope: 'integrate' as const,
      tenant: TENANT,
      repo: 'app',
      paths: ['**'],
    };
    const token = l.tokens.get(l.integrator.did) ?? '';
    const late = second.land(
      await use({ ...l.w, authority: second }, l.integrator, token, action),
      input('same', null, 'r')
    );
    await atGate;
    const record = await l.w.authority.land(
      await use(l.w, l.integrator, token, action),
      input('same', null, 'r')
    );
    release();
    expect((await late).id).toBe(record.id);
    expect(await backend.list('authority/head/')).toHaveLength(1);
  });

  test('a try whose reservation changed under it is told to retry', async () => {
    const l = await landingWorld({ rules: [] });
    // The second authority's backend holds its reservation write until the
    // test lets it go.
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached = () => {};
    const atGate = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const backend = l.w.backend;
    const held = new Proxy(backend, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== 'function') return value;
        const call = (...args: unknown[]) =>
          (value as (...a: unknown[]) => unknown).apply(target, args);
        if (prop !== 'putIf') return call;
        return async (...args: unknown[]) => {
          if (String(args[0]).startsWith('authority/attempt/')) {
            reached();
            await gate;
          }
          return call(...args);
        };
      },
    });
    const second = await Authority.open({
      backend: held,
      signer: l.w.service,
      now: l.w.clock.now,
    });
    const action = {
      scope: 'integrate' as const,
      tenant: TENANT,
      repo: 'app',
      paths: ['**'],
    };
    const token = l.tokens.get(l.integrator.did) ?? '';
    const paused = second.land(
      await use({ ...l.w, authority: second }, l.integrator, token, action),
      input('same', null, 'r')
    );
    await atGate;
    const record = await l.w.authority.land(
      await use(l.w, l.integrator, token, action),
      input('same', null, 'r')
    );
    release();
    await refused(paused, 'conflict');
    expect(await backend.list('authority/head/')).toHaveLength(1);
    expect(record.version).toBe(0);
  });

  test('a stale duplicate through an authority with an old cache cannot land an attempt twice', async () => {
    const { l, second, onSecond } = await pair();
    const onFirst = (who: typeof l.integrator) =>
      use(l.w, who, l.tokens.get(who.did) ?? '', {
        scope: 'integrate',
        tenant: TENANT,
        repo: 'app',
        paths: ['**'],
      });
    // The second authority caches "no head yet".
    expect(await second.head(TENANT, 'app', 'main')).toBeNull();
    const k = await l.w.authority.land(
      await onFirst(l.integrator2),
      input('k', null, 'rk')
    );
    const a = await l.w.authority.land(
      await onFirst(l.integrator),
      input('a', k.id, 'ra1')
    );
    // A delayed try of attempt a from before k landed reaches the second
    // authority, and then the caller rebuilds on the head and tries again.
    await refused(
      second.land(await onSecond(), input('a', null, 'ra0')),
      'attempt_reused'
    );
    await refused(
      l.w.authority.land(await onFirst(l.integrator), input('a', a.id, 'ra2')),
      'attempt_reused'
    );
    expect(await l.w.backend.list('authority/head/')).toHaveLength(2);
  });

  test('a try that loses the create to another try of its attempt gets that record', async () => {
    const l = await landingWorld({ rules: [] });
    // The first authority's backend holds its head-record create until the
    // test lets it go, after its reservation is written.
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached = () => {};
    const atGate = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const backend = l.w.backend;
    const held = new Proxy(backend, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== 'function') return value;
        const call = (...args: unknown[]) =>
          (value as (...a: unknown[]) => unknown).apply(target, args);
        if (prop !== 'putIfAbsent') return call;
        return async (...args: unknown[]) => {
          if (String(args[0]).startsWith('authority/head/')) {
            reached();
            await gate;
          }
          return call(...args);
        };
      },
    });
    const first = await Authority.open({
      backend: held,
      signer: l.w.service,
      now: l.w.clock.now,
    });
    const action = {
      scope: 'integrate' as const,
      tenant: TENANT,
      repo: 'app',
      paths: ['**'],
    };
    const token = l.tokens.get(l.integrator.did) ?? '';
    const held1 = first.land(
      await use({ ...l.w, authority: first }, l.integrator, token, action),
      input('same', null, 'r')
    );
    await atGate;
    // The second try reads the first one's reservation, finds no record yet
    // and wins the create.
    const record = await l.w.authority.land(
      await use(l.w, l.integrator, token, action),
      input('same', null, 'r')
    );
    release();
    expect((await held1).id).toBe(record.id);
    expect(await backend.list('authority/head/')).toHaveLength(1);
  });

  test('an authority with an old cached head still lands on the real one', async () => {
    const { l, second, onFirst, onSecond } = await pair();
    // The second authority caches "no head yet".
    expect(await second.head(TENANT, 'app', 'main')).toBeNull();
    const first = await l.w.authority.land(
      await onFirst(),
      input('a', null, 'ra')
    );
    const next = await second.land(
      await onSecond(),
      input('b', first.id, 'rb')
    );
    expect(next.version).toBe(1);
    expect(next.previous).toBe(first.id);
  });
});
