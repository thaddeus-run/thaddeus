import { blake3 } from '@noble/hashes/blake3';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  type CacheCipher,
  CacheError,
  DerivedCache,
  derivedId,
  type DerivedKey,
  HEADER_BYTES,
  LocalCacheKey,
  ObjectCache,
  type ObjectCacheOptions,
  WRITE_QUEUE_BYTES,
} from '../src';

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (d?: Uint8Array) => new TextDecoder().decode(d ?? new Uint8Array());
const addr = (d: Uint8Array) => bytesToHex(blake3(d));
const nameOf = (d: Uint8Array) => `obj/${addr(d)}`;
const verify = (n: string, d: Uint8Array) => n === nameOf(d);
const ok = <T>(v: T) => Promise.resolve(v);
const key = LocalCacheKey.generate();

class Origin {
  readonly objects = new Map<string, Uint8Array>();
  reads = 0;
  gate?: Promise<void>;
  failWith?: Error;
  add(s: string) {
    const data = Buffer.from(s);
    const name = nameOf(data);
    this.objects.set(name, data);
    return { name, data };
  }
  readonly source = async (name: string) => {
    this.reads += 1;
    if (this.gate !== undefined) await this.gate;
    if (this.failWith !== undefined) throw this.failWith;
    return this.objects.get(name);
  };
}

const dirs: string[] = [];
const dir = () => {
  const d = fs.mkdtempSync(join(tmpdir(), 'thaddeus-cache-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0))
    fs.rmSync(d, { recursive: true, force: true });
});

const deferred = () => {
  let resolve = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const entryFiles = (root: string) =>
  fs
    .readdirSync(join(root, 'v1'))
    .filter((s) => s !== 'staging')
    .flatMap((s) =>
      fs.readdirSync(join(root, 'v1', s)).map((f) => {
        const path = join(root, 'v1', s, f);
        return { path, data: fs.readFileSync(path) };
      })
    );

const leakCheck = (root: string, needles: string[]) => {
  for (const name of fs.readdirSync(root)) {
    const p = join(root, name);
    for (const n of needles) expect(p.includes(n)).toBe(false);
    if (fs.statSync(p).isDirectory()) leakCheck(p, needles);
    else
      for (const n of needles)
        expect(fs.readFileSync(p).includes(n)).toBe(false);
  }
};

const errCode = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: unknown) => (e as CacheError).code
  );

const openMem = (o: Origin, over: Partial<ObjectCacheOptions> = {}) =>
  ObjectCache.open({ source: o.source, verify, ...over });

const openDisk = (
  o: Origin,
  at: string,
  cipher: CacheCipher = key,
  over: Partial<ObjectCacheOptions> & { maxBytes?: number } = {}
) => {
  const { maxBytes, ...rest } = over;
  return ObjectCache.open({
    source: o.source,
    verify,
    memoryBytes: 0,
    disk: { dir: at, maxBytes: maxBytes ?? 1 << 20, cipher },
    ...rest,
  });
};

const content = addr(enc('export function main() {}'));
const dkey = (over: Partial<DerivedKey> = {}): DerivedKey => ({
  partition: 'acme',
  deriver: { name: 'symbols', version: 1 },
  inputs: [content],
  ...over,
});

