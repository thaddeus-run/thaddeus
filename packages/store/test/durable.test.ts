import { Identity, ready } from '@thaddeus.run/identity';
import { beforeAll, describe, expect, test } from 'bun:test';

import { type Backend, scanKeys } from '../src/backend';
import { issueCapability } from '../src/capability';
import { publicIdentity } from '../src/membrane';
import { encrypt, newContentKey } from '../src/object';
import { scoped } from '../src/scoped';
import { MemoryStore } from '../src/store';

beforeAll(ready);

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const T = '2030-01-01T00:00:00.000Z';

function memoryBackend(): Backend {
  const m = new Map<string, Uint8Array>();
  return {
    put: (k, b) => {
      m.set(k, new Uint8Array(b));
      return Promise.resolve();
    },
    get: (k) => {
      const v = m.get(k);
      return Promise.resolve(v === undefined ? undefined : new Uint8Array(v));
    },
    openScan: (p) => Promise.resolve(scanKeys(m.keys(), p)),
    list: (p) => Promise.resolve([...m.keys()].filter((k) => k.startsWith(p))),
    delete: (k) => {
      m.delete(k);
      return Promise.resolve();
    },
  };
}

function failOnceOnPut(
  inner: Backend,
  getFailKey: () => string | undefined
): Backend {
  let failed = false;
  return {
    put: (k, b) => {
      if (k === getFailKey() && !failed) {
        failed = true;
        return Promise.reject(new Error(`injected write failure on ${k}`));
      }
      return inner.put(k, b);
    },
    get: (k) => inner.get(k),
    openScan: (p) => inner.openScan(p),
    list: (p) => inner.list(p),
    delete: (k) => inner.delete(k),
  };
}

async function rejects(p: Promise<unknown>): Promise<void> {
  try {
    await p;
  } catch {
    return;
  }
  throw new Error('expected rejection');
}

