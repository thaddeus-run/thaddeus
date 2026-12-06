import {
  type ExpectedValue,
  hasConditionalWrites,
  scoped,
} from '@thaddeus.run/store';
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FileBackend } from '../src/file';
import { MemoryBackend } from '../src/memory';
import { backendConformance, conditionalWriteConformance } from './conformance';

const tmp = mkdtempSync(join(tmpdir(), 'thaddeus-conditional-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const CHILD = join(import.meta.dir, 'fixtures', 'put-if-child.ts');
// How long after the child says `ready` each kill comes, in milliseconds,
// so the kills land at different points of the write.
const KILL_DELAYS = [0, 1, 2, 4, 6, 9, 13, 20];
let kills = 0;

// Starts FileBackend.putIf (or put, for 'put') in a child process over `root`
// and kills it with SIGKILL a few milliseconds after the write begins.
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
    if (chunk.done) {
      throw new Error(`the child exited before it was ready: ${said}`);
    }
    said += new TextDecoder().decode(chunk.value);
  }
  reader.releaseLock();
  await Bun.sleep(KILL_DELAYS[kills++ % KILL_DELAYS.length]);
  child.kill('SIGKILL');
  // Bun has been seen not to report a child's exit; never wait forever.
  await Promise.race([child.exited, Bun.sleep(5_000)]);
  rmSync(valueFile, { force: true });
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
    const root = mkdtempSync(join(tmp, 'file-'));
    return {
      backend: new FileBackend(root),
      // A second FileBackend over the root, as another part of the same
      // server process would open one.
      peer: () => new FileBackend(root),
      restart: async () => new FileBackend(root),
      // A regular file where the staging directory belongs makes every
      // write fail before its new file is in place.
      breakWrites: async () => {
        const staging = join(root, '.staging');
        rmSync(staging, { recursive: true, force: true });
        writeFileSync(staging, '');
        return async () => rmSync(staging, { force: true });
      },
      killDuringPutIf: (key, bytes, expected) =>
        killDuringPutIf(root, key, bytes, expected),
    };
  },
});

conditionalWriteConformance({
  name: 'scoped(FileBackend)',
  domain: 'process',
  hooks: ['restart'],
  open: async () => {
    const root = mkdtempSync(join(tmp, 'scoped-'));
    const open = () => {
      const backend = scoped(new FileBackend(root), 'repo/a/');
      if (!hasConditionalWrites(backend)) {
        throw new Error('scoped() dropped conditional writes');
      }
      return backend;
    };
    return { backend: open(), peer: open, restart: async () => open() };
  },
});

// The plain Backend contract, against the same backends.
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
    const root = mkdtempSync(join(tmp, 'plain-'));
    return {
      backend: new FileBackend(root),
      peer: () => new FileBackend(root),
      restart: async () => new FileBackend(root),
      // As above: every put and putIfAbsent stages its file first.
      breakWrites: async () => {
        const staging = join(root, '.staging');
        rmSync(staging, { recursive: true, force: true });
        writeFileSync(staging, '');
        return async () => rmSync(staging, { force: true });
      },
      killDuringPut: (key, bytes) => killDuringPutIf(root, key, bytes, 'put'),
    };
  },
});

backendConformance({
  name: 'scoped(FileBackend)',
  hooks: ['restart'],
  open: async () => {
    const root = mkdtempSync(join(tmp, 'plain-scoped-'));
    const open = () => scoped(new FileBackend(root), 'repo/a/');
    return { backend: open(), peer: open, restart: async () => open() };
  },
});

describe('scoped conditional writes', () => {
  test('write under the prefix and leave other scopes alone', async () => {
    const inner = new MemoryBackend();
    const a = scoped(inner, 'repo/a/');
    const b = scoped(inner, 'repo/b/');
    if (!hasConditionalWrites(a) || !hasConditionalWrites(b)) {
      throw new Error('scoped() dropped conditional writes');
    }
    const written = await a.putIf('view/main', new Uint8Array([1]), {
      absent: true,
    });
    expect(written.status).toBe('written');
    expect(await inner.getVersioned('repo/a/view/main')).toEqual(
      await a.getVersioned('view/main')
    );
    expect(await b.getVersioned('view/main')).toBeUndefined();
    expect(
      (await b.putIf('view/main', new Uint8Array([2]), { absent: true })).status
    ).toBe('written');
  });

  test('a backend without them gives a scope without them', () => {
    const plain = new MemoryBackend();
    const bare = {
      put: plain.put.bind(plain),
      get: plain.get.bind(plain),
      list: plain.list.bind(plain),
      openScan: plain.openScan.bind(plain),
      delete: plain.delete.bind(plain),
    };
    expect(hasConditionalWrites(bare)).toBe(false);
    expect(hasConditionalWrites(scoped(bare, 'p/'))).toBe(false);
  });
});
