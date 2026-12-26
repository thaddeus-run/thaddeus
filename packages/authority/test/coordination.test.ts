import { MemoryBackend } from '@thaddeus.run/persist';
import { decodeRecord, encodeRecord } from '@thaddeus.run/store';
import { describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  Authority,
  type AuthorityError,
  type ServiceHeadRecordV2,
  type ServiceSigner,
} from '../src';
import {
  act,
  another,
  authorizeOn,
  bytes,
  candidate,
  changePolicy,
  Clock,
  FaultyBackend,
  gate,
  grant,
  holdBackend,
  Identity,
  issue,
  landingWorld,
  landInput,
  MAIN_RULE,
  member,
  pausing,
  policy,
  refused,
  rejectsWith,
  revoke,
  runFixture,
  spawnFixture,
  tempDir,
  TENANT,
  text,
  use,
  waitForFile,
  type World,
  world,
} from './helpers';

describe('cross-authority visibility', () => {
  test('revocation stops authorize, recheck, landing, and key custody on another authority', async () => {
    const l = await landingWorld({ rules: [] });
    const b = await another(l.w);
    const held = await authorizeOn(l, b, l.integrator);
    await revoke(l.w, TENANT, l.admin, {
      credential: l.tokens.get(l.integrator.did) ?? '',
    });
    await refused(authorizeOn(l, b, l.integrator), 'revoked');
    await refused(b.authority.recheck(held), 'revoked');
    await refused(
      b.authority.land(held, landInput({ attempt: 'a' })),
      'revoked'
    );
    expect(await b.authority.head(TENANT, 'app', 'main')).toBeNull();

    const w = await world();
    const admin = Identity.create();
    const agent = Identity.create();
    const g = [grant(['read', 'edit'])];
    await w.authority.createTenant(
      TENANT,
      policy([admin], [member(agent, 'agent', g)])
    );
    const tok = await issue(w, agent, {
      tenant: TENANT,
      kind: 'agent',
      grants: g,
    });
    const b2 = await another(w);
    const edit = await use(b2, agent, tok, act('edit', ['**']));
    const read = await use(b2, agent, tok, act('read', ['**']));
    const sealed = await b2.custody.seal(edit, 'a.txt', bytes('secret'));
    expect(text(await b2.custody.open(read, 'a.txt', sealed))).toBe('secret');

    await revoke(w, TENANT, admin, { did: agent.did });
    await refused(b2.custody.open(read, 'a.txt', sealed), 'revoked');
    await refused(b2.custody.seal(edit, 'b.txt', bytes('more')), 'revoked');
  });

  test('policy updates, member additions, and removals propagate across authorities', async () => {
    const l = await landingWorld({ rules: [] });
    const b = await another(l.w);
    const auth = await authorizeOn(l, b, l.integrator);
    const newcomer = Identity.create();
    const g = [grant(['integrate'])];
    const body = l.body([]);

    await changePolicy(l.w, TENANT, l.admin, 0, {
      ...body,
      members: [
        ...body.members.filter((m) => m.subject !== l.integrator.did),
        member(newcomer, 'worker', g),
      ],
    });
    await refused(
      b.authority.land(auth, landInput({ attempt: 'rm' })),
      'policy_denied'
    );
    await refused(authorizeOn(l, b, l.integrator), 'policy_denied');
    expect((await b.authority.refresh(TENANT)).version).toBe(1);

    const tok = await issue(b, newcomer, {
      tenant: TENANT,
      kind: 'worker',
      grants: g,
    });
    const rec = await b.authority.land(
      await use(b, newcomer, tok, act('integrate', ['**'])),
      landInput({ attempt: 'n' })
    );
    expect(rec.requestedBy.principal).toBe(newcomer.did);

    // Authority C has never refreshed past v0 yet advances cleanly from v1 to v2.
    const c = await another(l.w);
    const next = (await changePolicy(
      c,
      TENANT,
      l.admin,
      1,
      l.body([MAIN_RULE])
    )) as { version: number };
    expect(next.version).toBe(2);
    expect((await l.w.authority.refresh(TENANT)).version).toBe(2);
  });

  test('tenant creation, head advances, and vetoes propagate; warm and fresh agree', async () => {
    const l = await landingWorld({ rules: [] });
    const b = await another(l.w);
    const admin = Identity.create();
    const worker = Identity.create();
    const g = [grant(['integrate'])];
    await l.w.authority.createTenant(
      'later',
      policy([admin], [member(worker, 'worker', g)])
    );
    const tok = await issue(b, worker, {
      tenant: 'later',
      kind: 'worker',
      grants: g,
    });
    await use(b, worker, tok, act('integrate', ['**'], 'app', 'later'));
    await refused(
      b.authority.createTenant('later', policy([admin], [])),
      'tenant_exists'
    );

    expect(await b.authority.head(TENANT, 'app', 'main')).toBeNull();
    const first = await l.land({ attempt: 'a' });
    expect((await b.authority.head(TENANT, 'app', 'main'))?.id).toBe(first.id);

    const veto = await l.w.authority.veto(await l.authorize(l.alice, 'veto'), {
      view: 'main',
      reason: 'not this week',
    });
    const blocked = await refused(
      b.authority.land(
        await authorizeOn(l, b, l.integrator),
        landInput({ attempt: 'next', base: first.id, revision: 'rev-2' })
      ),
      'vetoed'
    );
    expect(blocked.message).toContain(veto.id);

    await l.w.authority.withdrawVeto(await l.authorize(l.alice, 'veto'), {
      view: 'main',
      veto: veto.id,
    });
    const second = await b.authority.land(
      await authorizeOn(l, b, l.integrator),
      landInput({ attempt: 'next', base: first.id, revision: 'rev-2' })
    );
    expect(second.version).toBe(1);

    await revoke(l.w, TENANT, l.admin, { did: l.integrator.did });
    await l.w.authority.veto(await l.authorize(l.alice, 'veto'), {
      view: 'main',
      reason: 'hold',
    });
    const fresh = await another(l.w);
    for (const on of [b, fresh]) {
      await refused(authorizeOn(l, on, l.integrator), 'revoked');
      expect(
        (await on.authority.vetoes(TENANT, 'app', 'main'))
          .map((v) => v.status)
          .sort()
      ).toEqual(['standing', 'withdrawn']);
    }
  });
});

