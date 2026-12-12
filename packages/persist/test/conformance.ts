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

export type ConditionalStore = Backend & ConditionalBackend;

export interface ConformanceStore {
  readonly backend: ConditionalStore;
  peer(): ConditionalStore;
  restart?(): Promise<ConditionalStore>;
  breakWrites?(): Promise<() => Promise<void>>;
  killDuringPutIf?(
    key: string,
    bytes: Uint8Array,
    expected: ExpectedValue
  ): Promise<void>;
}

export type ConformanceHook = 'restart' | 'breakWrites' | 'killDuringPutIf';

export interface ConformanceTarget {
  readonly name: string;
  readonly domain: ConditionalWriteDomain;
  open(): Promise<ConformanceStore>;
  readonly hooks: readonly ConformanceHook[];
  readonly writers?: number;
  readonly timeout?: number;
}

export interface BackendStore {
  readonly backend: Backend;
  peer(): Backend;
  restart?(): Promise<Backend>;
  breakWrites?(): Promise<() => Promise<void>>;
  killDuringPut?(key: string, bytes: Uint8Array): Promise<void>;
}

export type BackendHook = 'restart' | 'breakWrites' | 'killDuringPut';

export interface BackendTarget {
  readonly name: string;
  open(): Promise<BackendStore>;
  readonly hooks: readonly BackendHook[];
  readonly writers?: number;
  readonly timeout?: number;
}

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

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const dec = (b: Uint8Array): string => new TextDecoder().decode(b);

// Over 32 KiB so backends with external large-object storage exercise that path.
function large(label: string, size = 40_000): Uint8Array {
  const bytes = new Uint8Array(size);
  const head = enc(`${label}|`);
  bytes.set(head);
  for (let i = head.length; i < size; i++) {
    bytes[i] = (i * 7 + label.length) & 0xff;
  }
  return bytes;
}

const labelOf = (bytes: Uint8Array): string =>
  dec(bytes.subarray(0, bytes.indexOf(0x7c)));

function getHook<T extends object, K extends keyof T>(
  store: T,
  name: K
): NonNullable<T[K]> {
  const fn = store[name];
  if (fn === undefined) {
    throw new Error(`target lists ${String(name)}, but store has none`);
  }
  return fn as NonNullable<T[K]>;
}

async function readVersioned(
  backend: ConditionalStore,
  key: string
): Promise<VersionedValue> {
  const v = await backend.getVersioned(key);
  if (v === undefined) throw new Error(`${key} is missing`);
  return v;
}

async function must(backend: Backend, key: string): Promise<Uint8Array> {
  const b = await backend.get(key);
  if (b === undefined) throw new Error(`${key} is missing`);
  return b;
}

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
  await scan.close();
  return { keys, pages };
}

