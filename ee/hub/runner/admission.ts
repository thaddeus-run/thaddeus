import {
  type Backend,
  type ConditionalBackend,
  decodeRecord,
  encodeRecord,
  type ExpectedValue,
} from '@thaddeus.run/store';

import { TrustedError } from '../src/trusted/client';
import { readRun, type RunRecord } from '../src/trusted/run-state';

export const OUTSTANDING = 8;
interface Writer {
  tail: Promise<void>;
  count: number;
}
const admissions = new WeakMap<object, Map<string, Writer>>();
const full = () =>
  new TrustedError(
    'queue_full',
    'Too many outstanding runs. Retry after a run finishes.'
  );

// One TenantObject owns a Hub store. Locally the node guard gives us the
// same single writer. Serialize only admission, never execution or heartbeats.
export async function enqueue(
  backend: Backend & ConditionalBackend,
  tenant: string,
  key: string,
  record: RunRecord,
  expected: ExpectedValue,
  check: () => void
) {
  // An accepted submission is an idempotency lookup even while all the
  // writers are busy. The caller still verifies the sealed inputs match.
  if ('absent' in expected && (await backend.getVersioned(key)) !== undefined)
    return { status: 'conflict' } as const;

  const domain = backend.coordinationDomain ?? backend;
  const writers = admissions.get(domain) ?? new Map<string, Writer>();
  admissions.set(domain, writers);
  const writer = writers.get(tenant) ?? { tail: Promise.resolve(), count: 0 };
  if (writer.count >= OUTSTANDING) throw full();
  const previous = writer.tail;
  const { promise, resolve } = Promise.withResolvers<void>();
  writer.tail = promise;
  writer.count++;
  writers.set(tenant, writer);
  await previous;
  try {
    const current = await backend.getVersioned(key);
    if (
      'absent' in expected
        ? current !== undefined
        : current?.version !== expected.version
    )
      return { status: 'conflict' } as const;

    // Reserve before writing the job. A crash can leave an empty reservation,
    // never an uncounted job. Reclaim empty and terminal entries only when
    // full, without scanning finished history or idle workspaces.
    const index = 'runner/' + tenant + '/outstanding';
    const keys = await outstanding(backend, tenant);
    if (!keys.includes(key)) {
      if (keys.length >= OUTSTANDING) {
        for (const [i, other] of keys.entries()) {
          const value = await backend.get(other);
          if (value !== undefined) {
            const { state } = readRun(value, other.slice(-64));
            if (
              ['queued', 'starting', 'running', 'lost'].includes(state.status)
            )
              continue;
          }
          keys.splice(i, 1);
          break;
        }
      }
      if (keys.length >= OUTSTANDING) throw full();
      await backend.put(index, encodeRecord([...keys, key]));
    }
    check();
    return await backend.putIf(
      key,
      encodeRecord({ ...record, queuedAt: Date.now() }),
      expected
    );
  } finally {
    resolve();
    if (--writer.count === 0) writers.delete(tenant);
  }
}

// This is the same bounded index admission uses, never a scan of all runs.
async function outstanding(
  backend: Backend,
  tenant: string
): Promise<string[]> {
  const bytes = await backend.get('runner/' + tenant + '/outstanding');
  const keys = bytes === undefined ? [] : decodeRecord(bytes);
  if (!Array.isArray(keys) || !keys.every((k) => typeof k === 'string'))
    throw new Error('Invalid runner index');
  return keys;
}

// Revocation competes with the lease and completion on the same row. The
// runner loses its next heartbeat and cannot publish a result for this job.
export async function cancelForKey(
  backend: Backend & ConditionalBackend,
  tenant: string,
  did: string
) {
  for (const key of await outstanding(backend, tenant)) {
    for (;;) {
      const current = await backend.getVersioned(key);
      if (current === undefined) break;
      const record = readRun(current.bytes, key.slice(-64));
      const { state, owner } = record;
      if (
        (owner?.subject !== did &&
          owner?.principal !== did &&
          record.dispatchedBy !== did) ||
        !['queued', 'starting', 'running', 'lost'].includes(state.status)
      )
        break;
      const result = await backend.putIf(
        key,
        encodeRecord({
          ...record,
          state: { ...state, status: 'cancelled' },
          leaseUntil: null,
        }),
        { version: current.version }
      );
      if (result.status === 'written') break;
    }
  }
}
