import { describe, expect, test } from 'bun:test';

import { Locks } from '../src/lock';

// A promise the test resolves by hand.
function gate(): { wait: Promise<void>; open: () => void } {
  let open = () => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

describe('Locks', () => {
  test('shared holders run together; an exclusive holder waits for them', async () => {
    const locks = new Locks();
    const order: string[] = [];
    const held = gate();
    const r1 = locks.shared('t', async () => {
      order.push('r1 start');
      await held.wait;
      order.push('r1 end');
    });
    const r2 = locks.shared('t', async () => {
      order.push('r2 start');
      await held.wait;
      order.push('r2 end');
    });
    const w = locks.exclusive('t', () => {
      order.push('w');
      return Promise.resolve();
    });
    await Bun.sleep(5);
    expect(order).toEqual(['r1 start', 'r2 start']);
    held.open();
    await Promise.all([r1, r2, w]);
    expect(order.at(-1)).toBe('w');
  });

  test('a shared holder that arrives after a waiting exclusive one waits behind it', async () => {
    const locks = new Locks();
    const order: string[] = [];
    const held = gate();
    const r1 = locks.shared('t', async () => {
      await held.wait;
      order.push('r1');
    });
    const w = locks.exclusive('t', () => {
      order.push('w');
      return Promise.resolve();
    });
    const r2 = locks.shared('t', () => {
      order.push('r2');
      return Promise.resolve();
    });
    await Bun.sleep(5);
    expect(order).toEqual([]);
    held.open();
    await Promise.all([r1, w, r2]);
    expect(order).toEqual(['r1', 'w', 'r2']);
  });

  test('names are independent, and a failed holder releases', async () => {
    const locks = new Locks();
    const held = gate();
    const a = locks.exclusive('a', () => held.wait);
    let ranB = false;
    await locks.exclusive('b', () => {
      ranB = true;
      return Promise.resolve();
    });
    expect(ranB).toBe(true);
    held.open();
    await a;
    let failed: unknown;
    try {
      await locks.exclusive('a', () => Promise.reject(new Error('boom')));
    } catch (error) {
      failed = error;
    }
    expect((failed as Error).message).toBe('boom');
    expect(await locks.shared('a', () => Promise.resolve(7))).toBe(7);
  });

  test('a mutex runs its holders one at a time, in call order', async () => {
    const locks = new Locks();
    const order: number[] = [];
    let running = 0;
    await Promise.all(
      [1, 2, 3].map((n) =>
        locks.mutex('m', async () => {
          running += 1;
          expect(running).toBe(1);
          await Bun.sleep(2);
          order.push(n);
          running -= 1;
        })
      )
    );
    expect(order).toEqual([1, 2, 3]);
  });
});
