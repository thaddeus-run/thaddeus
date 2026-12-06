import {
  assertScanBudget,
  type Backend,
  BackendError,
  type ConditionalBackend,
  type ConsumeNonceInput,
  type ConsumeNonceResult,
  type ExpectedValue,
  MAX_REPLAY_NONCE_CAPACITY,
  type PutIfResult,
  type ReplayNonceBackend,
  type VersionedValue,
} from '@thaddeus.run/store';
import type { BackendScan } from '@thaddeus.run/store';
import { createHash } from 'node:crypto';
import type { Dir } from 'node:fs';
import {
  access,
  link,
  mkdir,
  opendir,
  readFile,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import {
  consumeNonceState,
  type NonceExpiration,
  pushExpiration,
  validateConsumeNonceInput,
} from './replay';

// Process-local monotonic counter — used to make temp-file names unique within
// a single process, preventing same-key concurrent puts from clobbering each
// other's temp file.
let tmpSeq = 0;

const REPLAY_NONCE_DIRECTORY = '.replay-nonces-v1';
const REPLAY_NONCE_STAGING_DIRECTORY = '.staging';
const REPLAY_NONCE_RECORD_VERSION = 'thaddeus-replay-nonce-v1';

interface ReplayNonceRecord {
  readonly v: typeof REPLAY_NONCE_RECORD_VERSION;
  readonly expiresAt: number;
}

interface ReplayNonceIndex {
  readonly byKey: Map<string, number>;
  readonly expirations: NonceExpiration[];
}

// What every FileBackend over one root shares in this process: nonce
// serialization and index, and one queue per key that orders that key's writes.
interface RootCoordinator {
  readonly activeStagingFiles: Set<string>;
  index?: ReplayNonceIndex;
  queue: Promise<void>;
  readonly keyQueues: Map<string, Promise<void>>;
}

const rootCoordinators = new Map<string, RootCoordinator>();

/** Shares one coordinator across FileBackend instances over the same root. */
function rootCoordinator(root: string): RootCoordinator {
  const key = resolve(root);
  let coordinator = rootCoordinators.get(key);
  if (coordinator === undefined) {
    coordinator = {
      activeStagingFiles: new Set(),
      queue: Promise.resolve(),
      keyQueues: new Map(),
    };
    rootCoordinators.set(key, coordinator);
  }
  return coordinator;
}

// A version is the SHA-256 of the stored bytes, so it survives a restart and
// needs no extra file. Two writes of the same bytes share a version.
function versionOf(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

// Codes for a transient lock on the rename destination (a virus scanner or the
// Windows Search indexer momentarily holding the file) — worth retrying. A
// non-transient error (ENOSPC, EROFS, …) is not retried.
const TRANSIENT_RENAME_ERRORS = new Set([
  'EPERM',
  'EACCES',
  'EBUSY',
  'ENOTEMPTY',
]);

// Rename `from` → `to`, retrying on a transient lock. On Windows `rename` over a
// live destination fails intermittently with EPERM/EBUSY while another process
// briefly holds it; a short backoff clears it. Atomicity is preserved — this is
// still a single rename, we just tolerate the lock. On final failure the temp
// file is cleaned up so `.staging/` never accumulates orphans.
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (
        attempt >= 10 ||
        code === undefined ||
        !TRANSIENT_RENAME_ERRORS.has(code)
      ) {
        await unlink(from).catch(() => {});
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
    }
  }
}

