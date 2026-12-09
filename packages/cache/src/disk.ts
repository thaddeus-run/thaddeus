import { bytesToHex, hexToBytes } from '@noble/hashes/utils';
import {
  link,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';

import { type CacheCipher, FINGERPRINT_BYTES } from './cipher';
import { CacheError } from './errors';
import { copyBytes } from './lru';

// One cache directory: a file per entry, sealed under the host's cache key,
// written whole through a staging file and a rename, and bounded in bytes by
// evicting the least recently used files first.
//
// <dir>/lock               the owner's process id
// <dir>/v1/staging/        writes in flight; whatever is left is torn
// <dir>/v1/<ab>/<entry>    one entry, named by its 64-hex entry id
//
// A file is a 64-byte header and the sealed payload:
//   0..4    THC1
//   4       kind: 1 object, 2 derived
//   5..8    zero
//   8..24   the cipher's fingerprint
//   24..56  the entry id
//   56..64  the sealed payload's length, big-endian
// Bytes 0..56 are bound into the seal, so a file moved under another entry's
// name, or relabelled as another kind, does not open.

export const HEADER_BYTES = 64;
const BOUND_BYTES = 56;
const MAGIC = [0x54, 0x48, 0x43, 0x31];
const ENTRY_ID = /^[0-9a-f]{64}$/;
const SHARD = /^[0-9a-f]{2}$/;

// The most payload bytes waiting to be written at once. A write past it is
// dropped, so a burst of misses cannot hold more than this outside the
// memory budget; the entry is written on a later miss.
export const WRITE_QUEUE_BYTES: number = 64 * 1024 * 1024;

// Directories this process has open, by real path, so a lock naming this
// process's own id is told apart: live when the directory is open here under
// any spelling, left by an earlier run when not, as after a container restart
// that reuses the id.
const openHere = new Set<string>();

export type EntryKind = 1 | 2;
export const OBJECT_KIND: EntryKind = 1;
export const DERIVED_KIND: EntryKind = 2;

/** What a disk tier counts, shared with the cache that owns it. */
export interface DiskCounters {
  corrupt: number;
  stale: number;
  recovered: number;
  errors: number;
  evictions: number;
}

export function newCounters(): DiskCounters {
  return { corrupt: 0, stale: 0, recovered: 0, errors: 0, evictions: 0 };
}

export interface DiskOptions {
  /** The cache directory. One process owns it at a time. */
  readonly dir: string;
  /** The most bytes of entry files, headers included, kept on disk. */
  readonly maxBytes: number;
  readonly cipher: CacheCipher;
}

interface WriteJob {
  cancelled: boolean;
  done: Promise<void>;
}

export class DiskTier {
  readonly #dir: string;
  // The directory's real path, set at open: what `openHere` holds.
  #real = '';
  readonly #root: string;
  readonly #staging: string;
  readonly #max: number;
  readonly #cipher: CacheCipher;
  readonly #kind: EntryKind;
  readonly #counters: DiskCounters;
  // Entry id to file size, least recently used first.
  readonly #index = new Map<string, number>();
  // The write of each entry still running and not cancelled.
  readonly #writes = new Map<string, WriteJob>();
  // Every write still running, cancelled or not, for flush.
  readonly #running = new Set<Promise<void>>();
  // The last cancelled write of each entry still running. A new write of
  // the entry starts after it, so the cancelled one never touches its file.
  readonly #retiring = new Map<string, Promise<void>>();
  #queued = 0;
  #used = 0;
  #reserved = 0;
  #closed = false;
  #closing: Promise<void> | undefined;

  private constructor(
    options: DiskOptions,
    kind: EntryKind,
    counters: DiskCounters
  ) {
    this.#dir = options.dir;
    this.#root = join(options.dir, 'v1');
    this.#staging = join(this.#root, 'staging');
    this.#max = options.maxBytes;
    this.#cipher = options.cipher;
    this.#kind = kind;
    this.#counters = counters;
  }

  /**
   * Takes the directory's lock, deletes what torn writes left in staging,
   * indexes the entry files by modification time, and evicts the oldest
   * until the directory is within its budget.
   */
  static async open(
    options: DiskOptions,
    kind: EntryKind,
    counters: DiskCounters
  ): Promise<DiskTier> {
    if (typeof options.dir !== 'string' || options.dir === '') {
      throw new CacheError('malformed', 'a disk tier needs a directory');
    }
    checkBudget('disk maxBytes', options.maxBytes);
    const cipher = options.cipher as Partial<CacheCipher> | undefined;
    if (
      cipher === undefined ||
      !(cipher.fingerprint instanceof Uint8Array) ||
      cipher.fingerprint.length !== FINGERPRINT_BYTES ||
      typeof cipher.seal !== 'function' ||
      typeof cipher.open !== 'function'
    ) {
      throw new CacheError(
        'malformed',
        'a disk tier needs a cipher with a 16-byte fingerprint'
      );
    }
    const tier = new DiskTier(options, kind, counters);
    await mkdir(tier.#staging, { recursive: true });
    tier.#real = await realpath(tier.#dir);
    // Claimed before the first await, so two opens in this process cannot
    // both pass.
    if (openHere.has(tier.#real)) {
      throw new CacheError(
        'locked',
        `this process already has the cache directory ${tier.#dir} open`
      );
    }
    openHere.add(tier.#real);
    try {
      await takeLock(tier.#dir);
    } catch (error) {
      openHere.delete(tier.#real);
      throw error;
    }
    try {
      await tier.#recover();
    } catch (error) {
      openHere.delete(tier.#real);
      await rm(join(tier.#dir, 'lock'), { force: true });
      throw error;
    }
    return tier;
  }

  /** Bytes of entry files on disk now. */
  get bytes(): number {
    return this.#used;
  }

  get entries(): number {
    return this.#index.size;
  }

  /**
   * The entry's payload, or undefined when the directory does not hold a
   * whole, genuine copy. A file that fails a check is deleted. Never throws:
   * an I/O error counts in `errors` and reads as a miss.
   */
  async read(id: string): Promise<Uint8Array | undefined> {
    if (!this.#index.has(id)) return undefined;
    const path = this.#path(id);
    let file: Uint8Array;
    try {
      file = await readFile(path);
    } catch (error) {
      if (codeOf(error) === 'ENOENT') this.#forget(id);
      else this.#counters.errors += 1;
      return undefined;
    }
    const opened = await this.#decode(id, file);
    if (typeof opened === 'string') {
      this.#counters[opened] += 1;
      await this.delete(id);
      return undefined;
    }
    const size = this.#index.get(id);
    if (size !== undefined) {
      this.#index.delete(id);
      this.#index.set(id, size);
    }
    // Recency for the next open, which orders entries by this time.
    const now = new Date();
    void utimes(path, now, now).catch(() => undefined);
    // A cipher may hand back a view of memory it keeps; own a copy.
    return copyBytes(opened);
  }

  /**
   * Starts writing an entry in the background. `flush` waits for it. An
   * entry already on disk or being written is left alone: entries are
   * immutable, so a second write would hold the same bytes.
   */
  write(id: string, payload: Uint8Array): void {
    if (this.#closed || this.#index.has(id) || this.#writes.has(id)) return;
    const queued = payload.byteLength;
    // One entry larger than the cap is still written when nothing waits.
    if (this.#queued > 0 && this.#queued + queued > WRITE_QUEUE_BYTES) return;
    this.#queued += queued;
    const job: WriteJob = { cancelled: false, done: Promise.resolve() };
    const before = this.#retiring.get(id) ?? Promise.resolve();
    job.done = before
      .then(() => this.#write(id, payload, job))
      .catch(() => {
        this.#counters.errors += 1;
      })
      .then(() => {
        this.#queued -= queued;
        this.#running.delete(job.done);
        if (this.#writes.get(id) === job) this.#writes.delete(id);
        if (this.#retiring.get(id) === job.done) this.#retiring.delete(id);
      });
    this.#writes.set(id, job);
    this.#running.add(job.done);
  }

  /**
   * Removes an entry, and stops a write of it that has not finished. A fresh
   * write of the entry may be started at once; it runs after the stopped one
   * ends.
   */
  async delete(id: string): Promise<void> {
    const job = this.#writes.get(id);
    if (job !== undefined) {
      job.cancelled = true;
      this.#writes.delete(id);
      this.#retiring.set(id, job.done);
    }
    this.#forget(id);
    await rm(this.#path(id), { force: true }).catch(() => {
      this.#counters.errors += 1;
    });
  }

  /** Waits for every write started so far. */
  async flush(): Promise<void> {
    await Promise.all([...this.#running]);
  }

  /**
   * Waits for writes in flight and releases the directory. Every call gets
   * the same close, so the lock is removed once.
   */
  close(): Promise<void> {
    this.#closing ??= (async () => {
      // Writes already started finish; none start after this.
      await this.flush();
      this.#closed = true;
      await this.flush();
      await rm(join(this.#dir, 'lock'), { force: true });
      openHere.delete(this.#real);
    })();
    return this.#closing;
  }

  async #write(id: string, payload: Uint8Array, job: WriteJob): Promise<void> {
    const header = this.#header(id, 0);
    const sealed = await this.#cipher.seal(
      payload,
      header.subarray(0, BOUND_BYTES)
    );
    const size = HEADER_BYTES + sealed.byteLength;
    // Room is reserved before the write starts, and a write that the
    // reservations of writes already running leave no room for is dropped,
    // so writes in flight together never pass the budget.
    if (job.cancelled || this.#reserved + size > this.#max) return;
    new DataView(header.buffer).setBigUint64(56, BigInt(sealed.byteLength));
    this.#reserved += size;
    const tmp = join(
      this.#staging,
      `${id}.${bytesToHex(crypto.getRandomValues(new Uint8Array(8)))}`
    );
    try {
      // A victim whose file could not be removed is still on disk: it goes
      // back into the index and the budget, and if this write no longer
      // fits it is dropped.
      const stuck = (
        await Promise.all(
          this.#evictFor().map(async ([victim, bytes]) => {
            try {
              await rm(this.#path(victim), { force: true });
              return [];
            } catch {
              return [[victim, bytes] as const];
            }
          })
        )
      ).flat();
      for (const [victim, bytes] of stuck) {
        this.#counters.errors += 1;
        this.#index.set(victim, bytes);
        this.#used += bytes;
      }
      if (this.#used + this.#reserved > this.#max) return;
      await mkdir(join(this.#root, id.slice(0, 2)), { recursive: true });
      const file = new Uint8Array(size);
      file.set(header, 0);
      file.set(sealed, HEADER_BYTES);
      await writeFile(tmp, file);
      if (job.cancelled) {
        await rm(tmp, { force: true });
        return;
      }
      await rename(tmp, this.#path(id));
      if (job.cancelled) {
        // No newer write of the entry runs until this one ends.
        await rm(this.#path(id), { force: true });
        return;
      }
      this.#index.set(id, size);
      this.#used += size;
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    } finally {
      this.#reserved -= size;
    }
  }

  // Drops the least recently used entries from the index until what is on
  // disk and being written fits, and returns them for deletion.
  #evictFor(): (readonly [string, number])[] {
    const victims: (readonly [string, number])[] = [];
    for (const [id, size] of this.#index) {
      if (this.#used + this.#reserved <= this.#max) break;
      this.#index.delete(id);
      this.#used -= size;
      this.#counters.evictions += 1;
      victims.push([id, size]);
    }
    return victims;
  }

  #forget(id: string): void {
    const size = this.#index.get(id);
    if (size === undefined) return;
    this.#index.delete(id);
    this.#used -= size;
  }

  async #recover(): Promise<void> {
    for (const name of await readdir(this.#staging)) {
      await rm(join(this.#staging, name), { force: true, recursive: true });
      this.#counters.recovered += 1;
    }
    const found: { id: string; size: number; at: number }[] = [];
    for (const shard of await readdir(this.#root)) {
      if (!SHARD.test(shard)) continue;
      for (const name of await readdir(join(this.#root, shard))) {
        if (!ENTRY_ID.test(name) || !name.startsWith(shard)) continue;
        const info = await stat(join(this.#root, shard, name)).catch(
          () => undefined
        );
        if (info === undefined || !info.isFile()) continue;
        found.push({ id: name, size: info.size, at: info.mtimeMs });
      }
    }
    found.sort((a, b) => (a.at !== b.at ? a.at - b.at : a.id < b.id ? -1 : 1));
    for (const entry of found) {
      this.#index.set(entry.id, entry.size);
      this.#used += entry.size;
    }
    await Promise.all(
      this.#evictFor().map(([id]) => rm(this.#path(id), { force: true }))
    );
  }

  #header(id: string, length: number): Uint8Array {
    const header = new Uint8Array(HEADER_BYTES);
    header.set(MAGIC, 0);
    header[4] = this.#kind;
    header.set(this.#cipher.fingerprint, 8);
    header.set(hexToBytes(id), 24);
    new DataView(header.buffer).setBigUint64(56, BigInt(length));
    return header;
  }

  // The payload of a file read for `id`, or why it cannot be trusted:
  // 'stale' when another cache key sealed it, 'corrupt' for anything else.
  async #decode(
    id: string,
    file: Uint8Array
  ): Promise<Uint8Array | 'corrupt' | 'stale'> {
    if (file.byteLength < HEADER_BYTES) return 'corrupt';
    const expected = this.#header(id, file.byteLength - HEADER_BYTES);
    for (let i = 0; i < 8; i += 1) {
      if (file[i] !== expected[i]) return 'corrupt';
    }
    for (let i = 8; i < 24; i += 1) {
      if (file[i] !== expected[i]) return 'stale';
    }
    for (let i = 24; i < HEADER_BYTES; i += 1) {
      if (file[i] !== expected[i]) return 'corrupt';
    }
    try {
      return await this.#cipher.open(
        file.subarray(HEADER_BYTES),
        file.subarray(0, BOUND_BYTES)
      );
    } catch {
      return 'corrupt';
    }
  }

  #path(id: string): string {
    return join(this.#root, id.slice(0, 2), id);
  }
}

/** Refuses a byte budget that is not a non-negative safe integer. */
export function checkBudget(what: string, value: unknown): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new CacheError(
      'malformed',
      `${what} must be a non-negative safe integer`
    );
  }
}

// Creates <dir>/lock holding this process's id. The id is written to a
// staging file first and linked into place, so a lock is never seen empty. A
// lock whose process is gone is taken over, and so is one naming this
// process, which `open` has already checked does not have the directory
// open: an earlier run left it, as after a container restart that reuses the
// id. A live one refuses with `locked`. Two processes taking over one stale
// lock at the same instant can both succeed, and process ids are per pid
// namespace, so the lock guards against a second server started by mistake on
// one host, not against a planned race or two containers sharing one volume.
async function takeLock(dir: string): Promise<void> {
  const path = join(dir, 'lock');
  const mine = join(
    dir,
    `lock.${process.pid}.${bytesToHex(crypto.getRandomValues(new Uint8Array(8)))}`
  );
  await writeFile(mine, `${process.pid}\n`);
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await link(mine, path);
        return;
      } catch (error) {
        if (codeOf(error) !== 'EEXIST') throw error;
      }
      const holder = Number.parseInt(
        await readFile(path, 'utf8').catch(() => ''),
        10
      );
      const live =
        holder !== process.pid &&
        Number.isSafeInteger(holder) &&
        holder > 0 &&
        alive(holder);
      if (live) {
        throw new CacheError(
          'locked',
          `process ${holder} owns the cache directory ${dir}`
        );
      }
      await rm(path, { force: true });
    }
    throw new CacheError('locked', `could not take the lock in ${dir}`);
  } finally {
    await rm(mine, { force: true });
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return codeOf(error) === 'EPERM';
  }
}

function codeOf(error: unknown): string | undefined {
  return (error as { code?: string } | null)?.code;
}
