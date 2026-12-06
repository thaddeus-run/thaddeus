// The durable cold tier: a namespaced key → bytes store. Implementations live
// in @thaddeus.run/persist (MemoryBackend, FileBackend). Keys are strings like
// `obj/<id>`, `op/<id>`, `view/<name>`. Async — used only behind already-async
// store/log mutations and the static loaders; synchronous reads never touch it.
export interface BackendScan {
  /**
   * Inspects at most `maxEntries` underlying entries. Filtering may therefore
   * produce an empty, non-terminal result.
   */
  read(maxEntries: number): Promise<{
    keys: readonly string[];
    done: boolean;
  }>;
  /** Releases any iterator or operating-system resource held by the scan. */
  close(): Promise<void>;
}

export interface Backend {
  /** Shared process-local coordination identity for instances using one store. */
  readonly coordinationDomain?: object;
  put(key: string, bytes: Uint8Array): Promise<void>;
  // Atomically creates a key and returns false when it already exists. Durable
  // monotonic records use this to prevent concurrent writers from overwriting.
  putIfAbsent?(key: string, bytes: Uint8Array): Promise<boolean>;
  get(key: string): Promise<Uint8Array | undefined>;
  openScan(prefix: string): Promise<BackendScan>;
  list(prefix: string): Promise<readonly string[]>;
  delete(key: string): Promise<void>;
}

// Conditional writes are compare-and-swap on one key: read a value with its
// version, then replace it only if nothing changed it in between. Records that
// more than one writer updates need this, because `put` lets the last writer
// win. docs/backend-conditional-writes.md is the full contract: linearization,
// versions, stale writers, idempotency, errors and operations.
export interface ConditionalBackend {
  /**
   * Who conditional writes are atomic between. 'process': callers in one
   * process only, so two server processes over one store can still race.
   * 'shared': every caller of the store, on any node.
   */
  readonly conditionalWrites: ConditionalWriteDomain;
  /** Reads a key's bytes with the version a conditional write names. */
  getVersioned(key: string): Promise<VersionedValue | undefined>;
  /**
   * Writes `bytes` only when the key still matches `expected`: absent, or
   * holding the value that `expected.version` was read with. A mismatch is a
   * `conflict` result, not an error, and leaves the key untouched.
   */
  putIf(
    key: string,
    bytes: Uint8Array,
    expected: ExpectedValue
  ): Promise<PutIfResult>;
}

export type ConditionalWriteDomain = 'process' | 'shared';

export interface VersionedValue {
  readonly bytes: Uint8Array;
  // Opaque. Compare versions only for equality, and only from one backend.
  readonly version: string;
}

export type ExpectedValue =
  | { readonly absent: true }
  | { readonly version: string };

export type PutIfResult =
  | { readonly status: 'written'; readonly version: string }
  | { readonly status: 'conflict' };

/** Whether a backend offers conditional writes (`getVersioned` and `putIf`). */
export function hasConditionalWrites<B extends Backend>(
  backend: B
): backend is B & ConditionalBackend {
  const candidate = backend as Partial<ConditionalBackend>;
  return (
    (candidate.conditionalWrites === 'process' ||
      candidate.conditionalWrites === 'shared') &&
    typeof candidate.getVersioned === 'function' &&
    typeof candidate.putIf === 'function'
  );
}

/**
 * A backend call that failed before it changed anything. `unavailable` means
 * the store could not do the work right now (a full disk, a failed upload)
 * and the same call may succeed later. Any other error from a write leaves
 * its outcome unknown: the write may have happened, so read before retrying.
 */
export class BackendError extends Error {
  readonly code: 'unavailable';

  constructor(code: 'unavailable', message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'BackendError';
    this.code = code;
  }
}

/** Rejects scanner work budgets that cannot be enforced safely. */
export function assertScanBudget(maxEntries: number): void {
  if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
    throw new RangeError('maxEntries must be a positive safe integer');
  }
}

/** Builds a bounded scanner over an existing lazy key iterator. */
export function scanKeys(
  iterator: Iterator<string>,
  prefix: string
): BackendScan {
  let done = false;
  return {
    read: async (maxEntries) => {
      assertScanBudget(maxEntries);
      if (done) return { keys: [], done: true };
      const keys: string[] = [];
      for (let inspected = 0; inspected < maxEntries; inspected += 1) {
        const entry = iterator.next();
        if (entry.done === true) {
          done = true;
          break;
        }
        if (entry.value.startsWith(prefix)) keys.push(entry.value);
      }
      return { keys, done };
    },
    close: async () => {
      done = true;
      iterator.return?.();
    },
  };
}

// Atomic replay protection is a separate backend capability because generic
// key/value operations cannot express consume-once plus bounded cleanup without
// a race. Implementations define their coordination domain (process-local for
// MemoryBackend and one FileBackend process for the filesystem implementation).
export interface ReplayNonceBackend {
  /** Atomically consumes one opaque nonce key within the backend's domain. */
  consumeNonce(input: ConsumeNonceInput): Promise<ConsumeNonceResult>;
}

export interface ConsumeNonceInput {
  // Lowercase hexadecimal BLAKE3 output. The backend never receives the signer
  // DID or signed nonce that produced this opaque key.
  readonly key: string;
  readonly expiresAt: number;
  readonly now: number;
  readonly capacity: number;
}

export type ConsumeNonceResult =
  | {
      readonly status: 'consumed' | 'replayed';
      readonly activeCount: number;
      readonly cleanedCount: number;
    }
  | {
      readonly status: 'capacity';
      readonly activeCount: number;
      readonly cleanedCount: number;
      // First millisecond at which the oldest live record may be cleaned.
      readonly retryAt: number;
    };

export const DEFAULT_REPLAY_NONCE_CAPACITY: number = 100_000;
export const MAX_REPLAY_NONCE_CAPACITY: number = 1_000_000;

/**
 * Encodes a value as a versioned JSON record while preserving byte arrays.
 * The leading version lets a future codec replace this format transparently.
 */
export function encodeRecord(value: unknown): Uint8Array {
  const json = JSON.stringify({ v: 'tplv1', d: value }, (_k, v) =>
    v instanceof Uint8Array ? { $u8: Buffer.from(v).toString('base64') } : v
  );
  return new TextEncoder().encode(json);
}

/** Decodes a versioned backend record and restores encoded byte arrays. */
export function decodeRecord(bytes: Uint8Array): unknown {
  const parsed = JSON.parse(new TextDecoder().decode(bytes), (_k, v) =>
    v !== null &&
    typeof v === 'object' &&
    typeof (v as { $u8?: unknown }).$u8 === 'string'
      ? new Uint8Array(Buffer.from((v as { $u8: string }).$u8, 'base64'))
      : v
  ) as { v: string; d: unknown };
  if (parsed.v !== 'tplv1') {
    throw new TypeError(`unknown record version: ${parsed.v}`);
  }
  return parsed.d;
}
