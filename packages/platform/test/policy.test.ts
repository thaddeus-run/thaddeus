import { Identity, ready } from '@thaddeus.run/identity';
import { type Conflict, OpLog } from '@thaddeus.run/log';
import { ProvenanceLog, signProvenance } from '@thaddeus.run/provenance';
import { ReputationLog, signContribution } from '@thaddeus.run/reputation';
import { signVeto, VetoLog } from '@thaddeus.run/review';
import { MemoryStore } from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';

import {
  allowAll,
  blockOnConflict,
  blockOnVeto,
  type LandProposal,
  requirePassingChecks,
  requireReputationTier,
  requireVerifiedProvenance,
  restrictPaths,
  standingQuery,
} from '../src/policy';

beforeAll(ready);

const AT = '2026-07-01T00:00:00Z';
const enc = (s: string) => new TextEncoder().encode(s);

const prop = (over: Partial<LandProposal> = {}): LandProposal => ({
  into: 'main',
  intoHeads: [],
  incomingHeads: [],
  mergedHeads: [],
  incomingOps: [],
  conflicts: [],
  ...over,
});

function seedMerges(
  reps: ReputationLog,
  sub: Identity,
  host: Identity,
  n: number
) {
  for (let i = 0; i < n; i++) {
    reps.append(
      signContribution(
        { repo: 'acme/web', ref: `m-${sub.did}-${i}`, kind: 'merge', at: AT },
        sub,
        host
      )
    );
  }
}

