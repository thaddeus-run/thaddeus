import {
  MAX_REPLAY_NONCE_CAPACITY,
  type ReplayNonceBackend,
} from '@thaddeus.run/store';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FileBackend } from '../src/file';
import { MemoryBackend } from '../src/memory';
import { ensureBucket, freshPrefix, s3Backend, s3TestConfig } from './s3-env';

const tmp = mkdtempSync(join(tmpdir(), 'thaddeus-replay-nonce-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const key = (ch: string): string => ch.repeat(64);
const input = (
  nonceKey: string,
  now = 1_000,
  expiresAt = 2_000,
  capacity = 10
) => ({ key: nonceKey, now, expiresAt, capacity });

async function expectFailure(
  action: () => Promise<unknown>,
  message?: string
): Promise<void> {
  let rejection: unknown;
  try {
    await action();
  } catch (e) {
    rejection = e;
  }
  expect(rejection).toBeInstanceOf(Error);
  if (message !== undefined) {
    expect((rejection as Error).message).toContain(message);
  }
}

const s3 = s3TestConfig();
beforeAll(async () => {
  if (s3 !== undefined) await ensureBucket(s3);
});

const targets: [string, () => ReplayNonceBackend][] = [
  ['MemoryBackend', () => new MemoryBackend()],
  ['FileBackend', () => new FileBackend(mkdtempSync(join(tmp, 'contract-')))],
];
if (s3 !== undefined) {
  targets.push([
    'S3Backend',
    () => s3Backend(s3, freshPrefix('nonce-contract')),
  ]);
}

for (const [name, make] of targets) {
  describe(`${name} — ReplayNonceBackend contract`, () => {
    test('enforces single consumption, concurrent race, capacity/retryAt, expiry cleanup, and fail-closed validation', async () => {
      const b1 = make();
      expect(await b1.consumeNonce(input(key('a')))).toEqual({
        status: 'consumed',
        activeCount: 1,
        cleanedCount: 0,
      });
      expect(await b1.consumeNonce(input(key('a')))).toEqual({
        status: 'replayed',
        activeCount: 1,
        cleanedCount: 0,
      });
      expect((await b1.consumeNonce(input(key('d')))).status).toBe('consumed');

      const race = await Promise.all(
        Array.from({ length: 16 }, () => b1.consumeNonce(input(key('b'))))
      );
      expect(race.filter((r) => r.status === 'consumed')).toHaveLength(1);
      expect(race.filter((r) => r.status === 'replayed')).toHaveLength(15);

      const b2 = make();
      await b2.consumeNonce(input(key('1'), 1_000, 1_500, 1));
      expect(await b2.consumeNonce(input(key('2'), 1_000, 2_000, 1))).toEqual({
        status: 'capacity',
        activeCount: 1,
        cleanedCount: 0,
        retryAt: 1_501,
      });
      expect(
        (await b2.consumeNonce(input(key('1'), 1_500, 2_000, 1))).status
      ).toBe('replayed');
      expect(await b2.consumeNonce(input(key('1'), 1_501, 2_000, 1))).toEqual({
        status: 'consumed',
        activeCount: 1,
        cleanedCount: 1,
      });
      expect(await b2.consumeNonce(input(key('3'), 2_001, 3_000, 1))).toEqual({
        status: 'consumed',
        activeCount: 1,
        cleanedCount: 1,
      });

      const b3 = make();
      for (const bad of [
        input('not-a-key'),
        input(key('g')),
        input(key('a'), -1),
        input(key('a'), 1_001, 1_000),
        input(key('a'), 1_000, Number.NaN),
        input(key('a'), 1_000, 2_000, 0),
        input(key('a'), 1_000, 2_000, 1.5),
        input(key('a'), 1_000, 2_000, MAX_REPLAY_NONCE_CAPACITY + 1),
      ]) {
        await expectFailure(() => b3.consumeNonce(bad));
      }
      expect((await b3.consumeNonce(input(key('a')))).status).toBe('consumed');
    });
  });
}

describe('FileBackend — durable replay nonce state', () => {
  test('shares capacity across instances, survives restart and lower capacity, hides from list, cleans staging, and fails closed on corruption', async () => {
    const sharedRoot = mkdtempSync(join(tmp, 'shared-'));
    const [first, second] = [
      new FileBackend(sharedRoot),
      new FileBackend(sharedRoot),
    ];
    const race = await Promise.all([
      first.consumeNonce(input(key('a'), 1_000, 2_000, 1)),
      second.consumeNonce(input(key('b'), 1_000, 2_000, 1)),
    ]);
    expect(race.filter((r) => r.status === 'consumed')).toHaveLength(1);
    expect(race.filter((r) => r.status === 'capacity')).toHaveLength(1);

    const root = mkdtempSync(join(tmp, 'durable-'));
    const staging = join(root, '.replay-nonces-v1', '.staging');
    const orphan = join(staging, 'orphan');
    mkdirSync(staging, { recursive: true });
    writeFileSync(orphan, 'partial record');

    const b1 = new FileBackend(root);
    await b1.put('obj/visible', new Uint8Array([1]));
    await b1.consumeNonce(input(key('a'), 1_000, 1_500, 2));
    await b1.consumeNonce(input(key('b'), 1_000, 2_000, 2));
    expect(existsSync(orphan)).toBe(false);
    expect(await b1.list('')).toEqual(['obj/visible']);

    const b2 = new FileBackend(root);
    expect(
      (await b2.consumeNonce(input(key('a'), 1_000, 2_000, 2))).status
    ).toBe('replayed');
    expect(
      await b2.consumeNonce(input(key('c'), 1_000, 3_000, 1))
    ).toMatchObject({
      status: 'capacity',
      activeCount: 2,
      retryAt: 1_501,
    });
    expect(
      await b2.consumeNonce(input(key('c'), 1_501, 3_000, 1))
    ).toMatchObject({
      status: 'capacity',
      activeCount: 1,
      cleanedCount: 1,
    });
    expect(
      await b2.consumeNonce(input(key('c'), 2_001, 3_000, 1))
    ).toMatchObject({
      status: 'consumed',
      activeCount: 1,
      cleanedCount: 1,
    });

    const corruptRoot = mkdtempSync(join(tmp, 'corrupt-'));
    const nonceDir = join(corruptRoot, '.replay-nonces-v1');
    mkdirSync(nonceDir, { recursive: true });
    writeFileSync(join(nonceDir, key('a')), '{"v":"wrong","expiresAt":2000}');
    const corrupt = new FileBackend(corruptRoot);
    await expectFailure(
      () => corrupt.consumeNonce(input(key('b'))),
      'malformed record'
    );
    await expectFailure(
      () => corrupt.consumeNonce(input(key('b'))),
      'malformed record'
    );
  });
});
