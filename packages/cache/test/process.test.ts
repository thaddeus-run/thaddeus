import { blake3 } from '@noble/hashes/blake3';
import { bytesToHex } from '@noble/hashes/utils';
import { afterEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { LocalCacheKey, ObjectCache } from '../src';
import { tempDir } from './helpers';

const CHILD = join(import.meta.dir, 'fixtures', 'fill-process.ts');
const COUNT = 8;
const SIZE = 4 * 1024 * 1024;

const dirs: { cleanup(): void }[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) d.cleanup();
});

const objectOf = (i: number): Uint8Array => new Uint8Array(SIZE).fill(i);
const NAMES = Array.from(
  { length: COUNT },
  (_, i) => `obj/${bytesToHex(blake3(objectOf(i)))}`
);
const INDEX = new Map(NAMES.map((name, i) => [name, i]));

// Starts the fill process and kills it with SIGKILL while a write sits in
// staging, not yet renamed into place: once `skip` entries have landed, it
// stops the process whenever a staging file appears, and kills it if the file
// is still there once the process is stopped, otherwise lets it go on. The
// stopped process cannot finish the write, so the directory it leaves always
// holds one.
async function killMidWrite(dir: string, keyHex: string, skip: number) {
  const child = Bun.spawn(
    [process.execPath, CHILD, dir, keyHex, String(COUNT), String(SIZE)],
    { stdout: 'pipe', stderr: 'inherit' }
  );
  const reader = child.stdout.getReader();
  let said = '';
  while (!said.includes('ready\n')) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error(`the child exited early: ${said}`);
    said += new TextDecoder().decode(chunk.value);
  }
  reader.releaseLock();
  const staging = join(dir, 'v1', 'staging');
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (Date.now() > deadline) throw new Error('never caught a write');
    if (readdirSync(staging).length === 0 || landed(dir) < skip) continue;
    child.kill('SIGSTOP');
    Bun.sleepSync(2);
    if (readdirSync(staging).length > 0) break;
    child.kill('SIGCONT');
  }
  child.kill('SIGKILL');
  await child.exited;
  return child.signalCode;
}

// How many entry files a cache directory holds.
function landed(dir: string): number {
  const root = join(dir, 'v1');
  let n = 0;
  for (const shard of readdirSync(root)) {
    if (shard !== 'staging') n += readdirSync(join(root, shard)).length;
  }
  return n;
}

describe('a cache process killed mid-write', () => {
  test('leaves nothing a new process serves wrong, and the new process takes over its lock', async () => {
    const keyHex = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
    const runs = [0, 2, 5];
    let torn = 0;
    for (const skip of runs) {
      const d = tempDir();
      dirs.push(d);
      expect(await killMidWrite(d.dir, keyHex, skip)).toBe('SIGKILL');
      // The dead process's lock is still there, naming it.
      expect(readFileSync(join(d.dir, 'lock'), 'utf8').trim()).toMatch(/^\d+$/);
      torn += readdirSync(join(d.dir, 'v1', 'staging')).length;

      let origin = 0;
      const cache = await ObjectCache.open({
        source: async (name) => {
          origin += 1;
          const i = INDEX.get(name);
          return i === undefined ? undefined : objectOf(i);
        },
        verify: (name, bytes) => name === `obj/${bytesToHex(blake3(bytes))}`,
        memoryBytes: 0,
        disk: {
          dir: d.dir,
          maxBytes: 1024 * 1024 * 1024,
          cipher: LocalCacheKey.fromBytes(
            Uint8Array.from(Buffer.from(keyHex, 'hex'))
          ),
        },
      });
      const opened = cache.stats();
      expect(readdirSync(join(d.dir, 'v1', 'staging'))).toEqual([]);
      for (let i = 0; i < COUNT; i += 1) {
        const bytes = await cache.get(NAMES[i] ?? '');
        expect(bytes?.byteLength).toBe(SIZE);
        expect(bytes?.[0]).toBe(i);
        expect(bytes?.[SIZE - 1]).toBe(i);
      }
      const after = cache.stats();
      // Every entry the dead process finished reads from disk; the rest,
      // including the one it was writing, come from the origin.
      expect(after.diskHits).toBe(opened.diskEntries);
      expect(origin).toBe(COUNT - opened.diskEntries);
      expect(after.corrupt).toBe(0);
      await cache.close();
    }
    // Each kill left an unfinished write in staging.
    expect(torn).toBe(runs.length);
  }, 60_000);
});
