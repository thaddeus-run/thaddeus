import { validateConsumeNonceInput } from '@thaddeus.run/persist';
import type {
  Backend,
  BackendScan,
  ConsumeNonceInput,
  ConsumeNonceResult,
  ReplayNonceBackend,
} from '@thaddeus.run/store';

// Values up to this size live in the object's SQLite row. Larger ones, which
// are sealed file contents, go to R2 so they never fill the object's storage.
export const INLINE_LIMIT = 32 * 1024;

interface Row extends Record<string, SqlStorageValue> {
  v: ArrayBuffer | null;
  r2: string | null;
}

/**
 * The trusted service's storage inside one TenantObject: a key to bytes store
 * on the Durable Object's SQLite, with large values in R2 under the tenant's
 * prefix, plus the replay nonce table the authority needs.
 *
 * Every SQL statement is synchronous, and a Durable Object runs one call at a
 * time between awaits, so a read followed by a write without an await between
 * them cannot interleave with another call. That is what makes putIfAbsent
 * and consumeNonce atomic.
 */
export class DurableBackend implements Backend, ReplayNonceBackend {
  readonly coordinationDomain: object = {};
  readonly #storage: DurableObjectStorage;
  readonly #sql: SqlStorage;
  readonly #bucket: R2Bucket;
  readonly #tenant: string;
  // The key of every `get` since `watchReads`, for the /__test/backend
  // hook; undefined, and nothing noted, unless a test is watching.
  #reads: string[] | undefined;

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
  }

  async put(key: string, bytes: Uint8Array): Promise<void> {
    const r2 = await this.#stage(bytes);
    const before = this.#row(key);
    this.#sql.exec(
      'INSERT OR REPLACE INTO kv (k, v, r2) VALUES (?, ?, ?)',
      key,
      r2 === null ? copy(bytes) : null,
      r2
    );
    if (before?.r2 != null) await this.#bucket.delete(before.r2);
  }

  async putIfAbsent(key: string, bytes: Uint8Array): Promise<boolean> {
    const r2 = await this.#stage(bytes);
    const cursor = this.#sql.exec(
      'INSERT OR IGNORE INTO kv (k, v, r2) VALUES (?, ?, ?)',
      key,
      r2 === null ? copy(bytes) : null,
      r2
    );
    const created = cursor.rowsWritten > 0;
    if (!created && r2 !== null) await this.#bucket.delete(r2);
    return created;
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
      const object = await this.#bucket.get(row.r2);
      if (object !== null) return new Uint8Array(await object.arrayBuffer());
    }
    throw new Error(`the stored object for ${key} keeps disappearing`);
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
    const row = this.#row(key);
    this.#sql.exec('DELETE FROM kv WHERE k = ?', key);
    if (row?.r2 != null) await this.#bucket.delete(row.r2);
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
      .exec<Row>('SELECT v, r2 FROM kv WHERE k = ?', key)
      .toArray()[0];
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
