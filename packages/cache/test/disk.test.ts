import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import {
  type CacheCipher,
  CacheError,
  HEADER_BYTES,
  LocalCacheKey,
  ObjectCache,
  WRITE_QUEUE_BYTES,
} from '../src';
import {
  bytes,
  deferred,
  entryFiles,
  everything,
  Origin,
  tempDir,
  text,
  verifyAddressed,
} from './helpers';

const dirs: { cleanup(): void }[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) d.cleanup();
});

function dir(): string {
  const d = tempDir();
  dirs.push(d);
  return d.dir;
}

function open(
  origin: Origin,
  at: string,
  cipher: CacheCipher,
  options: { memoryBytes?: number; maxBytes?: number } = {}
): Promise<ObjectCache> {
  return ObjectCache.open({
    source: origin.source,
    verify: verifyAddressed,
    memoryBytes: options.memoryBytes ?? 0,
    disk: { dir: at, maxBytes: options.maxBytes ?? 1024 * 1024, cipher },
  });
}

describe('ObjectCache on disk', () => {
  test('a restart with the same key answers from disk without the origin', async () => {
    const origin = new Origin();
    const objects = Array.from({ length: 20 }, (_, i) =>
      origin.add(`file ${i}`)
    );
    const at = dir();
    const key = LocalCacheKey.generate();
    const first = await open(origin, at, key);
    for (const { name } of objects) await first.get(name);
    await first.close();
    expect(origin.reads).toBe(20);

    const second = await open(origin, at, key);
    for (const { name, data } of objects) {
      expect(text((await second.get(name)) ?? new Uint8Array())).toBe(
        text(data)
      );
    }
    expect(origin.reads).toBe(20);
    expect(second.stats()).toMatchObject({ diskHits: 20, misses: 0 });
    await second.close();
  });

  test('entries sealed under another key are deleted as stale', async () => {
    const origin = new Origin();
    const { name } = origin.add('sealed under the old key');
    const at = dir();
    const first = await open(origin, at, LocalCacheKey.generate());
    await first.get(name);
    await first.close();
    const second = await open(origin, at, LocalCacheKey.generate());
    expect(text((await second.get(name)) ?? new Uint8Array())).toBe(
      'sealed under the old key'
    );
    expect(second.stats()).toMatchObject({ stale: 1, misses: 1 });
    await second.flush();
    expect(entryFiles(at)).toHaveLength(1);
    await second.close();
  });

  test('a flipped byte, a cut-short file and a file moved under another name are each refused', async () => {
    const origin = new Origin();
    const a = origin.add('alpha content');
    const b = origin.add('bravo content');
    const c = origin.add('charlie content');
    const at = dir();
    const key = LocalCacheKey.generate();
    const first = await open(origin, at, key);
    for (const o of [a, b, c]) await first.get(o.name);
    await first.close();
    const files = entryFiles(at);
    expect(files).toHaveLength(3);
    const [one, two, three] = files;
    if (one === undefined || two === undefined || three === undefined) {
      throw new Error('three files');
    }
    // Rot one byte of the payload.
    const rotted = Buffer.from(one.data);
    rotted[HEADER_BYTES + 5] = (rotted[HEADER_BYTES + 5] ?? 0) ^ 0xff;
    writeFileSync(one.path, rotted);
    // Cut one short, as a crash without fsync can leave it.
    writeFileSync(two.path, two.data.subarray(0, two.data.byteLength - 7));
    // Put one entry's whole file in place of another's.
    writeFileSync(three.path, one.data);

    const second = await open(origin, at, key);
    for (const o of [a, b, c]) {
      expect(text((await second.get(o.name)) ?? new Uint8Array())).toBe(
        text(o.data)
      );
    }
    expect(second.stats()).toMatchObject({ corrupt: 3, misses: 3 });
    await second.close();
    // Each was rewritten from the origin and now reads from disk.
    const third = await open(origin, at, key);
    for (const o of [a, b, c]) await third.get(o.name);
    expect(third.stats()).toMatchObject({ diskHits: 3, corrupt: 0 });
    await third.close();
  });

  test('the disk budget holds across writes and restarts, oldest out first', async () => {
    const origin = new Origin();
    const objects = Array.from({ length: 10 }, (_, i) =>
      origin.add(String(i).repeat(200))
    );
    const at = dir();
    const key = LocalCacheKey.generate();
    // Each file is the header, a 24-byte nonce, 200 bytes and a 16-byte tag.
    const fileBytes = HEADER_BYTES + 24 + 200 + 16;
    const maxBytes = fileBytes * 4;
    const cache = await open(origin, at, key, { maxBytes });
    for (const { name } of objects.slice(0, 4)) await cache.get(name);
    await cache.flush();
    // Read the first again so the second is now the oldest.
    await cache.get(objects[0]?.name ?? '');
    for (const { name } of objects.slice(4)) {
      await cache.get(name);
      await cache.flush();
    }
    const stats = cache.stats();
    expect(stats.diskBytes).toBeLessThanOrEqual(maxBytes);
    expect(stats.diskEntries).toBe(4);
    expect(stats.evictions).toBe(6);
    const onDisk = entryFiles(at);
    expect(
      onDisk.reduce((n, f) => n + f.data.byteLength, 0)
    ).toBeLessThanOrEqual(maxBytes);
    await cache.close();

    // A smaller budget at the next open evicts the oldest by file time.
    const paths = entryFiles(at).map((f) => f.path);
    paths.forEach((path, i) => {
      const at = new Date(Date.UTC(2026, 0, 1, 0, 0, i));
      utimesSync(path, at, at);
    });
    const smaller = await open(origin, at, key, { maxBytes: fileBytes * 2 });
    expect(smaller.stats()).toMatchObject({ diskEntries: 2, evictions: 2 });
    expect(
      entryFiles(at)
        .map((f) => f.path)
        .sort()
    ).toEqual(paths.slice(2).sort());
    await smaller.close();
  });

  test('a disk entry the verifier now refuses is deleted and fetched again', async () => {
    const origin = new Origin();
    const { name, data } = origin.add('kept under a loose verifier');
    const at = dir();
    const key = LocalCacheKey.generate();
    const loose = await ObjectCache.open({
      source: async () => bytes('not the object'),
      verify: () => true,
      memoryBytes: 0,
      disk: { dir: at, maxBytes: 1 << 20, cipher: key },
    });
    await loose.get(name);
    await loose.close();
    const strict = await open(origin, at, key);
    expect(text((await strict.get(name)) ?? new Uint8Array())).toBe(text(data));
    expect(strict.stats()).toMatchObject({ corrupt: 1, misses: 1 });
    await strict.close();
  });

  test('torn writes left in staging are deleted at open', async () => {
    const at = dir();
    const key = LocalCacheKey.generate();
    const origin = new Origin();
    const first = await open(origin, at, key);
    await first.close();
    writeFileSync(join(at, 'v1', 'staging', `${'a'.repeat(64)}.1`), 'half');
    writeFileSync(join(at, 'v1', 'staging', `${'b'.repeat(64)}.2`), '');
    const second = await open(origin, at, key);
    expect(second.stats().recovered).toBe(2);
    expect(readdirSync(join(at, 'v1', 'staging'))).toEqual([]);
    await second.close();
  });

  test('a failing disk costs only the cache: reads still come from the origin', async () => {
    const origin = new Origin();
    const objects = Array.from({ length: 3 }, (_, i) => origin.add(`f${i}`));
    const at = dir();
    const cache = await open(origin, at, LocalCacheKey.generate());
    await cache.get(objects[0]?.name ?? '');
    await cache.flush();
    // Take the whole entry tree away, as a full or failed disk would.
    rmSync(join(at, 'v1'), { recursive: true, force: true });
    for (const { name, data } of objects) {
      expect(text((await cache.get(name)) ?? new Uint8Array())).toBe(
        text(data)
      );
    }
    await cache.flush();
    expect(cache.stats().errors).toBeGreaterThan(0);
    expect(origin.reads).toBe(4);
    await cache.close();
  });

  test('an evicted entry whose file cannot be removed still counts against the budget', async () => {
    if (process.getuid?.() === 0) return; // root ignores the mode bits
    const origin = new Origin();
    const a = origin.add('a'.repeat(200));
    const b = origin.add('b'.repeat(200));
    const at = dir();
    const maxBytes = HEADER_BYTES + 24 + 200 + 16;
    const cache = await open(origin, at, LocalCacheKey.generate(), {
      maxBytes,
    });
    await cache.get(a.name);
    await cache.flush();
    const shard = dirname(entryFiles(at)[0]?.path ?? '');
    chmodSync(shard, 0o500);
    try {
      await cache.get(b.name);
      await cache.flush();
      expect(cache.stats().diskBytes).toBeLessThanOrEqual(maxBytes);
      expect(
        entryFiles(at).reduce((n, f) => n + f.data.byteLength, 0)
      ).toBeLessThanOrEqual(maxBytes);
      expect(cache.stats().errors).toBeGreaterThan(0);
    } finally {
      chmodSync(shard, 0o700);
    }
    await cache.close();
  });

  test('a read-only cache directory is skipped, not fatal', async () => {
    if (process.getuid?.() === 0) return; // root ignores the mode bits
    const origin = new Origin();
    const { name, data } = origin.add('read-only disk');
    const at = dir();
    const cache = await open(origin, at, LocalCacheKey.generate());
    chmodSync(join(at, 'v1', 'staging'), 0o500);
    try {
      expect(text((await cache.get(name)) ?? new Uint8Array())).toBe(
        text(data)
      );
      await cache.flush();
      expect(cache.stats().errors).toBe(1);
    } finally {
      chmodSync(join(at, 'v1', 'staging'), 0o700);
    }
    await cache.close();
  });

  test("one process owns a directory; a dead owner's lock is taken over", async () => {
    const origin = new Origin();
    const at = dir();
    const key = LocalCacheKey.generate();
    const first = await open(origin, at, key);
    const error = await open(origin, at, key).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CacheError);
    expect((error as CacheError).code).toBe('locked');
    await first.close();
    expect(existsSync(join(at, 'lock'))).toBe(false);

    // A process that no longer exists.
    const dead = Bun.spawnSync(['true']).pid;
    writeFileSync(join(at, 'lock'), `${dead}\n`);
    const second = await open(origin, at, key);
    await second.close();
  });

  test('two opens of one directory at once: one gets it, the other is refused', async () => {
    const origin = new Origin();
    const at = dir();
    const key = LocalCacheKey.generate();
    const results = await Promise.allSettled([
      open(origin, at, key),
      open(origin, at, key),
    ]);
    const opened = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter((r) => r.status === 'rejected');
    expect(opened).toHaveLength(1);
    expect((refused[0]?.reason as CacheError).code).toBe('locked');
    await opened[0]?.value.close();
  });

  test('a disk entry over a smaller maxObjectBytes is returned and dropped', async () => {
    const origin = new Origin();
    const { name, data } = origin.add('x'.repeat(2000));
    const at = dir();
    const key = LocalCacheKey.generate();
    const large = await open(origin, at, key);
    await large.get(name);
    await large.close();
    const small = await ObjectCache.open({
      source: origin.source,
      verify: verifyAddressed,
      maxObjectBytes: 1000,
      disk: { dir: at, maxBytes: 1 << 20, cipher: key },
    });
    expect((await small.get(name))?.byteLength).toBe(data.byteLength);
    expect(small.stats()).toMatchObject({
      diskHits: 1,
      memoryBytes: 0,
      diskEntries: 0,
    });
    await small.close();
  });

  test('a second open through a symlink to a directory this process holds is refused', async () => {
    const origin = new Origin();
    const at = dir();
    const real = join(at, 'real');
    mkdirSync(real);
    symlinkSync(real, join(at, 'link'));
    const key = LocalCacheKey.generate();
    const first = await open(origin, real, key);
    const error = await open(origin, join(at, 'link'), key).catch(
      (e: unknown) => e
    );
    expect((error as CacheError).code).toBe('locked');
    await first.close();
  });

  test('an entry larger than the write queue is still written when nothing waits', async () => {
    const origin = new Origin();
    const { name } = origin.add('z'.repeat(WRITE_QUEUE_BYTES + 1024));
    const at = dir();
    const cache = await ObjectCache.open({
      source: origin.source,
      verify: verifyAddressed,
      memoryBytes: 0,
      maxObjectBytes: 2 * WRITE_QUEUE_BYTES,
      disk: {
        dir: at,
        maxBytes: 4 * WRITE_QUEUE_BYTES,
        cipher: LocalCacheKey.generate(),
      },
    });
    await cache.get(name);
    await cache.flush();
    expect(cache.stats().diskEntries).toBe(1);
    await cache.close();
  }, 30_000);

  test("a lock naming this process's id, left by an earlier run, is taken over", async () => {
    // A container restarted after a crash often gets the same process id.
    const origin = new Origin();
    const at = dir();
    mkdirSync(at, { recursive: true });
    writeFileSync(join(at, 'lock'), `${process.pid}\n`);
    const cache = await open(origin, at, LocalCacheKey.generate());
    await cache.close();
  });

  test('writes in flight together stay within the disk budget', async () => {
    const origin = new Origin();
    const objects = Array.from({ length: 12 }, (_, i) =>
      origin.add(String.fromCharCode(97 + i).repeat(200))
    );
    const at = dir();
    const maxBytes = (HEADER_BYTES + 24 + 200 + 16) * 4;
    const cache = await open(origin, at, LocalCacheKey.generate(), {
      maxBytes,
    });
    const gate = deferred();
    origin.gate = gate.promise;
    const reads = objects.map(({ name }) => cache.get(name));
    gate.resolve();
    await Promise.all(reads);
    await cache.flush();
    expect(cache.stats().diskBytes).toBeLessThanOrEqual(maxBytes);
    expect(
      entryFiles(at).reduce((n, f) => n + f.data.byteLength, 0)
    ).toBeLessThanOrEqual(maxBytes);
    await cache.close();
  });

  test('a burst of misses queues at most WRITE_QUEUE_BYTES of writes', async () => {
    const size = 4 * 1024 * 1024;
    const count = WRITE_QUEUE_BYTES / size + 8;
    const origin = new Origin();
    const objects = Array.from({ length: count }, (_, i) =>
      origin.add(String.fromCharCode(65 + i).repeat(size))
    );
    const at = dir();
    const cache = await open(origin, at, LocalCacheKey.generate(), {
      maxBytes: 1024 * 1024 * 1024,
    });
    const gate = deferred();
    origin.gate = gate.promise;
    const reads = objects.map(({ name }) => cache.get(name));
    gate.resolve();
    await Promise.all(reads);
    await cache.flush();
    expect(cache.stats().diskEntries).toBe(WRITE_QUEUE_BYTES / size);
    await cache.close();
  }, 30_000);

  test('an entry evicted while its write runs is written again on the next miss', async () => {
    const origin = new Origin();
    const { name } = origin.add('evicted mid-write');
    const at = dir();
    // A key whose first seal waits, so the first write is still running
    // when the entry is evicted.
    const key = LocalCacheKey.generate();
    const held = deferred();
    let seals = 0;
    const cipher: CacheCipher = {
      fingerprint: key.fingerprint,
      seal: async (payload, binding) => {
        seals += 1;
        if (seals === 1) await held.promise;
        return key.seal(payload, binding);
      },
      open: (sealed, binding) => key.open(sealed, binding),
    };
    const cache = await open(origin, at, cipher);
    await cache.get(name);
    await cache.evict(name);
    await cache.get(name);
    // The new write waits for the cancelled one, so it cannot have started.
    expect(seals).toBe(1);
    held.resolve();
    await cache.flush();
    expect(seals).toBe(2);
    expect(cache.stats()).toMatchObject({ misses: 2, diskEntries: 1 });
    await cache.close();
  });

  test('no tenant, path or plaintext appears in the directory', async () => {
    const origin = new Origin();
    const secret = 'tenant-acme-secret-body-7f3a';
    const { data } = origin.add(secret);
    const name = `trusted/acme/src/auth/${secret}`;
    const at = dir();
    const cache = await ObjectCache.open({
      source: async () => data,
      verify: () => true,
      memoryBytes: 0,
      disk: { dir: at, maxBytes: 1 << 20, cipher: LocalCacheKey.generate() },
    });
    await cache.get(name);
    await cache.close();
    const { names, data: contents } = everything(at);
    expect(names.some((n) => n.includes('acme') || n.includes('auth'))).toBe(
      false
    );
    for (const needle of ['acme', secret, 'src/auth']) {
      expect(contents.some((c) => c.includes(needle))).toBe(false);
    }
  });

  test('a directory without a cipher is refused', async () => {
    const origin = new Origin();
    const at = dir();
    mkdirSync(at, { recursive: true });
    const error = await ObjectCache.open({
      source: origin.source,
      verify: verifyAddressed,
      disk: { dir: at, maxBytes: 1024, cipher: undefined as never },
    }).catch((e: unknown) => e);
    expect((error as CacheError).code).toBe('malformed');
  });
});
