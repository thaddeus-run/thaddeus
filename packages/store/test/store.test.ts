import { Identity, ready } from '@thaddeus.run/identity';
import { beforeAll, describe, expect, test } from 'bun:test';

import { decodeRecord, encodeRecord } from '../src/backend';
import {
  issueCapability,
  unwrapKey,
  verifyCapability,
} from '../src/capability';
import { publicDid, publicIdentity } from '../src/membrane';
import { address, decrypt, encrypt, newContentKey } from '../src/object';
import { AccessDenied, MemoryStore } from '../src/store';

beforeAll(ready);

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const T = '2030-01-01T00:00:00.000Z';
const BEFORE_T = '2026-06-23T00:00:00.000Z';

async function rejects(
  p: Promise<unknown>,
  errType?: new (...args: never[]) => Error
): Promise<void> {
  try {
    await p;
  } catch (e) {
    if (errType !== undefined && !(e instanceof errType)) {
      throw new Error(`expected ${errType.name}, got ${String(e)}`);
    }
    return;
  }
  throw new Error('expected rejection');
}

describe('primitives: codec, object, capability', () => {
  test('record codec round-trips JSON and Uint8Array and rejects unknown versions', () => {
    const plain = { a: 1, b: ['x', 'y'], c: null };
    expect(decodeRecord(encodeRecord(plain))).toEqual(plain);
    const bin = { id: 'z', sig: new Uint8Array([0, 1, 254, 255]) };
    const out = decodeRecord(encodeRecord(bin)) as typeof bin;
    expect(out.id).toBe('z');
    expect(out.sig).toBeInstanceOf(Uint8Array);
    expect([...out.sig]).toEqual([0, 1, 254, 255]);
    expect(() =>
      decodeRecord(enc(JSON.stringify({ v: 'future', d: {} })))
    ).toThrow(TypeError);
  });

  test('object encryption binds blake3 ids, hides plaintext, and rejects wrong keys', () => {
    const key = newContentKey();
    const pt = enc('DATABASE_URL=postgres://x');
    const obj = encrypt(pt, key);
    expect(decrypt(obj, key)).toEqual(pt);
    expect(obj.id).toBe(address(obj.ciphertext));
    expect(obj.plaintext_id).toBe(address(pt));
    expect(dec(obj.ciphertext)).not.toContain('postgres');
    expect(() => decrypt(obj, newContentKey())).toThrow();
  });

  test('capability unwraps for grantee and rejects tampered grantee, object, or wrapped_key', () => {
    const alice = Identity.create();
    const bob = Identity.create();
    const key = newContentKey();
    const cap = issueCapability({
      object: 'pid',
      contentKey: key,
      grantee: bob.toPublic(),
      grantedBy: alice,
    });
    expect(verifyCapability(cap)).toBe(true);
    expect(unwrapKey(cap, bob)).toEqual(key);
    expect(verifyCapability({ ...cap, grantee: Identity.create().did })).toBe(
      false
    );
    expect(verifyCapability({ ...cap, object: 'other-pid' })).toBe(false);
    expect(
      verifyCapability({
        ...cap,
        wrapped_key: bob.toPublic().seal(newContentKey()),
      })
    ).toBe(false);
  });
});

