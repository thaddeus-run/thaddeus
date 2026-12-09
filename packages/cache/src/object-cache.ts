import { blake3 } from '@noble/hashes/blake3';
import { bytesToHex } from '@noble/hashes/utils';

import {
  checkBudget,
  type DiskCounters,
  type DiskOptions,
  DiskTier,
  newCounters,
  OBJECT_KIND,
} from './disk';
import { CacheError } from './errors';
import { ByteLru, copyBytes } from './lru';

/**
 * Where an object cache's bytes come from and what it may keep. `source`
 * reads the origin, normally the durable backend. `verify` says whether
 * bytes are the immutable object `name` names: a content address that
 * hashes to them, or a record that names itself. The cache keeps nothing
 * `verify` refuses, so a mutable record can never be cached by mistake.
 */
export interface ObjectCacheOptions {
  readonly source: (name: string) => Promise<Uint8Array | undefined>;
  readonly verify: (name: string, bytes: Uint8Array) => boolean;
  /** Memory budget in bytes. Default 64 MiB; 0 turns the tier off. */
  readonly memoryBytes?: number;
  /** Objects larger than this are returned and not kept. Default 64 MiB. */
  readonly maxObjectBytes?: number;
  /** A directory that keeps entries across restarts, sealed by `cipher`. */
  readonly disk?: DiskOptions;
}

/** What a cache has done since it opened. */
export interface CacheStats {
  /** Answers from memory. */
  readonly memoryHits: number;
  /** Answers from the disk tier. */
  readonly diskHits: number;
  /** Calls to the origin (object cache) or to compute (derived cache). */
  readonly misses: number;
  /** Bytes the origin returned or compute produced. */
  readonly missBytes: number;
  /** Calls that joined a fill another call had started. */
  readonly joined: number;
  /** Origin answers `verify` refused. Nothing was kept for them. */
  readonly unverified: number;
  /** Entries dropped from memory or disk to stay within a budget. */
  readonly evictions: number;
  /** Disk entries that failed a check and were deleted. */
  readonly corrupt: number;
  /** Disk entries sealed under another cache key and deleted. */
  readonly stale: number;
  /** Torn writes found in staging at open and deleted. */
  readonly recovered: number;
  /** Disk reads or writes that failed and were skipped. */
  readonly errors: number;
  readonly memoryBytes: number;
  readonly diskBytes: number;
  readonly diskEntries: number;
}

export const DEFAULT_MEMORY_BYTES: number = 64 * 1024 * 1024;
export const DEFAULT_MAX_OBJECT_BYTES: number = 64 * 1024 * 1024;

interface Fill {
  readonly promise: Promise<Uint8Array | undefined>;
}

/**
 * A read-through cache for immutable objects, shared by every workspace,
 * agent and credential on one node. A name is fetched from the origin once
 * however many callers ask for it at the same time, checked by `verify`,
 * and kept in memory and on disk within their byte budgets. Callers check
 * authorization before they ask, and decrypt after: the cache holds the
 * bytes as stored and never a key.
 */
export class ObjectCache {
  readonly #source: ObjectCacheOptions['source'];
  readonly #verify: ObjectCacheOptions['verify'];
  readonly #maxObject: number;
  readonly #memory: ByteLru;
  readonly #disk: DiskTier | undefined;
  readonly #fills = new Map<string, Fill>();
  readonly #counters: DiskCounters;
  #memoryHits = 0;
  #diskHits = 0;
  #misses = 0;
  #missBytes = 0;
  #joined = 0;
  #unverified = 0;

  private constructor(
    options: ObjectCacheOptions,
    memoryBytes: number,
    maxObject: number,
    disk: DiskTier | undefined,
    counters: DiskCounters
  ) {
    this.#source = options.source;
    this.#verify = options.verify;
    this.#memory = new ByteLru(memoryBytes);
    this.#maxObject = maxObject;
    this.#disk = disk;
    this.#counters = counters;
  }

