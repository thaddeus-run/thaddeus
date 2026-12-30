import { Identity, ready } from '@thaddeus.run/identity';
import { OpLog } from '@thaddeus.run/log';
import type { LandProposal } from '@thaddeus.run/platform';
import { MemoryStore } from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';

import {
  type Delegation,
  type DelegationFields,
  delegationId,
  signDelegation,
  SPEND_UNIT,
  verifyDelegation,
} from '../src/delegation';
import { delegationPolicy } from '../src/policy';
import { AgentRegistry } from '../src/registry';

beforeAll(async () => {
  await ready();
});

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const id = () => Identity.create();
const baseFields = (agent: string, extra: Partial<DelegationFields> = {}) => ({
  agent,
  paths: ['src/**'],
  maxChanges: 5,
  maxSpend: 100,
  ...extra,
});
const grant = (
  op: Identity,
  ag: Identity,
  extra: Partial<DelegationFields> = {}
) => signDelegation(baseFields(ag.did, extra), op);

async function land(
  policy: ReturnType<typeof delegationPolicy>,
  who: Identity,
  path: string
) {
  const op = await new OpLog(new MemoryStore()).write(
    'main',
    path,
    enc('x'),
    who
  );
  const prop: LandProposal = {
    into: 'main',
    intoHeads: [],
    incomingHeads: [],
    mergedHeads: [],
    incomingOps: [op],
    conflicts: [],
  };
  return policy(prop);
}

describe('Delegation', () => {
  test('signs, rejects field tampering, fails soft on bad DID, and rejects non-canonical inputs', () => {
    const [op, other, ag] = [id(), id(), id()];
    const d = grant(op, ag);
    expect(verifyDelegation(d)).toBe(true);
    expect(d).toMatchObject({
      operator: op.did,
      agent: ag.did,
      paths: ['src/**'],
    });
    for (const patch of [
      { agent: 'did:key:zEvil' },
      { paths: ['**'] },
      { maxChanges: 999 },
      { maxSpend: 999 },
      { operator: other.did },
      { operator: 'did:key:notvalid' },
    ]) {
      expect(verifyDelegation({ ...d, ...patch })).toBe(false);
    }
    for (const bad of [
      { paths: [] },
      { maxChanges: -1 },
      { maxChanges: 2.5 },
      { maxSpend: -1 },
      { agent: '' },
    ]) {
      expect(() => grant(op, ag, bad)).toThrow();
    }
    expect(() => grant(op, ag, { maxChangesPerHour: -1 })).toThrow(TypeError);
    expect(() => grant(op, ag, { maxChangesPerHour: 1.5 })).toThrow(TypeError);
  });

  test('maxChangesPerHour keeps legacy v1 bytes, rejects tampering, and separates cap 0 from null', () => {
    const [op, ag] = [id(), id()];
    const legacyBytes = enc(
      JSON.stringify([
        'thaddeus.delegation.v1',
        op.did,
        ag.did,
        ['src/**'],
        5,
        100,
      ])
    );
    const legacy: Delegation = {
      ...baseFields(ag.did),
      operator: op.did,
      sig: op.sign(legacyBytes),
    };
    expect(verifyDelegation(legacy)).toBe(true);
    expect(verifyDelegation({ ...grant(op, ag), sig: legacy.sig })).toBe(true);
    const nullCap = grant(op, ag, { maxChangesPerHour: null });
    expect(verifyDelegation({ ...nullCap, sig: legacy.sig })).toBe(true);

    const capped = grant(op, ag, { maxChangesPerHour: 3 });
    expect(capped.maxChangesPerHour).toBe(3);
    expect(verifyDelegation(capped)).toBe(true);
    expect(verifyDelegation({ ...capped, maxChangesPerHour: 4 })).toBe(false);
    expect(verifyDelegation({ ...capped, maxChangesPerHour: null })).toBe(
      false
    );

    // Presence-keyed canonicalization: cap 0 must sign different bytes than absent/null.
    const zero = grant(op, ag, { maxChangesPerHour: 0 });
    expect(verifyDelegation(zero)).toBe(true);
    const { maxChangesPerHour: _dropped, ...rest } = zero;
    expect(verifyDelegation({ ...rest, maxChangesPerHour: null })).toBe(false);
  });

  test('v2 delegations bind not_before, not_after, spendUnit, rollingWindowMs, and reject ambiguous dates', () => {
    const [op, ag] = [id(), id()];
    const v2 = grant(op, ag, {
      not_before: '2026-12-01T00:00:00.000Z',
      not_after: '2027-01-01T00:00:00.000Z',
      spendUnit: SPEND_UNIT,
      rollingWindowMs: 600_000,
    });
    expect(verifyDelegation(v2)).toBe(true);
    expect(delegationId(v2)).toMatch(/^[0-9a-f]{64}$/);
    expect(delegationId(v2)).toBe(delegationId({ ...v2 }));

    const tamperFailures: string[] = [];
    for (const [label, patch] of [
      ['not_before', { not_before: '2026-11-01T00:00:00.000Z' }],
      ['not_after', { not_after: '2028-01-01T00:00:00.000Z' }],
      [
        'strip-v2-to-v1',
        {
          not_before: null,
          not_after: null,
          spendUnit: null,
          rollingWindowMs: null,
        },
      ],
      ['rollingWindowMs', { rollingWindowMs: 120_000 }],
      ['spendUnit', { spendUnit: null }],
    ] as const) {
      if (verifyDelegation({ ...v2, ...patch })) tamperFailures.push(label);
    }
    expect(tamperFailures).toEqual([]);

    const badFailures: string[] = [];
    for (const [label, bad] of [
      ['offset-tz', { not_before: '2026-12-01T00:00:00+02:00' }],
      ['date-only', { not_after: '2027-01-01' }],
      ['bad-calendar', { not_before: '2026-02-30T00:00:00Z' }],
      [
        'inverted-window',
        {
          not_before: '2027-01-01T00:00:00Z',
          not_after: '2027-01-01T00:00:00Z',
        },
      ],
      ['bad-window-ms', { rollingWindowMs: 500 }],
      ['bad-spend-unit', { spendUnit: 'usd' as unknown as typeof SPEND_UNIT }],
    ] as const) {
      try {
        grant(op, ag, bad);
        badFailures.push(label);
      } catch {
        // expected
      }
    }
    expect(badFailures).toEqual([]);
  });
});