/** Registers the conditional-write conformance tests for one backend. */
export function conditionalWriteConformance(target: ConformanceTarget): void {
  const writers = target.writers ?? 10;
  const timeout = target.timeout ?? 5_000;
  const without = (h: ConformanceHook) => !target.hooks.includes(h);

  describe(`${target.name}: conditional write contract`, () => {
    test(
      'declares domain and enforces absent/version CAS, put/delete invalidation, and byte isolation',
      async () => {
        const { backend } = await target.open();
        expect(hasConditionalWrites(backend)).toBe(true);
        expect(backend.conditionalWrites).toBe(target.domain);

        expect(await backend.getVersioned('k')).toBeUndefined();
        expect(
          await backend.putIf('k', enc('a'), { version: 'anything' })
        ).toEqual({ status: 'conflict' });

        const created = await backend.putIf('k', enc('first'), {
          absent: true,
        });
        expect(created.status).toBe('written');
        const v1 = await readVersioned(backend, 'k');
        expect(dec(v1.bytes)).toBe('first');
        if (created.status === 'written')
          expect(v1.version).toBe(created.version);
        expect(
          await backend.putIf('k', enc('second'), { absent: true })
        ).toEqual({ status: 'conflict' });
        expect(await backend.putIfAbsent?.('k', enc('third'))).toBe(false);

        const replaced = await backend.putIf('k', enc('two'), {
          version: v1.version,
        });
        expect(replaced.status).toBe('written');
        const v2 = await readVersioned(backend, 'k');
        expect(dec(v2.bytes)).toBe('two');
        expect(v2.version).not.toBe(v1.version);
        if (replaced.status === 'written') {
          expect(v2.version).toBe(replaced.version);
        }
        expect(
          await backend.putIf('k', enc('stale'), { version: v1.version })
        ).toEqual({ status: 'conflict' });
        for (const bad of ['', 'not-a-version', '0'.repeat(64)]) {
          expect(await backend.putIf('k', enc('x'), { version: bad })).toEqual({
            status: 'conflict',
          });
        }

        await backend.put('k', enc('three'));
        expect(
          await backend.putIf('k', enc('x'), { version: v2.version })
        ).toEqual({ status: 'conflict' });
        const v3 = await readVersioned(backend, 'k');
        await backend.delete('k');
        expect(
          await backend.putIf('k', enc('x'), { version: v3.version })
        ).toEqual({ status: 'conflict' });
        expect(
          (await backend.putIf('k', enc('again'), { absent: true })).status
        ).toBe('written');

        expect(
          (await backend.putIf('empty', new Uint8Array(), { absent: true }))
            .status
        ).toBe('written');
        expect((await readVersioned(backend, 'empty')).bytes.byteLength).toBe(
          0
        );
        const input = enc('abc');
        await backend.putIf('iso', input, { absent: true });
        input[0] = 0x7a;
        const out = await readVersioned(backend, 'iso');
        out.bytes[1] = 0x7a;
        expect(dec((await readVersioned(backend, 'iso')).bytes)).toBe('abc');
      },
      timeout
    );

    test(
      'races on version, create, concurrent put, and CAS counter lose no update',
      async () => {
        const store = await target.open();
        await store.backend.put('k', large('start'));
        const start = await readVersioned(store.backend, 'k');
        const raceVer = await Promise.all(
          Array.from({ length: writers }, (_, i) =>
            store.peer().putIf('k', large(`w${i}`), { version: start.version })
          )
        );
        const wonVer = raceVer.flatMap((r, i) =>
          r.status === 'written' ? [{ i, version: r.version }] : []
        );
        expect(wonVer).toHaveLength(1);
        const end = await readVersioned(store.backend, 'k');
        expect(labelOf(end.bytes)).toBe(`w${wonVer[0].i}`);
        expect(end.version).toBe(wonVer[0].version);

        await Promise.all([
          ...Array.from({ length: writers }, (_, i) =>
            store.peer().putIf('k', large(`p${i}`), { version: end.version })
          ),
          store.peer().put('k', large('put')),
        ]);
        expect(labelOf((await readVersioned(store.backend, 'k')).bytes)).toBe(
          'put'
        );

        const raceCreate = await Promise.all(
          Array.from({ length: writers }, (_, i) =>
            store.peer().putIf('create', large(`c${i}`), { absent: true })
          )
        );
        const wonCreate = raceCreate.flatMap((r, i) =>
          r.status === 'written' ? [i] : []
        );
        expect(wonCreate).toHaveLength(1);
        expect(
          labelOf((await readVersioned(store.backend, 'create')).bytes)
        ).toBe(`c${wonCreate[0]}`);

        await store.backend.put('counter', enc('0'));
        let attempts = 0;
        await Promise.all(
          Array.from({ length: writers }, async () => {
            const peer = store.peer();
            for (let r = 0; r <= writers; r++) {
              attempts++;
              const cur = await readVersioned(peer, 'counter');
              const next = String(Number(dec(cur.bytes)) + 1);
              const res = await peer.putIf('counter', enc(next), {
                version: cur.version,
              });
              if (res.status === 'written') return;
            }
            throw new Error('writer never landed its increment');
          })
        );
        expect(dec((await readVersioned(store.backend, 'counter')).bytes)).toBe(
          String(writers)
        );
        expect(attempts).toBeGreaterThan(writers);
      },
      timeout
    );

    test.skipIf(without('restart'))(
      'a version read before a restart still works after it',
      async () => {
        const store = await target.open();
        const restart = getHook(store, 'restart');
        await store.backend.put('k', enc('one'));
        const before = await readVersioned(store.backend, 'k');
        const reopened = await restart();
        expect(await readVersioned(reopened, 'k')).toEqual(before);
        expect(
          (await reopened.putIf('k', enc('two'), { version: before.version }))
            .status
        ).toBe('written');
        expect(
          await reopened.putIf('k', enc('stale'), { version: before.version })
        ).toEqual({ status: 'conflict' });
        const again = await restart();
        expect(dec((await readVersioned(again, 'k')).bytes)).toBe('two');
      },
      timeout
    );

    test.skipIf(without('breakWrites'))(
      'a write that fails partway leaves the old value and its version',
      async () => {
        const store = await target.open();
        const breakWrites = getHook(store, 'breakWrites');
        await store.backend.put('k', large('old'));
        const before = await readVersioned(store.backend, 'k');
        const repair = await breakWrites();
        const outcomes: unknown[] = [];
        try {
          outcomes.push(
            await store.backend
              .putIf('k', large('new'), { version: before.version })
              .catch((e: unknown) => e),
            await store.backend
              .putIf('fresh', large('new'), { absent: true })
              .catch((e: unknown) => e)
          );
        } finally {
          await repair();
        }
        for (const err of outcomes) {
          expect(err).toBeInstanceOf(BackendError);
          expect((err as BackendError).code).toBe('unavailable');
        }
        expect(await readVersioned(store.backend, 'k')).toEqual(before);
        expect(await store.backend.getVersioned('fresh')).toBeUndefined();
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
        const kill = getHook(store, 'killDuringPutIf');
        const restart = getHook(store, 'restart');
        const size = 2 * 1024 * 1024;
        let backend = store.backend;
        await backend.put('k', large('v0', size));
        for (let attempt = 1; attempt <= 2; attempt++) {
          const before = await readVersioned(backend, 'k');
          const next = large(`v${attempt}`, size);
          await kill('k', next, { version: before.version });
          backend = await restart();
          const after = await readVersioned(backend, 'k');
          if (after.version === before.version) {
            expect(after.bytes).toEqual(before.bytes);
          } else {
            expect(after.bytes).toEqual(next);
            expect(
              await backend.putIf('k', enc('stale'), {
                version: before.version,
              })
            ).toEqual({ status: 'conflict' });
          }
        }
      },
      Math.max(timeout, 60_000)
    );
  });
}

