import type { Backend } from '@thaddeus.run/store';
import { createHash } from 'node:crypto';

export interface CopyReport {
  /** Keys copied, and found equal when read back. */
  readonly keys: number;
  /** Bytes copied. */
  readonly bytes: number;
}

export interface CopyOptions {
  /** How many keys are copied at once. Default 16. */
  readonly concurrency?: number;
  /** Called after each page of keys with the running total. */
  readonly onProgress?: (copied: number) => void;
}

const PAGE = 1_000;

/**
 * Copies every key of one backend into an empty one, then reads both back
 * and compares them key by key. This is how a server moves between a data
 * directory and a bucket, in either direction (docs/s3-backend.md).
 *
 * Only generic keys move. Replay nonces are internal to each backend, and a
 * server started on the copy refuses old requests anyway once twice the request
 * skew window has passed. Nothing may write to either backend meanwhile: a
 * key that changes or disappears during the copy fails the comparison.
 */
export async function copyBackend(
  from: Backend,
  to: Backend,
  options: CopyOptions = {}
): Promise<CopyReport> {
  const concurrency = options.concurrency ?? 16;
  if (!Number.isSafeInteger(concurrency) || concurrency <= 0) {
    throw new RangeError('concurrency must be a positive integer');
  }
  if ((await firstKey(to)) !== undefined) {
    throw new Error(
      'the destination already holds keys; copy into an empty one'
    );
  }

  let copied = 0;
  let bytes = 0;
  await forEachPage(from, async (keys) => {
    await inParallel(keys, concurrency, async (key) => {
      const value = await from.get(key);
      if (value === undefined) {
        throw new Error(
          `${key} disappeared during the copy; stop the server first`
        );
      }
      await to.put(key, value);
      bytes += value.byteLength;
    });
    copied += keys.length;
    options.onProgress?.(copied);
  });

  // Every destination key must equal its source, and both must hold as many
  // keys as were copied, so the two key sets are the same.
  let compared = 0;
  await forEachPage(to, async (keys) => {
    await inParallel(keys, concurrency, async (key) => {
      const [source, copy] = await Promise.all([from.get(key), to.get(key)]);
      if (
        source === undefined ||
        copy === undefined ||
        digest(source) !== digest(copy)
      ) {
        throw new Error(`${key} differs between the source and the copy`);
      }
    });
    compared += keys.length;
  });
  let remaining = 0;
  await forEachPage(from, async (keys) => {
    remaining += keys.length;
  });
  if (compared !== copied || remaining !== copied) {
    throw new Error(
      `copied ${copied} keys, but the source now holds ${remaining} and the copy ${compared}; stop every writer and copy again into an empty destination`
    );
  }
  return { keys: copied, bytes };
}

async function firstKey(backend: Backend): Promise<string | undefined> {
  const scan = await backend.openScan('');
  try {
    for (;;) {
      const page = await scan.read(PAGE);
      if (page.keys.length > 0) return page.keys[0];
      if (page.done) return undefined;
    }
  } finally {
    await scan.close();
  }
}

async function forEachPage(
  backend: Backend,
  visit: (keys: readonly string[]) => Promise<void>
): Promise<void> {
  const scan = await backend.openScan('');
  try {
    for (;;) {
      const page = await scan.read(PAGE);
      if (page.keys.length > 0) await visit(page.keys);
      if (page.done) return;
    }
  } finally {
    await scan.close();
  }
}

// Runs `work` over every item with at most `limit` running at once. After a
// failure no worker takes another item, and the first error is thrown only
// once every running item has settled, so nothing still writes after it.
async function inParallel<T>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<void>
): Promise<void> {
  let next = 0;
  let failed = false;
  const results = await Promise.allSettled(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (!failed && next < items.length) {
        try {
          await work(items[next++]);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    })
  );
  const failure = results.find((r) => r.status === 'rejected');
  if (failure !== undefined) throw failure.reason;
}

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}
