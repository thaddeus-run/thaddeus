import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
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

const tmp = mkdtempSync(join(tmpdir(), 'thaddeus-inventory-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const enc = (text: string): Uint8Array => new TextEncoder().encode(text);
const sha = (text: string): string =>
  createHash('sha256').update(enc(text)).digest('hex');

describe('inventoryBackend', () => {
  test('lists every key with its size and checksum, in key order', async () => {
    const backend = new FileBackend(mkdtempSync(join(tmp, 'a-')));
    await backend.put('repo/b/obj/1', enc('two'));
    await backend.put('repo/a/obj/1', enc('one'));
    await backend.put('repo/a b/meta', new Uint8Array());
    await backend.consumeNonce({
      key: 'a'.repeat(64),
      now: 1,
      expiresAt: 10,
      capacity: 5,
    });
    const inventory = await inventoryBackend(backend);
    expect(inventory.keys).toBe(3);
    expect(inventory.bytes).toBe(6);
    expect(inventory.entries).toEqual([
      { key: 'repo/a b/meta', size: 0, sha256: sha('') },
      { key: 'repo/a/obj/1', size: 3, sha256: sha('one') },
      { key: 'repo/b/obj/1', size: 3, sha256: sha('two') },
    ]);
  });

  test('two stores with the same records have the same digest, on any backend', async () => {
    const file = new FileBackend(mkdtempSync(join(tmp, 'b-')));
    for (let i = 0; i < 2_100; i++) await file.put(`k/${i}`, enc(`v${i}`));
    const memory = new MemoryBackend();
    await copyBackend(file, memory);
    const [a, b] = await Promise.all([
      inventoryBackend(file),
      inventoryBackend(memory, { concurrency: 1 }),
    ]);
    expect(a.keys).toBe(2_100);
    expect(b.digest).toBe(a.digest);
    expect(inventoriesMatch(compareInventories(a, b))).toBe(true);
  });

  test('names each missing, extra and changed key', async () => {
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
    // Same size, different bytes: the checksum, not the size, finds it.
    expect(compareInventories(before, after)).toEqual({
      missing: ['gone'],
      extra: ['new'],
      changed: ['edited'],
    });
    expect(after.digest).not.toBe(before.digest);
  });

  test('an empty store has an empty inventory', async () => {
    const inventory = await inventoryBackend(new MemoryBackend());
    expect(inventory).toMatchObject({ keys: 0, bytes: 0, entries: [] });
    expect(inventory.digest).toBe(sha(''));
  });
});

describe('inventory files', () => {
  test('round-trip, including keys with quotes, tabs and newlines', () => {
    const inventory = makeInventory([
      { key: 'b', size: 1, sha256: sha('b') },
      { key: 'a\t"x"\n', size: 2, sha256: sha('ax') },
    ]);
    const parsed = parseInventory(serializeInventory(inventory));
    expect(parsed).toEqual(inventory);
    expect(parsed.entries.map((e) => e.key)).toEqual(['a\t"x"\n', 'b']);
  });

  test('refuse a file whose entries do not add up to its digest', () => {
    const inventory = makeInventory([
      { key: 'a', size: 1, sha256: sha('a') },
      { key: 'b', size: 1, sha256: sha('b') },
    ]);
    const text = serializeInventory(inventory);
    // One entry dropped, as a truncated copy would be.
    const truncated = text.replace(/,\n.*"b".*\n/, '\n');
    expect(() => parseInventory(truncated)).toThrow('does not add up');
    expect(() => parseInventory('{')).toThrow('not JSON');
    expect(() => parseInventory('{"format":"other"}')).toThrow('format');
    expect(() =>
      parseInventory(text.replace(sha('a'), 'not-a-checksum'))
    ).toThrow('entry 0 is malformed');
  });

  test('refuse a key listed twice', () => {
    expect(() =>
      makeInventory([
        { key: 'a', size: 1, sha256: sha('a') },
        { key: 'a', size: 1, sha256: sha('a') },
      ])
    ).toThrow('appears twice');
  });
});