describe('in-flight gate changes', () => {
  const holdPublication = (w: World) =>
    holdBackend(w.backend, 'putIfAbsent', 'authority/publication/');

  test('revocation, veto, policy change, or same-process refresh while in flight refuses landing', async () => {
    for (const kind of ['revoke', 'veto', 'policy'] as const) {
      const l = await landingWorld({
        rules: kind === 'policy' ? [MAIN_RULE] : [],
      });
      const pause = pausing(l.w.service);
      const a = await another(l.w, { signer: pause.signer });
      const evidence =
        kind === 'policy' ? await l.evidence(candidate(null)) : undefined;
      const inFlight = a.authority.land(
        await authorizeOn(l, a, l.integrator),
        landInput({ attempt: 'x', evidence })
      );
      await pause.signing();
      if (kind === 'revoke') {
        await revoke(l.w, TENANT, l.admin, { did: l.integrator.did });
      } else if (kind === 'veto') {
        await l.w.authority.veto(await l.authorize(l.bob, 'veto', ['src/**']), {
          view: 'main',
          reason: 'wait',
        });
      } else {
        await changePolicy(l.w, TENANT, l.admin, 0, l.body());
      }
      pause.release();
      const expected =
        kind === 'revoke'
          ? 'revoked'
          : kind === 'veto'
            ? 'vetoed'
            : 'stale_evidence';
      await refused(inFlight, expected);
      expect(await l.w.authority.head(TENANT, 'app', 'main')).toBeNull();
      expect(await l.w.backend.list('authority/attempt/')).toEqual([]);
    }

    const l = await landingWorld({ rules: [MAIN_RULE] });
    const evidence = await l.evidence(candidate(null));
    const held = holdBackend(l.w.backend, 'get', 'authority/evidence/');
    const a = await another(l.w, { backend: held.backend });
    const inFlight = a.authority.land(
      await authorizeOn(l, a, l.integrator),
      landInput({ attempt: 'e', evidence })
    );
    await held.entered;
    await revoke(l.w, TENANT, l.admin, { did: l.integrator.did });
    await a.authority.refresh(TENANT);
    held.release();
    await refused(inFlight, 'revoked');
    expect(await l.w.authority.head(TENANT, 'app', 'main')).toBeNull();
  });

  test('THA-97 a gate change between the last read and head publication wins across authorities', async () => {
    for (const kind of ['revoke', 'veto', 'policy'] as const) {
      const l = await landingWorld({ rules: [] });
      const held = holdPublication(l.w);
      const a = await another(l.w, { backend: held.backend });
      const inFlight = l.landOn(a, { attempt: 'x' });
      await held.entered;
      if (kind === 'revoke')
        await revoke(l.w, TENANT, l.admin, { did: l.integrator.did });
      else if (kind === 'veto')
        await l.w.authority.veto(await l.authorize(l.bob, 'veto'), {
          view: 'main',
          reason: 'hold',
        });
      else await changePolicy(l.w, TENANT, l.admin, 0, l.body([MAIN_RULE]));
      held.release();
      await refused(
        inFlight,
        kind === 'revoke'
          ? 'revoked'
          : kind === 'veto'
            ? 'vetoed'
            : 'requirements_unmet'
      );
      const restarted = await l.w.reopen();
      expect(await restarted.authority.head(TENANT, 'app', 'main')).toBeNull();
      expect(
        (await restarted.authority.audit(TENANT)).find(
          (r) => r.event === 'history.land'
        )?.outcome
      ).toBe('deny');
    }
  });

  test('THA-97 a revoked session or removed admin cannot lift a veto in flight', async () => {
    const l = await landingWorld({ rules: [] });
    const veto = await l.w.authority.veto(await l.authorize(l.alice, 'veto'), {
      view: 'main',
      reason: 'hold',
    });
    const token = await issue(l.w, l.alice, {
      kind: 'human',
      grants: [grant(['veto'])],
    });
    const held = holdPublication(l.w);
    const a = await another(l.w, { backend: held.backend });
    const withdrawing = a.authority.withdrawVeto(
      await use(a, l.alice, token, act('veto', ['**'])),
      { view: 'main', veto: veto.id }
    );
    await held.entered;
    await revoke(l.w, TENANT, l.admin, { credential: token });
    held.release();
    await refused(withdrawing, 'revoked');

    const pending = holdPublication(l.w);
    const b = await another(l.w, { backend: pending.backend });
    const revoking = revoke(b, TENANT, l.admin, { did: l.alice.did });
    await pending.entered;
    await changePolicy(l.w, TENANT, l.admin, 0, {
      ...l.body(),
      admins: [l.bob.did],
    });
    pending.release();
    await refused(revoking, 'not_an_admin');
    await refused(l.land({ attempt: 'blocked' }), 'vetoed');
  });

  test('THA-97 a later revocation finishes a winning head before it returns', async () => {
    const l = await landingWorld({ rules: [] });
    const held = holdBackend(l.w.backend, 'putIfAbsent', 'authority/head/');
    const a = await another(l.w, { backend: held.backend });
    const inFlight = l.landOn(a, { attempt: 'winner' });
    await held.entered;
    await revoke(l.w, TENANT, l.admin, { did: l.integrator.did });
    const head = await l.w.authority.head(TENANT, 'app', 'main');
    held.release();
    expect(head?.id).toBe((await inFlight).id);
    await refused(l.land({ attempt: 'later', base: head?.id }), 'revoked');
  });

  test('churning gates conflict', async () => {
    const m = await landingWorld({ rules: [] });
    let signed = 0;
    const churn: ServiceSigner = {
      did: m.w.service.did,
      sign: async (msg) => {
        signed += 1;
        await revoke(m.w, TENANT, m.admin, {
          credential: await issue(m.w, m.runner, {
            tenant: TENANT,
            kind: 'worker',
            grants: [grant(['execute'])],
          }),
        });
        return m.w.service.sign(msg);
      },
    };
    const b = await another(m.w, { signer: churn });
    await refused(
      b.authority.land(
        await authorizeOn(m, b, m.integrator),
        landInput({ attempt: 'c' })
      ),
      'conflict'
    );
    expect(signed).toBe(8);
    expect(await m.w.authority.head(TENANT, 'app', 'main')).toBeNull();
  });
});

