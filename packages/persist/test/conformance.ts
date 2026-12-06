import {
  type Backend,
  BackendError,
  type ConditionalBackend,
  type ConditionalWriteDomain,
  type ExpectedValue,
  hasConditionalWrites,
  type VersionedValue,
} from '@thaddeus.run/store';
import { describe, expect, test } from 'bun:test';

// The shared conformance suite for conditional writes. Every backend that
// offers ConditionalBackend runs it: MemoryBackend and FileBackend in
// conditional-writes.test.ts, ThadHub's DurableBackend in
// ee/hub/test/durable-backend.test.ts. docs/backend-conditional-writes.md is
// the contract these tests check.

export type ConditionalStore = Backend & ConditionalBackend;

/** One empty store opened for one test. */
export interface ConformanceStore {
  readonly backend: ConditionalStore;
  /** Another handle on the same store, as a second writer would hold one. */
  peer(): ConditionalStore;
  /**
   * Opens the same store again as a restarted process would. Omitted when
   * the store does not outlive its process.
   */
  restart?(): Promise<ConditionalStore>;
  /**
   * Makes putIf fail partway, after the backend has started the work and
   * before the new value is in place, until the returned function runs.
   */
  breakWrites?(): Promise<() => Promise<void>>;
  /** Starts one putIf in another process and kills that process partway. */
  killDuringPutIf?(
    key: string,
    bytes: Uint8Array,
    expected: ExpectedValue
  ): Promise<void>;
}

export type ConformanceHook = 'restart' | 'breakWrites' | 'killDuringPutIf';

export interface ConformanceTarget {
  readonly name: string;
  // The domain the backend must declare.
  readonly domain: ConditionalWriteDomain;
  open(): Promise<ConformanceStore>;
  // The optional ConformanceStore hooks this target's stores have. Tests
  // that need a missing one are skipped, so a run shows what it left out.
  readonly hooks: readonly ConformanceHook[];
  // How many writers race in the concurrency tests.
  readonly writers?: number;
  // Per-test timeout in milliseconds.
  readonly timeout?: number;
}

const enc = (text: string): Uint8Array => new TextEncoder().encode(text);
const dec = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

// Bytes over 32 KiB, so a backend that keeps large values elsewhere (R2 for
// DurableBackend) takes that path, with a readable header to tell them apart.
function large(label: string, size = 40_000): Uint8Array {
  const bytes = new Uint8Array(size);
  const head = enc(`${label}|`);
  bytes.set(head);
  for (let i = head.length; i < size; i++)
    bytes[i] = (i * 7 + label.length) & 0xff;
  return bytes;
}

function labelOf(bytes: Uint8Array): string {
  const end = bytes.indexOf('|'.charCodeAt(0));
  return dec(bytes.subarray(0, end));
}

// The hook a test needs, which the target said its stores have.
function hook<K extends ConformanceHook>(
  store: ConformanceStore,
  name: K
): NonNullable<ConformanceStore[K]> {
  const found = store[name];
  if (found === undefined) {
    throw new Error(`the target lists ${name}, but its store has none`);
  }
  return found as NonNullable<ConformanceStore[K]>;
}

async function read(
  backend: ConditionalStore,
  key: string
): Promise<VersionedValue> {
  const value = await backend.getVersioned(key);
  if (value === undefined) throw new Error(`${key} is missing`);
  return value;
}

