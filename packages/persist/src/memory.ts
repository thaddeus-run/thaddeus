import {
  type Backend,
  type BackendScan,
  type ConditionalBackend,
  type ConsumeNonceInput,
  type ConsumeNonceResult,
  type ExpectedValue,
  type PutIfResult,
  type ReplayNonceBackend,
  scanKeys,
  type VersionedValue,
} from '@thaddeus.run/store';

import { consumeNonceState, type NonceExpiration } from './replay';

// In-memory backend for fast, deterministic tests. Copies bytes in and out so a
// caller cannot mutate stored blobs through a held reference. Every write gives
// its key a new version from a counter, and no method awaits between reading
// and writing the map, so each call is atomic within this instance.
export class MemoryBackend
  implements Backend, ConditionalBackend, ReplayNonceBackend
{
  readonly conditionalWrites = 'process' as const;
  readonly #map: Map<string, { bytes: Uint8Array; version: string }> =
    new Map();
  readonly #nonces = new Map<string, number>();
  readonly #nonceExpirations: NonceExpiration[] = [];
  #writes = 0;

  /** Stores a defensive byte copy for a generic backend key. */
  async put(key: string, bytes: Uint8Array): Promise<void> {
    this.#set(key, bytes);
  }

  /** Stores a generic key only when it is not already present. */
  async putIfAbsent(key: string, bytes: Uint8Array): Promise<boolean> {
    if (this.#map.has(key)) {
      return false;
    }
    this.#set(key, bytes);
    return true;
  }

  /** Reads a defensive byte copy with the version of the write that made it. */
  async getVersioned(key: string): Promise<VersionedValue | undefined> {
    const entry = this.#map.get(key);
    return entry === undefined
      ? undefined
      : { bytes: new Uint8Array(entry.bytes), version: entry.version };
  }

  /** Writes only when the key is absent or still holds the expected version. */
  async putIf(
    key: string,
    bytes: Uint8Array,
    expected: ExpectedValue
  ): Promise<PutIfResult> {
    const current = this.#map.get(key);
    const matches =
      'absent' in expected
        ? current === undefined
        : current?.version === expected.version;
    if (!matches) return { status: 'conflict' };
    return { status: 'written', version: this.#set(key, bytes) };
  }

  // Stores a copy under a version no earlier write of this instance had.
  #set(key: string, bytes: Uint8Array): string {
    this.#writes += 1;
    const version = `m${this.#writes}`;
    this.#map.set(key, { bytes: new Uint8Array(bytes), version });
    return version;
  }

  /** Reads a defensive byte copy for a generic backend key when present. */
  async get(key: string): Promise<Uint8Array | undefined> {
    const entry = this.#map.get(key);
    return entry === undefined ? undefined : new Uint8Array(entry.bytes);
  }

  /** Opens a lazy scan over the map without copying the remaining keyspace. */
  async openScan(prefix: string): Promise<BackendScan> {
    return scanKeys(this.#map.keys(), prefix);
  }

  /** Lists generic in-memory keys that begin with the supplied prefix. */
  async list(prefix: string): Promise<readonly string[]> {
    const scan = await this.openScan(prefix);
    const keys: string[] = [];
    try {
      while (true) {
        const page = await scan.read(1_024);
        keys.push(...page.keys);
        if (page.done) return keys;
      }
    } finally {
      await scan.close();
    }
  }

  /** Idempotently deletes a generic in-memory backend key. */
  async delete(key: string): Promise<void> {
    this.#map.delete(key);
  }

  /** Atomically consumes one nonce within this in-memory backend instance. */
  async consumeNonce(input: ConsumeNonceInput): Promise<ConsumeNonceResult> {
    return consumeNonceState(
      { byKey: this.#nonces, expirations: this.#nonceExpirations },
      input
    ).result;
  }
}