describe('scoped and durable MemoryStore', () => {
  test('scoped backends isolate put, get, list, and delete by prefix', async () => {
    const base = memoryBackend();
    const a = scoped(base, 'repo/a/');
    const b = scoped(base, 'repo/b/');
    await a.put('op/x', enc('A'));
    await a.put('op/y', enc('Y'));
    await b.put('op/x', enc('B'));
    expect(dec((await a.get('op/x'))!)).toBe('A');
    expect(dec((await b.get('op/x'))!)).toBe('B');
    expect([...(await a.list('op/'))].sort()).toEqual(['op/x', 'op/y']);
    expect([...(await b.list('op/'))]).toEqual(['op/x']);
    await a.delete('op/x');
    expect(await a.get('op/x')).toBeUndefined();
    expect(dec((await b.get('op/x'))!)).toBe('B');
  });

  test('write-through persists frozen objects and grants, skips torn/garbage blobs, and works in-memory', async () => {
    const backend = memoryBackend();
    const owner = Identity.create();
    const reader = Identity.create();
    const a = new MemoryStore(backend);
    const ref = await a.put(enc('fn refresh() {}'), owner);
    const tornRef = await a.put(enc('torn'), owner);
    await a.grant(ref, reader.toPublic(), owner);
    expect(Object.isFrozen(a.rawObject(ref.id))).toBe(true);

    // Inject both a mismatched-id blob and undecodable garbage under obj/.
    await backend.put(
      `obj/${tornRef.id}`,
      enc(
        `{"v":"tplv1","d":{"id":"${tornRef.id}","plaintext_id":"${tornRef.plaintext_id}","alg":"x","nonce":{"$u8":""},"ciphertext":{"$u8":""}}}`
      )
    );
    await backend.put('obj/zzz', enc('not json'));

    const b = await MemoryStore.open(backend);
    expect(Object.isFrozen(b.rawObject(ref.id))).toBe(true);
    expect(b.verify(ref.id)).toBe(true);
    expect(dec(await b.get(ref, owner))).toBe('fn refresh() {}');
    expect(dec(await b.get(ref, reader))).toBe('fn refresh() {}');
    expect(b.rawObject(tornRef.id)).toBeUndefined();
    expect(b.rawObject('zzz')).toBeUndefined();

    const mem = new MemoryStore();
    const mref = await mem.put(enc('y'), owner);
    expect(dec(await mem.get(mref, owner))).toBe('y');
  });

  test('pending reveal survives restart and released capability persists', async () => {
    const backend = memoryBackend();
    const owner = Identity.create();
    const ref = await new MemoryStore(backend).put(enc('public later'), owner);
    const first = await MemoryStore.open(backend);
    await first.scheduleReveal(ref, T, owner);

    const scheduler = await MemoryStore.open(backend);
    expect(scheduler.pendingReveals(ref.plaintext_id)).toHaveLength(1);
    expect(await scheduler.revealDue(T)).toBe(1);

    const restarted = await MemoryStore.open(backend);
    expect(restarted.pendingReveals(ref.plaintext_id)).toHaveLength(0);
    expect(dec(await restarted.get(ref, Identity.create(), T))).toBe(
      'public later'
    );
  });

  test('recall journal recovers write failures at every boundary and stale journals cannot roll back grants', async () => {
    for (const boundary of ['obj', 'current', 'cap', 'pending']) {
      const inner = memoryBackend();
      let failKey: string | undefined;
      const backend = failOnceOnPut(inner, () => failKey);
      const owner = Identity.create();
      const ref = await new MemoryStore(backend).put(enc('survives'), owner);
      const first = await MemoryStore.open(backend);
      await first.scheduleReveal(ref, T, owner);
      const key = newContentKey();
      const object = encrypt(enc('survives'), key);
      const ownerCap = issueCapability({
        object: ref.plaintext_id,
        contentKey: key,
        grantee: owner.toPublic(),
        grantedBy: owner,
      });
      const revealCap = issueCapability({
        object: ref.plaintext_id,
        contentKey: key,
        grantee: publicIdentity().toPublic(),
        grantedBy: owner,
        notBefore: T,
      });
      failKey =
        boundary === 'obj'
          ? `obj/${object.id}`
          : `${boundary}/${ref.plaintext_id}`;

      await rejects(first.ingestRecall(object, [ownerCap], [revealCap]));
      const restarted = await MemoryStore.open(backend);
      expect(await restarted.revealDue(T)).toBe(1);
      expect(dec(await restarted.get(ref, Identity.create(), T))).toBe(
        'survives'
      );
      expect(await backend.list('recall/')).toHaveLength(0);
    }

    // A stale recall journal whose delete failed must not roll back a later grant.
    const inner = memoryBackend();
    let failDel = true;
    const backend: Backend = {
      ...inner,
      delete: (k) => {
        if (failDel && k.startsWith('recall/')) {
          failDel = false;
          return Promise.reject(new Error('journal delete failed'));
        }
        return inner.delete(k);
      },
    };
    const owner = Identity.create();
    const reader = Identity.create();
    const ref = await new MemoryStore(backend).put(enc('current'), owner);
    const store = await MemoryStore.open(backend);
    const key = newContentKey();
    const object = encrypt(enc('current'), key);
    const ownerCap = issueCapability({
      object: ref.plaintext_id,
      contentKey: key,
      grantee: owner.toPublic(),
      grantedBy: owner,
    });
    await store.ingestRecall(object, [ownerCap], []);
    await store.grant(ref, reader.toPublic(), owner);
    const reopened = await MemoryStore.open(backend);
    expect(dec(await reopened.get(ref, reader))).toBe('current');
  });

  test('failed reveal promotion retries cleanly without restart', async () => {
    for (const boundary of ['cap', 'pending']) {
      const inner = memoryBackend();
      let failKey: string | undefined;
      const backend = failOnceOnPut(inner, () => failKey);
      const owner = Identity.create();
      const store = new MemoryStore(backend);
      const ref = await store.put(enc('retry reveal'), owner);
      await store.scheduleReveal(ref, T, owner);
      failKey = `${boundary}/${ref.plaintext_id}`;

      await rejects(store.revealDue(T));
      expect(store.pendingReveals(ref.plaintext_id)).toHaveLength(1);
      expect(await store.revealDue(T)).toBe(1);
      expect(dec(await store.get(ref, Identity.create(), T))).toBe(
        'retry reveal'
      );
    }
  });
});