describe('ObjectCache', () => {
  test('coalesces reads, isolates copies, enforces verifier binding, and skips misses/errors', async () => {
    const o = new Origin();
    const { name } = o.add('shared');
    const cache = await openMem(o);
    const gate = deferred();
    o.gate = gate.promise;
    const reads = Array.from({ length: 10 }, () => cache.get(name));
    gate.resolve();
    const res = await Promise.all(reads);
    expect(res.map(dec)).toEqual(Array(10).fill('shared'));
    expect(cache.stats()).toMatchObject({ misses: 1, joined: 9 });

    res[0]?.fill(0);
    (await cache.get(name))?.fill(0);
    expect(dec(await cache.get(name))).toBe('shared');

    o.gate = undefined;
    const later = enc('later');
    expect(await cache.get(nameOf(later))).toBeUndefined();
    o.objects.set(nameOf(later), later);
    expect(dec(await cache.get(nameOf(later)))).toBe('later');
    o.failWith = new Error('down');
    const flaky = o.add('flaky');
    expect(await cache.get(flaky.name).catch((e: Error) => e.message)).toBe(
      'down'
    );
    o.failWith = undefined;
    expect(dec(await cache.get(flaky.name))).toBe('flaky');

    o.objects.set('view/main', enc('v1'));
    const swapped = o.add('genuine');
    o.objects.set(swapped.name, enc('tampered'));
    expect(await errCode(cache.get('view/main'))).toBe('unverified');
    expect(await errCode(cache.get(swapped.name))).toBe('unverified');
    expect(cache.stats().unverified).toBe(2);
    expect(await errCode(cache.get(''))).toBe('malformed');
    expect(await errCode(openMem(o, { memoryBytes: -1 }))).toBe('malformed');
  });

  test('evicts LRU, skips maxObjectBytes, and cancels evicted in-flight fills', async () => {
    const o = new Origin();
    const objs = [0, 1, 2, 3].map((i) => o.add(`${i}`.repeat(100)));
    const cache = await openMem(o, { memoryBytes: 300 });
    for (const x of objs.slice(0, 3)) await cache.get(x.name);
    await cache.get(objs[0].name);
    await cache.get(objs[3].name);
    expect(cache.stats()).toMatchObject({ evictions: 1, memoryBytes: 300 });
    const r0 = o.reads;
    await cache.get(objs[0].name);
    expect(o.reads).toBe(r0);
    await cache.get(objs[1].name);
    expect(o.reads).toBe(r0 + 1);

    const big = o.add('x'.repeat(2000));
    const cap = await openMem(o, { maxObjectBytes: 1000 });
    expect((await cap.get(big.name))?.byteLength).toBe(2000);
    expect(cap.stats().memoryBytes).toBe(0);

    const ev = o.add('mid-fill');
    const gate = deferred();
    o.gate = gate.promise;
    const inflight = cache.get(ev.name);
    await cache.evict(ev.name);
    gate.resolve();
    expect(dec(await inflight)).toBe('mid-fill');
    o.gate = undefined;
    const before = o.reads;
    await cache.get(ev.name);
    expect(o.reads).toBe(before + 1);
  });
});

describe('DerivedCache', () => {
  test('coalesces, isolates partitions/keys, validates inputs, and skips errors/zero budget', async () => {
    const cache = await DerivedCache.open();
    let runs = 0;
    const gate = deferred();
    const compute = async () => {
      const id = ++runs;
      await gate.promise;
      return enc(`run ${id}`);
    };
    const calls = Array.from({ length: 8 }, () => cache.get(dkey(), compute));
    gate.resolve();
    expect((await Promise.all(calls)).map(dec)).toEqual(Array(8).fill('run 1'));
    const distinct = await Promise.all([
      cache.get(dkey({ deriver: { name: 'symbols', version: 2 } }), compute),
      cache.get(dkey({ partition: 'beta' }), compute),
      cache.get(dkey({ inputs: [addr(enc('other'))] }), compute),
      cache.get(dkey({ params: 'depth=2' }), compute),
    ]);
    expect(new Set(['run 1', ...distinct.map(dec)]).size).toBe(5);

    const fk = dkey({ params: 'err' });
    await cache
      .get(fk, () => Promise.reject(new Error('boom')))
      .catch(() => {});
    expect(dec(await cache.get(fk, () => ok(enc('ok'))))).toBe('ok');
    expect(() => derivedId(dkey({ inputs: ['view/main'] }))).toThrow(
      CacheError
    );
    expect(() => derivedId(dkey({ partition: '' }))).toThrow(CacheError);

    const zero = await DerivedCache.open({ memoryBytes: 0 });
    let z = 0;
    const zc = () => ok(((z += 1), new Uint8Array(0)));
    await zero.get(dkey(), zc);
    await zero.get(dkey(), zc);
    expect(z).toBe(2);
  });

  test('seals on disk without leaks and drops entries over maxEntryBytes', async () => {
    const at = dir();
    const disk = { dir: at, maxBytes: 1 << 20, cipher: key };
    const c1 = await DerivedCache.open({ disk });
    await c1.get(dkey(), () => ok(enc('symbol secretHandler')));
    await c1.get(dkey({ params: 'big' }), () => ok(new Uint8Array(2048)));
    await c1.close();
    leakCheck(at, ['acme', 'secretHandler']);

    const c2 = await DerivedCache.open({ disk, maxEntryBytes: 1024 });
    let runs = 0;
    expect(dec(await c2.get(dkey(), () => ok(enc(`r${++runs}`))))).toBe(
      'symbol secretHandler'
    );
    expect(runs).toBe(0);
    const big = await c2.get(dkey({ params: 'big' }), () => ok(enc('x')));
    expect(big.byteLength).toBe(2048);
    expect(c2.stats()).toMatchObject({ diskHits: 2, diskEntries: 1 });
    await c2.close();
  });
});

