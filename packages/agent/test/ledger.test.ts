import { Identity, ready } from '@thaddeus.run/identity';
import {
  compareInventories,
  copyBackend,
  FileBackend,
  inventoriesMatch,
  inventoryBackend,
  MemoryBackend,
} from '@thaddeus.run/persist';
import {
  ConditionalBudgetStore,
  encodeRecord,
  type ExpectedValue,
  scoped,
} from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { signDelegation, SPEND_UNIT } from '../src/delegation';
import { DelegationLedger } from '../src/ledger';

beforeAll(ready);

describe('DelegationLedger (THA-116)', () => {
  test('native accounting also needs conditional grant publication', async () => {
    const memory = new MemoryBackend();
    const basic = {
      get: memory.get.bind(memory),
      put: memory.put.bind(memory),
      putIfAbsent: memory.putIfAbsent.bind(memory),
      list: memory.list.bind(memory),
      openScan: memory.openScan.bind(memory),
      delete: memory.delete.bind(memory),
    };
    const native = Object.assign(new ConditionalBudgetStore(memory), basic);
    expect(
      await DelegationLedger.open(native).catch((error: unknown) => error)
    ).toBeInstanceOf(TypeError);

    const readOnly = scoped(native, 'r/');
    const adapter = Object.assign(native, {
      conditionalWrites: memory.conditionalWrites,
      getVersioned: memory.getVersioned.bind(memory),
      putIf: memory.putIf.bind(memory),
    });
    const backend = scoped(adapter, 'r/');
    const ledger = await DelegationLedger.open(backend);
    const grant = signDelegation(
      {
        agent: Identity.create().did,
        paths: ['**'],
        maxChanges: 1,
        maxSpend: 1,
      },
      Identity.create()
    );
    expect((await ledger.grant(grant)).ok).toBe(true);
    expect(
      await DelegationLedger.activeGrantReader(readOnly)(grant.agent)
    ).toEqual(grant);

    // Interrupt a native revocation before its first log entry or tombstone.
    const legacy = scoped(basic, 'old/');
    await legacy.put(`grant/${grant.agent}`, encodeRecord(grant));
    const warm = await DelegationLedger.open(scoped(memory, 'old/'));
    expect((await warm.checkDelegate(grant.agent)).allow).toBe(true);
    const migrating = await DelegationLedger.open({
      ...scoped(adapter, 'old/'),
      putIfAbsent: () => Promise.reject(new Error('interrupted append')),
    });
    expect((await migrating.revoke(grant.agent, grant.operator)).ok).toBe(
      false
    );
    expect(
      (await native.readBudgetAuthority('old/' + grant.agent)).revoked
    ).toBe(true);
    expect(await warm.checkDelegate(grant.agent)).toMatchObject({
      allow: false,
      code: 'storage_unavailable',
    });
    for (const reopened of [legacy, scoped(memory, 'old/')]) {
      const read = DelegationLedger.activeGrantReader(reopened);
      expect(
        await read(grant.agent).catch((error: unknown) => error)
      ).toBeInstanceOf(Error);
    }
  });

  test('a grant page keeps a member replaced between projection and authority reads', async () => {
    const backend = new MemoryBackend();
    const owner = Identity.create();
    const agent = Identity.create().did;
    const grant = (maxSpend: number) =>
      signDelegation({ agent, paths: ['**'], maxChanges: 5, maxSpend }, owner);
    const writer = await DelegationLedger.open(backend);
    const first = grant(3);
    const replacement = grant(1);
    await writer.grant(first);
    let replaced = false;
    const read = DelegationLedger.activeGrantReader({
      ...scoped(backend, ''),
      async get(key) {
        const bytes = await backend.get(key);
        if (!replaced && key === `grant/${agent}`) {
          replaced = true;
          expect((await writer.grant(replacement)).ok).toBe(true);
        }
        return bytes;
      },
    });
    expect(await read(agent)).toEqual(replacement);
    await backend.put(`grant/${agent}`, encodeRecord(first));
    expect(await read(agent)).toBeUndefined();
  });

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

  test('THA-116: widening a replacement grant restores earlier usage after restart', async () => {
    const owner = Identity.create();
    const agent = Identity.create().did;
    const backend = new MemoryBackend();
    const ledger = await DelegationLedger.open(backend);
    const grant = (rollingWindowMs: number) =>
      ledger.grant(
        signDelegation(
          {
            agent,
            paths: ['**'],
            maxChanges: 10,
            maxSpend: 10,
            maxChangesPerHour: 2,
            rollingWindowMs,
          },
          owner
        )
      );
    const ops = [{ author: agent, path: 'a' }];
    const start = 1_700_000_000_000;
    expect((await grant(1000)).ok).toBe(true);
    for (const now of [start, start + 3_601_000]) {
      expect(
        (await ledger.consumeForLand({ headId: String(now), ops, now })).allow
      ).toBe(true);
    }
    expect((await grant(7_200_000)).ok).toBe(true);
    const peer = await DelegationLedger.open(backend);
    const now = start + 3_602_000;
    expect((await peer.inspectBudget(agent, { now }))?.used.windowChanges).toBe(
      2
    );
    expect(
      await peer.consumeForLand({ headId: 'third', ops, now })
    ).toMatchObject({ allow: false, code: 'rate_window_exceeded' });
  });

  test('inspection uses the grant that governed a concurrent charge', async () => {
    const backend = new MemoryBackend();
    const peer = await DelegationLedger.open(backend);
    const owner = Identity.create();
    const agent = Identity.create().did;
    const grant = (maxSpend: number) =>
      peer.grant(
        signDelegation(
          { agent, paths: ['**'], maxChanges: 10, maxSpend },
          owner
        )
      );
    expect((await grant(10)).ok).toBe(true);
    let replaced = false;
    const reader = await DelegationLedger.open({
      ...scoped(backend, ''),
      async get(key) {
        if (!replaced && key === `revoked/${agent}`) {
          replaced = true;
          expect((await grant(1)).ok).toBe(true);
          expect(
            (
              await peer.consumeForLand({
                headId: 'last',
                ops: [{ author: agent, path: 'a' }],
              })
            ).allow
          ).toBe(true);
        }
        return backend.get(key);
      },
    });
    expect(await reader.inspectBudget(agent)).toMatchObject({
      limits: { maxSpend: 1 },
      used: { lifetimeSpend: 1 },
      remaining: { lifetimeSpend: 0 },
      eligible: false,
    });
  });

  test('THA-116: a tighter grant fences a pending charge on a peer', async () => {
    class Racing extends MemoryBackend {
      replace?: () => Promise<void>;
      override async putIf(
        key: string,
        bytes: Uint8Array,
        expected: ExpectedValue
      ) {
        if (key.endsWith('/state') && this.replace !== undefined) {
          const replace = this.replace;
          this.replace = undefined;
          await replace();
        }
        return super.putIf(key, bytes, expected);
      }
    }
    const backend = new Racing();
    const writer = await DelegationLedger.open(backend);
    const peer = await DelegationLedger.open(backend);
    const owner = Identity.create();
    const agent = Identity.create().did;
    const grant = (maxSpend: number) =>
      peer.grant(
        signDelegation(
          { agent, paths: ['**'], maxChanges: 10, maxSpend },
          owner
        )
      );
    expect((await grant(2)).ok).toBe(true);
    backend.replace = async () => {
      expect((await grant(0)).ok).toBe(true);
    };
    const ops = [{ author: agent, path: 'a' }];
    expect(await writer.consumeForLand({ headId: 'stale', ops })).toMatchObject(
      {
        allow: false,
        code: 'conflict',
      }
    );
    expect((await peer.inspectBudget(agent))?.used.lifetimeSpend).toBe(0);
    expect(
      await writer.consumeForLand({
        headId: 'no-journal',
        ops: [...ops, { author: owner.did, path: 'b' }],
      })
    ).toMatchObject({ allow: false, code: 'conflict' });
  });

  test.each(['activation', 'projection', 'republish'])(
    'THA-116: failed grant %s leaves a usable committed grant',
    async (stage) => {
      class Interrupted extends MemoryBackend {
        fail?: 'activation' | 'projection' | 'after-activation';
        override async putIf(
          key: string,
          bytes: Uint8Array,
          expected: ExpectedValue
        ) {
          if (this.fail === 'projection' && key.endsWith('/state'))
            this.fail = 'after-activation';
          if (
            (this.fail === 'activation' && key.endsWith('/state')) ||
            (this.fail === 'after-activation' && key.startsWith('grant/'))
          ) {
            this.fail = undefined;
            throw new Error('interrupted replacement');
          }
          return super.putIf(key, bytes, expected);
        }
      }
      const backend = new Interrupted();
      const owner = Identity.create();
      const agent = Identity.create().did;
      const ledger = await DelegationLedger.open(backend);
      const grant = (maxSpend: number) =>
        ledger.grant(
          signDelegation(
            {
              agent,
              paths: ['src/**'],
              maxChanges: 5,
              maxSpend,
            },
            owner
          )
        );
      expect((await grant(3)).ok).toBe(true);
      backend.fail = stage === 'activation' ? 'activation' : 'projection';
      expect(await grant(1)).toMatchObject({
        ok: false,
        code: 'storage_unavailable',
      });
      if (stage === 'republish') {
        backend.fail = 'activation';
        expect((await grant(3)).ok).toBe(false);
      }
      const fresh = await DelegationLedger.open(backend);
      for (const replica of [fresh, ledger]) {
        expect(await replica.checkDelegate(agent)).toMatchObject({
          allow: true,
          delegation: { maxSpend: stage === 'activation' ? 3 : 1 },
        });
        expect(
          (
            await replica.consumeForLand({
              headId: 'after',
              ops: [{ author: agent, path: 'src/a' }],
            })
          ).allow
        ).toBe(true);
      }
      expect((await fresh.inspectBudget(agent))?.used.lifetimeSpend).toBe(1);
    }
  );

  test('THA-116: rollback grants cannot resurrect broader scope or replay a legacy outbox twice', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'thad-grant-'));
    try {
      const backend = new FileBackend(dir);
      const owner = Identity.create();
      const agent = Identity.create().did;
      const ledger = await DelegationLedger.open(backend);
      const grant = (path: string) =>
        signDelegation(
          { agent, paths: [path], maxChanges: 5, maxSpend: 5 },
          owner
        );
      const narrowed = grant('src/**');
      await ledger.grant(narrowed);
      await ledger.grant(grant('**'));
      const meter = { agent, headId: 'legacy', changes: 1 };
      await ledger.recoverLegacyMeter(meter);
      // FileBackend reuses the first grant's content version on rollback.
      await backend.put(`grant/${agent}`, encodeRecord(narrowed));
      const peer = await DelegationLedger.open(backend);
      expect(
        (
          await peer.preflightLand({
            ops: [{ author: agent, path: 'private/x' }],
          })
        ).allow
      ).toBe(false);
      expect((await peer.grant(narrowed)).ok).toBe(true);
      await peer.recoverLegacyMeter(meter);
      expect((await peer.inspectBudget(agent))?.used.lifetimeChanges).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('THA-116: damaged legacy usage blocks authorization but permits emergency revocation', async () => {
    const backend = new MemoryBackend();
    const owner = Identity.create();
    const agent = Identity.create().did;
    const grant = signDelegation(
      { agent, paths: ['**'], maxChanges: 2, maxSpend: 2 },
      owner
    );
    await backend.put(`grant/${agent}`, encodeRecord(grant));
    await backend.put(`meter/${agent}`, new Uint8Array([0]));
    const ledger = await DelegationLedger.open(backend);
    expect(await ledger.checkDelegate(agent)).toMatchObject({
      allow: false,
      code: 'corrupt_state',
    });
    expect((await ledger.revoke(agent, owner.did)).ok).toBe(true);
    await backend.put(`meter/${agent}`, encodeRecord({ changes: 1, spend: 1 }));
    const peer = await DelegationLedger.open(backend);
    expect(await peer.inspectBudget(agent)).toMatchObject({
      revoked: true,
      used: { lifetimeChanges: 1, lifetimeSpend: 1 },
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
