import { describe, expect, test } from 'bun:test';

import {
  type Backend,
  BackendError,
  type ConditionalBackend,
  decodeRecord,
  encodeRecord,
  type ExpectedValue,
  type PutIfResult,
  scanKeys,
  type VersionedValue,
} from '../src/backend';
import {
  BUDGET_SPEND_UNIT,
  type BudgetLimits,
  ConditionalBudgetStore,
  createBudgetBackend,
  DEFAULT_BUDGET_WINDOW_MS,
  MAX_BUDGET_RECENT_OPS,
} from '../src/budget';
import { scoped } from '../src/scoped';

class FakeConditionalBackend implements Backend, ConditionalBackend {
  readonly conditionalWrites = 'shared' as const;
  readonly #data = new Map<string, { bytes: Uint8Array; version: string }>();
  #ver = 0;
  failMode: 'none' | 'unavailable' | 'lost-reply' | 'log-fail' = 'none';
  failOnce = false;

  async put(key: string, bytes: Uint8Array): Promise<void> {
    this.#ver += 1;
    this.#data.set(key, { bytes: bytes.slice(), version: `v${this.#ver}` });
  }

  async putIfAbsent(key: string, bytes: Uint8Array): Promise<boolean> {
    if (this.failMode === 'log-fail' && key.includes('/log/')) {
      if (this.failOnce) this.failMode = 'none';
      throw new Error('injected log flush failure');
    }
    if (this.#data.has(key)) return false;
    await this.put(key, bytes);
    return true;
  }

  async get(key: string): Promise<Uint8Array | undefined> {
    if (this.failMode === 'unavailable') {
      throw new BackendError('unavailable', 'partitioned');
    }
    return this.#data.get(key)?.bytes.slice();
  }

  async getVersioned(key: string): Promise<VersionedValue | undefined> {
    if (this.failMode === 'unavailable') {
      throw new BackendError('unavailable', 'partitioned');
    }
    const entry = this.#data.get(key);
    return entry === undefined
      ? undefined
      : { bytes: entry.bytes.slice(), version: entry.version };
  }

  async putIf(
    key: string,
    bytes: Uint8Array,
    expected: ExpectedValue
  ): Promise<PutIfResult> {
    if (this.failMode === 'unavailable') {
      if (this.failOnce) this.failMode = 'none';
      throw new BackendError('unavailable', 'storage unreachable');
    }
    const cur = this.#data.get(key);
    const ok =
      'absent' in expected
        ? cur === undefined
        : cur !== undefined && cur.version === expected.version;
    if (!ok) return { status: 'conflict' };
    this.#ver += 1;
    const version = `v${this.#ver}`;
    this.#data.set(key, { bytes: bytes.slice(), version });
    if (this.failMode === 'lost-reply') {
      if (this.failOnce) this.failMode = 'none';
      throw new Error('connection dropped after commit');
    }
    return { status: 'written', version };
  }

  async openScan(prefix: string) {
    return scanKeys(this.#data.keys(), prefix);
  }

  async list(prefix: string): Promise<readonly string[]> {
    return [...this.#data.keys()].filter((k) => k.startsWith(prefix));
  }

  async delete(key: string): Promise<void> {
    this.#data.delete(key);
  }

  snapshot(): Map<string, Uint8Array> {
    const out = new Map<string, Uint8Array>();
    for (const [k, v] of this.#data) out.set(k, v.bytes.slice());
    return out;
  }

  restore(snap: Map<string, Uint8Array>): void {
    this.#data.clear();
    for (const [k, v] of snap) {
      this.#ver += 1;
      this.#data.set(k, { bytes: v.slice(), version: `v${this.#ver}` });
    }
  }
}

const limits = (overrides: Partial<BudgetLimits> = {}): BudgetLimits => ({
  maxChanges: 10,
  maxSpend: 10,
  spendUnit: BUDGET_SPEND_UNIT,
  maxChangesPerHour: null,
  rollingWindowMs: DEFAULT_BUDGET_WINDOW_MS,
  notBeforeMs: null,
  notAfterMs: null,
  ...overrides,
});

describe('ConditionalBudgetStore (THA-116)', () => {
  test('refund and revocation snapshots count pruned usage in a wider window', async () => {
    for (const failMode of ['none', 'lost-reply'] as const) {
      const backend = new FakeConditionalBackend();
      const store = new ConditionalBudgetStore(backend);
      const key = { delegationKey: 'agent', delegationId: 'grant' };
      for (const now of [10_000, 12_000, 3_615_000]) {
        expect(
          (
            await store.consumeBudget({
              ...key,
              operationId: String(now),
              now,
              changes: 1,
              spend: 1,
              spendUnit: BUDGET_SPEND_UNIT,
              limits: limits({ rollingWindowMs: 1000 }),
            })
          ).status
        ).toBe('consumed');
      }
      const wider = {
        ...key,
        now: 3_615_000,
        limits: limits({ rollingWindowMs: 7_200_000, maxChangesPerHour: 2 }),
      };
      const refund = {
        ...wider,
        operationId: String(wider.now),
        consumeSeq: 3,
      };
      const revoke = { ...wider, actor: 'owner' };
      const exhausted = {
        used: { windowChanges: 2 },
        remaining: { windowChanges: 0 },
        eligible: false,
      };
      backend.failOnce = true;
      backend.failMode = failMode;
      expect(await store.releaseBudget(refund)).toMatchObject({
        status: 'released',
        snapshot: exhausted,
      });
      expect(await store.releaseBudget(refund)).toMatchObject({
        status: 'already_released',
        snapshot: exhausted,
      });
      expect(
        await store.releaseBudget({ ...refund, operationId: 'missing' })
      ).toMatchObject({ status: 'not_found', snapshot: exhausted });
      backend.failMode = failMode;
      expect(await store.revokeBudget(revoke)).toMatchObject({
        status: 'revoked',
        snapshot: exhausted,
      });
      expect(await store.revokeBudget(revoke)).toMatchObject({
        status: 'already_revoked',
        snapshot: exhausted,
      });
    }
  });

  test('concurrent replicas cannot overspend; retries are idempotent and payload conflicts fail closed', async () => {
    const backend = new FakeConditionalBackend();
    const replicaA = createBudgetBackend(scoped(backend, 'repo/r/'));
    const replicaB = createBudgetBackend(scoped(backend, 'repo/r/'));
    const cap = limits({ maxChanges: 3, maxSpend: 3 });
    const now = 1_700_000_000_000;

    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        (i % 2 === 0 ? replicaA : replicaB).consumeBudget({
          delegationKey: 'did:key:agent1',
          delegationId: 'del-1',
          operationId: `op-${i}`,
          changes: 1,
          spend: 1,
          spendUnit: BUDGET_SPEND_UNIT,
          limits: cap,
          now,
        })
      )
    );
    const winners = results.filter(
      (r): r is Extract<typeof r, { status: 'consumed' | 'duplicate' }> =>
        r.status === 'consumed'
    );
    const losers = results.filter((r) => r.status === 'rejected');
    expect(winners).toHaveLength(3);
    expect(losers).toHaveLength(9);

    const wonOp = winners[0].event.operationId;
    // Exact retry succeeds idempotently even after budget is exhausted.
    expect(
      await replicaB.consumeBudget({
        delegationKey: 'did:key:agent1',
        delegationId: 'del-1',
        operationId: wonOp,
        changes: 1,
        spend: 1,
        spendUnit: BUDGET_SPEND_UNIT,
        limits: cap,
        now: now + 10,
      })
    ).toMatchObject({ status: 'duplicate' });

    // Reusing the same operation ID for a different charge fails closed.
    expect(
      await replicaA.consumeBudget({
        delegationKey: 'did:key:agent1',
        delegationId: 'del-1',
        operationId: wonOp,
        changes: 2,
        spend: 1,
        spendUnit: BUDGET_SPEND_UNIT,
        limits: cap,
        now: now + 10,
      })
    ).toMatchObject({ status: 'rejected', code: 'operation_conflict' });

    const audit = await replicaA.readBudget({
      delegationKey: 'did:key:agent1',
      delegationId: 'del-1',
      limits: cap,
      now: now + 10,
    });
    expect(audit.snapshot.used).toEqual({
      lifetimeChanges: 3,
      lifetimeSpend: 3,
      windowChanges: 3,
    });
    expect(audit.snapshot.remaining).toEqual({
      lifetimeChanges: 0,
      lifetimeSpend: 0,
      windowChanges: null,
    });
    expect(audit.snapshot.checkpoint.seq).toBe(3);
    expect(audit.events).toHaveLength(3);
  });

  test('clock boundaries, durable rolling window across failover, and clock skew fail closed', async () => {
    const backend = new FakeConditionalBackend();
    const replicaA = new ConditionalBudgetStore(backend, {
      defaultClockSkewMs: 5_000,
    });
    const t0 = 1_700_000_000_000;
    const cap = limits({
      maxChanges: 10,
      maxSpend: 10,
      maxChangesPerHour: 2,
      rollingWindowMs: 60_000,
      notBeforeMs: t0,
      notAfterMs: t0 + 120_000,
    });

    // Exact not_before boundary: t0 - 1 denied, t0 allowed.
    expect(
      await replicaA.consumeBudget({
        delegationKey: 'agent-clock',
        delegationId: 'del-clock',
        operationId: 'early',
        changes: 1,
        spend: 1,
        spendUnit: BUDGET_SPEND_UNIT,
        limits: cap,
        now: t0 - 1,
      })
    ).toMatchObject({ status: 'rejected', code: 'not_yet_valid' });

    expect(
      await replicaA.consumeBudget({
        delegationKey: 'agent-clock',
        delegationId: 'del-clock',
        operationId: 'at-start',
        changes: 2,
        spend: 1,
        spendUnit: BUDGET_SPEND_UNIT,
        limits: cap,
        now: t0,
      })
    ).toMatchObject({ status: 'consumed' });

    // Fresh failover replica sees durable rolling window at t0 + 59_999, then opens at t0 + 60_000.
    const replicaB = new ConditionalBudgetStore(backend, {
      defaultClockSkewMs: 5_000,
    });
    expect(
      await replicaB.consumeBudget({
        delegationKey: 'agent-clock',
        delegationId: 'del-clock',
        operationId: 'still-in-window',
        changes: 1,
        spend: 1,
        spendUnit: BUDGET_SPEND_UNIT,
        limits: cap,
        now: t0 + 59_999,
      })
    ).toMatchObject({ status: 'rejected', code: 'rate_window_exceeded' });

    expect(
      await replicaB.consumeBudget({
        delegationKey: 'agent-clock',
        delegationId: 'del-clock',
        operationId: 'window-slid',
        changes: 1,
        spend: 1,
        spendUnit: BUDGET_SPEND_UNIT,
        limits: cap,
        now: t0 + 60_000,
      })
    ).toMatchObject({ status: 'consumed' });

    // Mild skew (<= 5s) stays conservative; large clock rollback (> 5s) fails closed.
    expect(
      await replicaA.consumeBudget({
        delegationKey: 'agent-clock',
        delegationId: 'del-clock',
        operationId: 'rollback',
        changes: 1,
        spend: 1,
        spendUnit: BUDGET_SPEND_UNIT,
        limits: cap,
        now: t0 + 50_000,
      })
    ).toMatchObject({ status: 'rejected', code: 'clock_skew' });

    // Exact not_after boundary: not_after - 1 allowed, not_after expired.
    expect(
      await replicaB.consumeBudget({
        delegationKey: 'agent-clock',
        delegationId: 'del-clock',
        operationId: 'before-end',
        changes: 1,
        spend: 1,
        spendUnit: BUDGET_SPEND_UNIT,
        limits: cap,
        now: t0 + 119_999,
      })
    ).toMatchObject({ status: 'consumed' });

    expect(
      await replicaB.consumeBudget({
        delegationKey: 'agent-clock',
        delegationId: 'del-clock',
        operationId: 'at-end',
        changes: 1,
        spend: 1,
        spendUnit: BUDGET_SPEND_UNIT,
        limits: cap,
        now: t0 + 120_000,
      })
    ).toMatchObject({ status: 'rejected', code: 'expired' });
  });

  test('revocation race, partial failures, stale counter detection, corruption, archiving, and backup restore', async () => {
    const backend = new FakeConditionalBackend();
    const replicaA = new ConditionalBudgetStore(backend);
    const replicaB = new ConditionalBudgetStore(backend);
    const cap = limits({ maxChanges: 200, maxSpend: 200 });
    const now = 1_700_000_000_000;

    // Storage unavailable fails closed, then recovers cleanly.
    backend.failMode = 'unavailable';
    backend.failOnce = true;
    expect(
      await replicaA.consumeBudget({
        delegationKey: 'agent-fault',
        delegationId: 'del-f',
        operationId: 'op-1',
        changes: 1,
        spend: 1,
        spendUnit: BUDGET_SPEND_UNIT,
        limits: cap,
        now,
      })
    ).toMatchObject({ status: 'rejected', code: 'storage_unavailable' });

    // Lost reply after putIf committed: recovers via read-back without double charge.
    backend.failMode = 'lost-reply';
    backend.failOnce = true;
    expect(
      await replicaA.consumeBudget({
        delegationKey: 'agent-fault',
        delegationId: 'del-f',
        operationId: 'op-1',
        changes: 1,
        spend: 1,
        spendUnit: BUDGET_SPEND_UNIT,
        limits: cap,
        now,
      })
    ).toMatchObject({ status: 'consumed' });
    expect(
      await replicaB.consumeBudget({
        delegationKey: 'agent-fault',
        delegationId: 'del-f',
        operationId: 'op-1',
        changes: 1,
        spend: 1,
        spendUnit: BUDGET_SPEND_UNIT,
        limits: cap,
        now,
      })
    ).toMatchObject({ status: 'duplicate' });

    // Log flush failure after state commit: readBudget still returns event from recentOps.
    backend.failMode = 'log-fail';
    backend.failOnce = true;
    expect(
      await replicaA.consumeBudget({
        delegationKey: 'agent-fault',
        delegationId: 'del-f',
        operationId: 'op-2',
        changes: 2,
        spend: 1,
        spendUnit: BUDGET_SPEND_UNIT,
        limits: cap,
        now: now + 10,
      })
    ).toMatchObject({ status: 'consumed' });

    const backup = backend.snapshot();
    expect(
      await replicaA.consumeBudget({
        delegationKey: 'agent-fault',
        delegationId: 'del-f',
        operationId: 'op-3',
        changes: 1,
        spend: 1,
        spendUnit: BUDGET_SPEND_UNIT,
        limits: cap,
        now: now + 20,
      })
    ).toMatchObject({ status: 'consumed' });

    // Rewinding storage while replicaA is live trips stale_counter.
    backend.restore(backup);
    expect(
      await replicaA.consumeBudget({
        delegationKey: 'agent-fault',
        delegationId: 'del-f',
        operationId: 'op-4',
        changes: 1,
        spend: 1,
        spendUnit: BUDGET_SPEND_UNIT,
        limits: cap,
        now: now + 30,
      })
    ).toMatchObject({ status: 'rejected', code: 'stale_counter' });

    // Fresh process after clean restore resumes from backup checkpoint seq=2.
    const restored = new ConditionalBudgetStore(backend);
    const report = await restored.readBudget({
      delegationKey: 'agent-fault',
      delegationId: 'del-f',
      limits: cap,
      now: now + 30,
    });
    expect(report.snapshot.checkpoint.seq).toBe(2);
    expect(report.snapshot.used.lifetimeChanges).toBe(3);

    // Concurrent consume vs revoke across replicas linearizes cleanly; post-revoke always fails.
    const [rConsume, rRevoke] = await Promise.all([
      restored.consumeBudget({
        delegationKey: 'agent-fault',
        delegationId: 'del-f',
        operationId: 'op-race',
        changes: 1,
        spend: 1,
        spendUnit: BUDGET_SPEND_UNIT,
        limits: cap,
        now: now + 40,
      }),
      new ConditionalBudgetStore(backend).revokeBudget({
        delegationKey: 'agent-fault',
        delegationId: 'del-f',
        actor: 'did:key:owner',
        limits: cap,
        now: now + 40,
      }),
    ]);
    expect(rRevoke.status).toBe('revoked');
    expect(['consumed', 'rejected']).toContain(rConsume.status);
    expect(
      await restored.consumeBudget({
        delegationKey: 'agent-fault',
        delegationId: 'del-f',
        operationId: 'op-after-revoke',
        changes: 1,
        spend: 1,
        spendUnit: BUDGET_SPEND_UNIT,
        limits: cap,
        now: now + 50,
      })
    ).toMatchObject({ status: 'rejected', code: 'revoked' });

    // Well-formed changes to any enforcement field must fail on a cold read.
    const key = (await backend.list('budget/')).find((k) =>
      k.endsWith('/state')
    )!;
    const state = decodeRecord((await backend.get(key))!) as Record<
      string,
      unknown
    >;
    for (const patch of [
      { lifetimeChanges: 0 },
      { windowEntries: [] },
      { windowFloorMs: 1 },
      { highWaterTimeMs: 0 },
      { activeDelegationId: 'other' },
    ]) {
      await backend.put(key, encodeRecord({ ...state, ...patch }));
      expect(
        await new ConditionalBudgetStore(backend)
          .readBudget({
            delegationKey: 'agent-fault',
            delegationId: 'del-f',
            limits: cap,
            now,
          })
          .catch((error: unknown) => error)
      ).toMatchObject({ code: 'corrupt_state' });
    }

    // Archiving past MAX_BUDGET_RECENT_OPS keeps permanent idempotency for op #0.
    const archiveBackend = new FakeConditionalBackend();
    const archiver = new ConditionalBudgetStore(archiveBackend);
    for (let i = 0; i <= MAX_BUDGET_RECENT_OPS; i++) {
      expect(
        (
          await archiver.consumeBudget({
            delegationKey: 'agent-many',
            delegationId: 'del-m',
            operationId: `m-${i}`,
            changes: 1,
            spend: 1,
            spendUnit: BUDGET_SPEND_UNIT,
            limits: cap,
            now: now + i * 40_000,
          })
        ).status
      ).toBe('consumed');
    }
    expect(
      await archiver.consumeBudget({
        delegationKey: 'agent-many',
        delegationId: 'del-m',
        operationId: 'm-0',
        changes: 1,
        spend: 1,
        spendUnit: BUDGET_SPEND_UNIT,
        limits: cap,
        now: now + MAX_BUDGET_RECENT_OPS * 40_000,
      })
    ).toMatchObject({ status: 'duplicate' });

    // The widened window reaches behind both the retained window and
    // the inline log. Refund and retry the oldest operation after reopening.
    const widened = {
      delegationKey: 'agent-many',
      delegationId: 'del-m',
      operationId: 'm-0',
      limits: {
        ...cap,
        rollingWindowMs: 7_200_000,
        maxChangesPerHour: MAX_BUDGET_RECENT_OPS + 1,
      },
      now: now + MAX_BUDGET_RECENT_OPS * 40_000,
    };
    const reopened = new ConditionalBudgetStore(archiveBackend);
    const retry = {
      ...widened,
      changes: 1,
      spend: 1,
      spendUnit: BUDGET_SPEND_UNIT,
    };
    expect(
      await reopened.consumeBudget({ ...retry, operationId: 'over' })
    ).toMatchObject({ status: 'rejected', code: 'rate_window_exceeded' });
    expect(
      await reopened.releaseBudget({ ...widened, consumeSeq: 1 })
    ).toMatchObject({
      status: 'released',
      snapshot: { used: { windowChanges: MAX_BUDGET_RECENT_OPS } },
    });
    expect((await reopened.consumeBudget(retry)).status).toBe('consumed');
    await archiver.releaseBudget({ ...widened, consumeSeq: 1 });
    expect((await archiver.consumeBudget(retry)).status).toBe('duplicate');
    expect(
      (await archiver.readBudget(widened)).snapshot.used.windowChanges
    ).toBe(MAX_BUDGET_RECENT_OPS + 1);

    // Only the usage read needs archived history when the window expands.
    const archiveKey = (await archiveBackend.list('budget/')).find((k) =>
      k.endsWith('/log/000000000001')
    )!;
    const event = decodeRecord(
      (await archiveBackend.get(archiveKey))!
    ) as Record<string, unknown>;
    await archiveBackend.put(
      archiveKey,
      encodeRecord({ ...event, changes: 0 })
    );
    expect((await reopened.readBudgetAuthority('agent-many')).revoked).toBe(
      false
    );
    const damaged = {
      ...widened,
      limits: { ...widened.limits, rollingWindowMs: 8_000_000 },
    };
    expect(
      await reopened.readBudget(damaged).catch((error: unknown) => error)
    ).toMatchObject({ code: 'corrupt_state' });
    expect(
      await reopened.revokeBudget({ ...damaged, actor: 'owner' })
    ).toMatchObject({
      status: 'revoked',
      snapshot: {
        revoked: true,
        eligible: false,
        rejectionCode: 'corrupt_state',
      },
    });
    expect((await archiver.readBudgetAuthority('agent-many')).revoked).toBe(
      true
    );

    // S6 + S10: rewinding a seq=0 legacy seed trips stale_counter; NaN eventsLimit throws.
    const legacyBackend = new FakeConditionalBackend();
    const legacyStore = new ConditionalBudgetStore(legacyBackend);
    await legacyStore.seedLegacyBudget({
      delegationKey: 'agent-legacy-zero',
      delegationId: null,
      lifetimeChanges: 4,
      lifetimeSpend: 1,
      revoked: false,
    });
    legacyBackend.restore(new Map());
    expect(
      await legacyStore.consumeBudget({
        delegationKey: 'agent-legacy-zero',
        delegationId: 'del-l',
        operationId: 'op-after-wipe',
        changes: 1,
        spend: 1,
        spendUnit: BUDGET_SPEND_UNIT,
        limits: cap,
        now,
      })
    ).toMatchObject({ status: 'rejected', code: 'stale_counter' });

    let badLimitErr: unknown;
    try {
      await archiver.readBudget({
        delegationKey: 'agent-many',
        delegationId: 'del-m',
        limits: cap,
        now: now + 500,
        eventsLimit: Number.NaN,
      });
    } catch (error) {
      badLimitErr = error;
    }
    expect(badLimitErr).toBeInstanceOf(RangeError);
  });
});
