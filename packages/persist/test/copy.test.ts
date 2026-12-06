import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { copyBackend } from '../src/copy';
import { FileBackend } from '../src/file';
import { MemoryBackend } from '../src/memory';

const tmp = mkdtempSync(join(tmpdir(), 'thaddeus-copy-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const enc = (text: string): Uint8Array => new TextEncoder().encode(text);
// The message a promise rejected with, or undefined when it resolved.
const failure = (promise: Promise<unknown>): Promise<string | undefined> =>
  promise.then(
    () => undefined,
    (error: unknown) => (error instanceof Error ? error.message : String(error))
  );

describe('copyBackend', () => {
  test('copies every key and leaves replay nonces behind', async () => {
    const from = new FileBackend(mkdtempSync(join(tmp, 'from-')));
    for (let i = 0; i < 2_500; i++)
      await from.put(`repo/a/obj/${i}`, enc(`${i}`));
    await from.put('repo/a b/meta/repo', new Uint8Array());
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
    expect(report.keys).toBe(2_501);
    expect(progress.at(-1)).toBe(2_501);
    expect((await to.list('')).length).toBe(2_501);
    expect(await to.get('repo/a/obj/2499')).toEqual(enc('2499'));
    expect(await to.get('repo/a b/meta/repo')).toEqual(new Uint8Array());
    // The nonce stayed in the source's own namespace.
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
  });

  test('refuses a destination that already holds keys', async () => {
    const from = new MemoryBackend();
    await from.put('k', enc('v'));
    const to = new MemoryBackend();
    await to.put('other', enc('x'));
    expect(await failure(copyBackend(from, to))).toMatch(/already holds keys/);
    expect(await to.get('k')).toBeUndefined();
  });

  test('fails when a key changes during the copy', async () => {
    const from = new MemoryBackend();
    for (let i = 0; i < 10; i++) await from.put(`k${i}`, enc(`${i}`));
    const to = new MemoryBackend();
    // A writer that is still running changes k3 once the copy has passed it.
    const put = to.put.bind(to);
    to.put = async (key, bytes) => {
      await put(key, bytes);
      if (key === 'k9') await from.put('k3', enc('changed'));
    };
    expect(await failure(copyBackend(from, to, { concurrency: 1 }))).toMatch(
      /k3 differs/
    );
  });

  test('fails when a key appears in the source during the copy', async () => {
    const from = new MemoryBackend();
    for (let i = 0; i < 10; i++) await from.put(`k${i}`, enc(`${i}`));
    const to = new MemoryBackend();
    const put = to.put.bind(to);
    to.put = async (key, bytes) => {
      await put(key, bytes);
      if (key === 'k9') await from.put('late', enc('new'));
    };
    expect(await failure(copyBackend(from, to, { concurrency: 1 }))).toMatch(
      /source now holds 11/
    );
  });
});