describe('lost answers and storage integrity', () => {
  test('lost answers for revocation, policy handover, landing, and redemption hold on retry', async () => {
    const backend = new FaultyBackend();
    const l = await landingWorld({ backend, rules: [] });
    const b = await another(l.w);

    const ticket = await l.w.authority.queue(
      await l.authorize(l.integrator, 'integrate')
    );
    backend.arm('authority/ticket/');
    await rejectsWith(l.w.authority.redeem(ticket), 'connection lost');
    await refused(b.authority.redeem(ticket), 'ticket_used');

    backend.arm('authority/head/');
    await rejectsWith(l.land({ attempt: 'once' }), 'connection lost');
    const rec = await b.authority.land(
      await authorizeOn(l, b, l.integrator),
      landInput({ attempt: 'once' })
    );
    expect(rec.attempt).toBe('once');
    expect(await backend.list('authority/head/')).toHaveLength(1);

    const other = Identity.create();
    const handover = { ...l.body([]), admins: [other.did] };
    backend.arm('authority/policy/');
    await rejectsWith(
      changePolicy(l.w, TENANT, l.admin, 0, handover),
      'connection lost'
    );
    expect((await b.authority.refresh(TENANT)).admins).toEqual([other.did]);
    const retried = (await changePolicy(b, TENANT, l.admin, 0, handover)) as {
      version: number;
    };
    expect(retried.version).toBe(1);
    expect(await backend.list('authority/policy/')).toHaveLength(2);
    await refused(
      changePolicy(b, TENANT, other, 0, l.body([MAIN_RULE])),
      'conflict'
    );
    await refused(
      changePolicy(b, TENANT, l.admin, 1, l.body([])),
      'not_a_member'
    );

    backend.arm(`authority/policy/${TENANT}/000000000002`, 'before');
    const update = () => changePolicy(b, TENANT, other, 1, handover);
    await rejectsWith(update(), 'connection lost');
    expect(await update()).toMatchObject({ version: 2 });

    backend.arm('authority/revocation/');
    await rejectsWith(
      revoke(l.w, TENANT, other, { did: l.integrator.did }),
      'connection lost'
    );
    await refused(authorizeOn(l, b, l.integrator), 'revoked');
    await revoke(l.w, TENANT, other, { did: l.integrator.did });
    expect(
      (await backend.list('authority/revocation/')).filter((k) =>
        k.includes('/log/')
      )
    ).toHaveLength(2);
  });

  test('lost answers for vetoes and withdrawals are idempotent, view-scoped, and reject tamper', async () => {
    const backend = new FaultyBackend();
    const l = await landingWorld({ backend, rules: [] });
    const b = await another(l.w);

    backend.arm('authority/vetolog/');
    await rejectsWith(
      l.w.authority.veto(await l.authorize(l.alice, 'veto'), {
        view: 'main',
        reason: 'hold',
        attempt: 'v-1',
      }),
      'connection lost'
    );
    const retried = await b.authority.veto(
      await authorizeOn(l, b, l.alice, 'veto'),
      { view: 'main', reason: 'hold', attempt: 'v-1' }
    );
    expect(await backend.list('authority/vetolog/')).toHaveLength(1);
    expect(
      (await backend.list('authority/veto/')).filter((k) =>
        k.endsWith(retried.id)
      )
    ).toHaveLength(1);
    await refused(
      b.authority.veto(await authorizeOn(l, b, l.alice, 'veto'), {
        view: 'main',
        reason: 'other',
        attempt: 'v-1',
      }),
      'attempt_reused'
    );
    const releaseVeto = await l.w.authority.veto(
      await l.authorize(l.alice, 'veto'),
      { view: 'release', reason: 'hold', attempt: 'v-1' }
    );
    expect(releaseVeto.id).not.toBe(retried.id);

    backend.arm('authority/vetolog/');
    await rejectsWith(
      l.w.authority.withdrawVeto(await l.authorize(l.alice, 'veto'), {
        view: 'main',
        veto: retried.id,
      }),
      'connection lost'
    );
    const at = l.w.clock.now();
    l.w.clock.advance(60_000);
    await b.authority.withdrawVeto(await authorizeOn(l, b, l.alice, 'veto'), {
      view: 'main',
      veto: retried.id,
    });
    const [state] = await b.authority.vetoes(TENANT, 'app', 'main');
    expect(state?.status).toBe('withdrawn');
    expect(state?.withdrawnAt).toBe(at);
    const copy = (await backend.list('authority/veto/')).find((k) =>
      k.endsWith(`${retried.id}/withdrawn`)
    );
    const stored = await backend.get(copy ?? '');
    expect(
      stored === undefined ? null : (decodeRecord(stored) as { at: number }).at
    ).toBe(at);

    await backend.put(
      `authority/revocation/${TENANT}/log/${'0'.repeat(12)}`,
      encodeRecord({
        tenant: TENANT,
        seq: 7,
        credential: 'x',
        at: 0,
        by: '',
      })
    );
    await refused(b.authority.refresh(TENANT), 'invalid_claim');
    await refused(
      Authority.open({ backend, signer: b.service, now: b.clock.now }),
      'invalid_claim'
    );
  });
});