describe('MemoryStore access, ingest, and integrity', () => {
  test('encrypts at rest, gates grant/revoke forward-only, rotates current(), and preserves plaintext_id', async () => {
    const store = new MemoryStore();
    const alice = Identity.create();
    const bob = Identity.create();
    const secret = 'DATABASE_URL=postgres://app/prod';
    const ref = await store.put(enc(secret), alice);

    expect(dec(await store.get(ref, alice))).toBe(secret);
    const raw = store.rawObject(ref.id)!;
    expect(dec(raw.ciphertext)).not.toContain('postgres');
    expect(address(raw.ciphertext)).toBe(ref.id);
    expect(store.verify(ref.id)).toBe(true);
    expect(store.current(ref.plaintext_id)?.id).toBe(ref.id);
    await rejects(store.get(ref, bob), AccessDenied);

    await store.grant(ref, bob.toPublic(), alice);
    expect(dec(await store.get(ref, bob, '2000-01-01T00:00:00.000Z'))).toBe(
      secret
    );

    const beforePid = ref.plaintext_id;
    const t0 = performance.now();
    await store.revoke(ref, bob.toPublic(), alice);
    expect(performance.now() - t0).toBeLessThan(1000);
    await rejects(store.get(ref, bob), AccessDenied);
    expect(dec(await store.get(ref, alice))).toBe(secret);
    expect(ref.plaintext_id).toBe(beforePid);
    const after = store.current(ref.plaintext_id);
    expect(after?.plaintext_id).toBe(beforePid);
    expect(after?.id).not.toBe(ref.id);
  });

  test('ingest freezes valid objects, rejects mis-addressed blobs, and blocks substituted objects or tampered caps', async () => {
    const owner = Identity.create();
    const victim = Identity.create();
    const attacker = Identity.create();
    const key = newContentKey();
    const obj = encrypt(enc('fn refresh() {}'), key);
    const cap = issueCapability({
      object: obj.plaintext_id,
      contentKey: key,
      grantee: owner.toPublic(),
      grantedBy: owner,
    });

    const store = new MemoryStore();
    await store.ingest(obj, [cap]);
    expect(Object.isFrozen(store.rawObject(obj.id))).toBe(true);
    expect(
      dec(
        await store.get({ id: obj.id, plaintext_id: obj.plaintext_id }, owner)
      )
    ).toBe('fn refresh() {}');

    await rejects(store.ingest({ ...obj, id: 'blake3:deadbeef' }, []));
    expect(store.rawObject('blake3:deadbeef')).toBeUndefined();

    const s2 = new MemoryStore();
    const forgedSig = { ...cap, sig: new Uint8Array(cap.sig.length) };
    await s2.ingest(obj, [forgedSig]);
    expect(s2.rawObject(obj.id)).toBeDefined();
    expect(s2.caps(obj.plaintext_id)).toHaveLength(0);

    // Substituted current object + attacker cap must fail closed.
    const s3 = new MemoryStore();
    const ref = await s3.put(enc('REAL'), owner);
    const evilKey = newContentKey();
    const evil = {
      ...encrypt(enc('EVIL'), evilKey),
      plaintext_id: ref.plaintext_id,
    };
    const evilCap = issueCapability({
      object: ref.plaintext_id,
      contentKey: evilKey,
      grantee: victim.toPublic(),
      grantedBy: attacker,
    });
    await s3.ingest(evil, [evilCap]);
    await rejects(s3.get(ref, victim), AccessDenied);

    // Tampered wrapped_key yields denial, not garbage.
    const curObj = s3.current(ref.plaintext_id)!;
    const [curCap] = s3.caps(ref.plaintext_id);
    const badWrap = {
      ...curCap,
      wrapped_key: owner.toPublic().seal(newContentKey()),
    };
    await s3.ingest(curObj, [badWrap]);
    expect(s3.caps(ref.plaintext_id)).toHaveLength(0);
    await rejects(s3.get(ref, owner), AccessDenied);
  });
});

