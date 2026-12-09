import { MemoryBackend } from '@thaddeus.run/persist';
import { decodeRecord, encodeRecord } from '@thaddeus.run/store';
import { describe, expect, test } from 'bun:test';

import {
  describeAttribution,
  type EvidenceRecord,
  type ServiceHeadRecord,
  verifyEvidenceRecord,
  verifyHeadRecord,
} from '../src';
import { evidenceId } from '../src/evidence';
import { changePolicy, refused, revoke } from './helpers';
import {
  candidate,
  landingWorld,
  rejectsWith,
  TENANT,
} from './landing-helpers';

describe('landing a candidate', () => {
  test('writes a format 2 record naming its attempt, base and evidence', async () => {
    const l = await landingWorld();
    const first = candidate(null);
    const evidence = await l.evidence(first);
    const record = await l.land({ attempt: 'a-1', evidence });
    expect(record).toMatchObject({
      v: 2,
      version: 0,
      previous: null,
      revision: 'rev-1',
      paths: ['src/a.ts'],
      attempt: 'a-1',
      evidence: [...evidence].sort(),
      policyVersion: 0,
    });
    expect(record.requestedBy).toMatchObject({
      principal: l.integrator.did,
      kind: 'worker',
    });
    verifyHeadRecord(record, l.w.authority.did);
    // The service recorded who asked; nobody signed it themselves.
    expect(describeAttribution(record).signedBy).toEqual([]);
    expect(await l.w.authority.head(TENANT, 'app', 'main')).toEqual(record);

    const second = candidate(record.id, 'rev-2', ['src/b.ts']);
    const next = await l.land({
      attempt: 'a-2',
      base: record.id,
      revision: 'rev-2',
      changedPaths: ['src/b.ts'],
      evidence: await l.evidence(second),
    });
    expect(next.version).toBe(1);
    expect(next.previous).toBe(record.id);
    const audit = (await l.w.authority.audit(TENANT)).filter(
      (r) => r.event === 'history.land'
    );
    expect(audit.map((r) => r.outcome)).toEqual(['allow', 'allow']);
    expect(audit[0]?.detail).toContain('attempt a-1');
  });

  test('a landing changes at least one path', async () => {
    const l = await landingWorld({ rules: [] });
    await refused(l.land({ attempt: 'empty', changedPaths: [] }), 'malformed');
  });

  test('a rule that needs more evidence than a landing may cite is refused', async () => {
    const l = await landingWorld();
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
  });

  test('a view without a rule needs no evidence', async () => {
    const l = await landingWorld();
    const record = await l.land({ attempt: 'dev-1', view: 'dev' });
    expect(record.evidence).toEqual([]);
  });

  test('every changed path must be inside the integrate authorization', async () => {
    const l = await landingWorld({ rules: [] });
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
  });

  test('refuses a landing that does not meet its rule, and stores nothing', async () => {
    const l = await landingWorld();
    const c = candidate(null);
    const alice = (await l.approve(l.alice, c)).id;
    const pass = (await l.check(c)).id;
    const bob = (await l.approve(l.bob, c)).id;
    const error = await refused(
      l.land({ attempt: 'one-approval', evidence: [alice, pass] }),
      'requirements_unmet'
    );
    expect(error.message).toContain('needs approvals from 2 principals');
    expect(
      (
        await refused(
          l.land({ attempt: 'no-check', evidence: [alice, bob] }),
          'requirements_unmet'
        )
      ).message
    ).toContain('needs a passing test check');
    // Two approvals from the same reviewer are one approving principal.
    const alice2 = (await l.approve(l.alice, c)).id;
    await refused(
      l.land({ attempt: 'same-reviewer', evidence: [alice, alice2, pass] }),
      'requirements_unmet'
    );
    expect(await l.w.authority.head(TENANT, 'app', 'main')).toBeNull();
    expect(await l.w.backend.list('authority/head/')).toEqual([]);
  });

  test("the landing principal's own approval does not count", async () => {
    const l = await landingWorld();
    const c = candidate(null);
    const own = (await l.approve(l.lead, c)).id;
    const bob = (await l.approve(l.bob, c)).id;
    const pass = (await l.check(c)).id;
    await refused(
      l.land({ attempt: 'self', evidence: [own, bob, pass] }, l.lead),
      'requirements_unmet'
    );
    const alice = (await l.approve(l.alice, c)).id;
    const record = await l.land(
      { attempt: 'self', evidence: [own, bob, pass, alice] },
      l.lead
    );
    expect(record.evidence).toHaveLength(4);
  });

  test('a cited failing check refuses the landing, even beside a pass', async () => {
    const l = await landingWorld();
    const c = candidate(null);
    const evidence = await l.evidence(c);
    const fail = (await l.check(c, { name: 'lint', outcome: 'fail' })).id;
    const error = await refused(
      l.land({ attempt: 'f', evidence: [...evidence, fail] }),
      'requirements_unmet'
    );
    expect(error.message).toContain('check lint failed');
  });
});

