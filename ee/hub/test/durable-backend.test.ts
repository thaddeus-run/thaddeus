import {
  BackendError,
  type ConditionalWriteDomain,
  type PutIfResult,
  type VersionedValue,
} from '@thaddeus.run/store';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';

import {
  backendConformance,
  type ConditionalStore,
  conditionalWriteConformance,
} from '../../../packages/persist/test/conformance';
import { type Dev, startDev } from './support/dev';
import { b64, call, evict, probe as probeIn } from './support/trusted';
import { hook } from './support/usage';

// The backend runs inside a TenantObject, so every operation goes through the
// /__test/backend hook and executes in workerd against Durable Object SQLite
// and the local R2.
let dev: Dev;
const tenant = `t${crypto.randomUUID().slice(0, 8)}`;

beforeAll(async () => {
  dev = await startDev();
}, 300_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

// Every operation in this file goes to the same tenant object.
const probe = (body: Record<string, unknown>): Promise<unknown> =>
  probeIn(dev, tenant, body);

const fillHash = (size: number, seed: number): string => {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 31 + seed) & 0xff;
  return createHash('sha256').update(bytes).digest('hex');
};
const nonceKey = (n: number): string => n.toString(16).padStart(64, '0');

describe('DurableBackend', () => {
  test('put then get returns the bytes', async () => {
    await probe({ op: 'put', key: 'k/one', value: b64('hello') });
    expect(await probe({ op: 'get', key: 'k/one' })).toMatchObject({
      size: 5,
      value: b64('hello'),
    });
    expect(await probe({ op: 'get', key: 'k/none' })).toBeNull();
  });

  test('putIfAbsent creates once and keeps the first value', async () => {
    expect(
      await probe({ op: 'putIfAbsent', key: 'once', value: b64('a') })
    ).toBe(true);
    expect(
      await probe({ op: 'putIfAbsent', key: 'once', value: b64('b') })
    ).toBe(false);
    expect(await probe({ op: 'get', key: 'once' })).toMatchObject({
      value: b64('a'),
    });
  });

  test('50 concurrent putIfAbsent calls on one key create it once', async () => {
    expect(
      await probe({
        op: 'racePutIfAbsent',
        key: 'race/small',
        value: b64('x'),
        count: 50,
      })
    ).toBe(1);
    // Large values await an R2 write first, so the calls really interleave.
    expect(
      await probe({
        op: 'racePutIfAbsent',
        key: 'race/large',
        fill: { size: 40_000, seed: 0 },
        count: 50,
      })
    ).toBe(1);
    // The losers' R2 objects are gone: only the winner's remains.
    const inspected = (await probe({ op: 'inspect', key: 'race/large' })) as {
      r2: string | null;
      r2Objects: number;
    };
    expect(inspected.r2).not.toBeNull();
    expect(inspected.r2Objects).toBe(1);
  });

  test('list matches the prefix only', async () => {
    await probe({ op: 'put', key: 'a/1', value: b64('1') });
    await probe({ op: 'put', key: 'a/2', value: b64('2') });
    await probe({ op: 'put', key: 'ab', value: b64('3') });
    expect(await probe({ op: 'list', prefix: 'a/' })).toEqual(['a/1', 'a/2']);
  });

  test('a 1 MB value round-trips through R2 and delete removes both', async () => {
    await probe({
      op: 'put',
      key: 'big',
      fill: { size: 1024 * 1024, seed: 7 },
    });
    expect(await probe({ op: 'get', key: 'big' })).toMatchObject({
      size: 1024 * 1024,
      sha256: fillHash(1024 * 1024, 7),
    });
    const before = (await probe({ op: 'inspect', key: 'big' })) as {
      r2: string | null;
      r2Objects: number;
    };
    expect(before.r2).not.toBeNull();
    // Replacing a large value with a small one deletes the old R2 object.
    await probe({ op: 'put', key: 'big', value: b64('small now') });
    const replaced = (await probe({ op: 'inspect', key: 'big' })) as {
      r2: string | null;
      r2Objects: number;
    };
    expect(replaced.r2).toBeNull();
    expect(replaced.r2Objects).toBe(before.r2Objects - 1);
    await probe({
      op: 'put',
      key: 'big',
      fill: { size: 1024 * 1024, seed: 8 },
    });
    await probe({ op: 'delete', key: 'big' });
    expect(await probe({ op: 'get', key: 'big' })).toBeNull();
    const after = (await probe({ op: 'inspect', key: 'big' })) as {
      r2: string | null;
      r2Objects: number;
    };
    expect(after.r2Objects).toBe(before.r2Objects - 1);
  });

  test('consumeNonce consumes, refuses a replay and reports capacity', async () => {
    const at = (key: number, now: number) => ({
      op: 'consumeNonce',
      nonce: { key: nonceKey(key), expiresAt: now + 1_000, now, capacity: 2 },
    });
    expect(await probe(at(1, 10_000))).toEqual({
      status: 'consumed',
      activeCount: 1,
      cleanedCount: 0,
    });
    expect(await probe(at(1, 10_001))).toEqual({
      status: 'replayed',
      activeCount: 1,
      cleanedCount: 0,
    });
    expect(await probe(at(2, 10_002))).toEqual({
      status: 'consumed',
      activeCount: 2,
      cleanedCount: 0,
    });
    expect(await probe(at(3, 10_003))).toEqual({
      status: 'capacity',
      activeCount: 2,
      cleanedCount: 0,
      retryAt: 11_001,
    });
    // A nonce stays live at its exact expiry and frees its slot right after.
    expect((await probe(at(3, 11_000))) as { status: string }).toMatchObject({
      status: 'capacity',
    });
    expect(await probe(at(3, 11_001))).toEqual({
      status: 'consumed',
      activeCount: 2,
      cleanedCount: 1,
    });
  });

  test('invalid nonce input is refused like MemoryBackend refuses it', async () => {
    let message = '';
    try {
      await probe({
        op: 'consumeNonce',
        nonce: { key: 'nothex', expiresAt: 1, now: 0, capacity: 1 },
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain(
      'replay nonce key must be 64 lowercase hexadecimal characters'
    );
  });

  test('everything above holds after a dev restart', async () => {
    await dev.restart();
    expect(await probe({ op: 'get', key: 'k/one' })).toMatchObject({
      value: b64('hello'),
    });
    expect(await probe({ op: 'get', key: 'once' })).toMatchObject({
      value: b64('a'),
    });
    expect(await probe({ op: 'get', key: 'race/large' })).toMatchObject({
      size: 40_000,
    });
    expect(await probe({ op: 'list', prefix: 'a/' })).toEqual(['a/1', 'a/2']);
    expect(await probe({ op: 'get', key: 'big' })).toBeNull();
    expect(
      await probe({
        op: 'consumeNonce',
        nonce: {
          key: nonceKey(3),
          expiresAt: 12_000,
          now: 11_002,
          capacity: 2,
        },
      })
    ).toMatchObject({ status: 'replayed' });
  }, 300_000);
});

// The index from an R2 object's name to its row serves only the storage
// check's bucket phase, so an object does not build it when it opens, which
// would run in every organization's first request after a deploy.
test('the R2 index is made by the first bucket check, not when an object opens', async () => {
  const other = `t${crypto.randomUUID().slice(0, 8)}`;
  await probeIn(dev, other, {
    op: 'put',
    key: 'k/large',
    fill: { size: 40_000, seed: 3 },
  });
  expect(await probeIn(dev, other, { op: 'indexes' })).not.toContain('kv_r2');
  await call(dev, other, 'storageCheck', { phase: 'bucket', cursor: null });
  expect(await probeIn(dev, other, { op: 'indexes' })).toContain('kv_r2');
});

// A Worker from before versions writes rows without one, as after a
// rollback. The row gets a new version when it is next read, so a writer
// holding a version from before that write cannot overwrite it.
test('a row written by a Worker from before versions gets a new one', async () => {
  const other = `t${crypto.randomUUID().slice(0, 8)}`;
  const versioned = async () =>
    (await probeIn(dev, other, { op: 'getVersioned', key: 'k' })) as {
      value: string;
      version: string;
    };
  await probeIn(dev, other, { op: 'put', key: 'k', value: b64('one') });
  const before = await versioned();
  // Writes the row as an older Worker would, then evicts the object.
  await hook(dev, `tenant/${other}/unsize-one?k=k&v=two`);
  const after = await versioned();
  expect(after.value).toBe(b64('two'));
  expect(after.version).not.toBe(before.version);
  // The new version is stored, not made up again on every read.
  expect(await versioned()).toEqual(after);
  expect(
    await probeIn(dev, other, {
      op: 'putIf',
      key: 'k',
      value: b64('stale'),
      version: before.version,
    })
  ).toEqual({ status: 'conflict' });
  expect(
    await probeIn(dev, other, {
      op: 'putIf',
      key: 'k',
      value: b64('three'),
      version: after.version,
    })
  ).toMatchObject({ status: 'written' });
});

// The tenant object named `tenant` as a Backend in this process: each call
// is one request to its /__test/backend hook, so calls from racing writers
// meet inside workerd as calls from separate Workers would. `domain` is what
// the object itself reports, so the suite checks the real declaration.
function hooked(
  tenant: string,
  domain: ConditionalWriteDomain
): ConditionalStore {
  const run = (body: Record<string, unknown>) => probeIn(dev, tenant, body);
  const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
  const getVersioned = async (
    key: string
  ): Promise<VersionedValue | undefined> => {
    const out = (await run({ op: 'getVersioned', key })) as {
      value: string;
      version: string;
    } | null;
    return out === null
      ? undefined
      : {
          bytes: new Uint8Array(Buffer.from(out.value, 'base64')),
          version: out.version,
        };
  };
  return {
    conditionalWrites: domain,
    getVersioned,
    putIf: async (key, bytes, expected) => {
      const out = (await run({
        op: 'putIf',
        key,
        value: base64(bytes),
        ...('absent' in expected
          ? { absent: true }
          : { version: expected.version }),
      })) as PutIfResult | { thrown: 'unavailable'; message: string };
      if ('thrown' in out) throw new BackendError(out.thrown, out.message);
      return out;
    },
    put: async (key, bytes) => {
      await run({ op: 'put', key, value: base64(bytes) });
    },
    putIfAbsent: async (key, bytes) =>
      (await run({ op: 'putIfAbsent', key, value: base64(bytes) })) as boolean,
    get: async (key) => (await getVersioned(key))?.bytes,
    delete: async (key) => {
      await run({ op: 'delete', key });
    },
    list: async (prefix) => (await run({ op: 'list', prefix })) as string[],
    // The object reads the whole scan, `maxEntries` a read, on the first
    // read, and this hands its pages out one at a time.
    openScan: async (prefix) => {
      let pages: string[][] | undefined;
      return {
        read: async (maxEntries) => {
          pages ??= (await run({
            op: 'scan',
            prefix,
            count: maxEntries,
          })) as string[][];
          const keys = pages.shift();
          return keys === undefined
            ? { keys: [], done: true }
            : { keys, done: pages.length === 0 };
        },
        close: async () => {},
      };
    },
  };
}

// The shared conditional-write suite, against Durable Object SQLite and the
// local R2. Each test gets a tenant object of its own.
conditionalWriteConformance({
  name: 'DurableBackend',
  domain: 'shared',
  hooks: ['restart', 'breakWrites'],
  timeout: 120_000,
  open: async () => {
    const tenant = `t${crypto.randomUUID().slice(0, 8)}`;
    const domain = (await probeIn(dev, tenant, {
      op: 'conditionalWrites',
    })) as ConditionalWriteDomain;
    const backend = hooked(tenant, domain);
    return {
      backend,
      peer: () => backend,
      restart: async () => {
        await evict(dev, tenant);
        return backend;
      },
      breakWrites: async () => {
        await probeIn(dev, tenant, { op: 'breakWrites', broken: true });
        return async () => {
          await probeIn(dev, tenant, { op: 'breakWrites', broken: false });
        };
      },
    };
  },
});

// The shared plain Backend suite, against the same object. breakWrites makes
// put and putIfAbsent fail after their R2 upload and before their row.
backendConformance({
  name: 'DurableBackend',
  hooks: ['restart', 'breakWrites'],
  timeout: 120_000,
  open: async () => {
    const tenant = `t${crypto.randomUUID().slice(0, 8)}`;
    const backend = hooked(tenant, 'shared');
    return {
      backend,
      peer: () => backend,
      restart: async () => {
        await evict(dev, tenant);
        return backend;
      },
      breakWrites: async () => {
        await probeIn(dev, tenant, { op: 'breakWrites', broken: true });
        return async () => {
          await probeIn(dev, tenant, { op: 'breakWrites', broken: false });
        };
      },
    };
  },
});
