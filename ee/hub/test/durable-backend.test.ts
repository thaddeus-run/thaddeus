import {
  BackendError,
  type ConditionalWriteDomain,
  type PutIfResult,
  type VersionedValue,
} from '@thaddeus.run/store';
import { workspacePrefix } from '@thaddeus.run/workspace';
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from 'bun:test';
import { createHash } from 'node:crypto';

import {
  backendConformance,
  type ConditionalStore,
  conditionalWriteConformance,
} from '../../../packages/persist/test/conformance';
import { type Dev, startDev } from './support/dev';
import { b64, call, evict, probe as probeIn } from './support/trusted';
import { alarm, hook, usage } from './support/usage';

setDefaultTimeout(60_000);

let dev: Dev;
const tenant = `t${crypto.randomUUID().slice(0, 8)}`;

beforeAll(async () => {
  dev = await startDev();
}, 300_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

const probe = (body: Record<string, unknown>): Promise<unknown> =>
  probeIn(dev, tenant, body);

const fillHash = (size: number, seed: number): string => {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 31 + seed) & 0xff;
  return createHash('sha256').update(bytes).digest('hex');
};
const nonceKey = (n: number): string => n.toString(16).padStart(64, '0');

describe('DurableBackend DO SQLite + R2', () => {
  test('tenant maintenance skips a corrupt run, collects expired artifacts and re-arms', async () => {
    const id = `t${crypto.randomUUID().slice(0, 8)}`;
    const prefix = workspacePrefix(id, 'web', 'a'.repeat(32)) + 'artifacts/';
    const digest = 'b'.repeat(64);
    const expired = prefix + (Date.now() - 1) + '/' + digest;
    const live = prefix + (Date.now() + 86_400_000) + '/' + digest;
    // A corrupt run in an earlier workspace must not block this one.
    await probeIn(dev, id, {
      op: 'put',
      key: workspacePrefix(id, 'web', '0'.repeat(32)) + 'runs/' + digest,
      value: b64('!'),
    });
    for (const key of [expired, live])
      await probeIn(dev, id, {
        op: 'putIf',
        key,
        absent: true,
        fill: { size: 65_536, seed: 1 },
      });
    const { next } = await alarm(dev, `tenant/${id}/alarm`);
    expect(next).toBeGreaterThan(Date.now());
    expect(await probeIn(dev, id, { op: 'inspect', key: expired })).toEqual({
      r2: null,
      r2Objects: 1,
    });
    expect(await probeIn(dev, id, { op: 'get', key: live })).toMatchObject({
      sha256: fillHash(65_536, 1),
    });
    expect(await usage(dev, id)).toMatchObject({ bytes: 65_537, records: 2 });
  });

  test('R2 large-object lifecycle, 50-way putIfAbsent race cleanup, replay nonces, lazy kv_r2 index, legacy version backfill, and restart', async () => {
    // 50-way concurrent putIfAbsent on inline + R2-spilled keys cleans up losing R2 objects.
    expect(
      await probe({
        op: 'racePutIfAbsent',
        key: 'race/small',
        value: b64('x'),
        count: 50,
      })
    ).toBe(1);
    expect(
      await probe({
        op: 'racePutIfAbsent',
        key: 'race/large',
        fill: { size: 40_000, seed: 0 },
        count: 50,
      })
    ).toBe(1);
    expect(
      (await probe({ op: 'inspect', key: 'race/large' })) as {
        r2: string | null;
        r2Objects: number;
      }
    ).toMatchObject({ r2Objects: 1 });

    // 1 MiB value spills to R2; shrinking to inline and deleting both clean up R2.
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
    await probe({ op: 'put', key: 'big', value: b64('small now') });
    expect(await probe({ op: 'inspect', key: 'big' })).toMatchObject({
      r2: null,
      r2Objects: before.r2Objects - 1,
    });
    await probe({
      op: 'put',
      key: 'big',
      fill: { size: 1024 * 1024, seed: 8 },
    });
    await probe({ op: 'delete', key: 'big' });
    expect(await probe({ op: 'get', key: 'big' })).toBeNull();
    expect(await probe({ op: 'inspect', key: 'big' })).toMatchObject({
      r2Objects: before.r2Objects - 1,
    });

    // Replay nonce consumption, capacity, expiry boundary, and validation.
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
    expect(await probe(at(3, 11_000))).toMatchObject({ status: 'capacity' });
    expect(await probe(at(3, 11_001))).toEqual({
      status: 'consumed',
      activeCount: 2,
      cleanedCount: 1,
    });
    expect(
      await probe({
        op: 'consumeNonce',
        nonce: { key: 'nothex', expiresAt: 1, now: 0, capacity: 1 },
      }).then(
        () => {
          throw new Error('expected rejection');
        },
        (err: unknown) => String(err)
      )
    ).toContain('replay nonce key must be 64 lowercase hexadecimal characters');

    // kv_r2 index is built lazily on first bucket storageCheck, not on open.
    const idxTenant = `t${crypto.randomUUID().slice(0, 8)}`;
    await probeIn(dev, idxTenant, {
      op: 'put',
      key: 'k/large',
      fill: { size: 40_000, seed: 3 },
    });
    expect(await probeIn(dev, idxTenant, { op: 'indexes' })).not.toContain(
      'kv_r2'
    );
    await call(dev, idxTenant, 'storageCheck', {
      phase: 'bucket',
      cursor: null,
    });
    expect(await probeIn(dev, idxTenant, { op: 'indexes' })).toContain('kv_r2');

    // Legacy row written without a version gets a fresh version on next read.
    const verTenant = `t${crypto.randomUUID().slice(0, 8)}`;
    const versioned = async () =>
      (await probeIn(dev, verTenant, { op: 'getVersioned', key: 'k' })) as {
        value: string;
        version: string;
      };
    await probeIn(dev, verTenant, { op: 'put', key: 'k', value: b64('one') });
    const vBefore = await versioned();
    await hook(dev, `tenant/${verTenant}/unsize-one?k=k&v=two`);
    const vAfter = await versioned();
    expect(vAfter.value).toBe(b64('two'));
    expect(vAfter.version).not.toBe(vBefore.version);
    expect(await versioned()).toEqual(vAfter);
    expect(
      await probeIn(dev, verTenant, {
        op: 'putIf',
        key: 'k',
        value: b64('stale'),
        version: vBefore.version,
      })
    ).toEqual({ status: 'conflict' });
    expect(
      await probeIn(dev, verTenant, {
        op: 'putIf',
        key: 'k',
        value: b64('three'),
        version: vAfter.version,
      })
    ).toMatchObject({ status: 'written' });

    // State and nonces survive a dev restart.
    await dev.restart();
    expect(await probe({ op: 'get', key: 'race/large' })).toMatchObject({
      size: 40_000,
    });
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

function hooked(t: string, domain: ConditionalWriteDomain): ConditionalStore {
  const run = (body: Record<string, unknown>) => probeIn(dev, t, body);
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

conditionalWriteConformance({
  name: 'DurableBackend',
  domain: 'shared',
  hooks: ['restart', 'breakWrites'],
  timeout: 120_000,
  open: async () => {
    const t = `t${crypto.randomUUID().slice(0, 8)}`;
    const domain = (await probeIn(dev, t, {
      op: 'conditionalWrites',
    })) as ConditionalWriteDomain;
    const backend = hooked(t, domain);
    return {
      backend,
      peer: () => backend,
      restart: async () => {
        await evict(dev, t);
        return backend;
      },
      breakWrites: async () => {
        await probeIn(dev, t, { op: 'breakWrites', broken: true });
        return async () => {
          await probeIn(dev, t, { op: 'breakWrites', broken: false });
        };
      },
    };
  },
});

backendConformance({
  name: 'DurableBackend',
  hooks: ['restart', 'breakWrites'],
  timeout: 120_000,
  open: async () => {
    const t = `t${crypto.randomUUID().slice(0, 8)}`;
    const backend = hooked(t, 'shared');
    return {
      backend,
      peer: () => backend,
      restart: async () => {
        await evict(dev, t);
        return backend;
      },
      breakWrites: async () => {
        await probeIn(dev, t, { op: 'breakWrites', broken: true });
        return async () => {
          await probeIn(dev, t, { op: 'breakWrites', broken: false });
        };
      },
    };
  },
});
