import { blake3 } from '@noble/hashes/blake3';
import { ready } from '@thaddeus.run/identity';
import sodium from 'libsodium-wrappers-sumo';

/**
 * Seals what a cache writes to disk. `binding` names the entry the payload
 * belongs to and must be bound into the seal, so a sealed file moved to
 * another entry's place does not open there. `fingerprint` is 16 bytes that
 * identify the key without revealing it; a cache deletes files written under
 * another fingerprint as stale. A hosted deployment backs this with its KMS.
 */
export interface CacheCipher {
  readonly fingerprint: Uint8Array;
  seal(payload: Uint8Array, binding: Uint8Array): Promise<Uint8Array>;
  /** Throws when `sealed` was not sealed by this key for this binding. */
  open(sealed: Uint8Array, binding: Uint8Array): Promise<Uint8Array>;
}

export const FINGERPRINT_BYTES = 16;

/**
 * A cache key held in this process: XChaCha20-Poly1305 under 32 bytes the
 * host keeps outside the cache directory. Losing the bytes costs only the
 * cached entries, which the next open deletes as stale.
 */
export class LocalCacheKey implements CacheCipher {
  readonly fingerprint: Uint8Array;
  readonly #key: Uint8Array;

  private constructor(key: Uint8Array) {
    this.#key = key;
    const tag = new TextEncoder().encode('thaddeus.cache.key\0');
    const input = new Uint8Array(tag.length + key.length);
    input.set(tag, 0);
    input.set(key, tag.length);
    this.fingerprint = blake3(input).slice(0, FINGERPRINT_BYTES);
  }

  /** A key from 32 bytes the host stores, so entries survive a restart. */
  static fromBytes(bytes: Uint8Array): LocalCacheKey {
    if (!(bytes instanceof Uint8Array) || bytes.length !== 32) {
      throw new RangeError('a local cache key is exactly 32 bytes');
    }
    return new LocalCacheKey(new Uint8Array(bytes));
  }

  /** A fresh random key, for a cache that need not survive a restart. */
  static generate(): LocalCacheKey {
    return new LocalCacheKey(crypto.getRandomValues(new Uint8Array(32)));
  }

  async seal(payload: Uint8Array, binding: Uint8Array): Promise<Uint8Array> {
    await ready();
    const nonce = sodium.randombytes_buf(
      sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES
    );
    const sealed = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
      payload,
      binding,
      null,
      nonce,
      this.#key
    );
    const out = new Uint8Array(nonce.length + sealed.length);
    out.set(nonce, 0);
    out.set(sealed, nonce.length);
    return out;
  }

  async open(sealed: Uint8Array, binding: Uint8Array): Promise<Uint8Array> {
    await ready();
    const size = sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES;
    return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
      null,
      sealed.subarray(size),
      binding,
      sealed.subarray(0, size),
      this.#key
    );
  }
}
