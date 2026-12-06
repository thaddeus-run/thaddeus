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

// The shared conformance suite for the plain Backend methods: get, put,
// putIfAbsent, delete, list and openScan. Every backend runs it: MemoryBackend
// and FileBackend in backend-conformance.test.ts, S3Backend in s3.test.ts and
// ThadHub's DurableBackend in ee/hub/test/durable-backend.test.ts.
// docs/backend-conformance.md is the contract these tests check.

/** One empty store opened for one test of the plain Backend contract. */
export interface BackendStore {
  readonly backend: Backend;
  /** Another handle on the same store, as a second writer would hold one. */
  peer(): Backend;
  /** Opens the same store again as a restarted process would. */
  restart?(): Promise<Backend>;
  /**
   * Makes put and putIfAbsent fail partway, after the backend has started
   * the work and before the new value is in place, until the returned
   * function runs.
   */
  breakWrites?(): Promise<() => Promise<void>>;
  /** Starts one put in another process and kills that process partway. */
  killDuringPut?(key: string, bytes: Uint8Array): Promise<void>;
}

export type BackendHook = 'restart' | 'breakWrites' | 'killDuringPut';

export interface BackendTarget {
  readonly name: string;
  open(): Promise<BackendStore>;
  // The optional BackendStore hooks this target's stores have. Tests that
  // need a missing one are skipped, so a run shows what it left out.
  readonly hooks: readonly BackendHook[];
  // How many writers race in the concurrency tests.
  readonly writers?: number;
  // Per-test timeout in milliseconds.
  readonly timeout?: number;
}

// The hook a plain-contract test needs, which the target said it has.
function backendHook<K extends BackendHook>(
  store: BackendStore,
  name: K
): NonNullable<BackendStore[K]> {
  const found = store[name];
  if (found === undefined) {
    throw new Error(`the target lists ${name}, but its store has none`);
  }
  return found as NonNullable<BackendStore[K]>;
}

async function must(backend: Backend, key: string): Promise<Uint8Array> {
  const bytes = await backend.get(key);
  if (bytes === undefined) throw new Error(`${key} is missing`);
  return bytes;
}

// Every key of a scan with the size of each page, read `budget` at a time.
async function scanAll(
  backend: Backend,
  prefix: string,
  budget: number
): Promise<{ keys: string[]; pages: number[] }> {
  const scan = await backend.openScan(prefix);
  const keys: string[] = [];
  const pages: number[] = [];
  try {
    for (;;) {
      const page = await scan.read(budget);
      pages.push(page.keys.length);
      keys.push(...page.keys);
      if (page.done) break;
    }
    expect(await scan.read(budget)).toEqual({ keys: [], done: true });
  } finally {
    await scan.close();
  }
  // Closing twice is allowed.
  await scan.close();
  return { keys, pages };
}

// Keys a careless backend could mangle: path separators, dots a file system
// or URL would resolve, percent signs, spaces and characters outside ASCII.
export const AWKWARD_KEYS: readonly string[] = [
  'repo/acme/web/obj/1',
  'repo/a//b/',
  'repo/../x',
  'repo/.',
  'repo/.hidden',
  'repo/%2F',
  "repo/sp ace!'()*~",
  'repo/ünïcødé',
  'repo/漢字/🙂',
];

