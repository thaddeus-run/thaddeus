import { MemoryBackend } from '@thaddeus.run/persist';
import { describe, expect, test } from 'bun:test';

import { changePolicy, HOUR, issue, refused, revoke } from './helpers';
import { type Landing, landingWorld, TENANT } from './landing-helpers';

async function vetoAuth(l: Landing) {
  const authorization = await l.authorize(l.alice, 'review', ['src/auth/**']);
  return {
    authorization,
    veto: () =>
      l.w.authority.veto(authorization, {
        view: 'main',
        reason: 'the token check is wrong',
      }),
  };
}

const AUTH = {
  attempt: 'auth',
  changedPaths: ['src/auth/token.ts'],
} as const;

describe('vetoes', () => {
  test('a standing veto refuses landings that change a vetoed path, and only those', async () => {
    const l = await landingWorld({ rules: [] });
    const { veto } = await vetoAuth(l);
    const recorded = await veto();
    expect(recorded.paths).toEqual(['src/auth/**']);
    const error = await refused(l.land(AUTH), 'vetoed');
    expect(error.message).toContain('the token check is wrong');
    expect(error.message).toContain(recorded.id);
    const other = await l.land({
      attempt: 'other',
      changedPaths: ['src/a.ts'],
    });
    expect(other.version).toBe(0);
    // advance is held to it too.
    await refused(
      l.w.authority.advance(await l.authorize(l.integrator, 'integrate'), {
        view: 'main',
        expectedVersion: 0,
        revision: 'rev-2',
        changedPaths: ['src/auth/token.ts'],
      }),
      'vetoed'
    );
    // A veto on main says nothing about another view.
    await l.land({ ...AUTH, view: 'dev' });
    const audit = (await l.w.authority.audit(TENANT)).filter(
      (r) => r.event === 'veto.record'
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]?.paths).toEqual(['src/auth/**']);
  });

  test('only the principal who vetoed may withdraw it, and that lifts it', async () => {
    const l = await landingWorld({ rules: [] });
    const { veto } = await vetoAuth(l);
    const { id } = await veto();
    await refused(
      l.w.authority.withdrawVeto(await l.authorize(l.bob, 'review'), {
        view: 'main',
        veto: id,
      }),
      'policy_denied'
    );
    await l.w.authority.withdrawVeto(await l.authorize(l.alice, 'review'), {
      view: 'main',
      veto: id,
    });
    const [state] = await l.w.authority.vetoes(TENANT, 'app', 'main');
    expect(state?.status).toBe('withdrawn');
    expect((await l.land(AUTH)).version).toBe(0);
  });

  test('revoking the reviewer lifts the veto; their credential expiring does not', async () => {
    const l = await landingWorld({ rules: [] });
    const { veto } = await vetoAuth(l);
    await veto();
    // Past the longest human session: alice's credential has expired. The
    // integrator, whose own credential expired too, gets a new one.
    l.w.clock.advance(13 * HOUR);
    l.tokens.set(
      l.integrator.did,
      await issue(l.w, l.integrator, {
        tenant: TENANT,
        kind: 'worker',
        grants: [{ repo: 'app', scopes: ['integrate'], paths: ['**'] }],
      })
    );
    await refused(l.land(AUTH), 'vetoed');
    expect((await l.w.authority.vetoes(TENANT, 'app', 'main'))[0]?.status).toBe(
      'standing'
    );
    await revoke(l.w, TENANT, l.admin, { did: l.alice.did });
    expect((await l.w.authority.vetoes(TENANT, 'app', 'main'))[0]?.status).toBe(
      'lapsed'
    );
    expect((await l.land(AUTH)).version).toBe(0);
  });

  test('removing the review grant lifts the veto', async () => {
    const l = await landingWorld({ rules: [] });
    const { veto } = await vetoAuth(l);
    await veto();
    const body = l.body([]);
    await changePolicy(l.w, TENANT, l.admin, 0, {
      ...body,
      members: body.members.filter((m) => m.subject !== l.alice.did),
    });
    expect((await l.land(AUTH)).version).toBe(0);
  });

  test('narrowing the review grant away from the vetoed paths lifts the veto', async () => {
    const l = await landingWorld({ rules: [] });
    const { veto } = await vetoAuth(l);
    await veto();
    const body = l.body([]);
    await changePolicy(l.w, TENANT, l.admin, 0, {
      ...body,
      members: body.members.map((m) =>
        m.subject === l.alice.did
          ? {
              ...m,
              grants: [{ repo: 'app', scopes: ['review'], paths: ['docs/**'] }],
            }
          : m
      ),
    });
    const [state] = await l.w.authority.vetoes(TENANT, 'app', 'main');
    expect(state?.status).toBe('lapsed');
    expect((await l.land(AUTH)).version).toBe(0);
  });

  test('a veto entering the lock before a landing refuses it; after, the landing stands', async () => {
    const l = await landingWorld({ rules: [] });
    const { veto } = await vetoAuth(l);
    const integrate = await l.authorize(l.integrator, 'integrate');
    const vetoing = veto();
    const landing = l.w.authority.land(integrate, {
      view: 'main',
      base: null,
      revision: 'rev-1',
      ...AUTH,
    });
    await vetoing;
    await refused(landing, 'vetoed');

    const m = await landingWorld({ rules: [] });
    const later = await vetoAuth(m);
    const integrateM = await m.authorize(m.integrator, 'integrate');
    const landed = m.w.authority.land(integrateM, {
      view: 'main',
      base: null,
      revision: 'rev-1',
      ...AUTH,
    });
    const vetoed = later.veto();
    const record = await landed;
    await vetoed;
    expect(record.version).toBe(0);
    // The veto stands for what comes next.
    await refused(
      m.land({ ...AUTH, attempt: 'next', base: record.id, revision: 'rev-2' }),
      'vetoed'
    );
  });

  test('a withdrawal retried after a lost answer keeps the time it was stored at', async () => {
    const backend = new LosingBackend();
    const l = await landingWorld({ backend, rules: [] });
    const { veto } = await vetoAuth(l);
    const { id } = await veto();
    const withdraw = async () =>
      l.w.authority.withdrawVeto(await l.authorize(l.alice, 'review'), {
        view: 'main',
        veto: id,
      });
    backend.loseNext = true;
    let lost: unknown;
    try {
      await withdraw();
    } catch (error) {
      lost = error;
    }
    expect((lost as Error).message).toBe('connection lost');
    const stored = l.w.clock.now();
    l.w.clock.advance(60_000);
    await withdraw();
    const [state] = await l.w.authority.vetoes(TENANT, 'app', 'main');
    expect(state?.withdrawnAt).toBe(stored);
  });

  test('vetoes and withdrawals survive a restart', async () => {
    const l = await landingWorld({ rules: [] });
    const { veto } = await vetoAuth(l);
    const kept = await veto();
    const { id } = await veto();
    await l.w.authority.withdrawVeto(await l.authorize(l.alice, 'review'), {
      view: 'main',
      veto: id,
    });
    const reopened = await l.w.reopen();
    const states = await reopened.authority.vetoes(TENANT, 'app', 'main');
    expect(
      Object.fromEntries(states.map((s) => [s.veto.id, s.status]))
    ).toEqual({ [kept.id]: 'standing', [id]: 'withdrawn' });
  });

  test('a veto needs a review authorization and a reason', async () => {
    const l = await landingWorld({ rules: [] });
    const integrate = await l.authorize(l.integrator, 'integrate');
    await refused(
      () =>
        l.w.authority.veto(integrate, {
          view: 'main',
          reason: 'no',
        }),
      'scope_denied'
    );
    await refused(
      async () =>
        l.w.authority.veto(await l.authorize(l.alice, 'review'), {
          view: 'main',
          reason: '',
        }),
      'malformed'
    );
  });
});

// A MemoryBackend that, once armed, stores the next veto withdrawal and then
// throws, as a write whose answer was lost does.
class LosingBackend extends MemoryBackend {
  loseNext = false;

  override async putIfAbsent(key: string, bytes: Uint8Array): Promise<boolean> {
    const lose = this.loseNext && key.endsWith('/withdrawn');
    if (lose) this.loseNext = false;
    const created = await super.putIfAbsent(key, bytes);
    if (lose) throw new Error('connection lost');
    return created;
  }
}
