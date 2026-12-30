import { validateConsumeNonceInput } from '@thaddeus.run/persist';
import {
  type Backend,
  BackendError,
  type BackendScan,
  type ConditionalBackend,
  type ConsumeNonceInput,
  type ConsumeNonceResult,
  type ExpectedValue,
  type PutIfResult,
  type ReplayNonceBackend,
  type VersionedValue,
} from '@thaddeus.run/store';

import type { SealedObjectCache } from './sealed-cache';

// Values up to this size live in the object's SQLite row. Larger ones, which
// are sealed file contents, go to R2 so they never fill the object's storage.
export const INLINE_LIMIT = 32 * 1024;

// A row still points at missing data after retries. A failed R2 request
// instead propagates its transport error so callers can retry later.
export class MissingObjectError extends Error {}

interface Row extends Record<string, SqlStorageValue> {
  v: ArrayBuffer | null;
  r2: string | null;
  // The byte length of the stored value, wherever it lives; null on a row
  // written before the storage count existed.
  n: number | null;
  // The row's version for conditional writes, new on every write; null on a
  // row written by a Worker from before versions (see #versioned).
  t: string | null;
}

/**
 * What one tenant object stores, by the bytes of its values: in total, and
 * per scope, where a scope is a repository's key digest or 'org' for the
 * organization's own records. `sized` is false while rows written before the
 * count existed are still being sized, and the totals are then too low.
 */
export interface StorageUsage {
  sized: boolean;
  bytes: number;
  records: number;
  scopes: { scope: string; bytes: number; records: number }[];
}

/**
 * One slice of the storage check's pass over the rows: the sum of `n` and
 * the number of rows, the real length of the inline values beside the `n`
 * counted for them, and how many rows point at an object in R2. `next` is
 * the key to go on after, or null once the last row is read.
 */
export interface RowsCheck {
  bytes: number;
  records: number;
  inlineBytes: number;
  inlineCounted: number;
  objectRows: number;
  next: string | null;
}

/**
 * One slice of the storage check's pass over the tenant's objects in R2:
 * how many there are and their bytes, and of those the ones no row points
 * at. `next` is R2's cursor for the next slice, or null after the last.
 */
export interface BucketCheck {
  objects: number;
  bytes: number;
  orphans: number;
  orphanBytes: number;
  next: string | null;
}

// The most rows and R2 objects one slice of the storage check reads, so a
// large organization is checked in several calls.
const CHECK_ROWS = 5000;
const CHECK_OBJECTS = 1000;

/**
 * The scope a key's bytes count toward: the repository a key belongs to, by
 * the digest in its third segment, or 'org' for everything that belongs to
 * no repository, such as policy versions and audit records. The migrator
 * files a repository's records under trusted/<tenant>/<digest>/ and
 * migrate/<tenant>/<digest>/.
 */
export function scopeOf(key: string): string {
  const [area, , digest, rest] = key.split('/', 4);
  return (area === 'trusted' || area === 'migrate') &&
    rest !== undefined &&
    digest !== undefined &&
    digest !== ''
    ? digest
    : 'org';
}

/**
 * The trusted service's storage inside one TenantObject: a key to bytes store
 * on the Durable Object's SQLite, with large values in R2 under the tenant's
 * prefix, plus the replay nonce table the authority needs.
 *
 * Every SQL statement is synchronous, and a Durable Object runs one call at a
 * time between awaits, so a read followed by a write without an await between
 * them cannot interleave with another call. That is what makes putIfAbsent,
 * putIf and consumeNonce atomic. Every Worker on every node reaches the same
 * object, so conditional writes are atomic between all of them: 'shared'.
 */