describe('evidence is bound to the exact candidate and policy version', () => {
  test('when the base moves, evidence goes stale until it is recorded again', async () => {
    const l = await landingWorld();
    const mine = candidate(null);
    const stale = await l.evidence(mine);
    // Another landing takes the view first.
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
    // Rebuilt on the new head, the old evidence names the old base.
    const rebuilt = candidate(won.id, 'rev-2', ['src/a.ts']);
    const error = await refused(
      l.land({
        attempt: 'mine',
        base: won.id,
        revision: 'rev-2',
        evidence: stale,
      }),
      'stale_evidence'
    );
    expect(error.message).toContain('record it again for the new base');
    const record = await l.land({
      attempt: 'mine',
      base: won.id,
      revision: 'rev-2',
      evidence: await l.evidence(rebuilt),
    });
    expect(record.version).toBe(1);
  });

  test('a policy change makes earlier evidence stale', async () => {
    const l = await landingWorld();
    const c = candidate(null);
    const evidence = await l.evidence(c);
    await changePolicy(l.w, TENANT, l.admin, 0, l.body());
    const error = await refused(
      l.land({ attempt: 'p', evidence }),
      'stale_evidence'
    );
    expect(error.message).toContain('policy version 0');
    const record = await l.land({
      attempt: 'p',
      evidence: await l.evidence(c),
    });
    expect(record.policyVersion).toBe(1);
  });

  test('evidence for other content, another view or nothing is refused', async () => {
    const l = await landingWorld();
    const evidence = await l.evidence(candidate(null));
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
  });

  test('evidence edited in storage is refused', async () => {
    const l = await landingWorld();
    const evidence = await l.evidence(candidate(null));
    const key = `authority/evidence/${TENANT}/${evidence[0]}`;
    const stored = decodeRecord(
      (await l.w.backend.get(key)) as Uint8Array
    ) as EvidenceRecord;
    await l.w.backend.put(
      key,
      encodeRecord({ ...stored, paths: ['src/other.ts'] })
    );
    await refused(l.land({ attempt: 'e', evidence }), 'invalid_claim');
  });

  test('evidence is checked by its own id, signature and place in storage', async () => {
    const l = await landingWorld();
    const c = candidate(null);
    const record = await l.approve(l.alice, c);
    const service = l.w.authority.did;
    verifyEvidenceRecord(record, service);
    // A forged id over genuine content.
    await refused(
      () => verifyEvidenceRecord({ ...record, id: 'ab'.repeat(32) }, service),
      'invalid_claim'
    );
    // Edited content whose id was recomputed to match.
    const { id: _id, signature, ...unsigned } = record;
    const edited = { ...unsigned, paths: ['src/other.ts'] };
    await refused(
      () =>
        verifyEvidenceRecord(
          { ...edited, id: evidenceId(edited), signature },
          service
        ),
      'invalid_claim'
    );
    // A genuine record copied under another id.
    const other = 'cd'.repeat(32);
    await l.w.backend.put(
      `authority/evidence/${TENANT}/${other}`,
      (await l.w.backend.get(
        `authority/evidence/${TENANT}/${record.id}`
      )) as Uint8Array
    );
    await refused(l.w.authority.evidence(TENANT, other), 'invalid_claim');
  });

  test('recording evidence re-checks the authorization when it records', async () => {
    const l = await landingWorld();
    const review = await l.authorize(l.alice, 'review');
    await revoke(l.w, TENANT, l.admin, { did: l.alice.did });
    await refused(l.w.authority.approve(review, candidate(null)), 'revoked');
  });

  test('recording evidence needs the right scope over every changed path', async () => {
    const l = await landingWorld();
    const c = candidate(null);
    const docs = () => l.authorize(l.docs, 'review', ['docs/**']);
    await refused(l.w.authority.approve(await docs(), c), 'scope_denied');
    const approval = await l.w.authority.approve(
      await docs(),
      candidate(null, 'r', ['docs/a.md'])
    );
    expect(approval.kind).toBe('approval');
    // A review authorization cannot record a check, nor an execute one an
    // approval, nor an integrate one either.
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
    // The path refusal is audited. A wrong-scope authorization is refused
    // before the gate starts, as `advance` refuses one.
    const denied = (await l.w.authority.audit(TENANT)).filter(
      (r) => r.event === 'evidence.record' && r.outcome === 'deny'
    );
    expect(denied.map((r) => r.code)).toEqual(['scope_denied']);
  });

  test("a revoked approver's evidence no longer counts", async () => {
    const l = await landingWorld();
    const evidence = await l.evidence(candidate(null));
    await revoke(l.w, TENANT, l.admin, { did: l.bob.did });
    const error = await refused(
      l.land({ attempt: 'r', evidence }),
      'stale_evidence'
    );
    expect(error.message).toContain('revoked');
  });

  test('advance passes the same gate and still writes format 1', async () => {
    const l = await landingWorld();
    const integrate = await l.authorize(l.integrator, 'integrate');
    await refused(
      l.w.authority.advance(integrate, {
        view: 'main',
        expectedVersion: null,
        revision: 'rev-1',
        changedPaths: ['src/a.ts'],
      }),
      'requirements_unmet'
    );
    const record = await l.w.authority.advance(
      await l.authorize(l.integrator, 'integrate'),
      {
        view: 'dev',
        expectedVersion: null,
        revision: 'rev-1',
        changedPaths: ['src/a.ts'],
      }
    );
    expect(record.v).toBe(1);
    expect(Object.keys(record).sort()).toEqual(FORMAT_1_KEYS);
  });
});

