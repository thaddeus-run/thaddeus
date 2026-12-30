import { MemoryBackend } from '@thaddeus.run/persist';
import { decodeRecord, encodeRecord } from '@thaddeus.run/store';
import { describe, expect, test } from 'bun:test';

import {
  type Candidate,
  describeAttribution,
  type EvidenceRecord,
  type ServiceHeadRecord,
  verifyEvidenceRecord,
  verifyHeadRecord,
} from '../src';
import { evidenceId } from '../src/evidence';
import {
  act,
  candidate,
  changePolicy,
  FaultyBackend,
  grant,
  HOUR,
  Identity,
  issue,
  type Landing,
  landingWorld,
  MAIN_RULE,
  refused,
  rejectsWith,
  revoke,
  TENANT,
  use,
} from './helpers';

const FORMAT_1_KEYS = [
  'actorClaims',
  'at',
  'id',
  'paths',
  'policyVersion',
  'previous',
  'repo',
  'requestedBy',
  'revision',
  'service',
  'signature',
  'tenant',
  'v',
  'version',
  'view',
];

class NoCasBackend extends MemoryBackend {
  override readonly conditionalWrites = undefined as never;
}

const AUTH_LAND = {
  attempt: 'auth',
  changedPaths: ['src/auth/token.ts'],
} as const;

async function vetoAuth(l: Landing) {
  const authorization = await l.authorize(l.alice, 'veto', ['src/auth/**']);
  return () =>
    l.w.authority.veto(authorization, {
      view: 'main',
      reason: 'the token check is wrong',
    });
}