/** Registers the plain Backend conformance tests for one backend. */
export function backendConformance(target: BackendTarget): void {
  const writers = target.writers ?? 20;
  const timeout = target.timeout ?? 5_000;
  const without = (name: BackendHook): boolean => !target.hooks.includes(name);

  describe(`${target.name}: backend contract`, () => {
    test(
      'an absent key reads as undefined, and deleting one is a no-op',
      async () => {
        const { backend } = await target.open();
        expect(await backend.get('k')).toBeUndefined();
        await backend.delete('k');
        expect(await backend.get('k')).toBeUndefined();
        expect(await backend.list('')).toEqual([]);
      },
      timeout
    );

    test(
      'put stores every byte value exactly, and an empty value is a value',
      async () => {
        const { backend } = await target.open();
        const every = new Uint8Array(256 * 1024);
        for (let i = 0; i < every.length; i++) every[i] = (i * 31) & 0xff;
        await backend.put('bytes', every);
        await backend.put('empty', new Uint8Array());
        expect(await must(backend, 'bytes')).toEqual(every);
        expect((await must(backend, 'empty')).byteLength).toBe(0);
      },
      timeout
    );

    test(
      'bytes are copied in and out',
      async () => {
        const { backend } = await target.open();
        const input = enc('abc');
        await backend.put('k', input);
        input[0] = 'z'.charCodeAt(0);
        const out = await must(backend, 'k');
        out[1] = 'z'.charCodeAt(0);
        expect(dec(await must(backend, 'k'))).toBe('abc');
      },
      timeout
    );

    test(
      'put replaces a value whole, and delete removes it',
      async () => {
        const { backend } = await target.open();
        await backend.put('k', large('one', 50_000));
        await backend.put('k', enc('two'));
        expect(dec(await must(backend, 'k'))).toBe('two');
        await backend.put('k', large('three'));
        expect(await must(backend, 'k')).toEqual(large('three'));
        await backend.delete('k');
        expect(await backend.get('k')).toBeUndefined();
        expect(await backend.list('')).toEqual([]);
      },
      timeout
    );

    test(
      'putIfAbsent creates a key once, and again after a delete',
      async () => {
        const { backend } = await target.open();
        if (backend.putIfAbsent === undefined) {
          throw new Error(`${target.name} has no putIfAbsent`);
        }
        expect(await backend.putIfAbsent('k', enc('first'))).toBe(true);
        expect(await backend.putIfAbsent('k', enc('second'))).toBe(false);
        expect(dec(await must(backend, 'k'))).toBe('first');
        await backend.put('k', enc('replaced'));
        expect(await backend.putIfAbsent('k', enc('third'))).toBe(false);
        await backend.delete('k');
        expect(await backend.putIfAbsent('k', enc('again'))).toBe(true);
        expect(dec(await must(backend, 'k'))).toBe('again');
      },
      timeout
    );

    test(
      'keys with separators, dots, spaces and non-ASCII round-trip exactly',
      async () => {
        const { backend } = await target.open();
        for (const key of AWKWARD_KEYS) await backend.put(key, enc(key));
        expect([...(await backend.list(''))].sort()).toEqual(
          [...AWKWARD_KEYS].sort()
        );
        for (const key of AWKWARD_KEYS) {
          expect(dec(await must(backend, key))).toBe(key);
        }
        expect(await backend.list('repo/a//')).toEqual(['repo/a//b/']);
        expect(await backend.get('repo/x')).toBeUndefined();
        expect(await backend.get('repo/a/b/')).toBeUndefined();
      },
      timeout
    );

    test(
      'list and scan match a prefix exactly',
      async () => {
        const { backend } = await target.open();
        for (const key of ['a/1', 'a/2', 'a/x/y', 'ab', 'a', 'b/a/1']) {
          await backend.put(key, enc(key));
        }
        const sorted = async (prefix: string) =>
          [...(await backend.list(prefix))].sort();
        expect(await sorted('a/')).toEqual(['a/1', 'a/2', 'a/x/y']);
        expect(await sorted('a')).toEqual(['a', 'a/1', 'a/2', 'a/x/y', 'ab']);
        expect(await sorted('ab')).toEqual(['ab']);
        expect(await sorted('a/x/')).toEqual(['a/x/y']);
        expect(await sorted('c')).toEqual([]);
        expect((await sorted('')).length).toBe(6);
        expect((await scanAll(backend, 'a/', 2)).keys.sort()).toEqual(
          await sorted('a/')
        );
      },
      timeout
    );

    test(
      'a scan returns every key once, in pages no larger than asked',
      async () => {
        const { backend } = await target.open();
        const wanted = Array.from(
          { length: 60 },
          (_, i) => `scan/${String(i).padStart(3, '0')}`
        );
        await Promise.all(wanted.map((key) => backend.put(key, enc(key))));
        await backend.put('scan', enc('not under scan/'));
        await backend.put('other/0', enc('x'));
        const { keys, pages } = await scanAll(backend, 'scan/', 7);
        expect(pages.every((size) => size <= 7)).toBe(true);
        expect(keys.length).toBe(new Set(keys).size);
        expect(keys.sort()).toEqual(wanted);
      },
      timeout
    );

    test(
      'writers racing putIfAbsent on one key: exactly one wins, whole',
      async () => {
        const store = await target.open();
        const results = await Promise.all(
          Array.from({ length: writers }, (_, i) => {
            const peer = store.peer();
            if (peer.putIfAbsent === undefined) {
              throw new Error(`${target.name} has no putIfAbsent`);
            }
            return peer.putIfAbsent('k', large(`c${i}`));
          })
        );
        const won = results.flatMap((created, i) => (created ? [i] : []));
        expect(won).toHaveLength(1);
        expect(await must(store.backend, 'k')).toEqual(large(`c${won[0]}`));
      },
      timeout
    );

    test(
      'puts racing on one key leave exactly one writer’s value, whole',
      async () => {
        const store = await target.open();
        await store.backend.put('k', large('start'));
        await Promise.all(
          Array.from({ length: writers }, (_, i) =>
            store.peer().put('k', large(`w${i}`))
          )
        );
        const end = await must(store.backend, 'k');
        const label = labelOf(end);
        expect(label).toMatch(/^w\d+$/);
        expect(end).toEqual(large(label));
      },
      timeout
    );

    test(
      'concurrent puts and deletes of many keys all take effect',
      async () => {
        const store = await target.open();
        const keys = Array.from(
          { length: writers * 2 },
          (_, i) => `many/${String(i).padStart(3, '0')}`
        );
        await Promise.all(
          keys.map((key) => store.peer().put(key, enc(`v-${key}`)))
        );
        const [gone, kept] = [
          keys.filter((_, i) => i % 2 === 0),
          keys.filter((_, i) => i % 2 === 1),
        ];
        await Promise.all([
          ...gone.map((key) => store.peer().delete(key)),
          ...kept.map((key) => store.peer().put(key, enc(`w-${key}`))),
        ]);
        expect([...(await store.backend.list('many/'))].sort()).toEqual(kept);
        for (const key of kept) {
          expect(dec(await must(store.backend, key))).toBe(`w-${key}`);
        }
        for (const key of gone) {
          expect(await store.backend.get(key)).toBeUndefined();
        }
      },
      timeout
    );

    test.skipIf(without('restart'))(
      'every put, replacement and delete survives a restart',
      async () => {
        const store = await target.open();
        const restart = backendHook(store, 'restart');
        const { backend } = store;
        await backend.put('kept', enc('one'));
        await backend.put('kept', large('two'));
        await backend.put('gone', enc('x'));
        await backend.delete('gone');
        await backend.putIfAbsent?.('created', enc('c'));
        for (const key of AWKWARD_KEYS) await backend.put(key, enc(key));
        const reopened = await restart();
        expect(await must(reopened, 'kept')).toEqual(large('two'));
        expect(await reopened.get('gone')).toBeUndefined();
        if (backend.putIfAbsent !== undefined) {
          expect(dec(await must(reopened, 'created'))).toBe('c');
          expect(await reopened.putIfAbsent?.('created', enc('d'))).toBe(false);
        }
        expect([...(await reopened.list('repo/'))].sort()).toEqual(
          [...AWKWARD_KEYS].sort()
        );
      },
      timeout
    );

    test.skipIf(without('breakWrites'))(
      'a write that fails partway leaves the old value whole',
      async () => {
        const store = await target.open();
        const breakWrites = backendHook(store, 'breakWrites');
        const { backend } = store;
        await backend.put('k', large('old'));
        const repair = await breakWrites();
        let replace: unknown;
        let create: unknown;
        try {
          replace = await backend.put('k', large('new')).then(
            () => 'resolved',
            (error: unknown) => error
          );
          create = await (
            backend.putIfAbsent?.('fresh', large('new')) ??
            Promise.reject(new Error('no putIfAbsent'))
          ).then(
            () => 'resolved',
            (error: unknown) => error
          );
        } finally {
          await repair();
        }
        expect(replace).toBeInstanceOf(Error);
        expect(create).toBeInstanceOf(Error);
        expect(await must(backend, 'k')).toEqual(large('old'));
        expect(await backend.get('fresh')).toBeUndefined();
        expect(await backend.list('fresh')).toEqual([]);
        // Nothing is left behind, so the same writes now succeed.
        await backend.put('k', large('new'));
        expect(await backend.putIfAbsent?.('fresh', large('new'))).toBe(true);
        expect(await must(backend, 'k')).toEqual(large('new'));
      },
      timeout
    );

    test.skipIf(without('killDuringPut') || without('restart'))(
      'a writer killed partway through put leaves the old value or the new one',
      async () => {
        const store = await target.open();
        const kill = backendHook(store, 'killDuringPut');
        const restart = backendHook(store, 'restart');
        const size = 4 * 1024 * 1024;
        let before = large('v0', size);
        await store.backend.put('k', before);
        for (let attempt = 1; attempt <= 8; attempt++) {
          const next = large(`v${attempt}`, size);
          await kill('k', next);
          const reopened = await restart();
          const after = await must(reopened, 'k');
          if (labelOf(after) === labelOf(before)) {
            expect(after).toEqual(before);
          } else {
            expect(after).toEqual(next);
            before = next;
          }
        }
      },
      // Eight child processes, each with a 4 MiB value.
      Math.max(timeout, 60_000)
    );
  });
}