describe('AgentRegistry', () => {
  test('registers frozen verified grants, rejects forgeries, and revokes agents', () => {
    const [op, ag, stray] = [id(), id(), id()];
    const reg = new AgentRegistry();
    const d = grant(op, ag);
    const forged: Delegation = {
      ...d,
      sig: stray.sign(new Uint8Array([1, 2, 3])),
    };
    expect(() => reg.register(forged)).toThrow();
    expect(reg.delegationFor(ag.did)).toBeUndefined();
    expect(reg.operatorOf('did:key:zUnknown')).toBeUndefined();

    reg.register(d);
    (d.paths as string[]).push('**');
    const stored = reg.delegationFor(ag.did);
    expect(stored?.operator).toBe(op.did);
    expect(reg.operatorOf(ag.did)).toBe(op.did);
    expect(stored?.paths).toEqual(['src/**']);
    expect(Object.isFrozen(stored)).toBe(true);
    expect(Object.isFrozen(stored?.paths)).toBe(true);

    expect(reg.isRevoked(ag.did)).toBe(false);
    reg.revoke(ag.did);
    expect(reg.isRevoked(ag.did)).toBe(true);
  });

  test('meters usage, rejects poison values, replays without touching window, and expires trailing hour', () => {
    const [op, ag] = [id(), id()];
    let t = 1_000_000;
    const reg = new AgentRegistry(() => t);
    expect(() => reg.record('did:key:zNope', 1)).toThrow();
    expect(() => reg.replayMeter('did:key:zUnknown', 1)).toThrow(TypeError);

    reg.register(grant(op, ag));
    expect(reg.usage(ag.did)).toEqual({ changes: 0, spend: 0 });
    expect(() => reg.record(ag.did, -1)).toThrow();
    expect(() => reg.record(ag.did, 1.5)).toThrow();
    expect(() => reg.record(ag.did, 1, -5)).toThrow();

    reg.replayMeter(ag.did, 4, 10);
    expect(reg.usage(ag.did)).toEqual({ changes: 4, spend: 10 });
    expect(reg.recentChanges(ag.did)).toBe(0);

    reg.record(ag.did, 2, 4);
    reg.register(grant(op, ag));
    expect(reg.usage(ag.did)).toEqual({ changes: 6, spend: 14 });
    expect(reg.recentChanges(ag.did)).toBe(2);

    t += 30 * 60_000;
    reg.record(ag.did, 1);
    expect(reg.recentChanges(ag.did)).toBe(3);
    t += 31 * 60_000;
    expect(reg.recentChanges(ag.did)).toBe(1);
    t += 60 * 60_000;
    expect(reg.recentChanges(ag.did)).toBe(0);
    reg.register(grant(op, ag, { rollingWindowMs: 3 * 3_600_000 }));
    expect(reg.recentChanges(ag.did)).toBe(3);
    expect(reg.usage(ag.did).changes).toBe(7);
  });
});