/** Registers the plain Backend conformance tests for one backend. */
export function backendConformance(target: BackendTarget): void {
  const writers = target.writers ?? 10;
  const timeout = target.timeout ?? 5_000;
  const without = (h: BackendHook) => !target.hooks.includes(h);

  describe(`${target.name}: backend contract`, () => {
    test(
      'CRUD, byte isolation, putIfAbsent, awkward keys, prefix list, and openScan',
      async () => {
        const { backend } = await target.open();
        expect(await backend.get('k')).toBeUndefined();
        await backend.delete('k');
        expect(await backend.list('')).toEqual([]);

        const bin = new Uint8Array(64 * 1024);
        for (let i = 0; i < bin.length; i++) bin[i] = (i * 31) & 0xff;
        await backend.put('bytes', bin);
        await backend.put('empty', new Uint8Array());
        expect(await must(backend, 'bytes')).toEqual(bin);
        expect((await must(backend, 'empty')).byteLength).toBe(0);

        const input = enc('abc');
        await backend.put('iso', input);
        input[0] = 0x7a;
        const out = await must(backend, 'iso');
        out[1] = 0x7a;
        expect(dec(await must(backend, 'iso'))).toBe('abc');

        await backend.put('k', large('one', 50_000));
        await backend.put('k', enc('two'));
        expect(dec(await must(backend, 'k'))).toBe('two');
        await backend.delete('k');
        expect(await backend.get('k')).toBeUndefined();

        if (backend.putIfAbsent === undefined) {
          throw new Error(`${target.name} has no putIfAbsent`);
        }
        expect(await backend.putIfAbsent('once', enc('first'))).toBe(true);
        expect(await backend.putIfAbsent('once', enc('second'))).toBe(false);
        expect(dec(await must(backend, 'once'))).toBe('first');
        await backend.delete('once');
        expect(await backend.putIfAbsent('once', enc('again'))).toBe(true);

        for (const key of AWKWARD_KEYS) await backend.put(key, enc(key));
        expect([...(await backend.list('repo/'))].sort()).toEqual(
          [...AWKWARD_KEYS].sort()
        );
        for (const key of AWKWARD_KEYS) {
          expect(dec(await must(backend, key))).toBe(key);
        }
        expect(await backend.list('repo/a//')).toEqual(['repo/a//b/']);
        expect(await backend.get('repo/x')).toBeUndefined();
        expect(await backend.get('repo/a/b/')).toBeUndefined();

        for (const key of ['a/1', 'a/2', 'a/x/y', 'ab', 'a', 'b/a/1']) {
          await backend.put(key, enc(key));
        }
        const sorted = async (p: string) => [...(await backend.list(p))].sort();
        expect(await sorted('a/')).toEqual(['a/1', 'a/2', 'a/x/y']);
        expect(await sorted('a')).toEqual(['a', 'a/1', 'a/2', 'a/x/y', 'ab']);
        expect(await sorted('c')).toEqual([]);

        const wanted = Array.from(
          { length: 20 },
          (_, i) => `scan/${String(i).padStart(3, '0')}`
        );
        await Promise.all(wanted.map((k) => backend.put(k, enc(k))));
        await backend.put('scan', enc('outside'));
        const { keys, pages } = await scanAll(backend, 'scan/', 7);
        expect(pages.every((n) => n <= 7)).toBe(true);
        expect(keys.length).toBe(new Set(keys).size);
        expect(keys.sort()).toEqual(wanted);
      },
      timeout
    );

    test(
      'concurrent putIfAbsent, puts, and multi-key puts/deletes preserve whole values',
      async () => {
        const store = await target.open();
        const pia = await Promise.all(
          Array.from({ length: writers }, (_, i) => {
            const peer = store.peer();
            if (peer.putIfAbsent === undefined) {
              throw new Error(`${target.name} has no putIfAbsent`);
            }
            return peer.putIfAbsent('once', large(`c${i}`));
          })
        );
        const won = pia.flatMap((ok, i) => (ok ? [i] : []));
        expect(won).toHaveLength(1);
        expect(await must(store.backend, 'once')).toEqual(large(`c${won[0]}`));

        await store.backend.put('race', large('start'));
        await Promise.all(
          Array.from({ length: writers }, (_, i) =>
            store.peer().put('race', large(`w${i}`))
          )
        );
        const raced = await must(store.backend, 'race');
        const lbl = labelOf(raced);
        expect(lbl).toMatch(/^w\d+$/);
        expect(raced).toEqual(large(lbl));

        const keys = Array.from(
          { length: writers * 2 },
          (_, i) => `many/${String(i).padStart(3, '0')}`
        );
        await Promise.all(keys.map((k) => store.peer().put(k, enc(`v-${k}`))));
        const gone = keys.filter((_, i) => i % 2 === 0);
        const kept = keys.filter((_, i) => i % 2 === 1);
        await Promise.all([
          ...gone.map((k) => store.peer().delete(k)),
          ...kept.map((k) => store.peer().put(k, enc(`w-${k}`))),
        ]);
        expect([...(await store.backend.list('many/'))].sort()).toEqual(kept);
        for (const k of kept) {
          expect(dec(await must(store.backend, k))).toBe(`w-${k}`);
        }
        for (const k of gone)
          expect(await store.backend.get(k)).toBeUndefined();
      },
      timeout
    );

    test.skipIf(without('restart'))(
      'every put, replacement, delete, and awkward key survives a restart',
      async () => {
        const store = await target.open();
        const restart = getHook(store, 'restart');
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
        const breakWrites = getHook(store, 'breakWrites');
        const { backend } = store;
        await backend.put('k', large('old'));
        const repair = await breakWrites();
        let replace: unknown;
        let create: unknown;
        try {
          replace = await backend
            .put('k', large('new'))
            .catch((e: unknown) => e);
          create = await (
            backend.putIfAbsent?.('fresh', large('new')) ??
            Promise.reject(new Error('no putIfAbsent'))
          ).catch((e: unknown) => e);
        } finally {
          await repair();
        }
        expect(replace).toBeInstanceOf(Error);
        expect(create).toBeInstanceOf(Error);
        expect(await must(backend, 'k')).toEqual(large('old'));
        expect(await backend.get('fresh')).toBeUndefined();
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
        const kill = getHook(store, 'killDuringPut');
        const restart = getHook(store, 'restart');
        const size = 2 * 1024 * 1024;
        let before = large('v0', size);
        await store.backend.put('k', before);
        for (let attempt = 1; attempt <= 2; attempt++) {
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
      Math.max(timeout, 60_000)
    );
  });
}