describe('contention, view isolation, and clocks', () => {
  test('multi-authority contention on one view builds one linear chain with no forks', async () => {
    const l = await landingWorld({ rules: [] });
    const authorities = [
      l.w,
      ...(await Promise.all([1, 2, 3, 4, 5].map(() => another(l.w)))),
    ];
    let staleHeads = 0;
    const landed: ServiceHeadRecordV2[] = [];
    await Promise.all(
      authorities.map(async (on, n) => {
        for (let i = 0; i < 4; i++) {
          const attempt = `p${n}-${i}`;
          for (;;) {
            const base =
              (await on.authority.head(TENANT, 'app', 'main'))?.id ?? null;
            try {
              landed.push(
                await on.authority.land(
                  await authorizeOn(l, on, l.integrator),
                  landInput({ attempt, base, revision: attempt })
                )
              );
              break;
            } catch (error) {
              if ((error as AuthorityError).code !== 'stale_head') throw error;
              staleHeads += 1;
            }
          }
        }
      })
    );
    expect(landed).toHaveLength(24);
    const chain: ServiceHeadRecordV2[] = [];
    for (let v = 0; ; v++) {
      const rec = await l.w.authority.headAt(TENANT, 'app', 'main', v);
      if (rec === null) break;
      chain.push(rec as ServiceHeadRecordV2);
    }
    expect(chain).toHaveLength(24);
    chain.forEach((rec, v) => {
      expect(rec.version).toBe(v);
      expect(rec.previous).toBe(v === 0 ? null : (chain[v - 1]?.id ?? ''));
    });
    expect(new Set(chain.map((r) => r.attempt)).size).toBe(24);
    expect(staleHeads).toBeGreaterThan(0);
  });

  test('different views and tenants run concurrently while one view serializes', async () => {
    const l = await landingWorld({ rules: [] });
    let inFlight = 0;
    let most = 0;
    const opened = gate();
    const counting: ServiceSigner = {
      did: l.w.service.did,
      sign: async (msg) => {
        inFlight += 1;
        most = Math.max(most, inFlight);
        if (inFlight === 4) opened.open();
        await Promise.race([opened.wait, Bun.sleep(200)]);
        inFlight -= 1;
        return l.w.service.sign(msg);
      },
    };
    const a = await another(l.w, { signer: counting });
    const auth = await authorizeOn(l, a, l.integrator);
    await Promise.all(
      ['v1', 'v2', 'v3', 'v4'].map((view) =>
        a.authority.land(auth, landInput({ attempt: view, view }))
      )
    );
    expect(most).toBe(4);

    most = 0;
    const settled = await Promise.allSettled(
      ['s1', 's2', 's3', 's4'].map((attempt) =>
        a.authority.land(
          auth,
          landInput({ attempt, view: 'same', revision: attempt })
        )
      )
    );
    expect(most).toBe(1);
    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1);

    const pause = pausing(l.w.service);
    const b = await another(l.w, { signer: pause.signer });
    const other = Identity.create();
    const agent = Identity.create();
    await b.authority.createTenant(
      'beta',
      policy([other], [member(agent, 'agent', [grant(['read'], ['**'], 'x')])])
    );
    const held = b.authority.land(
      await authorizeOn(l, b, l.integrator),
      landInput({ attempt: 'held' })
    );
    await pause.signing();
    await revoke(b, 'beta', other, { did: agent.did });
    pause.release();
    expect((await held).version).toBe(0);
  });

  test('DID revocation handles clock skew, repeated slow-clock revocations, and re-issuance', async () => {
    const l = await landingWorld({ rules: [] });
    const ahead = await another(l.w, {
      now: new Clock(l.w.clock.now() + 500).now,
    });
    const behind = await another(l.w, {
      now: new Clock(l.w.clock.now() - 500).now,
    });
    const g = [grant(['integrate'])];
    const action = act('integrate', ['**']);

    // Default skew catches credential issued by a fast clock just before revocation.
    const a1 = Identity.create();
    const fastTok = await issue(ahead, l.lead, {
      tenant: TENANT,
      kind: 'agent',
      subject: a1.did,
      grants: g,
    });
    await revoke(l.w, TENANT, l.admin, { did: a1.did });
    await refused(use(l.w, a1, fastTok, action), 'revoked');
    await refused(use(ahead, a1, fastTok, action), 'revoked');

    // Immediate re-issuance works even from a slower clock.
    const fresh = await issue(behind, l.lead, {
      tenant: TENANT,
      kind: 'agent',
      subject: a1.did,
      grants: g,
    });
    await use(behind, a1, fresh, action);
    await use(l.w, a1, fresh, action);

    // Second revocation from a slow clock catches credentials dated past the first.
    await revoke(behind, TENANT, l.admin, { did: a1.did });
    for (const on of [l.w, ahead, behind]) {
      await refused(use(on, a1, fresh, action), 'revoked');
    }

    // With clockSkewMs: 0 on a fresh tenant, a fast-clock credential survives a slower revocation.
    const l2 = await landingWorld({ rules: [] });
    const ahead2 = await another(l2.w, {
      now: new Clock(l2.w.clock.now() + 500).now,
    });
    const strict = await Authority.open({
      backend: l2.w.backend,
      signer: l2.w.service,
      now: l2.w.clock.now,
      clockSkewMs: 0,
    });
    const a2 = Identity.create();
    const tok2 = await issue(ahead2, l2.lead, {
      tenant: TENANT,
      kind: 'agent',
      subject: a2.did,
      grants: g,
    });
    await revoke({ ...l2.w, authority: strict }, TENANT, l2.admin, {
      did: a2.did,
    });
    expect((await use(ahead2, a2, tok2, action)).subject).toBe(a2.did);
  });

  test('clockSkewMs bounds validation and tight proofSkewMs re-issuance', async () => {
    const backend = new MemoryBackend();
    const service = Identity.create();
    for (const clockSkewMs of [-1, 1.5, 6 * 60 * 1000]) {
      await rejectsWith(
        Authority.open({ backend, signer: service, clockSkewMs }),
        'clockSkewMs'
      );
    }
    await rejectsWith(
      Authority.open({
        backend,
        signer: service,
        proofSkewMs: 1000,
        clockSkewMs: 500,
      }),
      'clockSkewMs must be 0..499'
    );

    const l = await landingWorld({ rules: [] });
    const tight = await Authority.open({
      backend: l.w.backend,
      signer: l.w.service,
      now: l.w.clock.now,
      proofSkewMs: 1000,
    });
    const on: World = { ...l.w, authority: tight };
    const agent = Identity.create();
    await revoke(on, TENANT, l.admin, { did: agent.did });
    const tok = await issue(on, l.lead, {
      tenant: TENANT,
      kind: 'agent',
      subject: agent.did,
      grants: [grant(['integrate'])],
    });
    await use(on, agent, tok, act('integrate', ['**']));
  });
});