export class DurableBackend
  implements Backend, ConditionalBackend, ReplayNonceBackend
{
  readonly coordinationDomain: object = {};
  readonly conditionalWrites = 'shared' as const;
  readonly #storage: DurableObjectStorage;
  readonly #sql: SqlStorage;
  readonly #bucket: R2Bucket;
  readonly #tenant: string;
  // The key of every `get` since `watchReads`, for the /__test/backend
  // hook; undefined, and nothing noted, unless a test is watching.
  #reads: string[] | undefined;
  // Whether this instance has made sure the kv_r2 index exists (see
  // checkBucket).
  #r2Index = false;
  // Test hook: while true, putIf fails after its upload to R2 and before its
  // row changes, as a crash between the two would (see testBreakWrites).
  #brokenWrites = false;
  // Optional sealed-object cache for immutable R2 records behind authorization.
  #sealedCache: SealedObjectCache | undefined;

  constructor(storage: DurableObjectStorage, bucket: R2Bucket, tenant: string) {
    this.#storage = storage;
    this.#sql = storage.sql;
    this.#bucket = bucket;
    this.#tenant = tenant;
    // kv.v holds the bytes of a small value. For a large one it is null and
    // r2 names the R2 object that holds them.
    this.#sql.exec(
      'CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v BLOB, r2 TEXT) WITHOUT ROWID'
    );
    this.#sql.exec(
      'CREATE TABLE IF NOT EXISTS nonce (k TEXT PRIMARY KEY, expires_at INTEGER NOT NULL) WITHOUT ROWID'
    );
    this.#sql.exec(
      'CREATE INDEX IF NOT EXISTS nonce_exp ON nonce (expires_at)'
    );
    // kv.n is the byte length of the stored value, wherever it lives. SQLite
    // has no ADD COLUMN IF NOT EXISTS, so the table's columns say whether an
    // object made before the count still needs it.
    const columns = this.#sql
      .exec<{ name: string }>('PRAGMA table_info(kv)')
      .toArray()
      .map((c) => c.name);
    if (!columns.includes('n')) {
      this.#sql.exec('ALTER TABLE kv ADD COLUMN n INTEGER');
    }
    // kv.t is the version a conditional write names. Rows from before it
    // get one the first time getVersioned reads them.
    if (!columns.includes('t')) {
      this.#sql.exec('ALTER TABLE kv ADD COLUMN t TEXT');
    }
    // usage holds the totals per scope (see scopeOf). usage_meta holds
    // markers about them: `sized` once every row is counted, `cursor`, the
    // last key the sizing scan counted while it runs, and `manual`, which a
    // test sets to drive the scan itself (see testUnsize).
    this.#sql.exec(
      'CREATE TABLE IF NOT EXISTS usage (scope TEXT PRIMARY KEY, bytes INTEGER NOT NULL, records INTEGER NOT NULL) WITHOUT ROWID'
    );
    this.#sql.exec(
      'CREATE TABLE IF NOT EXISTS usage_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID'
    );
    // The rows that still need a size, so finding one reads one index entry.
    // It is empty once sizing is done.
    this.#sql.exec(
      'CREATE INDEX IF NOT EXISTS kv_unsized ON kv (k) WHERE n IS NULL'
    );
    this.#storage.transactionSync(() => {
      // An object with no rows has nothing to size.
      if (this.#sql.exec('SELECT 1 FROM kv LIMIT 1').toArray().length === 0) {
        this.#setMeta('sized', '1');
      }
      if (this.#staleTotals()) this.#clearTotals();
    });
  }

  // Forgets the totals and where the sizing scan got to, so the scan counts
  // every row again from the first key. Rows keep their `n`. Callers run it
  // in a transaction.
  #clearTotals(): void {
    this.#sql.exec('DELETE FROM usage');
    this.#sql.exec("DELETE FROM usage_meta WHERE k IN ('sized', 'cursor')");
  }

  // The row and its scope's totals change in one synchronous transaction,
  // which a Durable Object commits whole, so no eviction can come between
  // them. A large value is in R2 before its row, and a replaced one leaves
  // R2 after.
  async put(key: string, bytes: Uint8Array): Promise<void> {
    const r2 = await this.#stage(bytes);
    await this.#failIfBroken(r2);
    const before = this.#storage.transactionSync(() => {
      const old = this.#row(key);
      this.#sql.exec(
        'INSERT OR REPLACE INTO kv (k, v, r2, n, t) VALUES (?, ?, ?, ?, ?)',
        key,
        r2 === null ? copy(bytes) : null,
        r2,
        bytes.byteLength,
        crypto.randomUUID()
      );
      this.#add(
        key,
        bytes.byteLength - (old?.n ?? 0),
        old === undefined ? 1 : 0
      );
      return old;
    });
    if (before?.r2 != null) await this.#bucket.delete(before.r2);
  }

  async putIfAbsent(key: string, bytes: Uint8Array): Promise<boolean> {
    const r2 = await this.#stage(bytes);
    await this.#failIfBroken(r2);
    const created = this.#storage.transactionSync(() => {
      const cursor = this.#sql.exec(
        'INSERT OR IGNORE INTO kv (k, v, r2, n, t) VALUES (?, ?, ?, ?, ?)',
        key,
        r2 === null ? copy(bytes) : null,
        r2,
        bytes.byteLength,
        crypto.randomUUID()
      );
      if (cursor.rowsWritten === 0) return false;
      this.#add(key, bytes.byteLength, 1);
      return true;
    });
    if (!created && r2 !== null) await this.#bucket.delete(r2);
    return created;
  }

  /**
   * Writes only when the key is absent or its row still has the expected
   * version. The check and the write run in one synchronous transaction, so
   * no other call comes between them. A large value goes to R2 first, as in
   * put; a failure before the row changes throws BackendError 'unavailable'
   * and removes that upload.
   */
  async putIf(
    key: string,
    bytes: Uint8Array,
    expected: ExpectedValue
  ): Promise<PutIfResult> {
    let r2: string | null;
    try {
      r2 = await this.#stage(bytes);
    } catch (error) {
      throw unavailable(key, error);
    }
    let outcome:
      | { version: string; old: Row | undefined; retired: string | undefined }
      | undefined;
    try {
      if (this.#brokenWrites) throw new Error('writes are broken by a test');
      outcome = this.#storage.transactionSync(() => {
        const old = this.#row(key);
        const matches =
          'absent' in expected
            ? old === undefined
            : old !== undefined && old.t === expected.version;
        if (!matches) return undefined;
        const version = crypto.randomUUID();
        const retired = old?.r2 != null ? this.#retireRun(key, old) : undefined;
        this.#sql.exec(
          'INSERT OR REPLACE INTO kv (k, v, r2, n, t) VALUES (?, ?, ?, ?, ?)',
          key,
          r2 === null ? copy(bytes) : null,
          r2,
          bytes.byteLength,
          version
        );
        this.#add(
          key,
          bytes.byteLength - (old?.n ?? 0),
          old === undefined ? 1 : 0
        );
        return { version, old, retired };
      });
    } catch (error) {
      if (r2 !== null) await this.#bucket.delete(r2).catch(() => {});
      throw unavailable(key, error);
    }
    if (outcome === undefined) {
      if (r2 !== null) await this.#bucket.delete(r2);
      return { status: 'conflict' };
    }
    if (outcome.retired !== undefined)
      await this.deleteExpiredOutput(outcome.retired);
    else if (outcome.old?.r2 != null) await this.#bucket.delete(outcome.old.r2);
    return { status: 'written', version: outcome.version };
  }

  /** Reads a key's bytes with its row's version. */
  async getVersioned(key: string): Promise<VersionedValue | undefined> {
    this.#reads?.push(key);
    // As in get: a put can delete the R2 object between the row and the
    // fetch, so a missing object means "read the row again".
    for (let attempt = 0; attempt < 5; attempt++) {
      const row = this.#versioned(key);
      if (row === undefined) return undefined;
      if (row.r2 === null) {
        const bytes = row.v === null ? new Uint8Array() : new Uint8Array(row.v);
        return { bytes, version: row.version };
      }
      const object = await this.#bucket.get(row.r2);
      if (object !== null) {
        const bytes = new Uint8Array(await object.arrayBuffer());
        return { bytes, version: row.version };
      }
    }
    throw new MissingObjectError(
      `the stored object for ${key} keeps disappearing`
    );
  }

  /**
   * Test hook: while `broken`, every put, putIfAbsent and putIf uploads a
   * large value to R2 and then fails before its row changes.
   */
  testBreakWrites(broken: boolean): void {
    this.#brokenWrites = broken;
  }

  // Where testBreakWrites makes put and putIfAbsent fail: after the upload
  // and before the row, removing the upload as a failed write does.
  async #failIfBroken(r2: string | null): Promise<void> {
    if (!this.#brokenWrites) return;
    if (r2 !== null) await this.#bucket.delete(r2).catch(() => {});
    throw new Error('writes are broken by a test');
  }

  // The row of `key` with its version. A row with none was written by a
  // Worker from before versions, after a rollback; it gets a new one here,
  // so a version read before that write can no longer match.
  #versioned(key: string): (Row & { version: string }) | undefined {
    return this.#storage.transactionSync(() => {
      const row = this.#row(key);
      if (row === undefined) return undefined;
      if (row.t !== null) return { ...row, version: row.t };
      const version = crypto.randomUUID();
      this.#sql.exec('UPDATE kv SET t = ? WHERE k = ?', version, key);
      return { ...row, version };
    });
  }

  /** Attaches the tenant's sealed-object cache for immutable R2 reads. */
  setSealedCache(cache: SealedObjectCache): void {
    this.#sealedCache = cache;
  }

  async get(key: string): Promise<Uint8Array | undefined> {
    this.#reads?.push(key);
    // A put can replace a large value and delete its R2 object between this
    // read and the R2 fetch, so a missing object means "read the row again".
    for (let attempt = 0; attempt < 5; attempt++) {
      const row = this.#row(key);
      if (row === undefined) return undefined;
      if (row.r2 === null) {
        return row.v === null ? new Uint8Array() : new Uint8Array(row.v);
      }
      const r2 = row.r2;
      const loadOrigin = async (): Promise<Uint8Array | null> => {
        const object = await this.#bucket.get(r2);
        return object === null
          ? null
          : new Uint8Array(await object.arrayBuffer());
      };
      const bytes =
        this.#sealedCache === undefined
          ? await loadOrigin()
          : await this.#sealedCache.read(key, r2, loadOrigin);
      if (bytes !== null) return bytes;
    }
    throw new MissingObjectError(
      `the stored object for ${key} keeps disappearing`
    );
  }

  /** Test hook: starts noting the key of every `get`. */
  watchReads(): void {
    this.#reads = [];
  }

  /** Test hook: the keys `get` read since `watchReads`, in order; stops. */
  takeReads(): string[] {
    const reads = this.#reads ?? [];
    this.#reads = undefined;
    return reads;
  }

  async openScan(prefix: string): Promise<BackendScan> {
    const upper = successor(prefix);
    let after: string | null = null;
    let done = false;
    return {
      read: async (maxEntries) => {
        if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
          throw new RangeError('maxEntries must be a positive safe integer');
        }
        if (done) return { keys: [], done: true };
        const rows = this.#sql
          .exec<{ k: string }>(
            `SELECT k FROM kv WHERE k ${after === null ? '>=' : '>'} ?${upper === null ? '' : ' AND k < ?'} ORDER BY k LIMIT ?`,
            ...[after ?? prefix, ...(upper === null ? [] : [upper]), maxEntries]
          )
          .toArray();
        const keys = rows.map((r) => r.k).filter((k) => k.startsWith(prefix));
        after = rows.at(-1)?.k ?? after;
        done = rows.length < maxEntries;
        return { keys, done };
      },
      close: async () => {
        done = true;
      },
    };
  }

  async list(prefix: string): Promise<readonly string[]> {
    const upper = successor(prefix);
    return this.#sql
      .exec<{ k: string }>(
        `SELECT k FROM kv WHERE k >= ?${upper === null ? '' : ' AND k < ?'} ORDER BY k`,
        ...[prefix, ...(upper === null ? [] : [upper])]
      )
      .toArray()
      .map((r) => r.k)
      .filter((k) => k.startsWith(prefix));
  }

  async delete(key: string): Promise<void> {
    const row = this.#storage.transactionSync(() => {
      const old = this.#row(key);
      if (old === undefined) return undefined;
      this.#sql.exec('DELETE FROM kv WHERE k = ?', key);
      this.#add(key, -(old.n ?? 0), -1);
      return old;
    });
    if (row?.r2 != null) await this.#bucket.delete(row.r2);
  }

  // A sealed log can spill the whole run record into R2. Keep the old
  // object's pointer and byte count in the same transaction that replaces
  // the run. The alarm can then retry a failed deletion without losing the
  // current status or touching a newer attempt.
  #retireRun(key: string, old: Row): string | undefined {
    const run =
      /^(trusted\/[^/]+\/[0-9a-f]{64}\/workspace\/[0-9a-f]{32}\/)runs\/[0-9a-f]{64}$/.exec(
        key
      );
    if (run === null) return undefined;
    const version = crypto.randomUUID();
    const retired = run[1] + 'stale-output/' + version;
    this.#sql.exec(
      'INSERT INTO kv (k, r2, n, t) VALUES (?, ?, ?, ?)',
      retired,
      old.r2,
      old.n,
      version
    );
    this.#add(retired, old.n ?? 0, 1);
    return retired;
  }

  // Expired output is immutable and already unreadable. Keep its
  // row and usage until R2 confirms deletion so a failed alarm can retry.
  // A concurrent rollback can remove the row while the request is in flight.
  async deleteExpiredOutput(key: string): Promise<void> {
    const row = this.#row(key);
    if (row?.r2 == null) return this.delete(key);
    const object = row.r2;
    await this.#bucket.delete(object);
    this.#storage.transactionSync(() => {
      const removed = this.#sql.exec(
        'DELETE FROM kv WHERE k = ? AND r2 = ?',
        key,
        object
      );
      if (removed.rowsWritten > 0) this.#add(key, -(row.n ?? 0), -1);
    });
  }

  /**
   * Sizes one slice of the rows written before the storage count existed,
   * in key order from where the last slice ended, and adds them to the
   * totals. A slice covers at most `maxRows` rows and stops before the row
   * that would need more than `maxObjects` lookups in R2. Answers true once
   * every row is counted and `sized` is written.
   *
   * While the scan runs, a write to a key at or before the cursor changes
   * the totals itself, and a write past it leaves them alone, since the scan
   * counts that key when it gets there (see #add).
   */
  async sizeSlice(maxRows = 5000, maxObjects = 200): Promise<boolean> {
    if (this.#meta('sized') !== undefined) return true;
    const after = this.#meta('cursor') ?? '';
    const rows = this.#sql
      .exec<{ k: string; r2: string | null; n: number | null }>(
        'SELECT k, r2, n FROM kv WHERE k > ? ORDER BY k LIMIT ?',
        after,
        maxRows
      )
      .toArray();
    // The slice ends before the row that would need one R2 lookup too many.
    const batch: typeof rows = [];
    let objects = 0;
    for (const row of rows) {
      if (row.n === null && row.r2 !== null && ++objects > maxObjects) break;
      batch.push(row);
    }
    // A large value's size is the length of its object in R2. A missing
    // object counts as 0; the usage check reports such a row.
    const heads = new Map<string, number>();
    await Promise.all(
      batch.map(async ({ r2, n }) => {
        if (n === null && r2 !== null) {
          heads.set(r2, (await this.#bucket.head(r2))?.size ?? 0);
        }
      })
    );
    const last = batch.at(-1)?.k;
    return this.#storage.transactionSync(() => {
      // Another slice or a recount may have moved the scan during the
      // lookups above. This slice then counts nothing; the scan goes on
      // from where it is now.
      if (this.#meta('sized') !== undefined) return true;
      if ((this.#meta('cursor') ?? '') !== after) return false;
      if (last !== undefined) {
        // Read the range again: a write during the lookups above may have
        // added, replaced or removed a key in it, and each such write left
        // the totals alone because its key was past the cursor.
        const range = this.#sql
          .exec<{
            k: string;
            r2: string | null;
            n: number | null;
            len: number | null;
          }>(
            'SELECT k, r2, n, length(v) AS len FROM kv WHERE k > ? AND k <= ? ORDER BY k',
            after,
            last
          )
          .toArray();
        for (const row of range) {
          const size =
            row.n ??
            (row.r2 === null ? (row.len ?? 0) : (heads.get(row.r2) ?? 0));
          if (row.n === null) {
            this.#sql.exec('UPDATE kv SET n = ? WHERE k = ?', size, row.k);
          }
          this.#add(row.k, size, 1, true);
        }
        this.#setMeta('cursor', last);
      }
      // Done when no row is left past the cursor. This is read here, not
      // from the slice above, because a write during the lookups may have
      // added a key past the slice, which the next slice must count.
      const left = this.#sql
        .exec('SELECT 1 FROM kv WHERE k > ? LIMIT 1', last ?? after)
        .toArray();
      if (left.length > 0) return false;
      this.#setMeta('sized', '1');
      this.#sql.exec("DELETE FROM usage_meta WHERE k IN ('cursor', 'manual')");
      return true;
    });
  }

  /** Whether a test has taken over the sizing scan (see testUnsize). */
  sizingIsManual(): boolean {
    return this.#meta('manual') !== undefined;
  }

  /**
   * Clears the totals and starts the sizing scan over, as when the object
   * opens and finds its totals stale. Rows keep their `n`, so the scan adds
   * those as stored and asks R2 only for a row without one. This repairs a
   * count that no row can show is wrong, such as one a rolled-back Worker
   * left too high when it deleted a row. Until the scan ends, `usage()` is
   * not sized and the writing steps wait. The caller arms the alarm.
   */
  recount(): void {
    this.#storage.transactionSync(() => {
      this.#clearTotals();
      this.#sql.exec("DELETE FROM usage_meta WHERE k = 'manual'");
    });
  }

  /**
   * One slice of the storage check over the rows after `after` (from the
   * first when null), in key order: what the rows say they hold, to set
   * beside the totals. Reads at most CHECK_ROWS rows.
   */
  checkRows(after: string | null): RowsCheck {
    const rows = this.#sql
      .exec<{ k: string; n: number | null; r2: string | null; len: number }>(
        'SELECT k, n, r2, length(v) AS len FROM kv WHERE k > ? ORDER BY k LIMIT ?',
        after ?? '',
        CHECK_ROWS
      )
      .toArray();
    const out: RowsCheck = {
      bytes: 0,
      records: rows.length,
      inlineBytes: 0,
      inlineCounted: 0,
      objectRows: 0,
      next: null,
    };
    for (const row of rows) {
      out.bytes += row.n ?? 0;
      if (row.r2 === null) {
        out.inlineBytes += row.len ?? 0;
        out.inlineCounted += row.n ?? 0;
      } else {
        out.objectRows++;
      }
    }
    if (rows.length === CHECK_ROWS) out.next = rows.at(-1)?.k ?? null;
    return out;
  }

  /**
   * One slice of the storage check over this tenant's objects in R2, from
   * R2's `cursor` (from the first when null): their count and bytes, and
   * which of them no row points at. Such an object is not counted; a put
   * writes its object before its row, so one can show here for a moment
   * while a write is under way. Reads at most CHECK_OBJECTS objects.
   */
  async checkBucket(cursor: string | null): Promise<BucketCheck> {
    // The index from an R2 object's name to its row, so finding the objects
    // no row points at reads one index entry per object instead of the
    // whole table. Only this check uses it, so it is made the first time
    // the check runs, not in the constructor, where every organization's
    // object would build it in its first request after a deploy.
    if (!this.#r2Index) {
      this.#sql.exec(
        'CREATE INDEX IF NOT EXISTS kv_r2 ON kv (r2) WHERE r2 IS NOT NULL'
      );
      this.#r2Index = true;
    }
    const listed = await this.#bucket.list({
      prefix: `${this.#tenant}/`,
      limit: CHECK_OBJECTS,
      ...(cursor === null ? {} : { cursor }),
    });
    const out: BucketCheck = {
      objects: 0,
      bytes: 0,
      orphans: 0,
      orphanBytes: 0,
      next: listed.truncated ? listed.cursor : null,
    };
    for (const object of listed.objects) {
      out.objects++;
      out.bytes += object.size;
      const pointed = this.#sql
        .exec('SELECT 1 FROM kv WHERE r2 = ? LIMIT 1', object.key)
        .toArray();
      if (pointed.length === 0) {
        out.orphans++;
        out.orphanBytes += object.size;
      }
    }
    return out;
  }

  /** Test hook: hands the sizing scan to a test (see testUnsize). */
  testHoldSizing(): void {
    this.#setMeta('manual', '1');
  }

  /**
   * Test hook: deletes one row as a Worker from before the storage count
   * would: the row and its R2 object go, and the totals stay as they were.
   * Nothing is left that shows the count is now too high.
   */
  async testDropOne(key: string): Promise<void> {
    const old = this.#row(key);
    this.#sql.exec('DELETE FROM kv WHERE k = ?', key);
    if (old?.r2 != null) await this.#bucket.delete(old.r2);
  }

  /**
   * Test hook: puts the object in the state of one written before the
   * storage count existed: no row has a size, and there are no totals and no
   * `sized` marker. With `manual`, the object's alarm leaves the scan alone,
   * so a test drives it a slice at a time.
   */
  testUnsize(manual: boolean): void {
    this.#storage.transactionSync(() => {
      this.#sql.exec('UPDATE kv SET n = NULL');
      this.#sql.exec('DELETE FROM usage');
      this.#sql.exec('DELETE FROM usage_meta');
      if (manual) this.#setMeta('manual', '1');
    });
  }

  /**
   * Test hook: writes one row as a Worker from before the storage count
   * would, with no size and the totals left alone: `value` replaces its
   * value when given (kept inline), else only its size is forgotten. Also
   * ends a manual scan, so the object sizes itself once it opens again.
   */
  async testUnsizeOne(key: string, value?: Uint8Array): Promise<void> {
    const old = this.#row(key);
    this.#storage.transactionSync(() => {
      if (value === undefined) {
        this.#sql.exec('UPDATE kv SET n = NULL WHERE k = ?', key);
      } else {
        this.#sql.exec(
          'INSERT OR REPLACE INTO kv (k, v, r2) VALUES (?, ?, NULL)',
          key,
          copy(value)
        );
      }
      this.#sql.exec("DELETE FROM usage_meta WHERE k = 'manual'");
    });
    if (value !== undefined && old?.r2 != null) {
      await this.#bucket.delete(old.r2);
    }
  }

  /** The stored bytes and records, in total and per scope. */
  usage(): StorageUsage {
    const scopes = this.#sql
      .exec<{ scope: string; bytes: number; records: number }>(
        'SELECT scope, bytes, records FROM usage WHERE records > 0 ORDER BY scope'
      )
      .toArray()
      .map(({ scope, bytes, records }) => ({ scope, bytes, records }));
    return {
      sized: this.#meta('sized') !== undefined,
      bytes: scopes.reduce((sum, s) => sum + s.bytes, 0),
      records: scopes.reduce((sum, s) => sum + s.records, 0),
      scopes,
    };
  }

  // Same state machine as @thaddeus.run/persist's MemoryBackend: a nonce is
  // live up to and including its expiry, expired ones are cleaned first, and
  // a full table reports the first millisecond a slot frees up.
  async consumeNonce(input: ConsumeNonceInput): Promise<ConsumeNonceResult> {
    validateConsumeNonceInput(input);
    return this.#storage.transactionSync((): ConsumeNonceResult => {
      const cleanedCount = this.#sql.exec(
        'DELETE FROM nonce WHERE expires_at < ?',
        input.now
      ).rowsWritten;
      const count = (): number =>
        this.#sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM nonce').one()
          .n;
      const existing = this.#sql
        .exec('SELECT 1 FROM nonce WHERE k = ?', input.key)
        .toArray();
      if (existing.length > 0) {
        return { status: 'replayed', activeCount: count(), cleanedCount };
      }
      const active = count();
      if (active >= input.capacity) {
        const first = this.#sql
          .exec<{ e: number }>('SELECT MIN(expires_at) AS e FROM nonce')
          .one().e;
        return {
          status: 'capacity',
          activeCount: active,
          cleanedCount,
          retryAt: first + 1,
        };
      }
      this.#sql.exec(
        'INSERT INTO nonce (k, expires_at) VALUES (?, ?)',
        input.key,
        input.expiresAt
      );
      return { status: 'consumed', activeCount: active + 1, cleanedCount };
    });
  }

  #row(key: string): Row | undefined {
    return this.#sql
      .exec<Row>('SELECT v, r2, n, t FROM kv WHERE k = ?', key)
      .toArray()[0];
  }

  // Adds to the totals of the scope `key` belongs to. Callers run it in the
  // transaction that changes the row. While the sizing scan runs, a write
  // to a key it has not reached adds nothing, because the scan adds that
  // row with its size when it gets there; `scanning` is the scan itself.
  #add(key: string, bytes: number, records: number, scanning = false): void {
    if (!scanning && !this.#counted(key)) return;
    this.#sql.exec(
      'INSERT INTO usage (scope, bytes, records) VALUES (?, ?, ?) ON CONFLICT (scope) DO UPDATE SET bytes = bytes + excluded.bytes, records = records + excluded.records',
      scopeOf(key),
      bytes,
      records
    );
  }

  // Whether the totals already hold `key`: every key once sizing is done,
  // and during the scan the keys at or before its cursor. Keys are compared
  // in SQL, in the order the scan reads them.
  #counted(key: string): boolean {
    if (this.#meta('sized') !== undefined) return true;
    const cursor = this.#meta('cursor');
    if (cursor === undefined) return false;
    return (
      this.#sql.exec<{ c: number }>('SELECT ? <= ? AS c', key, cursor).one()
        .c === 1
    );
  }

  // Whether the totals cannot be trusted: a row with no size sits where the
  // count has already reached, anywhere once sizing is done, or at or before
  // the cursor while it runs. Only a Worker from before the count writes
  // such a row, after a rollback, and it left the totals alone. Sizing then
  // starts again from the first key, so nothing is counted twice.
  #staleTotals(): boolean {
    const unsized = (sql: string, ...bindings: string[]) =>
      this.#sql.exec(sql, ...bindings).toArray().length > 0;
    if (this.#meta('sized') !== undefined) {
      return unsized('SELECT 1 FROM kv WHERE n IS NULL LIMIT 1');
    }
    const cursor = this.#meta('cursor');
    return (
      cursor !== undefined &&
      unsized('SELECT 1 FROM kv WHERE n IS NULL AND k <= ? LIMIT 1', cursor)
    );
  }

  // One marker from usage_meta, or undefined when it is not set.
  #meta(k: string): string | undefined {
    return this.#sql
      .exec<{ v: string }>('SELECT v FROM usage_meta WHERE k = ?', k)
      .toArray()[0]?.v;
  }

  #setMeta(k: string, v: string): void {
    this.#sql.exec(
      'INSERT OR REPLACE INTO usage_meta (k, v) VALUES (?, ?)',
      k,
      v
    );
  }

  // Writes a large value to R2 first and returns its object key, so the row
  // that points at it never exists before the bytes do. Small values return
  // null and stay inline.
  async #stage(bytes: Uint8Array): Promise<string | null> {
    if (bytes.byteLength <= INLINE_LIMIT) return null;
    const objectKey = `${this.#tenant}/${crypto.randomUUID()}`;
    await this.#bucket.put(objectKey, bytes);
    return objectKey;
  }
}

// Marks a conditional write that failed before it changed the key.
function unavailable(key: string, cause: unknown): BackendError {
  const reason = cause instanceof Error ? cause.message : String(cause);
  return new BackendError('unavailable', `could not write ${key}: ${reason}`, {
    cause,
  });
}

function copy(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer;
}

// The smallest string greater than every string that starts with `prefix`,
// or null when there is no upper bound (the empty prefix).
function successor(prefix: string): string | null {
  if (prefix === '') return null;
  const last = prefix.codePointAt(prefix.length - 1) ?? 0;
  return prefix.slice(0, -1) + String.fromCodePoint(last + 1);
}