// Generic records use 256 hash shards. Legacy flat records remain readable;
// overwrites migrate them lazily. Staging and nonce internals stay invisible.
//
// Conditional writes are atomic between FileBackend instances in one process:
// every write to a key waits its turn in that key's queue. Another process
// over the same root does not share the queue, so the domain is 'process'.
export class FileBackend
  implements Backend, ConditionalBackend, ReplayNonceBackend
{
  readonly conditionalWrites = 'process' as const;
  readonly #root: string;
  readonly #coordinator: RootCoordinator;

  get coordinationDomain(): object {
    return this.#coordinator;
  }

  constructor(root: string) {
    this.#root = root;
    this.#coordinator = rootCoordinator(root);
  }

  /** Atomically replaces the bytes stored for a generic backend key. */
  async put(key: string, bytes: Uint8Array): Promise<void> {
    await this.#inTurn(key, async () => {
      await mkdir(this.#root, { recursive: true });
      const staging = join(this.#root, '.staging');
      await mkdir(staging, { recursive: true });
      const tmp = join(staging, `${process.pid}-${tmpSeq++}`);
      try {
        await mkdir(dirname(this.#path(key)), { recursive: true });
        await writeFile(tmp, bytes);
        await renameWithRetry(tmp, this.#path(key));
        await this.#unlink(this.#legacyPath(key));
      } finally {
        await unlink(tmp).catch(() => {});
      }
    });
  }

  /**
   * Atomically creates a generic key without replacing an existing record.
   * A hard link publishes the fully written staging file in one operation,
   * which also keeps creation atomic between processes.
   */
  async putIfAbsent(key: string, bytes: Uint8Array): Promise<boolean> {
    return this.#inTurn(key, () => this.#create(key, bytes));
  }

  /** Reads a key's bytes with their SHA-256 as the version. */
  async getVersioned(key: string): Promise<VersionedValue | undefined> {
    const bytes = await this.get(key);
    return bytes === undefined
      ? undefined
      : { bytes, version: versionOf(bytes) };
  }

  /**
   * Writes only when the key is absent or still holds the bytes the expected
   * version was read with. A failure before the new file is in place throws
   * BackendError 'unavailable' and leaves the old value.
   */
  async putIf(
    key: string,
    bytes: Uint8Array,
    expected: ExpectedValue
  ): Promise<PutIfResult> {
    return this.#inTurn(key, async () => {
      if ('absent' in expected) {
        let created: boolean;
        try {
          created = await this.#create(key, bytes);
        } catch (error) {
          throw unavailable(key, error);
        }
        return created
          ? { status: 'written', version: versionOf(bytes) }
          : { status: 'conflict' };
      }
      let current: Uint8Array | undefined;
      try {
        current = await this.get(key);
      } catch (error) {
        throw unavailable(key, error);
      }
      if (current === undefined || versionOf(current) !== expected.version) {
        return { status: 'conflict' };
      }
      let published = false;
      let tmp: string | undefined;
      try {
        await mkdir(this.#root, { recursive: true });
        const staging = join(this.#root, '.staging');
        await mkdir(staging, { recursive: true });
        tmp = join(staging, `${process.pid}-${tmpSeq++}`);
        await mkdir(dirname(this.#path(key)), { recursive: true });
        await writeFile(tmp, bytes);
        await renameWithRetry(tmp, this.#path(key));
        published = true;
        await this.#unlink(this.#legacyPath(key));
      } catch (error) {
        // After the rename the new value is in place, so a later failure
        // leaves the outcome for the caller to read back.
        throw published ? error : unavailable(key, error);
      } finally {
        if (tmp !== undefined) await unlink(tmp).catch(() => {});
      }
      return { status: 'written', version: versionOf(bytes) };
    });
  }

  // Runs one write after every earlier write to the same key in this process
  // has finished, so a conditional write's read and rename see no other
  // write in between. Keys never wait on each other.
  #inTurn<T>(key: string, write: () => Promise<T>): Promise<T> {
    const queues = this.#coordinator.keyQueues;
    const result = (queues.get(key) ?? Promise.resolve()).then(write, write);
    const settled = result.then(
      () => undefined,
      () => undefined
    );
    queues.set(key, settled);
    void settled.then(() => {
      if (queues.get(key) === settled) queues.delete(key);
    });
    return result;
  }

  // Creates the record by hard-linking a fully written staging file into
  // place; the link fails with EEXIST when the key already exists.
  async #create(key: string, bytes: Uint8Array): Promise<boolean> {
    await mkdir(this.#root, { recursive: true });
    const staging = join(this.#root, '.staging');
    await mkdir(staging, { recursive: true });
    const tmp = join(staging, `${process.pid}-${tmpSeq++}`);
    try {
      if (await this.#exists(this.#legacyPath(key))) return false;
      await mkdir(dirname(this.#path(key)), { recursive: true });
      await writeFile(tmp, bytes);
      await link(tmp, this.#path(key));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        return false;
      }
      throw error;
    } finally {
      await unlink(tmp).catch(() => {});
    }
  }

  /** Reads a defensive byte copy for a generic backend key when present. */
  async get(key: string): Promise<Uint8Array | undefined> {
    try {
      return new Uint8Array(await readFile(this.#path(key)));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        try {
          return new Uint8Array(await readFile(this.#legacyPath(key)));
        } catch (legacyError) {
          if ((legacyError as NodeJS.ErrnoException).code === 'ENOENT')
            return undefined;
          throw legacyError;
        }
      }
      throw err; // a real read error must surface, not look like "absent"
    }
  }

  /** Traverses shards lazily, counting directory entries against the scan budget. */
  async openScan(prefix: string): Promise<BackendScan> {
    const stack: { directory: Dir; path: string; depth: number }[] = [];
    let done = false;
    const open = async (path: string, depth: number): Promise<void> => {
      try {
        stack.push({ directory: await opendir(path), path, depth });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    };
    await open(this.#root, 0);
    const closeDirectory = async (directory: Dir): Promise<void> => {
      try {
        await directory.close();
      } catch {
        /* BackendScan.close is idempotent. */
      }
    };
    const close = async (): Promise<void> => {
      done = true;
      while (stack.length > 0) await closeDirectory(stack.pop()!.directory);
    };
    return {
      read: async (maxEntries) => {
        assertScanBudget(maxEntries);
        const keys: string[] = [];
        if (done) return { keys, done };
        try {
          for (let inspected = 0; inspected < maxEntries; inspected++) {
            const current = stack.at(-1);
            if (current === undefined) {
              done = true;
              break;
            }
            let entry;
            try {
              entry = await current.directory.read();
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
                throw error;
              entry = null;
            }
            if (entry === null) {
              stack.pop();
              await closeDirectory(current.directory);
              continue;
            }
            const name = String(entry.name);
            if (entry.isDirectory()) {
              if (
                (current.depth === 0 && name === '.records-v1') ||
                (current.depth === 1 && /^[0-9a-f]{2}$/.test(name))
              )
                await open(join(current.path, name), current.depth + 1);
              continue;
            }
            if (!entry.isFile() || current.depth === 1) continue;
            let key: string;
            try {
              key = decodeKey(name);
            } catch {
              continue;
            }
            if (!key.startsWith(prefix)) continue;
            if (current.depth === 0 && (await this.#exists(this.#path(key))))
              continue;
            keys.push(key);
          }
          return { keys, done };
        } catch (error) {
          await close();
          throw error;
        }
      },
      close,
    };
  }

  /**
   * Lists generic keys with a prefix while excluding internal directories.
   * Only regular root files are visible through the generic backend contract.
   */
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

  /** Idempotently deletes a generic backend key. */
  async delete(key: string): Promise<void> {
    await this.#inTurn(key, async () => {
      // Remove legacy first so a interrupted delete cannot resurrect stale bytes.
      await this.#unlink(this.#legacyPath(key));
      await this.#unlink(this.#path(key));
    });
  }

  async #unlink(path: string): Promise<void> {
    try {
      await unlink(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  async #exists(path: string): Promise<boolean> {
    try {
      await access(path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  /**
   * Atomically consumes a nonce across FileBackend instances in this process.
   * Distributed coordination remains deferred to P14.
   */
  consumeNonce(input: ConsumeNonceInput): Promise<ConsumeNonceResult> {
    const consume = this.#coordinator.queue.then(() =>
      this.#consumeNonce(input)
    );
    this.#coordinator.queue = consume.then(
      () => undefined,
      () => undefined
    );
    return consume;
  }

  /** Applies the shared state decision and completes its durable file updates. */
  async #consumeNonce(input: ConsumeNonceInput): Promise<ConsumeNonceResult> {
    validateConsumeNonceInput(input);
    const index = await this.#nonceIndexForConsumption();
    const decision = consumeNonceState(index, input);

    try {
      for (const expired of decision.cleaned) {
        try {
          await unlink(join(this.#nonceDirectory(), expired.key));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      if (decision.record === undefined) return decision.result;
      return await this.#persistNonceRecord(decision.record, decision.result);
    } catch (error) {
      // The state machine mutates the cached index first. Rebuild from durable
      // records after any storage failure so memory never outruns persistence.
      this.#coordinator.index = undefined;
      throw error;
    }
  }

  /** Persists an accepted nonce before reporting the consumption as successful. */
  async #persistNonceRecord(
    expiration: NonceExpiration,
    consumed: ConsumeNonceResult
  ): Promise<ConsumeNonceResult> {
    const nonceDir = this.#nonceDirectory();
    const staging = join(nonceDir, REPLAY_NONCE_STAGING_DIRECTORY);
    await mkdir(staging, { recursive: true });
    const tmpName = `${process.pid}-${tmpSeq++}`;
    const tmp = join(staging, tmpName);
    const record: ReplayNonceRecord = {
      v: REPLAY_NONCE_RECORD_VERSION,
      expiresAt: expiration.expiresAt,
    };
    this.#coordinator.activeStagingFiles.add(tmpName);
    try {
      await writeFile(tmp, JSON.stringify(record));
      await link(tmp, join(nonceDir, expiration.key));
      return consumed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      // A coordinator outside this process won the atomic link. Validate its
      // record, invalidate our cache, and fail the envelope closed as a replay.
      await this.#readNonceRecord(
        join(nonceDir, expiration.key),
        expiration.key
      );
      this.#coordinator.index = undefined;
      return {
        status: 'replayed',
        activeCount: consumed.activeCount,
        cleanedCount: consumed.cleanedCount,
      };
    } finally {
      await unlink(tmp).catch(() => {});
      this.#coordinator.activeStagingFiles.delete(tmpName);
    }
  }

  /**
   * Lazily rebuilds the bounded index using streaming directory iteration.
   * This fails before trusting an unbounded set of durable filenames.
   */
  async #nonceIndexForConsumption(): Promise<ReplayNonceIndex> {
    if (this.#coordinator.index !== undefined) {
      return this.#coordinator.index;
    }

    const nonceDir = this.#nonceDirectory();
    await mkdir(nonceDir, { recursive: true });
    await this.#cleanNonceStagingDirectory(nonceDir);
    const byKey = new Map<string, number>();
    const expirations: NonceExpiration[] = [];
    const directory = await opendir(nonceDir);
    for await (const entry of directory) {
      const name = String(entry.name);
      if (name === REPLAY_NONCE_STAGING_DIRECTORY && entry.isDirectory()) {
        continue;
      }
      if (!entry.isFile() || !/^[0-9a-f]{64}$/.test(name)) {
        throw new Error('replay nonce store contains a malformed record');
      }
      if (byKey.size >= MAX_REPLAY_NONCE_CAPACITY) {
        throw new Error('replay nonce store exceeds its hard maximum');
      }
      const record = await this.#readNonceRecord(join(nonceDir, name), name);
      byKey.set(name, record.expiresAt);
      pushExpiration(expirations, { key: name, expiresAt: record.expiresAt });
    }
    this.#coordinator.index = { byKey, expirations };
    return this.#coordinator.index;
  }

  /** Removes abandoned temp records before rebuilding the durable index. */
  async #cleanNonceStagingDirectory(nonceDir: string): Promise<void> {
    const staging = join(nonceDir, REPLAY_NONCE_STAGING_DIRECTORY);
    await mkdir(staging, { recursive: true });
    const directory = await opendir(staging);
    for await (const entry of directory) {
      const name = String(entry.name);
      if (this.#coordinator.activeStagingFiles.has(name)) continue;
      try {
        await unlink(join(staging, name));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }

  /** Reads and validates one versioned durable nonce record. */
  async #readNonceRecord(
    path: string,
    expectedKey: string
  ): Promise<ReplayNonceRecord> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(path, 'utf8'));
    } catch {
      throw new Error('replay nonce store contains a malformed record');
    }
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Object.keys(parsed).sort().join(',') !== 'expiresAt,v' ||
      (parsed as { v?: unknown }).v !== REPLAY_NONCE_RECORD_VERSION ||
      !Number.isSafeInteger((parsed as { expiresAt?: unknown }).expiresAt) ||
      (parsed as { expiresAt: number }).expiresAt < 0 ||
      !/^[0-9a-f]{64}$/.test(expectedKey)
    ) {
      throw new Error('replay nonce store contains a malformed record');
    }
    return parsed as ReplayNonceRecord;
  }

  /** Returns the hidden directory reserved for durable replay nonce records. */
  #nonceDirectory(): string {
    return join(this.#root, REPLAY_NONCE_DIRECTORY);
  }

  #legacyPath(key: string): string {
    return join(this.#root, encodeKey(key));
  }

  #path(key: string): string {
    const shard = createHash('sha256').update(key).digest('hex').slice(0, 2);
    return join(this.#root, '.records-v1', shard, encodeKey(key));
  }
}

// Marks a conditional write that failed before it changed the key.
function unavailable(key: string, cause: unknown): BackendError {
  const reason = cause instanceof Error ? cause.message : String(cause);
  return new BackendError('unavailable', `could not write ${key}: ${reason}`, {
    cause,
  });
}

// Encode an arbitrary key into one safe, flat filename. Uses encodeURIComponent
// which is bijective for all Unicode (including non-ASCII and '/'), and leaves
// common safe chars readable. decodeURIComponent is the exact inverse.
function encodeKey(key: string): string {
  return encodeURIComponent(key);
}

function decodeKey(name: string): string {
  return decodeURIComponent(name);
}