  static async open(options: ObjectCacheOptions): Promise<ObjectCache> {
    if (
      typeof options.source !== 'function' ||
      typeof options.verify !== 'function'
    ) {
      throw new CacheError(
        'malformed',
        'an object cache needs a source and a verify function'
      );
    }
    const memoryBytes = options.memoryBytes ?? DEFAULT_MEMORY_BYTES;
    const maxObject = options.maxObjectBytes ?? DEFAULT_MAX_OBJECT_BYTES;
    checkBudget('memoryBytes', memoryBytes);
    checkBudget('maxObjectBytes', maxObject);
    const counters = newCounters();
    const disk =
      options.disk === undefined
        ? undefined
        : await DiskTier.open(options.disk, OBJECT_KIND, counters);
    return new ObjectCache(options, memoryBytes, maxObject, disk, counters);
  }

  /**
   * The object's bytes, from memory, from disk, or from the origin, as a
   * copy the caller owns. Undefined when the origin does not have it; that
   * answer is not kept, since the object may be written later. Throws
   * `unverified` when the origin's bytes are not the named object, and the
   * origin's own error when it fails.
   */
  async get(name: string): Promise<Uint8Array | undefined> {
    if (typeof name !== 'string' || name === '') {
      throw new CacheError('malformed', 'an object name is a non-empty string');
    }
    const hit = this.#memory.get(name);
    if (hit !== undefined) {
      this.#memoryHits += 1;
      return copyBytes(hit);
    }
    let fill = this.#fills.get(name);
    if (fill === undefined) {
      const created: Fill = { promise: this.#fill(name, () => created) };
      fill = created;
      this.#fills.set(name, fill);
      const clear = () => {
        if (this.#fills.get(name) === created) this.#fills.delete(name);
      };
      fill.promise.then(clear, clear);
    } else {
      this.#joined += 1;
    }
    const bytes = await fill.promise;
    return bytes === undefined ? undefined : copyBytes(bytes);
  }

  /**
   * Drops `name` from memory and disk, and keeps a fill already running for
   * it from storing what it fetched. A caller that found the cached bytes
   * unusable, such as content that no longer decrypts, evicts them and
   * reads again.
   */
  async evict(name: string): Promise<void> {
    this.#fills.delete(name);
    this.#memory.delete(name);
    await this.#disk?.delete(entryId(name));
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
      unverified: this.#unverified,
      ...this.#counters,
      memoryBytes: this.#memory.bytes,
      diskBytes: this.#disk?.bytes ?? 0,
      diskEntries: this.#disk?.entries ?? 0,
    };
  }

  // One fetch of `name`: disk, then the origin. `current` says whether this
  // fill is still the one for the name, so a fill that `evict` overtook
  // returns its bytes to its waiters without keeping them.
  async #fill(
    name: string,
    current: () => Fill
  ): Promise<Uint8Array | undefined> {
    const id = entryId(name);
    const stored = await this.#disk?.read(id);
    if (stored !== undefined) {
      if (this.#accepts(name, stored)) {
        this.#diskHits += 1;
        if (stored.byteLength > this.#maxObject) {
          // Kept under a larger limit than this cache now has.
          await this.#disk?.delete(id);
        } else if (this.#fills.get(name) === current()) {
          this.#counters.evictions += this.#memory.set(name, stored);
        }
        return stored;
      }
      // Sealed by this cache yet not the object: corrupt.
      this.#counters.corrupt += 1;
      await this.#disk?.delete(id);
    }
    const fetched = await this.#source(name);
    this.#misses += 1;
    if (fetched === undefined) return undefined;
    if (!(fetched instanceof Uint8Array)) {
      throw new TypeError(`the source returned a non-byte value for ${name}`);
    }
    this.#missBytes += fetched.byteLength;
    const bytes = copyBytes(fetched);
    if (!this.#accepts(name, bytes)) {
      this.#unverified += 1;
      throw new CacheError(
        'unverified',
        `the origin's bytes for ${name} are not that object`
      );
    }
    if (
      bytes.byteLength <= this.#maxObject &&
      this.#fills.get(name) === current()
    ) {
      this.#counters.evictions += this.#memory.set(name, bytes);
      this.#disk?.write(id, bytes);
    }
    return bytes;
  }

  #accepts(name: string, bytes: Uint8Array): boolean {
    try {
      return this.#verify(name, bytes) === true;
    } catch {
      return false;
    }
  }
}

// The file name an object is kept under: a hash, so no tenant, repository
// or path appears in the cache directory.
function entryId(name: string): string {
  return bytesToHex(
    blake3(new TextEncoder().encode(`thaddeus.cache.object.v1\0${name}`))
  );
}
