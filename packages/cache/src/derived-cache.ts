import { blake3 } from '@noble/hashes/blake3';
import { bytesToHex } from '@noble/hashes/utils';

import {
  checkBudget,
  DERIVED_KIND,
  type DiskCounters,
  type DiskOptions,
  DiskTier,
  newCounters,
} from './disk';
import { CacheError } from './errors';
import { ByteLru, copyBytes } from './lru';
import {
  type CacheStats,
  DEFAULT_MAX_OBJECT_BYTES,
  DEFAULT_MEMORY_BYTES,
} from './object-cache';

/**
 * What a derived result is a function of. `partition` is whose data it is,
 * normally the tenant; results are never shared across partitions. The
 * deriver's `version` names the exact code that computed it: raise it when
 * the derivation changes and every old entry is simply never read again.
 * `inputs` are content addresses (64 lowercase hex), so a head, view or
 * policy cannot be an input and nothing here ever needs invalidating.
 * `params` is any further argument, as a string.
 */
export interface DerivedKey {
  readonly partition: string;
  readonly deriver: { readonly name: string; readonly version: number };
  readonly inputs: readonly string[];
  readonly params?: string;
}

export interface DerivedCacheOptions {
  /** Memory budget in bytes. Default 64 MiB; 0 turns the tier off. */
  readonly memoryBytes?: number;
  /** Results larger than this are returned and not kept. Default 64 MiB. */
  readonly maxEntryBytes?: number;
  /** A directory that keeps results across restarts, sealed by `cipher`. */
  readonly disk?: DiskOptions;
}

const CONTENT_ADDRESS = /^[0-9a-f]{64}$/;
const MAX_INPUTS = 1024;

/**
 * A cache for results computed from immutable inputs, such as file facts,
 * patches or a symbol graph, keyed by the inputs' content addresses and the
 * version of the code that derived them. `compute` runs once per key at a
 * time; a failure is not kept. Results may hold plaintext-derived data, so
 * the disk tier always seals them.
 */
export class DerivedCache {
  readonly #memory: ByteLru;
  readonly #maxEntry: number;
  readonly #disk: DiskTier | undefined;
  readonly #counters: DiskCounters;
  readonly #fills = new Map<string, Promise<Uint8Array>>();
  #memoryHits = 0;
  #diskHits = 0;
  #misses = 0;
  #missBytes = 0;
  #joined = 0;

  private constructor(
    memoryBytes: number,
    maxEntry: number,
    disk: DiskTier | undefined,
    counters: DiskCounters
  ) {
    this.#memory = new ByteLru(memoryBytes);
    this.#maxEntry = maxEntry;
    this.#disk = disk;
    this.#counters = counters;
  }

  static async open(options: DerivedCacheOptions = {}): Promise<DerivedCache> {
    const memoryBytes = options.memoryBytes ?? DEFAULT_MEMORY_BYTES;
    const maxEntry = options.maxEntryBytes ?? DEFAULT_MAX_OBJECT_BYTES;
    checkBudget('memoryBytes', memoryBytes);
    checkBudget('maxEntryBytes', maxEntry);
    const counters = newCounters();
    const disk =
      options.disk === undefined
        ? undefined
        : await DiskTier.open(options.disk, DERIVED_KIND, counters);
    return new DerivedCache(memoryBytes, maxEntry, disk, counters);
  }

  /**
   * The result for `key`, computed by `compute` only when neither memory nor
   * disk holds it and no other call is computing it now. The caller gets a
   * copy it owns.
   */
  async get(
    key: DerivedKey,
    compute: () => Promise<Uint8Array>
  ): Promise<Uint8Array> {
    const id = derivedId(key);
    const hit = this.#memory.get(id);
    if (hit !== undefined) {
      this.#memoryHits += 1;
      return copyBytes(hit);
    }
    let fill = this.#fills.get(id);
    if (fill === undefined) {
      const created = this.#fill(id, compute);
      fill = created;
      this.#fills.set(id, created);
      const clear = () => {
        if (this.#fills.get(id) === created) this.#fills.delete(id);
      };
      created.then(clear, clear);
    } else {
      this.#joined += 1;
    }
    return copyBytes(await fill);
  }

  /** Waits for disk writes started so far. */
  async flush(): Promise<void> {
    await this.#disk?.flush();
  }

  /** Waits for disk writes and releases the cache directory. */
  async close(): Promise<void> {
    await this.#disk?.close();
  }

  stats(): CacheStats {
    return {
      memoryHits: this.#memoryHits,
      diskHits: this.#diskHits,
      misses: this.#misses,
      missBytes: this.#missBytes,
      joined: this.#joined,
      unverified: 0,
      ...this.#counters,
      memoryBytes: this.#memory.bytes,
      diskBytes: this.#disk?.bytes ?? 0,
      diskEntries: this.#disk?.entries ?? 0,
    };
  }

  async #fill(
    id: string,
    compute: () => Promise<Uint8Array>
  ): Promise<Uint8Array> {
    const stored = await this.#disk?.read(id);
    if (stored !== undefined) {
      this.#diskHits += 1;
      if (stored.byteLength > this.#maxEntry) {
        // Kept under a larger limit than this cache now has.
        await this.#disk?.delete(id);
      } else {
        this.#counters.evictions += this.#memory.set(id, stored);
      }
      return stored;
    }
    const computed = await compute();
    if (!(computed instanceof Uint8Array)) {
      throw new TypeError('a derived result must be a Uint8Array');
    }
    this.#misses += 1;
    this.#missBytes += computed.byteLength;
    const bytes = copyBytes(computed);
    if (bytes.byteLength <= this.#maxEntry) {
      this.#counters.evictions += this.#memory.set(id, bytes);
      this.#disk?.write(id, bytes);
    }
    return bytes;
  }
}

/**
 * The entry id of a derived key: a hash over every part of it, so two keys
 * share an entry only if they are the same key, and no partition name
 * appears in the cache directory.
 */
export function derivedId(key: DerivedKey): string {
  if (
    key === null ||
    typeof key !== 'object' ||
    typeof key.partition !== 'string' ||
    key.partition === '' ||
    key.deriver === null ||
    typeof key.deriver !== 'object' ||
    typeof key.deriver.name !== 'string' ||
    key.deriver.name === '' ||
    !Number.isSafeInteger(key.deriver.version) ||
    key.deriver.version < 0 ||
    !Array.isArray(key.inputs) ||
    key.inputs.length > MAX_INPUTS ||
    key.inputs.some(
      (input) => typeof input !== 'string' || !CONTENT_ADDRESS.test(input)
    ) ||
    (key.params !== undefined && typeof key.params !== 'string')
  ) {
    throw new CacheError(
      'malformed',
      'a derived key is a partition, a deriver name and version, content-address inputs and optional string params'
    );
  }
  return bytesToHex(
    blake3(
      new TextEncoder().encode(
        JSON.stringify([
          'thaddeus.cache.derived.v1',
          key.partition,
          key.deriver.name,
          key.deriver.version,
          key.inputs,
          key.params ?? null,
        ])
      )
    )
  );
}