describe('land policies', () => {
  test('allowAll, blockOnConflict, and requireVerifiedProvenance', async () => {
    const conflict: Conflict = {
      path: 'src/rate.rs',
      ops: ['a', 'b'],
      winner: 'b',
    };
    expect(await allowAll(prop({ conflicts: [conflict] }))).toEqual({
      allow: true,
    });
    expect(await blockOnConflict(prop())).toEqual({ allow: true });
    const blocked = await blockOnConflict(prop({ conflicts: [conflict] }));
    expect(blocked.allow).toBe(false);
    expect(blocked.reason).toContain('src/rate.rs');

    const store = new MemoryStore();
    const log = new OpLog(store);
    const author = Identity.create();
    const okOp = await log.write('main', 'a.rs', enc('a'), author);
    const missingOp = await log.write('main', 'b.rs', enc('b'), author);
    const prov = new ProvenanceLog(store);
    await prov.record(
      okOp,
      { intent: 'add a', reasoning: 'feat', actorKind: 'agent:test@1' },
      author
    );
    const gate = requireVerifiedProvenance(prov);
    expect((await gate(prop({ incomingOps: [okOp] }))).allow).toBe(true);
    const denied = await gate(prop({ incomingOps: [missingOp] }));
    expect(denied.allow).toBe(false);
    expect(denied.reason).toContain('verified provenance');
  });

  test('requireReputationTier enforces attested merges, ignores claimed, validates config, and checks trusted hosts', async () => {
    const log = new OpLog(new MemoryStore());
    const reps = new ReputationLog();
    const [host, stray, senior, junior, claimer] = Array.from(
      { length: 5 },
      () => Identity.create()
    );
    seedMerges(reps, senior, host, 3);
    seedMerges(reps, junior, host, 1);
    reps.append({
      ...signContribution(
        { repo: 'acme/web', ref: 'x', kind: 'merge', at: AT },
        claimer,
        host
      ),
      host_sig: stray.sign(new Uint8Array([9])),
    });
    const opS = await log.write('main', 's.rs', enc('s'), senior);
    const opJ = await log.write('main', 'j.rs', enc('j'), junior);
    const opC = await log.write('main', 'c.rs', enc('c'), claimer);

    const tier3 = requireReputationTier(reps, 3, new Set([host.did]));
    expect((await tier3(prop({ incomingOps: [opS] }))).allow).toBe(true);
    const below = await tier3(prop({ incomingOps: [opJ] }));
    expect(below.allow).toBe(false);
    expect(below.reason).toContain('1 op(s)');
    expect(below.reason).toContain('tier');
    const mixed = await tier3(prop({ incomingOps: [opS, opJ] }));
    expect(mixed.allow).toBe(false);
    expect(mixed.reason).toContain('1 op(s)');

    expect(
      (
        await requireReputationTier(
          reps,
          1,
          new Set([host.did])
        )(prop({ incomingOps: [opC] }))
      ).allow
    ).toBe(false);
    expect(
      (
        await requireReputationTier(
          reps,
          0,
          new Set()
        )(prop({ incomingOps: [opC] }))
      ).allow
    ).toBe(true);
    expect(
      await requireReputationTier(
        reps,
        1,
        new Set()
      )(prop({ incomingOps: [opJ] }))
    ).toEqual({
      allow: false,
      reason: '1 op(s) authored below the required tier (1 attested merge(s))',
    });
    expect(() => requireReputationTier(reps, -1, new Set())).toThrow(
      RangeError
    );
    expect(() => requireReputationTier(reps, 1.5, new Set())).toThrow(
      RangeError
    );
  });

  test('requirePassingChecks requires verified matching checker kind, rejects tampered/non-checker, and checks config', async () => {
    const store = new MemoryStore();
    const log = new OpLog(store);
    const [author, ci, prover] = [
      Identity.create(),
      Identity.create(),
      Identity.create(),
    ];
    const prov = new ProvenanceLog(store);
    const opCi = await log.write('main', 'a.rs', enc('a'), author);
    const opNone = await log.write('main', 'b.rs', enc('b'), author);
    const opHuman = await log.write('main', 'c.rs', enc('c'), author);
    const opBad = await log.write('main', 'd.rs', enc('d'), author);
    const opProof = await log.write('main', 'e.rs', enc('e'), author);

    await prov.record(
      opCi,
      { intent: 'ok', reasoning: 'green', actorKind: 'ci' },
      ci
    );
    await prov.record(
      opHuman,
      { intent: 'why', reasoning: 'feat', actorKind: 'human' },
      author
    );
    await prov.record(
      opProof,
      { intent: 'ok', reasoning: 'proved', actorKind: 'proof' },
      prover
    );
    const forged = signProvenance(
      {
        op: opBad.id,
        actor_kind: 'ci',
        intent: 'ok',
        reasoning: 'green',
        task: null,
        prompt_ref: null,
        prompt: null,
      },
      ci
    );
    prov.append({ ...forged, intent: 'forged' });

    const gate = requirePassingChecks(prov);
    expect((await gate(prop({ incomingOps: [opCi] }))).allow).toBe(true);
    const noProv = await gate(prop({ incomingOps: [opNone] }));
    expect(noProv.allow).toBe(false);
    expect(noProv.reason).toContain('1 op(s)');
    expect(noProv.reason).toContain('ci');
    expect((await gate(prop({ incomingOps: [opHuman] }))).allow).toBe(false);
    expect((await gate(prop({ incomingOps: [opBad] }))).allow).toBe(false);
    expect((await gate(prop({ incomingOps: [opProof] }))).allow).toBe(false);
    expect(
      (
        await requirePassingChecks(prov, ['proof'])(
          prop({ incomingOps: [opProof] })
        )
      ).allow
    ).toBe(true);
    const mixed = await gate(prop({ incomingOps: [opCi, opNone] }));
    expect(mixed.allow).toBe(false);
    expect(mixed.reason).toContain('1 op(s)');
    expect(() => requirePassingChecks(prov, [])).toThrow(RangeError);
  });

  test('blockOnVeto enforces verified allowed vetoes, ignores outsiders/forgeries, and fails closed on omitted args', async () => {
    const log = new OpLog(new MemoryStore());
    const [author, rev, outsider] = [
      Identity.create(),
      Identity.create(),
      Identity.create(),
    ];
    const vetoes = new VetoLog();
    const clean = await log.write('main', 'a.rs', enc('a'), author);
    const vetoed = await log.write('main', 'b.rs', enc('b'), author);
    const outOp = await log.write('main', 'c.rs', enc('c'), author);
    const forgedOp = await log.write('main', 'd.rs', enc('d'), author);

    await vetoes.record(vetoed, { reason: 'secret', at: AT }, rev);
    await vetoes.record(outOp, { reason: 'nope', at: AT }, outsider);
    const signed = signVeto({ op: forgedOp.id, reason: 'x', at: AT }, rev);
    vetoes.append({ ...signed, reason: 'forged' });

    const gate = blockOnVeto(vetoes, [rev.did], () => true);
    expect((await gate(prop({ incomingOps: [clean] }))).allow).toBe(true);
    expect((await gate(prop({ incomingOps: [outOp] }))).allow).toBe(true);
    expect((await gate(prop({ incomingOps: [forgedOp] }))).allow).toBe(true);
    const hit = await gate(prop({ incomingOps: [clean, vetoed] }));
    expect(hit.allow).toBe(false);
    expect(hit.reason).toContain('1 op(s)');
    expect(hit.reason).toContain('veto');

    expect(
      (
        await blockOnVeto(
          vetoes,
          [],
          () => true
        )(prop({ incomingOps: [vetoed] }))
      ).allow
    ).toBe(true);
    // @ts-expect-error Runtime callers must supply lifecycle authorization.
    expect(() => blockOnVeto(vetoes, [rev.did])).toThrow(TypeError);
    // @ts-expect-error Runtime callers must supply the allowlist.
    expect(() => blockOnVeto(vetoes)).toThrow(TypeError);
  });

  test('restrictPaths and standingQuery block unauthorized/traversal/forbidden edits and reject bad config', async () => {
    const log = new OpLog(new MemoryStore());
    const owner = Identity.create();
    const stranger = Identity.create();
    const badAuth = await log.write(
      'main',
      'src/auth/login.rs',
      enc('x'),
      stranger
    );
    const okAuth = await log.write(
      'main',
      'src/auth/login.rs',
      enc('x'),
      owner
    );
    const okUi = await log.write('main', 'src/ui/btn.rs', enc('x'), stranger);
    const traversal = await log.write(
      'main',
      'src/auth/../auth/login.rs',
      enc('x'),
      stranger
    );

    const pathGate = restrictPaths({
      protect: ['src/auth/**'],
      allow: [owner.did],
      name: 'no untrusted agent may modify auth code',
    });
    const denied = await pathGate(prop({ incomingOps: [badAuth] }));
    expect(denied.allow).toBe(false);
    expect(denied.reason).toContain('no untrusted agent may modify auth code');
    expect(denied.reason).toContain('1 op(s)');
    expect(await pathGate(prop({ incomingOps: [okAuth] }))).toEqual({
      allow: true,
    });
    expect(await pathGate(prop({ incomingOps: [okUi] }))).toEqual({
      allow: true,
    });
    expect((await pathGate(prop({ incomingOps: [traversal] }))).allow).toBe(
      false
    );

    const gen = await log.write(
      'main',
      'src/schema.generated.rs',
      enc('x'),
      owner
    );
    const sq = standingQuery({
      name: 'no hand-edits to generated files',
      forbid: (op) => op.path.endsWith('.generated.rs'),
    });
    expect(await sq(prop({ incomingOps: [okUi] }))).toEqual({ allow: true });
    const genDenied = await sq(prop({ incomingOps: [gen, okUi] }));
    expect(genDenied.allow).toBe(false);
    expect(genDenied.reason).toContain('no hand-edits to generated files');

    expect(() => standingQuery({ name: '', forbid: () => false })).toThrow(
      RangeError
    );
    expect(() => restrictPaths({ protect: [], allow: [] })).toThrow(RangeError);
    expect(() =>
      restrictPaths({ protect: ['src/../etc/**'], allow: [] })
    ).toThrow(RangeError);
  });
});
