import { describe, expect, test } from 'bun:test';

import { CacheError, ObjectCache } from '../src';
import {
  bytes,
  deferred,
  nameOf,
  Origin,
  text,
  verifyAddressed,
} from './helpers';

const open = (origin: Origin, memoryBytes = 1024 * 1024) =>
  ObjectCache.open({
    source: origin.source,
    verify: verifyAddressed,
    memoryBytes,
  });

describe('ObjectCache in memory', () => {
  test('fifty callers asking for one object at once cause one origin read', async () => {
    const origin = new Origin();
    const { name } = origin.add('shared base file');
    const cache = await open(origin);
    const gate = deferred();
    origin.gate = gate.promise;
    const reads = Array.from({ length: 50 }, () => cache.get(name));
    gate.resolve();
    const answers = await Promise.all(reads);
    expect(answers.map((a) => text(a ?? new Uint8Array()))).toEqual(
      Array(50).fill('shared base file')
    );
    expect(origin.reads).toBe(1);
    expect(cache.stats()).toMatchObject({ misses: 1, joined: 49 });
    await cache.get(name);
    expect(origin.reads).toBe(1);
    expect(cache.stats().memoryHits).toBe(1);
  });

  test('every caller gets its own copy', async () => {
    const origin = new Origin();
    const { name } = origin.add('do not edit me');
    const cache = await open(origin);
    // One copy from the fill, one from a memory hit: editing either leaves
    // the cached bytes alone.
    (await cache.get(name))?.fill(0);
    (await cache.get(name))?.fill(0);
    expect(text((await cache.get(name)) ?? new Uint8Array())).toBe(
      'do not edit me'
    );
    expect(cache.stats().memoryHits).toBe(2);
  });

  test('a source that returns a Node Buffer still gives each caller its own copy', async () => {
    const data = bytes('a Buffer from the origin');
    const name = nameOf(data);
    const cache = await ObjectCache.open({
      source: () => Promise.resolve(Buffer.from(data)),
      verify: verifyAddressed,
    });
    (await cache.get(name))?.fill(0);
    (await cache.get(name))?.fill(0);
    expect(text((await cache.get(name)) ?? new Uint8Array())).toBe(
      'a Buffer from the origin'
    );
  });

  test('an object the origin lacks is not remembered as missing', async () => {
    const origin = new Origin();
    const data = bytes('written later');
    const cache = await open(origin);
    expect(await cache.get(nameOf(data))).toBeUndefined();
    origin.objects.set(nameOf(data), data);
    expect(text((await cache.get(nameOf(data))) ?? new Uint8Array())).toBe(
      'written later'
    );
    expect(origin.reads).toBe(2);
  });

  test('a mutable record is refused and never kept', async () => {
    const origin = new Origin();
    // A view head: its name does not fix its bytes, so no verifier for
    // immutable objects accepts it.
    origin.objects.set('view/main', bytes('head v1'));
    const cache = await open(origin);
    const error = await cache.get('view/main').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CacheError);
    expect((error as CacheError).code).toBe('unverified');
    origin.objects.set('view/main', bytes('head v2'));
    await cache.get('view/main').catch(() => undefined);
    expect(origin.reads).toBe(2);
    expect(cache.stats()).toMatchObject({ unverified: 2, memoryBytes: 0 });
  });

  test('bytes that do not hash to their name are refused', async () => {
    const origin = new Origin();
    const { name } = origin.add('genuine');
    origin.objects.set(name, bytes('swapped in storage'));
    const cache = await open(origin);
    const error = await cache.get(name).catch((e: unknown) => e);
    expect((error as CacheError).code).toBe('unverified');
    expect(cache.stats().memoryBytes).toBe(0);
  });

  test('an origin failure reaches every waiter and is not kept', async () => {
    const origin = new Origin();
    const { name } = origin.add('flaky');
    const cache = await open(origin);
    const gate = deferred();
    origin.gate = gate.promise;
    origin.failWith = new Error('origin unavailable');
    const reads = Array.from({ length: 5 }, () =>
      cache.get(name).catch((e: unknown) => (e as Error).message)
    );
    gate.resolve();
    expect(await Promise.all(reads)).toEqual(
      Array(5).fill('origin unavailable')
    );
    origin.failWith = undefined;
    origin.gate = undefined;
    expect(text((await cache.get(name)) ?? new Uint8Array())).toBe('flaky');
    expect(origin.reads).toBe(2);
  });

  test('the memory budget evicts the least recently used first', async () => {
    const origin = new Origin();
    const objects = Array.from({ length: 4 }, (_, i) =>
      origin.add(`${i}`.repeat(100))
    );
    const cache = await open(origin, 300);
    for (const { name } of objects.slice(0, 3)) await cache.get(name);
    // Touch the oldest so the second becomes the least recently used.
    await cache.get(objects[0]?.name ?? '');
    await cache.get(objects[3]?.name ?? '');
    expect(cache.stats()).toMatchObject({ evictions: 1, memoryBytes: 300 });
    const before = origin.reads;
    await cache.get(objects[0]?.name ?? '');
    expect(origin.reads).toBe(before);
    await cache.get(objects[1]?.name ?? '');
    expect(origin.reads).toBe(before + 1);
  });

  test('an object over maxObjectBytes is returned and not kept', async () => {
    const origin = new Origin();
    const { name } = origin.add('x'.repeat(2000));
    const cache = await ObjectCache.open({
      source: origin.source,
      verify: verifyAddressed,
      maxObjectBytes: 1000,
    });
    expect((await cache.get(name))?.byteLength).toBe(2000);
    expect((await cache.get(name))?.byteLength).toBe(2000);
    expect(origin.reads).toBe(2);
    expect(cache.stats().memoryBytes).toBe(0);
  });

  test('evict during a fill keeps that fill from storing what it fetched', async () => {
    const origin = new Origin();
    const { name } = origin.add('replaced at the origin');
    const cache = await open(origin);
    const gate = deferred();
    origin.gate = gate.promise;
    const read = cache.get(name);
    await cache.evict(name);
    gate.resolve();
    expect(text((await read) ?? new Uint8Array())).toBe(
      'replaced at the origin'
    );
    origin.gate = undefined;
    await cache.get(name);
    expect(origin.reads).toBe(2);
  });

  test('refuses names and budgets it cannot use', async () => {
    const origin = new Origin();
    const cache = await open(origin);
    expect(
      ((await cache.get('').catch((e: unknown) => e)) as CacheError).code
    ).toBe('malformed');
    const error = await ObjectCache.open({
      source: origin.source,
      verify: verifyAddressed,
      memoryBytes: -1,
    }).catch((e: unknown) => e);
    expect((error as CacheError).code).toBe('malformed');
  });
});