describe('multi-process OS coordination', () => {
  test('warm OS process sees cross-process veto and lands once withdrawn', async () => {
    const { dir, cleanup } = tempDir();
    try {
      runFixture('coord-setup', dir);
      const r1 = join(dir, 'ready1');
      const g1 = join(dir, 'go1');
      const r2 = join(dir, 'ready2');
      const g2 = join(dir, 'go2');
      const warm = spawnFixture<{ landed?: string; refused?: string }[]>(
        { READY_FILE: r1, GO_FILE: g1, READY_FILE_2: r2, GO_FILE_2: g2 },
        'coord-warm',
        dir
      );
      await waitForFile(r1);
      const { id } = JSON.parse(
        runFixture('coord-veto', dir).stdout.toString()
      ) as { id: string };
      writeFileSync(g1, '');
      await waitForFile(r2);
      runFixture('coord-withdraw', dir, id);
      writeFileSync(g2, '');
      const [first, second] = await warm;
      expect(first).toEqual({ refused: 'vetoed' });
      expect(second?.landed).toBeDefined();
    } finally {
      cleanup();
    }
  }, 60_000);

  test('SIGKILL right after revocation write blocks warm OS process without audit', async () => {
    const { dir, cleanup } = tempDir();
    try {
      runFixture('coord-setup', dir);
      const r1 = join(dir, 'ready');
      const g1 = join(dir, 'go');
      const warm = spawnFixture<{ refused?: string }>(
        { READY_FILE: r1, GO_FILE: g1 },
        'coord-warm',
        dir
      );
      await waitForFile(r1);
      const killed = runFixture('coord-revoke', dir, 'kill');
      expect(killed.signalCode).toBe('SIGKILL');
      writeFileSync(g1, '');
      expect(await warm).toEqual({ refused: 'revoked' });
      const inspected = JSON.parse(
        runFixture('coord-inspect', dir).stdout.toString()
      ) as { revocations: string[]; audit: string[] };
      expect(inspected.revocations).toHaveLength(1);
      expect(inspected.audit).not.toContain('credential.revoke allow');
    } finally {
      cleanup();
    }
  }, 60_000);
});
