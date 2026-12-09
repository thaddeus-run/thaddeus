import { afterEach, describe, expect, test } from 'bun:test';

import {
  CacheError,
  DerivedCache,
  derivedId,
  type DerivedKey,
  LocalCacheKey,
} from '../src';
import { address, bytes, deferred, everything, tempDir, text } from './helpers';

const dirs: { cleanup(): void }[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) d.cleanup();
});

const content = address(bytes('export function main() {}'));
const key = (over: Partial<DerivedKey> = {}): DerivedKey => ({
  partition: 'acme',
  deriver: { name: 'symbols', version: 1 },
  inputs: [content],
  ...over,
});

describe('DerivedCache', () => {
  test('computes once per key, however many callers wait', async () => {
    const cache = await DerivedCache.open();
    let runs = 0;
    const gate = deferred();
    const compute = async () => {
      runs += 1;
      await gate.promise;
      return bytes('main');
    };
    const calls = Array.from({ length: 20 }, () => cache.get(key(), compute));
    gate.resolve();
    expect((await Promise.all(calls)).map(text)).toEqual(
      Array(20).fill('main')
    );
    expect(runs).toBe(1);
    await cache.get(key(), compute);
    expect(runs).toBe(1);
    expect(cache.stats()).toMatchObject({
      misses: 1,
      joined: 19,
      memoryHits: 1,
    });
  });

  test('a new deriver version, another partition, input or params is another entry', async () => {
    const cache = await DerivedCache.open();
    let runs = 0;
    const compute = async () => {
      runs += 1;
      return bytes(`run ${runs}`);
    };
    const first = text(await cache.get(key(), compute));
    const bumped = text(
      await cache.get(
        key({ deriver: { name: 'symbols', version: 2 } }),
        compute
      )
    );
    const other = text(await cache.get(key({ partition: 'beta' }), compute));
    const input = text(
      await cache.get(key({ inputs: [address(bytes('other'))] }), compute)
    );
    const params = text(await cache.get(key({ params: 'depth=2' }), compute));
    expect(new Set([first, bumped, other, input, params]).size).toBe(5);
    expect(text(await cache.get(key(), compute))).toBe(first);
    expect(runs).toBe(5);
  });

  test('inputs must be content addresses, so a head or view cannot key a result', () => {
    for (const inputs of [['view/main'], ['HEAD'], [content.toUpperCase()]]) {
      let caught: unknown;
      try {
        derivedId(key({ inputs }));
      } catch (error) {
        caught = error;
      }
      expect((caught as CacheError).code).toBe('malformed');
    }
    expect(() => derivedId(key({ partition: '' }))).toThrow(CacheError);
    expect(() =>
      derivedId(key({ deriver: { name: 'symbols', version: 1.5 } }))
    ).toThrow(CacheError);
  });

  test('a result computed as a Node Buffer is copied, not shared', async () => {
    const cache = await DerivedCache.open();
    const computed = Buffer.from('derived');
    (await cache.get(key(), () => Promise.resolve(computed))).fill(0);
    computed.fill(0);
    expect(
      text(await cache.get(key(), () => Promise.resolve(bytes('other'))))
    ).toBe('derived');
  });

  test('a zero memory budget keeps nothing, not even an empty result', async () => {
    const cache = await DerivedCache.open({ memoryBytes: 0 });
    let runs = 0;
    const compute = () => {
      runs += 1;
      return Promise.resolve(new Uint8Array(0));
    };
    await cache.get(key(), compute);
    await cache.get(key(), compute);
    expect(runs).toBe(2);
  });

  test('a disk result over a smaller maxEntryBytes is returned and dropped', async () => {
    const d = tempDir();
    dirs.push(d);
    const disk = {
      dir: d.dir,
      maxBytes: 1 << 20,
      cipher: LocalCacheKey.generate(),
    };
    const large = await DerivedCache.open({ disk });
    await large.get(key(), () => Promise.resolve(new Uint8Array(2048)));
    await large.close();
    const small = await DerivedCache.open({ disk, maxEntryBytes: 1024 });
    const result = await small.get(key(), () => Promise.resolve(bytes('x')));
    expect(result.byteLength).toBe(2048);
    expect(small.stats()).toMatchObject({
      diskHits: 1,
      memoryBytes: 0,
      diskEntries: 0,
    });
    await small.close();
  });

  test('a failed computation is not kept', async () => {
    const cache = await DerivedCache.open();
    let runs = 0;
    const failing = async (): Promise<Uint8Array> => {
      runs += 1;
      throw new Error('parser crashed');
    };
    const error = await cache.get(key(), failing).catch((e: unknown) => e);
    expect((error as Error).message).toBe('parser crashed');
    expect(text(await cache.get(key(), async () => bytes('ok')))).toBe('ok');
    expect(runs).toBe(1);
  });

  test('results survive a restart sealed on disk, with no partition or result in the clear', async () => {
    const d = tempDir();
    dirs.push(d);
    const cipher = LocalCacheKey.generate();
    const disk = { dir: d.dir, maxBytes: 1 << 20, cipher };
    const first = await DerivedCache.open({ disk });
    await first.get(key(), async () => bytes('symbol secretHandler'));
    await first.close();
    const { names, data } = everything(d.dir);
    expect(names.some((n) => n.includes('acme'))).toBe(false);
    expect(data.some((c) => c.includes('secretHandler'))).toBe(false);

    const second = await DerivedCache.open({ disk });
    let runs = 0;
    const result = await second.get(key(), async () => {
      runs += 1;
      return bytes('recomputed');
    });
    expect(text(result)).toBe('symbol secretHandler');
    expect(runs).toBe(0);
    expect(second.stats().diskHits).toBe(1);
    await second.close();
  });
});
