import { beforeAll, describe, expect, test } from 'bun:test';

import { Identity, PublicIdentity, ready } from '../src/index';

beforeAll(async () => {
  await ready();
});

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

describe('Identity', () => {
  test('creates did:key identities, derives deterministically from seed, signs, and rejects tampering', () => {
    const id = Identity.create();
    expect(id.did.startsWith('did:key:z')).toBe(true);
    const msg = enc('hello');
    const sig = id.sign(msg);
    expect(id.toPublic().verify(msg, sig)).toBe(true);
    expect(PublicIdentity.fromDid(id.did).verify(msg, sig)).toBe(true);
    expect(id.toPublic().verify(enc('hellp'), sig)).toBe(false);

    const seed = new Uint8Array(32).fill(1);
    const a = Identity.fromSeed(seed);
    const b = Identity.fromSeed(seed);
    expect(a.did).toBe(b.did);
    expect(a.toPublic().verify(msg, b.sign(msg))).toBe(true);
  });

  test('seal/unseal round-trips for the recipient only', () => {
    const a = Identity.create();
    const b = Identity.create();
    const secret = enc('top-secret');
    const box = a.toPublic().seal(secret);
    expect(a.unseal(box)).toEqual(secret);
    expect(() => b.unseal(box)).toThrow();
  });
});