describe('membrane and scheduled reveals', () => {
  test('publicIdentity is memoized; scheduled reveal withholds until T, releases manually/lazily, and supports partial release', async () => {
    expect(publicIdentity().did).toBe(publicDid());
    expect(publicDid().startsWith('did:key:z')).toBe(true);
    expect(publicIdentity()).toBe(publicIdentity());

    const author = Identity.create();
    const store = new MemoryStore();
    const ref = await store.put(enc('fix'), author);
    const first = await store.scheduleReveal(ref, T, author);
    const second = await store.scheduleReveal(ref, T, author);
    expect(first).toEqual(second);
    expect(first.object).toBe(ref.plaintext_id);
    expect(first.grantee).toBe(publicDid());
    expect(store.pendingReveals(ref.plaintext_id)).toHaveLength(1);
    expect(
      store.caps(ref.plaintext_id).some((c) => c.grantee === publicDid())
    ).toBe(false);
    await rejects(store.get(ref, publicIdentity(), BEFORE_T));
    expect(await store.reveal(ref, BEFORE_T)).toBe(false);
    expect(await store.reveal(ref, T)).toBe(true);
    expect(dec(await store.get(ref, publicIdentity(), T))).toBe('fix');

    // Lazy trigger on get + partial release with two schedules.
    const s2 = new MemoryStore();
    const r2 = await s2.put(enc('fix'), author);
    await s2.scheduleReveal(r2, T, author);
    await s2.scheduleReveal(r2, '2040-01-01T00:00:00.000Z', author);
    await rejects(s2.get(r2, publicIdentity(), BEFORE_T));
    const between = '2035-01-01T00:00:00.000Z';
    expect(dec(await s2.get(r2, publicIdentity(), between))).toBe('fix');
    expect(
      s2.caps(r2.plaintext_id).filter((c) => c.grantee === publicDid())
    ).toHaveLength(1);
    expect(await s2.reveal(r2, between)).toBe(false);
  });

  test('mirror transport ingests reveals, rejects non-public caps, rotates stale keys, checks timestamps, and reports its next reveal and footprint', async () => {
    const author = Identity.create();
    const reader = Identity.create();
    const src = new MemoryStore();
    const ref = await src.put(enc('rotated later'), author);
    await src.grant(ref, reader.toPublic(), author);
    const privateCap = src
      .caps(ref.plaintext_id)
      .find((c) => c.grantee === reader.did)!;
    await rejects(src.ingestReveal(privateCap), TypeError);
    await rejects(src.get(ref, author, 'not-a-date'), RangeError);
    await rejects(src.reveal(ref, 'not-a-date'), RangeError);
    await rejects(src.scheduleReveal(ref, 'not-a-date', author), RangeError);

    const revCap = await src.scheduleReveal(ref, T, author);
    const mirror = new MemoryStore();
    const first = src.current(ref.plaintext_id)!;
    await mirror.ingest(first, src.caps(ref.plaintext_id));
    // Re-ingesting the same content-addressed object does not count it twice.
    await mirror.ingest(first, src.caps(ref.plaintext_id));
    expect(mirror.footprint()).toEqual({
      objects: 1,
      ciphertextBytes: first.ciphertext.byteLength,
    });
    expect(mirror.nextRevealAt()).toBeUndefined();
    expect(await mirror.ingestReveal(revCap)).toBe(true);
    expect(await mirror.ingestReveal(revCap)).toBe(false);
    expect(mirror.nextRevealAt()).toBe(Date.parse(T));
    expect(await mirror.revealDue(BEFORE_T)).toBe(0);

    // Rotation replaces stale pending key on mirror and preserves reveal locally.
    await src.revoke(ref, reader.toPublic(), author);
    const rotated = src.current(ref.plaintext_id)!;
    await mirror.ingest(rotated, src.caps(ref.plaintext_id));
    expect(mirror.pendingReveals(ref.plaintext_id)).toHaveLength(0);
    expect(mirror.nextRevealAt()).toBeUndefined();
    expect(mirror.footprint()).toEqual({
      objects: 2,
      ciphertextBytes:
        first.ciphertext.byteLength + rotated.ciphertext.byteLength,
    });
    expect(
      await mirror.ingestReveal(src.pendingReveals(ref.plaintext_id)[0])
    ).toBe(true);
    expect(mirror.nextRevealAt()).toBe(Date.parse(T));
    expect(await mirror.revealDue(T)).toBe(1);
    expect(mirror.nextRevealAt()).toBeUndefined();
    expect(dec(await mirror.get(ref, Identity.create(), T))).toBe(
      'rotated later'
    );
    expect(dec(await src.get(ref, publicIdentity(), T))).toBe('rotated later');

    // Revoking public identity cancels a pending reveal.
    const s3 = new MemoryStore();
    const r3 = await s3.put(enc('cancel'), author);
    await s3.scheduleReveal(r3, T, author);
    await s3.revoke(r3, publicIdentity().toPublic(), author);
    await rejects(s3.get(r3, publicIdentity(), T));
  });
});