describe('ObjectCache disk', () => {
  test('persists across restart, hides tenant/plaintext, and rejects missing cipher', async () => {
    const o = new Origin();
    const objs = [0, 1, 2].map((i) => o.add(`f${i}`));
    const at = dir();
    const c1 = await openDisk(o, at);
    for (const x of objs) await c1.get(x.name);
    await c1.close();
    const c2 = await openDisk(o, at);
    for (const x of objs) expect(dec(await c2.get(x.name))).toBe(dec(x.data));
    expect(o.reads).toBe(3);
    expect(c2.stats()).toMatchObject({ diskHits: 3, misses: 0 });
    await c2.close();

    const sDir = dir();
    const secret = 'tenant-acme-secret-7f3a';
    const sc = await openDisk(o, sDir, key, {
      source: () => ok(enc(secret)),
      verify: () => true,
    });
    await sc.get(`trusted/acme/src/auth/${secret}`);
    await sc.close();
    leakCheck(sDir, ['acme', 'auth', secret]);
    expect(
      await errCode(
        ObjectCache.open({
          source: o.source,
          verify,
          memoryBytes: 0,
          disk: { dir: dir(), maxBytes: 1 << 20, cipher: undefined as never },
        })
      )
    ).toBe('malformed');
  });

  test('rejects tampered files, stale keys, and stricter-verifier entries', async () => {
    const o = new Origin();
    const objs = ['alpha', 'bravo', 'charlie'].map((s) => o.add(s));
    const at = dir();
    const w = await openDisk(o, at);
    for (const x of objs) await w.get(x.name);
    await w.close();

    const [f1, f2, f3] = entryFiles(at);
    const rotted = Buffer.from(f1.data);
    rotted[HEADER_BYTES + 5] ^= 0xff;
    fs.writeFileSync(f1.path, rotted);
    fs.writeFileSync(f2.path, f2.data.subarray(0, f2.data.byteLength - 7));
    fs.writeFileSync(f3.path, f1.data);
    const r = await openDisk(o, at);
    for (const x of objs) expect(dec(await r.get(x.name))).toBe(dec(x.data));
    expect(r.stats()).toMatchObject({ corrupt: 3, misses: 3 });
    await r.close();

    const rot = await openDisk(o, at, LocalCacheKey.generate());
    expect(dec(await rot.get(objs[0].name))).toBe('alpha');
    expect(rot.stats()).toMatchObject({ stale: 1, misses: 1 });
    await rot.close();

    const vDir = dir();
    const loose = await openDisk(o, vDir, key, {
      source: () => ok(enc('wrong')),
      verify: () => true,
    });
    await loose.get(objs[0].name);
    await loose.close();
    const strict = await openDisk(o, vDir);
    expect(dec(await strict.get(objs[0].name))).toBe('alpha');
    expect(strict.stats()).toMatchObject({ corrupt: 1, misses: 1 });
    await strict.close();
  });

  test('enforces disk budget, write-queue cap, and mid-write eviction', async () => {
    const o = new Origin();
    const objs = [0, 1, 2, 3, 4, 5].map((i) => o.add(`${i}`.repeat(200)));
    const at = dir();
    const fileBytes = HEADER_BYTES + 24 + 200 + 16;
    const c = await openDisk(o, at, key, { maxBytes: fileBytes * 4 });
    await Promise.all(objs.map((x) => c.get(x.name)));
    await c.flush();
    expect(c.stats().diskBytes).toBeLessThanOrEqual(fileBytes * 4);
    await c.close();

    const paths = entryFiles(at).map((f) => f.path);
    paths.forEach((p, i) => fs.utimesSync(p, i + 1, i + 1));
    const small = await openDisk(o, at, key, { maxBytes: fileBytes * 2 });
    expect(
      entryFiles(at)
        .map((f) => f.path)
        .sort()
    ).toEqual(paths.slice(-2).sort());
    await small.close();

    const held = deferred();
    const qc = await openDisk(
      o,
      dir(),
      {
        fingerprint: key.fingerprint,
        seal: async () => (await held.promise, new Uint8Array(16)),
        open: (s, b) => key.open(s, b),
      },
      {
        source: (n) =>
          ok(
            new Uint8Array(
              n === 'huge' ? WRITE_QUEUE_BYTES + 1 : WRITE_QUEUE_BYTES / 2
            )
          ),
        verify: () => true,
        maxObjectBytes: WRITE_QUEUE_BYTES * 2,
      }
    );
    await Promise.all(['b0', 'b1', 'b2'].map((n) => qc.get(n)));
    held.resolve();
    await qc.flush();
    expect(qc.stats().diskEntries).toBe(2);
    await qc.get('huge');
    await qc.flush();
    expect(qc.stats().diskEntries).toBe(3);
    await qc.close();

    const ev = o.add('mid-write');
    const holdOne = deferred();
    let seals = 0;
    const evc = await openDisk(o, dir(), {
      fingerprint: key.fingerprint,
      seal: async (p, b) => {
        if (++seals === 1) await holdOne.promise;
        return key.seal(p, b);
      },
      open: (s, b) => key.open(s, b),
    });
    await evc.get(ev.name);
    await evc.evict(ev.name);
    await evc.get(ev.name);
    expect(seals).toBe(1);
    holdOne.resolve();
    await evc.flush();
    expect(evc.stats()).toMatchObject({ misses: 2, diskEntries: 1 });
    await evc.close();
  });

  test('recovers torn staging, tolerates I/O errors, and enforces locks', async () => {
    const o = new Origin();
    const [a, b] = [o.add('a'.repeat(200)), o.add('b'.repeat(200))];
    const at = dir();
    await (await openDisk(o, at)).close();
    fs.writeFileSync(join(at, 'v1', 'staging', `${'a'.repeat(64)}.1`), 'half');
    const c = await openDisk(o, at);
    expect(c.stats().recovered).toBe(1);
    fs.rmSync(join(at, 'v1'), { recursive: true, force: true });
    expect(dec(await c.get(a.name))).toBe(dec(a.data));
    await c.flush();
    expect(c.stats().errors).toBeGreaterThan(0);
    await c.close();

    if (process.getuid?.() !== 0) {
      const roDir = dir();
      const maxBytes = HEADER_BYTES + 24 + 200 + 16;
      const ro = await openDisk(o, roDir, key, { maxBytes });
      await ro.get(a.name);
      await ro.flush();
      const shard = dirname(entryFiles(roDir)[0].path);
      fs.chmodSync(shard, 0o500);
      try {
        await ro.get(b.name);
        await ro.flush();
        expect(ro.stats().diskBytes).toBeLessThanOrEqual(maxBytes);
        expect(ro.stats().errors).toBeGreaterThan(0);
      } finally {
        fs.chmodSync(shard, 0o700);
      }
      await ro.close();
    }

    const root = dir();
    const real = join(root, 'real');
    fs.mkdirSync(real);
    fs.symlinkSync(real, join(root, 'link'));
    const [r1, r2] = await Promise.allSettled([
      openDisk(o, real),
      openDisk(o, real),
    ]);
    const opened = [r1, r2].filter((r) => r.status === 'fulfilled');
    const refused = [r1, r2].filter((r) => r.status === 'rejected');
    expect(opened).toHaveLength(1);
    expect((refused[0].reason as CacheError).code).toBe('locked');
    expect(await errCode(openDisk(o, join(root, 'link')))).toBe('locked');
    await opened[0].value.close();
    expect(fs.existsSync(join(real, 'lock'))).toBe(false);
    for (const pid of [Bun.spawnSync(['true']).pid, process.pid]) {
      fs.writeFileSync(join(real, 'lock'), `${pid}\n`);
      await (await openDisk(o, real)).close();
    }
  });

  test('recovers cleanly after a writer process is SIGKILLed mid-write', async () => {
    const [COUNT, SIZE] = [12, 8 * 1024 * 1024];
    const obj = (i: number) => new Uint8Array(SIZE).fill(i);
    const names = Array.from({ length: COUNT }, (_, i) => nameOf(obj(i)));
    const idx = new Map(names.map((n, i) => [n, i]));
    const keyHex = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
    const fx = join(import.meta.dir, 'fixtures', 'fill-process.ts');

    // Catch a real mid-write staging file after at least one entry lands.
    // Retries up to 3 times in case fast CI disk I/O finishes all writes before SIGSTOP.
    let at = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      at = dir();
      const child = Bun.spawn(
        [process.execPath, fx, at, keyHex, `${COUNT}`, `${SIZE}`],
        { stdout: 'pipe', stderr: 'inherit' }
      );
      const reader = child.stdout.getReader();
      for (let s = ''; !s.includes('ready\n'); ) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error(`child exited early: ${s}`);
        s += dec(chunk.value);
      }
      reader.releaseLock();
      const staging = join(at, 'v1', 'staging');
      const deadline = Date.now() + 20_000;
      let landed = false;
      let caught = false;
      for (;;) {
        if (Date.now() > deadline) throw new Error('never caught a write');
        if (child.exitCode !== null) break;
        if (!landed) {
          landed = entryFiles(at).length >= 1;
          continue;
        }
        if (fs.readdirSync(staging).length === 0) continue;
        child.kill('SIGSTOP');
        Bun.sleepSync(2);
        if (fs.readdirSync(staging).length > 0) {
          caught = true;
          break;
        }
        child.kill('SIGCONT');
      }
      if (caught) {
        child.kill('SIGKILL');
        await child.exited;
        break;
      }
      await child.exited;
      if (attempt === 2) throw new Error('never caught a write');
    }
    expect(fs.readFileSync(join(at, 'lock'), 'utf8').trim()).toMatch(/^\d+$/);

    let originReads = 0;
    const cache = await openDisk(
      new Origin(),
      at,
      LocalCacheKey.fromBytes(hexToBytes(keyHex)),
      {
        maxBytes: 1 << 30,
        source: (n) => {
          originReads += 1;
          const i = idx.get(n);
          return ok(i === undefined ? undefined : obj(i));
        },
      }
    );
    const opened = cache.stats();
    expect(fs.readdirSync(join(at, 'v1', 'staging'))).toEqual([]);
    expect(opened.diskEntries).toBeGreaterThanOrEqual(1);
    for (let i = 0; i < COUNT; i++) {
      const got = await cache.get(names[i]);
      expect(got?.byteLength).toBe(SIZE);
      expect(got?.[0]).toBe(i);
    }
    expect(cache.stats()).toMatchObject({
      diskHits: opened.diskEntries,
      corrupt: 0,
    });
    expect(originReads).toBe(COUNT - opened.diskEntries);
    await cache.close();
  }, 60_000);
});