describe('landing policy and evidence', () => {
  test('THA-160 a caller cannot supply a mechanical classification to skip review', async () => {
    const l = await landingWorld({ rules: [] });
    const rule = {
      ...MAIN_RULE,
      approvals: 0,
      checks: [],
      semanticReview: {
        paths: ['src/**'],
        symbols: [],
        reviewers: [l.alice.did],
      },
    };
    await changePolicy(l.w, TENANT, l.admin, 0, l.body([rule]));
    const auth = await l.authorize(l.integrator, 'integrate');
    const input = {
      view: 'main',
      attempt: 'direct',
      base: null,
      revision: 'rev-1',
      changedPaths: ['src/a.ts'],
      assessment: {
        classification: 'formatting',
        policyVersion: 1,
        classifier: 1,
      },
    };
    await refused(l.w.authority.land(auth, input), 'requirements_unmet');
    const approval = await l.approve(l.alice, candidate(null));
    expect(
      (await l.w.authority.land(auth, { ...input, evidence: [approval.id] }))
        .version
    ).toBe(0);
  });

  test('THA-97 only allowlisted paths land automatically and failed attempts survive restart', async () => {
    const rule = {
      ...MAIN_RULE,
      approvals: 0,
      automation: {
        paths: ['src/**'],
        except: ['src/auth/**'],
        maxAttempts: 1,
      },
    };
    const l = await landingWorld({ rules: [rule] });
    const pass = async (c: Candidate) => [(await l.check(c)).id];
    const c = candidate(null);
    const first = await l.land({ attempt: 'first', evidence: await pass(c) });
    const next = candidate(first.id, 'next');
    const changed = candidate(first.id, 'changed');
    const original = {
      attempt: 'fix',
      base: first.id,
      revision: next.revision,
    };
    await refused(l.land(original), 'requirements_unmet');
    const on = await l.w.reopen();
    const retry = {
      ...original,
      revision: changed.revision,
      evidence: await pass(changed),
    };
    await refused(l.landOn(on, retry), 'requirements_unmet');
    await refused(
      l.landOn(on, { ...retry, attempt: 'again' }, l.integrator2),
      'requirements_unmet'
    );
    const second = await l.landOn(on, {
      ...original,
      evidence: await pass(next),
    });
    const mixed = candidate(second.id, 'mixed', ['src/a.ts', 'unknown.txt']);
    await refused(
      l.land({
        attempt: 'mixed',
        base: second.id,
        revision: mixed.revision,
        changedPaths: mixed.paths,
        evidence: await pass(mixed),
      }),
      'requirements_unmet'
    );
    const sensitive = candidate(second.id, 'protected', ['src/auth/token.ts']);
    const input = {
      attempt: 'protected',
      base: second.id,
      revision: sensitive.revision,
      changedPaths: sensitive.paths,
    };
    const checks = await pass(sensitive);
    const delegate = Identity.create();
    const token = await issue(l.w, l.alice, {
      subject: delegate.did,
      kind: 'agent',
      grants: [grant(['approve'])],
    });
    const agent = await use(l.w, delegate, token, act('approve', ['**']));
    const automated = await l.w.authority.approve(agent, sensitive);
    await refused(
      l.land({ ...input, evidence: [automated.id, ...checks] }),
      'requirements_unmet'
    );
    const approval = await l.approve(l.alice, sensitive);
    const accepted = await l.land({
      ...input,
      evidence: [approval.id, ...checks],
    });
    expect(accepted.version).toBe(2);
  });

  test('THA-97 approval and veto are separate, and advance cannot skip review', async () => {
    const rule = {
      ...MAIN_RULE,
      approvals: 0,
      checks: [],
      automation: { paths: [], maxAttempts: 0 },
    };
    const l = await landingWorld({ rules: [rule] });
    const approve = await l.authorize(l.alice, 'approve');
    const veto = await l.authorize(l.bob, 'veto');
    await refused(
      () => l.w.authority.veto(approve, { view: 'main', reason: 'hold' }),
      'scope_denied'
    );
    await refused(l.w.authority.approve(veto, candidate(null)), 'scope_denied');
    const integrate = await l.authorize(l.integrator, 'integrate');
    await refused(
      l.w.authority.advance(integrate, {
        view: 'main',
        expectedVersion: null,
        revision: 'revision',
        changedPaths: ['src/a.ts'],
      }),
      'requirements_unmet'
    );
  });

  test('writes chained verified format 2 records with audit; ruleless views need no evidence', async () => {
    const l = await landingWorld();
    const evidence = await l.evidence(candidate(null));
    const first = await l.land({ attempt: 'a-1', evidence });
    expect(first).toMatchObject({
      v: 2,
      version: 0,
      previous: null,
      revision: 'rev-1',
      paths: ['src/a.ts'],
      attempt: 'a-1',
      evidence: [...evidence].sort(),
      policyVersion: 0,
    });
    expect(first.requestedBy).toMatchObject({
      principal: l.integrator.did,
      kind: 'worker',
    });
    verifyHeadRecord(first, l.w.authority.did);
    expect(describeAttribution(first).signedBy).toEqual([]);
    expect(await l.w.authority.head(TENANT, 'app', 'main')).toEqual(first);

    const next = await l.land({
      attempt: 'a-2',
      base: first.id,
      revision: 'rev-2',
      changedPaths: ['src/b.ts'],
      evidence: await l.evidence(candidate(first.id, 'rev-2', ['src/b.ts'])),
    });
    expect([next.version, next.previous]).toEqual([1, first.id]);
    const dev = await l.land({ attempt: 'dev-1', view: 'dev' });
    expect(dev.evidence).toEqual([]);

    const audit = (await l.w.authority.audit(TENANT)).filter(
      (r) => r.event === 'history.land'
    );
    expect(audit.map((r) => r.outcome)).toEqual(['allow', 'allow', 'allow']);
    expect(audit[0]?.detail).toContain('attempt a-1');
  });

  test('validates changed paths, integrate scope, rule evidence cap, and conditionalWrites', async () => {
    const l = await landingWorld({ rules: [] });
    await refused(l.land({ attempt: 'empty', changedPaths: [] }), 'malformed');
    await refused(
      () =>
        changePolicy(
          l.w,
          TENANT,
          l.admin,
          0,
          l.body([
            { repo: 'app', view: 'main', approvals: 64, checks: ['test'] },
          ])
        ),
      'malformed'
    );
    const narrow = await l.authorize(l.integrator, 'integrate', ['src/**']);
    await refused(
      l.w.authority.land(narrow, {
        view: 'main',
        attempt: 'wide',
        base: null,
        revision: 'rev-1',
        changedPaths: ['src/a.ts', 'docs/a.md'],
      }),
      'scope_denied'
    );
    expect(await l.w.backend.list('authority/head/')).toEqual([]);

    const noCas = await landingWorld({
      backend: new NoCasBackend(),
      rules: [],
    });
    await rejectsWith(noCas.land({ attempt: 'n' }), 'conditional writes');
  });

  test('enforces distinct non-self approvals, required checks, and failing checks without writes', async () => {
    const l = await landingWorld();
    const c = candidate(null);
    const alice = (await l.approve(l.alice, c)).id;
    const alice2 = (await l.approve(l.alice, c)).id;
    const bob = (await l.approve(l.bob, c)).id;
    const own = (await l.approve(l.lead, c)).id;
    const pass = (await l.check(c)).id;
    const fail = (await l.check(c, { name: 'lint', outcome: 'fail' })).id;

    expect(
      (
        await refused(
          l.land({ attempt: 'one', evidence: [alice, pass] }),
          'requirements_unmet'
        )
      ).message
    ).toContain('needs approvals from 2 principals');
    expect(
      (
        await refused(
          l.land({ attempt: 'nocheck', evidence: [alice, bob] }),
          'requirements_unmet'
        )
      ).message
    ).toContain('needs a passing test check');
    await refused(
      l.land({ attempt: 'dup', evidence: [alice, alice2, pass] }),
      'requirements_unmet'
    );
    await refused(
      l.land({ attempt: 'self', evidence: [own, bob, pass] }, l.lead),
      'requirements_unmet'
    );
    expect(
      (
        await refused(
          l.land({ attempt: 'fail', evidence: [alice, bob, pass, fail] }),
          'requirements_unmet'
        )
      ).message
    ).toContain('check lint failed');
    expect(await l.w.backend.list('authority/head/')).toEqual([]);

    const rec = await l.land(
      { attempt: 'self', evidence: [own, bob, pass, alice] },
      l.lead
    );
    expect(rec.evidence).toHaveLength(4);
  });

  test('stale base and policy changes invalidate evidence until re-recorded', async () => {
    const l = await landingWorld();
    const stale = await l.evidence(candidate(null));
    const theirs = candidate(null, 'rev-other', ['src/other.ts']);
    const won = await l.land(
      {
        attempt: 'theirs',
        revision: 'rev-other',
        changedPaths: ['src/other.ts'],
        evidence: await l.evidence(theirs),
      },
      l.integrator2
    );
    await refused(l.land({ attempt: 'mine', evidence: stale }), 'stale_head');
    expect(
      (
        await refused(
          l.land({
            attempt: 'mine',
            base: won.id,
            revision: 'rev-2',
            evidence: stale,
          }),
          'stale_evidence'
        )
      ).message
    ).toContain('record it again for the new base');

    const rebuilt = candidate(won.id, 'rev-2', ['src/a.ts']);
    const fresh = await l.evidence(rebuilt);
    await changePolicy(l.w, TENANT, l.admin, 0, l.body());
    expect(
      (
        await refused(
          l.land({
            attempt: 'mine',
            base: won.id,
            revision: 'rev-2',
            evidence: fresh,
          }),
          'stale_evidence'
        )
      ).message
    ).toContain('policy version 0');
    const rec = await l.land({
      attempt: 'mine',
      base: won.id,
      revision: 'rev-2',
      evidence: await l.evidence(rebuilt),
    });
    expect([rec.version, rec.policyVersion]).toEqual([1, 1]);
  });

  test('evidence binds to exact candidate, id, signature, and storage key', async () => {
    const l = await landingWorld();
    const c = candidate(null);
    const approval = await l.approve(l.alice, c);
    const evidence = [
      approval.id,
      (await l.approve(l.bob, c)).id,
      (await l.check(c)).id,
    ];
    verifyEvidenceRecord(approval, l.w.authority.did);

    await refused(
      l.land({ attempt: 'r', revision: 'rev-9', evidence }),
      'stale_evidence'
    );
    await refused(
      l.land({
        attempt: 'p',
        changedPaths: ['src/a.ts', 'src/b.ts'],
        evidence,
      }),
      'stale_evidence'
    );
    const dev = await l.evidence(candidate(null, 'rev-1', ['src/a.ts'], 'dev'));
    await refused(l.land({ attempt: 'v', evidence: dev }), 'stale_evidence');
    await refused(
      l.land({
        attempt: 'n',
        evidence: [...evidence.slice(1), 'ab'.repeat(32)],
      }),
      'invalid_claim'
    );

    await refused(
      () =>
        verifyEvidenceRecord(
          { ...approval, id: 'ab'.repeat(32) },
          l.w.authority.did
        ),
      'invalid_claim'
    );
    const { id: _id, signature, ...unsigned } = approval;
    const edited = { ...unsigned, paths: ['src/other.ts'] };
    await refused(
      () =>
        verifyEvidenceRecord(
          { ...edited, id: evidenceId(edited), signature },
          l.w.authority.did
        ),
      'invalid_claim'
    );

    const key = `authority/evidence/${TENANT}/${approval.id}`;
    const other = 'cd'.repeat(32);
    await l.w.backend.put(
      `authority/evidence/${TENANT}/${other}`,
      (await l.w.backend.get(key)) as Uint8Array
    );
    await refused(l.w.authority.evidence(TENANT, other), 'invalid_claim');

    const stored = decodeRecord(
      (await l.w.backend.get(key)) as Uint8Array
    ) as EvidenceRecord;
    await l.w.backend.put(
      key,
      encodeRecord({ ...stored, paths: ['src/other.ts'] })
    );
    await refused(l.land({ attempt: 'e', evidence }), 'invalid_claim');
  });

  test('evidence recording enforces scope, path coverage, and revocation; revoked approver goes stale', async () => {
    const l = await landingWorld();
    const c = candidate(null);
    const docsAuth = () => l.authorize(l.docs, 'review', ['docs/**']);
    await refused(l.w.authority.approve(await docsAuth(), c), 'scope_denied');
    expect(
      (
        await l.w.authority.approve(
          await docsAuth(),
          candidate(null, 'r', ['docs/a.md'])
        )
      ).kind
    ).toBe('approval');

    await refused(
      l.w.authority.recordCheck(await l.authorize(l.alice, 'review'), c, {
        name: 'test',
        outcome: 'pass',
      }),
      'scope_denied'
    );
    await refused(
      l.w.authority.approve(await l.authorize(l.runner, 'execute'), c),
      'scope_denied'
    );
    await refused(
      l.w.authority.approve(await l.authorize(l.lead, 'integrate'), c),
      'scope_denied'
    );
    const denied = (await l.w.authority.audit(TENANT)).filter(
      (r) => r.event === 'evidence.record' && r.outcome === 'deny'
    );
    expect(denied.map((r) => r.code)).toEqual(['scope_denied']);

    const evidence = await l.evidence(c);
    const aliceRec = await l.w.authority.evidence(TENANT, evidence[0] ?? '');
    const bobRec = await l.w.authority.evidence(TENANT, evidence[1] ?? '');
    expect(aliceRec).not.toBeNull();
    expect(bobRec).not.toBeNull();
    expect(await l.w.authority.evidenceActive(bobRec as EvidenceRecord)).toBe(
      true
    );
    const bobReview = await l.authorize(l.bob, 'review');
    let revokeSettled = false;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const held = l.w.authority.whileAuthorized(bobReview, 'main', async () => {
      entered.resolve();
      await release.promise;
      expect(revokeSettled).toBe(false);
      return 'committed';
    });
    await entered.promise;
    const revoking = revoke(l.w, TENANT, l.admin, { did: l.bob.did }).then(
      () => {
        revokeSettled = true;
      }
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(revokeSettled).toBe(false);
    release.resolve();
    expect(await held).toBe('committed');
    await revoking;
    let ranAfterRevoke = false;
    await refused(
      l.w.authority.whileAuthorized(bobReview, 'main', () => {
        ranAfterRevoke = true;
        return Promise.resolve();
      }),
      'revoked'
    );
    expect(ranAfterRevoke).toBe(false);
    await refused(l.w.authority.approve(bobReview, c), 'revoked');
    expect(await l.w.authority.evidenceActive(bobRec as EvidenceRecord)).toBe(
      false
    );
    expect(
      (await refused(l.land({ attempt: 'rev', evidence }), 'stale_evidence'))
        .message
    ).toContain('revoked');
    // Natural credential expiry does not revoke previously recorded evidence.
    l.w.clock.advance(24 * HOUR);
    expect(await l.w.authority.evidenceActive(aliceRec as EvidenceRecord)).toBe(
      true
    );
  });

  test('advance passes the landing gate and still writes format 1', async () => {
    const l = await landingWorld();
    await refused(
      l.w.authority.advance(await l.authorize(l.integrator, 'integrate'), {
        view: 'main',
        expectedVersion: null,
        revision: 'rev-1',
        changedPaths: ['src/a.ts'],
      }),
      'requirements_unmet'
    );
    const rec = await l.w.authority.advance(
      await l.authorize(l.integrator, 'integrate'),
      {
        view: 'dev',
        expectedVersion: null,
        revision: 'rev-1',
        changedPaths: ['src/a.ts'],
      }
    );
    expect(rec.v).toBe(1);
    expect(Object.keys(rec).sort()).toEqual(FORMAT_1_KEYS);
  });
});

describe('landing retries and recovery', () => {
  test('retries are idempotent per principal even after policy change and reject attempt reuse', async () => {
    const l = await landingWorld();
    const evidence = await l.evidence(candidate(null));
    const first = await l.land({ attempt: 'once', evidence });
    expect(await l.land({ attempt: 'once', evidence })).toEqual(first);
    await changePolicy(l.w, TENANT, l.admin, 0, l.body());
    expect(await l.land({ attempt: 'once', evidence })).toEqual(first);

    await refused(
      l.land({ attempt: 'once', revision: 'rev-2', evidence }),
      'attempt_reused'
    );
    await refused(
      l.land({ attempt: 'once', base: first.id, revision: 'rev-2' }),
      'attempt_reused'
    );
    expect(await l.w.backend.list('authority/head/')).toHaveLength(1);

    const next = await l.land(
      {
        attempt: 'once',
        base: first.id,
        revision: 'rev-2',
        evidence: await l.evidence(candidate(first.id, 'rev-2')),
      },
      l.integrator2
    );
    expect([first.version, next.version]).toEqual([0, 1]);
  });

  test('recovers from pre-write and post-write head failures under contention and policy change', async () => {
    const b1 = new FaultyBackend();
    const l1 = await landingWorld({ backend: b1, rules: [] });
    b1.arm('authority/publication/', 'before');
    await rejectsWith(l1.land({ attempt: 'r' }), 'connection lost');
    expect(await b1.list('authority/head/')).toEqual([]);
    expect(await b1.list('authority/attempt/')).toHaveLength(1);
    expect((await l1.land({ attempt: 'r' })).version).toBe(0);

    const b2 = new FaultyBackend();
    const l2 = await landingWorld({ backend: b2, rules: [] });
    b2.arm('authority/publication/', 'before');
    await rejectsWith(l2.land({ attempt: 'r' }), 'connection lost');
    const other = await l2.land(
      { attempt: 'o', revision: 'rev-o' },
      l2.integrator2
    );
    await refused(l2.land({ attempt: 'r' }), 'stale_head');
    expect((await l2.land({ attempt: 'r', base: other.id })).version).toBe(1);

    const b3 = new FaultyBackend();
    const l3 = await landingWorld({ backend: b3 });
    const evidence = await l3.evidence(candidate(null));
    b3.arm('authority/head/', 'after');
    await rejectsWith(
      l3.land({ attempt: 'lost', evidence }),
      'connection lost'
    );
    const [key] = await b3.list('authority/head/');
    const stored = decodeRecord(
      (await b3.get(key ?? '')) as Uint8Array
    ) as ServiceHeadRecord;
    await changePolicy(l3.w, TENANT, l3.admin, 0, l3.body());
    const retried = await l3.land({ attempt: 'lost', evidence });
    expect([retried.id, retried.version]).toEqual([stored.id, 0]);
    expect(await b3.list('authority/head/')).toHaveLength(1);
  });
});

describe('standing vetoes', () => {
  test('standing veto blocks matching paths on land and advance, ignores others, and validates inputs', async () => {
    const l = await landingWorld({ rules: [] });
    await refused(
      () =>
        l.w.authority.veto(l.authorize(l.integrator, 'integrate') as never, {
          view: 'main',
          reason: 'no',
        }),
      'bad_credential'
    );
    const integrate = await l.authorize(l.integrator, 'integrate');
    await refused(
      () => l.w.authority.veto(integrate, { view: 'main', reason: 'no' }),
      'scope_denied'
    );
    await refused(
      async () =>
        l.w.authority.veto(await l.authorize(l.alice, 'veto'), {
          view: 'main',
          reason: '',
        }),
      'malformed'
    );

    const veto = await (await vetoAuth(l))();
    expect(veto.paths).toEqual(['src/auth/**']);
    const err = await refused(l.land(AUTH_LAND), 'vetoed');
    expect(err.message).toContain('the token check is wrong');
    expect(err.message).toContain(veto.id);
    expect(
      (await l.land({ attempt: 'other', changedPaths: ['src/a.ts'] })).version
    ).toBe(0);
    await refused(
      l.w.authority.advance(await l.authorize(l.integrator, 'integrate'), {
        view: 'main',
        expectedVersion: 0,
        revision: 'rev-2',
        changedPaths: ['src/auth/token.ts'],
      }),
      'vetoed'
    );
    await l.land({ ...AUTH_LAND, view: 'dev' });

    const audit = (await l.w.authority.audit(TENANT)).filter(
      (r) => r.event === 'veto.record'
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]?.paths).toEqual(['src/auth/**']);
  });

  test('veto withdrawal is restricted to its author and vetoes/withdrawals survive restart', async () => {
    const l = await landingWorld({ rules: [] });
    const kept = await (await vetoAuth(l))();
    const scoped = await use(
      l.w,
      l.alice,
      l.tokens.get(l.alice.did) ?? '',
      act('veto', ['src/**', 'docs/**'], 'app', TENANT, ['docs/**'])
    );
    const { id } = await l.w.authority.veto(scoped, {
      view: 'main',
      reason: 'hold',
    });
    const target = { view: 'main', veto: id };
    await refused(
      l.w.authority.withdrawVeto(await l.authorize(l.bob, 'veto'), target),
      'policy_denied'
    );
    await refused(
      l.w.authority.withdrawVeto(
        await l.authorize(l.alice, 'veto', ['docs/**']),
        target
      ),
      'scope_denied'
    );
    await l.w.authority.withdrawVeto(
      await l.authorize(l.alice, 'veto', ['src/**']),
      target
    );
    const reopened = await l.w.reopen();
    const states = await reopened.authority.vetoes(TENANT, 'app', 'main');
    expect(
      Object.fromEntries(states.map((s) => [s.veto.id, s.status]))
    ).toEqual({ [kept.id]: 'standing', [id]: 'withdrawn' });

    await l.w.authority.withdrawVeto(await l.authorize(l.alice, 'veto'), {
      view: 'main',
      veto: kept.id,
    });
    expect((await l.land(AUTH_LAND)).version).toBe(0);
  });

  test('veto outlives credential expiry but lapses on reviewer revocation or grant narrowing', async () => {
    const l1 = await landingWorld({ rules: [] });
    await (
      await vetoAuth(l1)
    )();
    l1.w.clock.advance(13 * HOUR);
    l1.tokens.set(
      l1.integrator.did,
      await issue(l1.w, l1.integrator, {
        tenant: TENANT,
        kind: 'worker',
        grants: [grant(['integrate'])],
      })
    );
    await refused(l1.land(AUTH_LAND), 'vetoed');
    expect(
      (await l1.w.authority.vetoes(TENANT, 'app', 'main'))[0]?.status
    ).toBe('standing');
    await revoke(l1.w, TENANT, l1.admin, { did: l1.alice.did });
    expect(
      (await l1.w.authority.vetoes(TENANT, 'app', 'main'))[0]?.status
    ).toBe('lapsed');
    expect((await l1.land(AUTH_LAND)).version).toBe(0);

    const l2 = await landingWorld({ rules: [] });
    await (
      await vetoAuth(l2)
    )();
    const body2 = l2.body([]);
    await changePolicy(l2.w, TENANT, l2.admin, 0, {
      ...body2,
      members: body2.members.filter((m) => m.subject !== l2.alice.did),
    });
    expect((await l2.land(AUTH_LAND)).version).toBe(0);

    const l3 = await landingWorld({ rules: [] });
    await (
      await vetoAuth(l3)
    )();
    const body3 = l3.body([]);
    await changePolicy(l3.w, TENANT, l3.admin, 0, {
      ...body3,
      members: body3.members.map((m) =>
        m.subject === l3.alice.did
          ? { ...m, grants: [grant(['veto'], ['docs/**'])] }
          : m
      ),
    });
    expect(
      (await l3.w.authority.vetoes(TENANT, 'app', 'main'))[0]?.status
    ).toBe('lapsed');
    expect((await l3.land(AUTH_LAND)).version).toBe(0);
  });
});