describe('delegationPolicy', () => {
  test('allows in-scope ops dry-run safely; rejects undelegated, out-of-scope, and traversal paths', async () => {
    const [op, ag, stranger] = [id(), id(), id()];
    const reg = new AgentRegistry();
    reg.register(grant(op, ag));
    const policy = delegationPolicy(reg);

    expect((await land(policy, ag, 'src/auth.rs')).allow).toBe(true);
    expect((await land(policy, ag, 'src/auth.rs')).allow).toBe(true);
    expect(reg.usage(ag.did)).toEqual({ changes: 0, spend: 0 });

    for (const [who, path, why] of [
      [stranger, 'src/a.rs', 'no delegation'],
      [ag, 'secrets/key.env', 'secrets/key.env'],
      [ag, 'src/../secrets/key.env', 'outside'],
    ] as const) {
      const res = await land(policy, who, path);
      expect(res.allow).toBe(false);
      expect(res.reason).toContain(why);
    }
  });

  test('rejects exhausted change/spend budgets, revoked agents, and honors exempt authors', async () => {
    const [owner, a1, a2, a3, stranger] = [id(), id(), id(), id(), id()];
    const reg = new AgentRegistry(() => 1_000_000);
    reg.register(grant(owner, a1, { maxChanges: 1 }));
    reg.register(grant(owner, a2, { maxSpend: 5 }));
    reg.register(grant(owner, a3));
    reg.record(a1.did, 1);
    reg.record(a2.did, 1, 5);
    reg.revoke(a3.did);
    const policy = delegationPolicy(reg, (a) => a === owner.did);

    const overChanges = await land(policy, a1, 'src/a.rs');
    expect(overChanges.allow).toBe(false);
    expect(overChanges.reason).toContain('budget');
    expect((await land(policy, a2, 'src/a.rs')).allow).toBe(false);
    const revoked = await land(policy, a3, 'src/a.rs');
    expect(revoked.allow).toBe(false);
    expect(revoked.reason).toContain('revoked');

    expect((await land(policy, owner, 'anywhere/x')).allow).toBe(true);
    expect((await land(policy, stranger, 'anywhere/x')).allow).toBe(false);
  });

  test('hourly rate window blocks inside window, slides open after an hour, and composes with lifetime caps', async () => {
    const [op, rated, lifetime, uncapped] = [id(), id(), id(), id()];
    let t = 1_000_000;
    const reg = new AgentRegistry(() => t);
    reg.register(grant(op, rated, { maxChanges: 100, maxChangesPerHour: 2 }));
    reg.register(
      grant(op, lifetime, {
        paths: ['**'],
        maxChanges: 1,
        maxChangesPerHour: 10,
      })
    );
    reg.register(grant(op, uncapped, { paths: ['**'], maxChanges: 100 }));
    const policy = delegationPolicy(reg);

    reg.record(rated.did, 2);
    expect(await land(policy, rated, 'src/a.rs')).toMatchObject({
      allow: false,
      reason: `agent ${rated.did} is over its hourly rate window`,
    });
    t += 61 * 60_000;
    expect((await land(policy, rated, 'src/a.rs')).allow).toBe(true);

    reg.record(lifetime.did, 1);
    expect(await land(policy, lifetime, 'src/a.rs')).toMatchObject({
      allow: false,
      reason: `agent ${lifetime.did} is over its change budget`,
    });

    reg.record(uncapped.did, 50);
    expect((await land(policy, uncapped, 'src/a.rs')).allow).toBe(true);
  });

  test('delegationPolicy enforces not_before and not_after boundaries', async () => {
    const [op, ag] = [id(), id()];
    let t = Date.parse('2026-12-01T00:00:00.000Z');
    const reg = new AgentRegistry(() => t);
    reg.register(
      grant(op, ag, {
        not_before: '2026-12-01T00:00:00.000Z',
        not_after: '2026-12-01T01:00:00.000Z',
      })
    );
    const policy = delegationPolicy(reg);

    t -= 1;
    expect((await land(policy, ag, 'src/a.rs')).allow).toBe(false);
    t += 1;
    expect((await land(policy, ag, 'src/a.rs')).allow).toBe(true);
    t = Date.parse('2026-12-01T01:00:00.000Z');
    expect((await land(policy, ag, 'src/a.rs')).allow).toBe(false);
  });
});