describe('retrying a landing', () => {
  test('a retry of a landed attempt gets the same record and lands nothing new', async () => {
    const l = await landingWorld();
    const evidence = await l.evidence(candidate(null));
    const first = await l.land({ attempt: 'once', evidence });
    const again = await l.land({ attempt: 'once', evidence });
    expect(again).toEqual(first);
    expect(await l.w.backend.list('authority/head/')).toHaveLength(1);
    // Still the record, after a policy change that makes the evidence stale.
    await changePolicy(l.w, TENANT, l.admin, 0, l.body());
    expect(await l.land({ attempt: 'once', evidence })).toEqual(first);
  });

  test('reusing an attempt for anything else is refused, whatever base it names', async () => {
    const l = await landingWorld({ rules: [] });
    const first = await l.land({ attempt: 'x' });
    await refused(
      l.land({ attempt: 'x', revision: 'rev-2' }),
      'attempt_reused'
    );
    // Naming the new head does not let the attempt land a second time.
    await refused(
      l.land({ attempt: 'x', base: first.id, revision: 'rev-2' }),
      'attempt_reused'
    );
    expect(await l.w.backend.list('authority/head/')).toHaveLength(1);
  });

  test('attempts belong to their principal', async () => {
    const l = await landingWorld({ rules: [] });
    const a = await l.land({ attempt: 'same' });
    const b = await l.land(
      { attempt: 'same', base: a.id, revision: 'rev-2' },
      l.integrator2
    );
    expect([a.version, b.version]).toEqual([0, 1]);
  });

  test('a landing that died after reserving its version lands once on retry', async () => {
    const backend = new FlakyBackend();
    const l = await landingWorld({ backend, rules: [] });
    backend.failHeadCreate = 'before';
    await rejectsWith(l.land({ attempt: 'r' }), 'connection lost');
    expect(await l.w.backend.list('authority/head/')).toEqual([]);
    expect(await l.w.backend.list('authority/attempt/')).toHaveLength(1);
    const record = await l.land({ attempt: 'r' });
    expect(record.version).toBe(0);
  });

  test('when another landing took the reserved version, the retry lands on top', async () => {
    const backend = new FlakyBackend();
    const l = await landingWorld({ backend, rules: [] });
    backend.failHeadCreate = 'before';
    await rejectsWith(l.land({ attempt: 'r' }), 'connection lost');
    const other = await l.land(
      { attempt: 'o', revision: 'rev-o' },
      l.integrator2
    );
    await refused(l.land({ attempt: 'r' }), 'stale_head');
    const record = await l.land({ attempt: 'r', base: other.id });
    expect(record.version).toBe(1);
  });

  test('a lost answer and then a policy change: the exact retry still gets its record', async () => {
    const backend = new FlakyBackend();
    const l = await landingWorld({ backend });
    const evidence = await l.evidence(candidate(null));
    backend.failHeadCreate = 'after';
    await rejectsWith(l.land({ attempt: 'lost', evidence }), 'connection lost');
    // The evidence is now stale, but the attempt has already landed.
    await changePolicy(l.w, TENANT, l.admin, 0, l.body());
    const record = await l.land({ attempt: 'lost', evidence });
    expect(record.version).toBe(0);
    expect(await l.w.backend.list('authority/head/')).toHaveLength(1);
  });

  test('when the record was written but the answer lost, the retry finds it', async () => {
    const backend = new FlakyBackend();
    const l = await landingWorld({ backend, rules: [] });
    backend.failHeadCreate = 'after';
    await rejectsWith(l.land({ attempt: 'lost' }), 'connection lost');
    const [key] = await l.w.backend.list('authority/head/');
    const stored = decodeRecord(
      (await l.w.backend.get(key ?? '')) as Uint8Array
    ) as ServiceHeadRecord;
    const record = await l.land({ attempt: 'lost' });
    expect(record.id).toBe(stored.id);
    expect(await l.w.backend.list('authority/head/')).toHaveLength(1);
  });

  test('landing needs a backend with conditional writes', async () => {
    const l = await landingWorld({ backend: new NoCasBackend(), rules: [] });
    await rejectsWith(l.land({ attempt: 'n' }), 'conditional writes');
  });
});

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

// A MemoryBackend whose next head-record create fails, either before it
// writes (`before`) or after (`after`), the way a lost connection or a dying
// process leaves a write.
class FlakyBackend extends MemoryBackend {
  failHeadCreate: 'before' | 'after' | undefined;

  override async putIfAbsent(key: string, bytes: Uint8Array): Promise<boolean> {
    const fail = key.startsWith('authority/head/')
      ? this.failHeadCreate
      : undefined;
    if (fail === undefined) return super.putIfAbsent(key, bytes);
    this.failHeadCreate = undefined;
    if (fail === 'after') await super.putIfAbsent(key, bytes);
    throw new Error('connection lost');
  }
}

// A MemoryBackend that offers no conditional writes.
class NoCasBackend extends MemoryBackend {
  override readonly conditionalWrites = undefined as never;
}