/** Registers the conditional-write conformance tests for one backend. */
export function conditionalWriteConformance(target: ConformanceTarget): void {
  const writers = target.writers ?? 20;
  const timeout = target.timeout ?? 5_000;
  const without = (name: ConformanceHook): boolean =>
    !target.hooks.includes(name);

  describe(`${target.name}: conditional write contract`, () => {
    test(
      'declares where its conditional writes are atomic',
      async () => {
        const { backend } = await target.open();
        expect(hasConditionalWrites(backend)).toBe(true);
        expect(backend.conditionalWrites).toBe(target.domain);
      },
      timeout
    );

    test(
      'an absent key has no version, and a version names nothing there',
      async () => {
        const { backend } = await target.open();
        expect(await backend.getVersioned('k')).toBeUndefined();
        expect(
          await backend.putIf('k', enc('a'), { version: 'anything' })
        ).toEqual({ status: 'conflict' });
        expect(await backend.getVersioned('k')).toBeUndefined();
      },
      timeout
    );

    test(
      'absent creates the key once',
      async () => {
        const { backend } = await target.open();
        const created = await backend.putIf('k', enc('first'), {
          absent: true,
        });
        expect(created.status).toBe('written');
        const value = await read(backend, 'k');
        expect(dec(value.bytes)).toBe('first');
        if (created.status === 'written') {
          expect(value.version).toBe(created.version);
        }
        expect(
          await backend.putIf('k', enc('second'), { absent: true })
        ).toEqual({ status: 'conflict' });
        expect(await backend.putIfAbsent?.('k', enc('third'))).toBe(false);
        expect(dec((await read(backend, 'k')).bytes)).toBe('first');
      },
      timeout
    );

    test(
      'the current version replaces the value, and a stale one cannot',
      async () => {
        const { backend } = await target.open();
        await backend.put('k', enc('one'));
        const first = await read(backend, 'k');
        const replaced = await backend.putIf('k', enc('two'), {
          version: first.version,
        });
        expect(replaced.status).toBe('written');
        const second = await read(backend, 'k');
        expect(dec(second.bytes)).toBe('two');
        expect(second.version).not.toBe(first.version);
        if (replaced.status === 'written') {
          expect(second.version).toBe(replaced.version);
        }
        // A writer still holding the first version is stale.
        expect(
          await backend.putIf('k', enc('stale'), { version: first.version })
        ).toEqual({ status: 'conflict' });
        expect(await read(backend, 'k')).toEqual(second);
      },
      timeout
    );

    test(
      'put and delete end the version a writer read',
      async () => {
        const { backend } = await target.open();
        await backend.put('k', enc('one'));
        const before = await read(backend, 'k');
        await backend.put('k', enc('two'));
        expect(
          await backend.putIf('k', enc('x'), { version: before.version })
        ).toEqual({ status: 'conflict' });
        const current = await read(backend, 'k');
        await backend.delete('k');
        expect(
          await backend.putIf('k', enc('x'), { version: current.version })
        ).toEqual({ status: 'conflict' });
        expect(await backend.getVersioned('k')).toBeUndefined();
        expect(
          (await backend.putIf('k', enc('again'), { absent: true })).status
        ).toBe('written');
      },
      timeout
    );

    test(
      'a version the store never issued is a conflict, not an error',
      async () => {
        const { backend } = await target.open();
        await backend.put('k', enc('one'));
        for (const version of ['', 'not-a-version', '0'.repeat(64)]) {
          expect(await backend.putIf('k', enc('x'), { version })).toEqual({
            status: 'conflict',
          });
        }
        expect(dec((await read(backend, 'k')).bytes)).toBe('one');
      },
      timeout
    );

    test(
      'an empty value is a value, and bytes are copied in and out',
      async () => {
        const { backend } = await target.open();
        expect(
          (await backend.putIf('empty', new Uint8Array(), { absent: true }))
            .status
        ).toBe('written');
        expect((await read(backend, 'empty')).bytes.byteLength).toBe(0);

        const input = enc('abc');
        await backend.putIf('k', input, { absent: true });
        input[0] = 'z'.charCodeAt(0);
        const out = await read(backend, 'k');
        out.bytes[1] = 'z'.charCodeAt(0);
        expect(dec((await read(backend, 'k')).bytes)).toBe('abc');
      },
      timeout
    );

    test(
      'writers racing on one version: exactly one wins',
      async () => {
        const store = await target.open();
        await store.backend.put('k', large('start'));
        const start = await read(store.backend, 'k');
        const results = await Promise.all(
          Array.from({ length: writers }, (_, i) =>
            store.peer().putIf('k', large(`w${i}`), { version: start.version })
          )
        );
        const won = results.flatMap((r, i) =>
          r.status === 'written' ? [{ i, version: r.version }] : []
        );
        expect(won).toHaveLength(1);
        const end = await read(store.backend, 'k');
        expect(labelOf(end.bytes)).toBe(`w${won[0].i}`);
        expect(end.version).toBe(won[0].version);
      },
      timeout
    );

    test(
      'a put racing conditional writers is never overwritten by one of them',
      async () => {
        const store = await target.open();
        await store.backend.put('k', large('start'));
        const start = await read(store.backend, 'k');
        // Every putIf names the starting version. One that comes after the
        // put must conflict, and one that wins comes before the put, so the
        // put's bytes are what the key holds at the end either way.
        await Promise.all([
          ...Array.from({ length: writers }, (_, i) =>
            store.peer().putIf('k', large(`w${i}`), { version: start.version })
          ),
          store.peer().put('k', large('put')),
        ]);
        expect(labelOf((await read(store.backend, 'k')).bytes)).toBe('put');
      },
      timeout
    );

    test(
      'writers racing to create a key: exactly one wins',
      async () => {
        const store = await target.open();
        const results = await Promise.all(
          Array.from({ length: writers }, (_, i) =>
            store.peer().putIf('k', large(`c${i}`), { absent: true })
          )
        );
        const won = results.flatMap((r, i) =>
          r.status === 'written' ? [i] : []
        );
        expect(won).toHaveLength(1);
        expect(labelOf((await read(store.backend, 'k')).bytes)).toBe(
          `c${won[0]}`
        );
      },
      timeout
    );

    test(
      'a counter that racing writers increment loses no update',
      async () => {
        const store = await target.open();
        await store.backend.put('counter', enc('0'));
        let attempts = 0;
        await Promise.all(
          Array.from({ length: writers }, async () => {
            const backend = store.peer();
            // Each round at least one writer wins, so no writer needs more
            // rounds than there are writers.
            for (let round = 0; round <= writers; round++) {
              attempts++;
              const current = await read(backend, 'counter');
              const next = String(Number(dec(current.bytes)) + 1);
              const result = await backend.putIf('counter', enc(next), {
                version: current.version,
              });
              if (result.status === 'written') return;
            }
            throw new Error('a writer never got its increment in');
          })
        );
        expect(dec((await read(store.backend, 'counter')).bytes)).toBe(
          String(writers)
        );
        // Without real contention this test proves nothing.
        expect(attempts).toBeGreaterThan(writers);
      },
      timeout
    );

    test.skipIf(without('restart'))(
      'a version read before a restart still works after it',
      async () => {
        const store = await target.open();
        const restart = hook(store, 'restart');
        await store.backend.put('k', enc('one'));
        const before = await read(store.backend, 'k');
        const reopened = await restart();
        expect(await read(reopened, 'k')).toEqual(before);
        const written = await reopened.putIf('k', enc('two'), {
          version: before.version,
        });
        expect(written.status).toBe('written');
        expect(
          await reopened.putIf('k', enc('stale'), { version: before.version })
        ).toEqual({ status: 'conflict' });
        const again = await restart();
        expect(dec((await read(again, 'k')).bytes)).toBe('two');
      },
      timeout
    );

    test.skipIf(without('breakWrites'))(
      'a write that fails partway leaves the old value and its version',
      async () => {
        const store = await target.open();
        const breakWrites = hook(store, 'breakWrites');
        await store.backend.put('k', large('old'));
        const before = await read(store.backend, 'k');
        const repair = await breakWrites();
        let replace: unknown;
        let create: unknown;
        try {
          replace = await store.backend
            .putIf('k', large('new'), { version: before.version })
            .then(
              () => 'resolved',
              (error: unknown) => error
            );
          create = await store.backend
            .putIf('fresh', large('new'), { absent: true })
            .then(
              () => 'resolved',
              (error: unknown) => error
            );
        } finally {
          await repair();
        }
        for (const outcome of [replace, create]) {
          expect(outcome).toBeInstanceOf(BackendError);
          expect((outcome as BackendError).code).toBe('unavailable');
        }
        expect(await read(store.backend, 'k')).toEqual(before);
        expect(await store.backend.getVersioned('fresh')).toBeUndefined();
        // Nothing happened, so the same call now succeeds.
        expect(
          (
            await store.backend.putIf('k', large('new'), {
              version: before.version,
            })
          ).status
        ).toBe('written');
      },
      timeout
    );

    test.skipIf(without('killDuringPutIf') || without('restart'))(
      'a writer killed partway leaves either the old value or the new one',
      async () => {
        const store = await target.open();
        const kill = hook(store, 'killDuringPutIf');
        const restart = hook(store, 'restart');
        const size = 4 * 1024 * 1024;
        let backend = store.backend;
        await backend.put('k', large('v0', size));
        for (let attempt = 1; attempt <= 8; attempt++) {
          const before = await read(backend, 'k');
          const next = large(`v${attempt}`, size);
          await kill('k', next, { version: before.version });
          const reopened = await restart();
          backend = reopened;
          const after = await read(reopened, 'k');
          if (after.version === before.version) {
            expect(after.bytes).toEqual(before.bytes);
          } else {
            // The killed write landed whole: the stale version is spent.
            expect(after.bytes).toEqual(next);
            expect(
              await reopened.putIf('k', enc('stale'), {
                version: before.version,
              })
            ).toEqual({ status: 'conflict' });
          }
        }
      },
      // Eight child processes, each with a 4 MiB value.
      Math.max(timeout, 60_000)
    );
  });
}
