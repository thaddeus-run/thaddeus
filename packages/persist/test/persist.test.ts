import { Identity, ready } from '@thaddeus.run/identity';
import { OpLog } from '@thaddeus.run/log';
import {
  type ExpectedValue,
  hasConditionalWrites,
  MemoryStore,
  scoped,
} from '@thaddeus.run/store';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { copyBackend } from '../src/copy';
import { FileBackend } from '../src/file';
import {
  compareInventories,
  inventoriesMatch,
  inventoryBackend,
  makeInventory,
  parseInventory,
  serializeInventory,
} from '../src/inventory';
import { MemoryBackend } from '../src/memory';
import { backendConformance, conditionalWriteConformance } from './conformance';

beforeAll(ready);

const tmp = mkdtempSync(join(tmpdir(), 'thaddeus-persist-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const dec = (b: Uint8Array): string => new TextDecoder().decode(b);
const sha = (s: string): string =>
  createHash('sha256').update(enc(s)).digest('hex');
const failure = (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (e: unknown) => (e instanceof Error ? e.message : String(e))
  );

const CHILD = join(import.meta.dir, 'fixtures', 'put-if-child.ts');
const KILL_DELAYS = [0, 1, 2, 4, 6, 9, 13, 20];
let kills = 0;

async function killDuringPutIf(
  root: string,
  key: string,
  bytes: Uint8Array,
  expected: ExpectedValue | 'put'
): Promise<void> {
  const valueFile = join(tmp, `value-${kills}`);
  writeFileSync(valueFile, bytes);
  const child = Bun.spawn(
    [process.execPath, CHILD, root, key, valueFile, JSON.stringify(expected)],
    { stdout: 'pipe', stderr: 'inherit' }
  );
  const reader = child.stdout.getReader();
  let said = '';
  while (!said.includes('ready\n')) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error(`child exited before ready: ${said}`);
    said += dec(chunk.value);
  }
  reader.releaseLock();
  await Bun.sleep(KILL_DELAYS[kills++ % KILL_DELAYS.length]);
  child.kill('SIGKILL');
  await Promise.race([child.exited, Bun.sleep(5_000)]);
  rmSync(valueFile, { force: true });
}

function breakStaging(root: string): () => Promise<() => Promise<void>> {
  return async () => {
    const staging = join(root, '.staging');
    rmSync(staging, { recursive: true, force: true });
    writeFileSync(staging, '');
    return async () => rmSync(staging, { force: true });
  };
}

conditionalWriteConformance({
  name: 'MemoryBackend',
  domain: 'process',
  hooks: [],
  open: async () => {
    const backend = new MemoryBackend();
    return { backend, peer: () => backend };
  },
});

conditionalWriteConformance({
  name: 'FileBackend',
  domain: 'process',
  hooks: ['restart', 'breakWrites', 'killDuringPutIf'],
  open: async () => {
    const root = mkdtempSync(join(tmp, 'file-cw-'));
    return {
      backend: new FileBackend(root),
      peer: () => new FileBackend(root),
      restart: async () => new FileBackend(root),
      breakWrites: breakStaging(root),
      killDuringPutIf: (key, bytes, expected) =>
        killDuringPutIf(root, key, bytes, expected),
    };
  },
});

backendConformance({
  name: 'MemoryBackend',
  hooks: [],
  open: async () => {
    const backend = new MemoryBackend();
    return { backend, peer: () => backend };
  },
});

backendConformance({
  name: 'FileBackend',
  hooks: ['restart', 'breakWrites', 'killDuringPut'],
  open: async () => {
    const root = mkdtempSync(join(tmp, 'file-plain-'));
    return {
      backend: new FileBackend(root),
      peer: () => new FileBackend(root),
      restart: async () => new FileBackend(root),
      breakWrites: breakStaging(root),
      killDuringPut: (key, bytes) => killDuringPutIf(root, key, bytes, 'put'),
    };
  },
});

describe('scoped backends, FileBackend edge cases, and restart', () => {
  test('scoped isolates namespaces, forwards conditional writes, and reloads Store+OpLog after restart', async () => {
    const inner = new MemoryBackend();
    const a = scoped(inner, 'repo/a/');
    const b = scoped(inner, 'repo/b/');
    if (!hasConditionalWrites(a) || !hasConditionalWrites(b)) {
      throw new Error('scoped() dropped conditional writes');
    }
    expect(
      (await a.putIf('view/main', enc('A'), { absent: true })).status
    ).toBe('written');
    expect(await inner.getVersioned('repo/a/view/main')).toEqual(
      await a.getVersioned('view/main')
    );
    expect(await b.getVersioned('view/main')).toBeUndefined();
    expect(
      (await b.putIf('view/main', enc('B'), { absent: true })).status
    ).toBe('written');
    expect([...(await a.list('view/'))]).toEqual(['view/main']);

    const scan = await a.openScan('view/');
    expect(await scan.read(1)).toEqual({ keys: ['view/main'], done: false });
    while (!(await scan.read(1)).done) {
      // Unrelated keys outside the scope may produce empty non-terminal pages.
    }
    await scan.close();

    const bare = {
      put: inner.put.bind(inner),
      get: inner.get.bind(inner),
      list: inner.list.bind(inner),
      openScan: inner.openScan.bind(inner),
      delete: inner.delete.bind(inner),
    };
    expect(hasConditionalWrites(bare)).toBe(false);
    expect(hasConditionalWrites(scoped(bare, 'p/'))).toBe(false);

    // Reload Store + OpLog over a scoped FileBackend after restart.
    const root = mkdtempSync(join(tmp, 'restart-'));
    const dev = Identity.create();
    const b1 = scoped(new FileBackend(root), 'repo/x/');
    if (!hasConditionalWrites(b1))
      throw new Error('expected conditional writes');
    const v1 = await b1.putIf('cas', enc('one'), { absent: true });
    expect(v1.status).toBe('written');
    const s1 = new MemoryStore(b1);
    const l1 = new OpLog(s1, b1);
    const op = await l1.write('main', 'src/a.rs', enc('fn a() {}'), dev);

    const b2 = scoped(new FileBackend(root), 'repo/x/');
    if (!hasConditionalWrites(b2))
      throw new Error('expected conditional writes');
    if (v1.status === 'written') {
      expect(
        (await b2.putIf('cas', enc('two'), { version: v1.version })).status
      ).toBe('written');
    }
    const s2 = await MemoryStore.open(b2);
    const l2 = await OpLog.load(s2, b2);
    expect(l2.heads('main')).toEqual([op.id]);
    const ref = l2.materialize('main', dev).get('src/a.rs')?.ref;
    expect(ref).toBeTruthy();
    if (ref != null) expect(dec(await s2.get(ref, dev))).toBe('fn a() {}');

    // THA-21: records written in the flat pre-shard layout still cold-load
    // through the batched reads (more ops than one 64-key batch), and a write
    // on top of them lands in the shards and survives the next load.
    for (let i = 0; i < 70; i++) {
      await l2.write('main', `src/f${i}.rs`, enc(`fn f${i}() {}`), dev);
    }
    const tree = (l: OpLog): string[] =>
      [...l.materialize('main', dev)]
        .map(([path, e]) => `${path}=${e.op.id}`)
        .sort();
    const written = tree(l2);
    const shards = join(root, '.records-v1');
    for (const shard of readdirSync(shards)) {
      for (const name of readdirSync(join(shards, shard))) {
        renameSync(join(shards, shard, name), join(root, name));
      }
    }
    rmSync(shards, { recursive: true });
    const reopen = async (): Promise<[MemoryStore, OpLog]> => {
      const b = scoped(new FileBackend(root), 'repo/x/');
      const store = await MemoryStore.open(b);
      return [store, await OpLog.load(store, b)];
    };
    const [, flat] = await reopen();
    expect(tree(flat)).toEqual(written);
    const newer = await flat.write('main', 'src/new.rs', enc('fn n() {}'), dev);
    expect(existsSync(shards)).toBe(true);
    const [s4, l4] = await reopen();
    expect(tree(l4)).toEqual([...written, `src/new.rs=${newer.id}`].sort());
    const last = l4.materialize('main', dev).get('src/f69.rs')?.ref;
    if (last == null) throw new Error('expected src/f69.rs after reload');
    expect(dec(await s4.get(last, dev))).toBe('fn f69() {}');
  });

  test('FileBackend handles malformed filenames, legacy flat-to-shard migration, and invalid scan budgets', async () => {
    const root = mkdtempSync(join(tmp, 'sharded-'));
    const b = new FileBackend(root);
    writeFileSync(join(root, '%GG'), enc('garbage'));
    writeFileSync(join(root, encodeURIComponent('obj/legacy')), enc('legacy'));
    expect(dec((await b.get('obj/legacy'))!)).toBe('legacy');
    expect(await b.putIfAbsent('obj/legacy', enc('cannot replace'))).toBe(
      false
    );
    await b.put('obj/legacy', enc('new'));
    expect(existsSync(join(root, encodeURIComponent('obj/legacy')))).toBe(
      false
    );

    // Simulate a crash after publishing the shard before removing the old flat file.
    writeFileSync(join(root, encodeURIComponent('obj/legacy')), enc('stale'));
    for (let i = 0; i < 16; i++) await b.put(`obj/${i}`, enc(String(i)));
    expect(dec((await new FileBackend(root).get('obj/legacy'))!)).toBe('new');
    const keys = await b.list('obj/');
    expect(keys).toHaveLength(17);
    expect(keys.filter((k) => k === 'obj/legacy')).toHaveLength(1);
    await b.delete('obj/legacy');
    expect(await b.get('obj/legacy')).toBeUndefined();
    expect(await b.list('obj/legacy')).toEqual([]);

    for (const backend of [new MemoryBackend(), b]) {
      const scan = await backend.openScan('');
      for (const bad of [0, Number.MAX_SAFE_INTEGER + 1]) {
        let caught: unknown;
        try {
          await scan.read(bad);
        } catch (e) {
          caught = e;
        }
        expect(caught).toBeInstanceOf(RangeError);
      }
      await scan.close();
    }
  });
});

describe('copyBackend and inventoryBackend', () => {
  test('copies >1 page across backends leaving nonces behind and produces matching inventories', async () => {
    const from = new FileBackend(mkdtempSync(join(tmp, 'copy-from-')));
    for (let i = 0; i < 1_050; i++) {
      await from.put(`repo/a/obj/${i}`, enc(`${i}`));
    }
    await from.put('repo/a b/meta', new Uint8Array());
    await from.consumeNonce({
      key: 'a'.repeat(64),
      now: 1,
      expiresAt: 10,
      capacity: 5,
    });

    const to = new MemoryBackend();
    const progress: number[] = [];
    const report = await copyBackend(from, to, {
      onProgress: (n) => progress.push(n),
    });
    expect(report.keys).toBe(1_051);
    expect(progress.at(-1)).toBe(1_051);
    expect(await to.get('repo/a/obj/1049')).toEqual(enc('1049'));
    expect(await to.get('repo/a b/meta')).toEqual(new Uint8Array());
    expect(
      (
        await to.consumeNonce({
          key: 'a'.repeat(64),
          now: 1,
          expiresAt: 10,
          capacity: 5,
        })
      ).status
    ).toBe('consumed');

    const [a, b] = await Promise.all([
      inventoryBackend(from),
      inventoryBackend(to, { concurrency: 1 }),
    ]);
    expect(a.keys).toBe(1_051);
    expect(b.digest).toBe(a.digest);
    expect(inventoriesMatch(compareInventories(a, b))).toBe(true);

    const empty = await inventoryBackend(new MemoryBackend());
    expect(empty).toMatchObject({
      keys: 0,
      bytes: 0,
      entries: [],
      digest: sha(''),
    });
  });

  test('copyBackend rejects non-empty destinations and mid-copy source drift; inventory detects diffs and tampering', async () => {
    const from = new MemoryBackend();
    for (let i = 0; i < 6; i++) await from.put(`k${i}`, enc(`${i}`));
    const nonEmpty = new MemoryBackend();
    await nonEmpty.put('other', enc('x'));
    expect(await failure(copyBackend(from, nonEmpty))).toMatch(
      /already holds keys/
    );
    expect(await nonEmpty.get('k0')).toBeUndefined();

    const toMut = new MemoryBackend();
    const putMut = toMut.put.bind(toMut);
    toMut.put = async (key, bytes) => {
      await putMut(key, bytes);
      if (key === 'k5') await from.put('k2', enc('changed'));
    };
    expect(await failure(copyBackend(from, toMut, { concurrency: 1 }))).toMatch(
      /k2 differs/
    );

    const toAdd = new MemoryBackend();
    const putAdd = toAdd.put.bind(toAdd);
    toAdd.put = async (key, bytes) => {
      await putAdd(key, bytes);
      if (key === 'k5') await from.put('late', enc('new'));
    };
    expect(await failure(copyBackend(from, toAdd, { concurrency: 1 }))).toMatch(
      /source now holds 7/
    );

    const expected = new MemoryBackend();
    await expected.put('same', enc('s'));
    await expected.put('gone', enc('g'));
    await expected.put('edited', enc('before'));
    const actual = new MemoryBackend();
    await actual.put('same', enc('s'));
    await actual.put('edited', enc('after!'));
    await actual.put('new', enc('n'));
    const before = await inventoryBackend(expected);
    const after = await inventoryBackend(actual);
    expect(compareInventories(before, after)).toEqual({
      missing: ['gone'],
      extra: ['new'],
      changed: ['edited'],
    });
    expect(after.digest).not.toBe(before.digest);

    const inv = makeInventory([
      { key: 'b', size: 1, sha256: sha('b') },
      { key: 'a\t"x"\n', size: 2, sha256: sha('ax') },
    ]);
    const serialized = serializeInventory(inv);
    expect(parseInventory(serialized)).toEqual(inv);
    expect(() =>
      parseInventory(serialized.replace(/,\n.*"b".*\n/, '\n'))
    ).toThrow('does not add up');
    expect(() => parseInventory('{')).toThrow('not JSON');
    expect(() => parseInventory('{"format":"other"}')).toThrow('format');
    expect(() =>
      parseInventory(serialized.replace(sha('ax'), 'not-a-checksum'))
    ).toThrow('entry 0 is malformed');
    expect(() =>
      makeInventory([
        { key: 'a', size: 1, sha256: sha('a') },
        { key: 'a', size: 1, sha256: sha('a') },
      ])
    ).toThrow('appears twice');
  });
});
