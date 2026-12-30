import { Identity, ready } from '@thaddeus.run/identity';
import {
  compareInventories,
  copyBackend,
  FileBackend,
  inventoriesMatch,
  inventoryBackend,
  MemoryBackend,
} from '@thaddeus.run/persist';
import { encodeRecord } from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { signDelegation, SPEND_UNIT } from '../src/delegation';
import { DelegationLedger } from '../src/ledger';

beforeAll(ready);

describe('DelegationLedger (THA-116)', () => {
  test('coordinates grants, budgets, and revocations across replicas without overspend', async () => {
    const owner = Identity.create();
    const agent = Identity.create();
    const backend = new MemoryBackend();
    const now = Date.parse('2026-12-15T12:00:00.000Z');
    const replicaA = await DelegationLedger.open(backend, { now: () => now });
    const replicaB = await DelegationLedger.open(backend, { now: () => now });

    const d = signDelegation(
      {
        agent: agent.did,
        paths: ['src/**'],
        maxChanges: 2,
        maxSpend: 2,
        maxChangesPerHour: 2,
        not_before: '2026-12-15T12:00:00.000Z',
        not_after: '2026-12-15T13:00:00.000Z',
        spendUnit: SPEND_UNIT,
      },
      owner
    );
    expect((await replicaA.grant(d)).ok).toBe(true);

    // Replica B immediately sees the grant via forward log sync, even under concurrent sync/reads.
    const [chk, grantsA, grantsB] = await Promise.all([
      replicaB.checkDelegate(agent.did),
      replicaB.activeGrants(),
      replicaB.inspectBudget(agent.did),
    ]);
    expect(chk.allow).toBe(true);
    expect(grantsA).toHaveLength(1);
    expect(grantsB?.eligible).toBe(true);

    // Out-of-scope op rejected directly by consumeForLand without touching budget (S5).
    expect(
      await replicaA.consumeForLand({
        headId: 'head-oob',
        ops: [{ author: agent.did, path: 'secrets/env' }],
        now,
      })
    ).toMatchObject({ allow: false, code: 'out_of_scope' });

    // Concurrent lands across both replicas cannot exceed maxChanges=2.
    const outcomes = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        (i % 2 === 0 ? replicaA : replicaB).consumeForLand({
          headId: `head-${i}`,
          ops: [{ author: agent.did, path: 'src/a.ts' }],
          now,
        })
      )
    );
    const winners = outcomes.filter((o) => o.allow);
    expect(winners).toHaveLength(2);
    expect(outcomes.filter((o) => !o.allow)).toHaveLength(4);

    // S3: preflightLand with already-consumed headId allows idempotent retry at cap.
    const wonHead = winners[0]?.events[0]?.operationId;
    expect(wonHead).toBeDefined();
    expect(
      (
        await replicaA.preflightLand({
          headId: wonHead,
          ops: [{ author: agent.did, path: 'src/a.ts' }],
          now,
        })
      ).allow
    ).toBe(true);

    // Revoking on replica B immediately blocks replica A and hides from activeGrants.
    expect((await replicaB.revoke(agent.did, owner.did)).ok).toBe(true);
    expect(await replicaA.checkDelegate(agent.did)).toMatchObject({
      allow: false,
      code: 'revoked',
    });
    expect(await replicaA.activeGrants()).toHaveLength(0);
    expect(await replicaA.grant(d)).toMatchObject({
      ok: false,
      code: 'revoked',
    });
  });

  test('migrates legacy pre-THA-116 meters and revocations idempotently without poisoning rolling window', async () => {
    const owner = Identity.create();
    const active = Identity.create();
    const dead = Identity.create();
    const backend = new MemoryBackend();
    const now = Date.parse('2026-12-15T12:00:00.000Z');

    // Seed pre-THA-116 layout directly in storage.
    const v1Active = signDelegation(
      {
        agent: active.did,
        paths: ['src/**'],
        maxChanges: 5,
        maxSpend: 3,
        maxChangesPerHour: 2,
      },
      owner
    );
    const v1Dead = signDelegation(
      { agent: dead.did, paths: ['**'], maxChanges: 5, maxSpend: 5 },
      owner
    );
    await backend.put(`grant/${active.did}`, encodeRecord(v1Active));
    await backend.put(`grant/${dead.did}`, encodeRecord(v1Dead));
    await backend.put(
      `meter/${active.did}`,
      encodeRecord({ changes: 2, spend: 1 })
    );
    await backend.put(
      `meter-land/legacy-head-1/${encodeURIComponent(active.did)}`,
      encodeRecord({
        head: 'legacy-head-1',
        agent: active.did,
        changes: 1,
        spend: 1,
      })
    );
    await backend.put(`revoked/${dead.did}`, encodeRecord(true));

    const [r1, r2] = await Promise.all([
      DelegationLedger.open(backend, { now: () => now }),
      DelegationLedger.open(backend, { now: () => now }),
    ]);

    const [rep1, rep2] = await Promise.all([
      r1.inspectBudget(active.did),
      r2.inspectBudget(active.did),
    ]);
    expect(rep1?.used).toEqual({
      lifetimeChanges: 3,
      lifetimeSpend: 2,
      windowChanges: 0,
    });
    expect(rep2?.used).toEqual(rep1?.used);

    // Replaying the migrated head ID is idempotent and charges nothing.
    expect(
      (
        await r1.consumeForLand({
          headId: 'legacy-head-1',
          ops: [{ author: active.did, path: 'src/x.ts' }],
          now,
        })
      ).allow
    ).toBe(true);
    expect((await r2.inspectBudget(active.did))?.used.lifetimeChanges).toBe(3);

    // One more land fits lifetime & window; the next trips spend budget.
    expect(
      (
        await r2.consumeForLand({
          headId: 'new-head-2',
          ops: [{ author: active.did, path: 'src/y.ts' }],
          now,
        })
      ).allow
    ).toBe(true);
    expect(
      await r1.consumeForLand({
        headId: 'new-head-3',
        ops: [{ author: active.did, path: 'src/z.ts' }],
        now,
      })
    ).toMatchObject({ allow: false, code: 'spend_budget_exceeded' });

    // Legacy revoked agent remains blocked.
    expect(await r2.checkDelegate(dead.did)).toMatchObject({
      allow: false,
      code: 'revoked',
    });
  });

  test('backup and restore preserves durable budget, rolling window, checkpoint, and redacts private paths', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'thad-budget-backup-'));
    try {
      const srcDir = join(tmp, 'src');
      const dstDir = join(tmp, 'dst');
      const owner = Identity.create();
      const agent = Identity.create();
      let now = Date.parse('2026-12-20T10:00:00.000Z');

      const src = new FileBackend(srcDir);
      const ledger = await DelegationLedger.open(src, { now: () => now });
      const d = signDelegation(
        {
          agent: agent.did,
          paths: ['secret-folder/**'],
          maxChanges: 5,
          maxSpend: 5,
          maxChangesPerHour: 1,
          not_before: '2026-12-20T09:00:00.000Z',
          not_after: '2026-12-20T12:00:00.000Z',
          spendUnit: SPEND_UNIT,
        },
        owner
      );
      expect((await ledger.grant(d)).ok).toBe(true);
      expect(
        (
          await ledger.consumeForLand({
            headId: 'head-backup-1',
            ops: [{ author: agent.did, path: 'secret-folder/payroll.txt' }],
            now,
          })
        ).allow
      ).toBe(true);

      const invBefore = await inventoryBackend(src);
      const dst = new FileBackend(dstDir);
      await copyBackend(src, dst);
      const invAfter = await inventoryBackend(dst);
      expect(inventoriesMatch(compareInventories(invBefore, invAfter))).toBe(
        true
      );

      // Fresh process on restored store enforces exact rolling window and checkpoint.
      const restored = await DelegationLedger.open(dst, { now: () => now });
      expect(
        await restored.consumeForLand({
          headId: 'head-backup-2',
          ops: [{ author: agent.did, path: 'secret-folder/next.txt' }],
          now: now + 60_000,
        })
      ).toMatchObject({ allow: false, code: 'rate_window_exceeded' });

      const report = await restored.inspectBudget(agent.did, {
        now: now + 60_000,
      });
      expect(report).toBeDefined();
      expect(report!.checkpoint.seq).toBe(1);
      expect(report!.remaining).toEqual({
        lifetimeChanges: 4,
        lifetimeSpend: 4,
        windowChanges: 0,
      });
      expect(report!.lastRejection?.code).toBe('rate_window_exceeded');
      const serialized = JSON.stringify(report);
      expect(serialized).not.toContain('payroll.txt');
      expect(serialized).not.toContain('secret-folder');

      // After 1 hour window slides open, the restored store allows the next land.
      now += 3_600_000;
      expect(
        (
          await restored.consumeForLand({
            headId: 'head-backup-2',
            ops: [{ author: agent.did, path: 'secret-folder/next.txt' }],
            now,
          })
        ).allow
      ).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
