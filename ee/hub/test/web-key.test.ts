import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { type Dev, startDev } from './support/dev';

let dev: Dev;
let alice = '';
let bob = '';

async function hook<T>(op: string, query: Record<string, string>): Promise<T> {
  const res = await fetch(
    `${dev.base}/__test/webkey/${op}?${new URLSearchParams(query).toString()}`,
    {
      method: 'POST',
    }
  );
  expect(res.status).toBe(200);
  return JSON.parse(await res.text()) as T;
}

beforeAll(async () => {
  dev = await startDev();
  [alice = '', bob = ''] = await hook<string[]>('users', { n: '2' });
}, 300_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

describe('web keys', () => {
  test('one user always gets the same key, and two users get two', async () => {
    const first = await hook<{ did: string }>('did', { user: alice });
    const again = await hook<{ did: string }>('did', {
      user: alice,
      fresh: '1',
    });
    const other = await hook<{ did: string }>('did', { user: bob });
    expect(first.did.startsWith('did:key:z')).toBe(true);
    expect(again.did).toBe(first.did);
    expect(other.did).not.toBe(first.did);
  });

  test('twenty concurrent first calls leave one key', async () => {
    const [carol = ''] = await hook<string[]>('users', { n: '1' });
    expect(
      await hook<{ dids: number; rows: number }>('race', {
        user: carol,
        n: '20',
      })
    ).toEqual({
      dids: 1,
      rows: 1,
    });
    const concurrent = await Promise.all(
      Array.from({ length: 10 }, () =>
        hook<{ did: string }>('did', { user: carol, fresh: '1' })
      )
    );
    expect(new Set(concurrent.map((c) => c.did)).size).toBe(1);
  });

  test('the stored row does not hold the seed in the clear', async () => {
    const inspected = await hook<{
      wrappedLength: number;
      seedInWrapped: boolean;
    }>('inspect', {
      user: alice,
    });
    expect(inspected.seedInWrapped).toBe(false);
    expect(inspected.wrappedLength).toBeGreaterThan(32);
  });

  test('a row copied to another user does not unwrap as theirs', async () => {
    const [dave = ''] = await hook<string[]>('users', { n: '1' });
    const moved = await hook<{ unwrapped: boolean; error?: string }>('move', {
      user: alice,
      to: dave,
    });
    expect(moved.unwrapped).toBe(false);
    // Refused by the wrapping context, not by any other check.
    expect(moved.error ?? '').toStartWith('decrypt_failed');
    // The original row still works for its own user.
    expect(
      (await hook<{ did: string }>('did', { user: alice, fresh: '1' })).did
    ).toStartWith('did:key:z');
  });

  test('an expired key leaves memory on the next call, whoever makes it', async () => {
    const [dan = '', erin = ''] = await hook<string[]>('users', { n: '2' });
    await hook('did', { user: dan, fresh: '1' });
    // Five minutes pass for the cached key, then someone else calls.
    expect(
      await hook<{ cached: number }>('cached', { aged: String(5 * 60 * 1000) })
    ).toEqual({ cached: 1 });
    await hook('did', { user: erin });
    expect(await hook<{ cached: number }>('cached', {})).toEqual({
      cached: 1,
    });
  });

  test('the key survives a dev restart', async () => {
    const before = await hook<{ did: string }>('did', { user: bob });
    await dev.restart();
    expect(
      await hook<{ did: string }>('did', { user: bob, fresh: '1' })
    ).toEqual(before);
  }, 300_000);
});
