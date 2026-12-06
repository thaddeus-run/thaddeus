import type { Backend } from '@thaddeus.run/store';
import { createHash } from 'node:crypto';

/** One key of a store: its size and the SHA-256 of its bytes. */
export interface InventoryEntry {
  readonly key: string;
  readonly size: number;
  readonly sha256: string;
}

/**
 * Every key of a store with its size and checksum, sorted by key, and one
 * digest over all of them. Two stores hold the same records exactly when
 * their digests are equal.
 */
export interface Inventory {
  readonly format: typeof INVENTORY_FORMAT;
  readonly keys: number;
  readonly bytes: number;
  /** SHA-256 over every entry in key order; see inventoryDigest. */
  readonly digest: string;
  readonly entries: readonly InventoryEntry[];
}

/** What differs between two inventories, each list sorted by key. */
export interface InventoryDiff {
  /** Keys the expected side holds and the actual side does not. */
  readonly missing: readonly string[];
  /** Keys the actual side holds and the expected side does not. */
  readonly extra: readonly string[];
  /** Keys both hold with different bytes. */
  readonly changed: readonly string[];
}

export interface InventoryOptions {
  /** How many keys are read at once. Default 16. */
  readonly concurrency?: number;
  /** Called after each page of keys with the running total. */
  readonly onProgress?: (read: number) => void;
}

export const INVENTORY_FORMAT = 'thaddeus-store-inventory/1';

const PAGE = 1_000;

/**
 * Reads every key of a backend and returns its inventory. A backup keeps the
 * inventory beside it, and `compareInventories` later checks a restore, a
 * migration or a rollback against it without the original store.
 *
 * Replay nonces are not listed: they are internal to each backend, and
 * `copyBackend` leaves them behind too. Nothing may write to the backend
 * meanwhile; a key that disappears during the read fails it.
 */
export async function inventoryBackend(
  backend: Backend,
  options: InventoryOptions = {}
): Promise<Inventory> {
  const concurrency = options.concurrency ?? 16;
  if (!Number.isSafeInteger(concurrency) || concurrency <= 0) {
    throw new RangeError('concurrency must be a positive integer');
  }
  const entries: InventoryEntry[] = [];
  const scan = await backend.openScan('');
  try {
    for (;;) {
      const page = await scan.read(PAGE);
      const keys = page.keys;
      let next = 0;
      let failure: { error: unknown } | undefined;
      // At most `concurrency` reads run at once; after a failure no worker
      // starts another, and the error is thrown once the running ones settle.
      await Promise.allSettled(
        Array.from({ length: Math.min(concurrency, keys.length) }, async () => {
          while (failure === undefined && next < keys.length) {
            const key = keys[next++];
            try {
              const bytes = await backend.get(key);
              if (bytes === undefined) {
                throw new Error(
                  `${key} disappeared while it was read; stop the server first`
                );
              }
              entries.push({
                key,
                size: bytes.byteLength,
                sha256: sha256(bytes),
              });
            } catch (error) {
              failure ??= { error };
            }
          }
        })
      );
      if (failure !== undefined) throw failure.error;
      options.onProgress?.(entries.length);
      if (page.done) break;
    }
  } finally {
    await scan.close();
  }
  return makeInventory(entries);
}

/** Builds an inventory from entries in any order. */
export function makeInventory(entries: readonly InventoryEntry[]): Inventory {
  const sorted = [...entries].sort((a, b) => compareKeys(a.key, b.key));
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].key === sorted[i - 1].key) {
      throw new Error(`${sorted[i].key} appears twice in the inventory`);
    }
  }
  let bytes = 0;
  for (const entry of sorted) bytes += entry.size;
  return {
    format: INVENTORY_FORMAT,
    keys: sorted.length,
    bytes,
    digest: inventoryDigest(sorted),
    entries: sorted,
  };
}

/**
 * The SHA-256 of one line per entry, `<key JSON>\t<size>\t<sha256>\n`, in key
 * order. JSON quotes the key, so a key holding a tab or a newline cannot
 * make two different inventories hash alike.
 */
export function inventoryDigest(entries: readonly InventoryEntry[]): string {
  const hash = createHash('sha256');
  for (const entry of entries) {
    hash.update(
      `${JSON.stringify(entry.key)}\t${entry.size}\t${entry.sha256}\n`
    );
  }
  return hash.digest('hex');
}

/** Compares what a store holds (`actual`) with what it should (`expected`). */
export function compareInventories(
  expected: Inventory,
  actual: Inventory
): InventoryDiff {
  const missing: string[] = [];
  const extra: string[] = [];
  const changed: string[] = [];
  const a = expected.entries;
  const b = actual.entries;
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const order =
      i === a.length
        ? 1
        : j === b.length
          ? -1
          : compareKeys(a[i].key, b[j].key);
    if (order < 0) {
      missing.push(a[i++].key);
    } else if (order > 0) {
      extra.push(b[j++].key);
    } else {
      if (a[i].size !== b[j].size || a[i].sha256 !== b[j].sha256) {
        changed.push(a[i].key);
      }
      i++;
      j++;
    }
  }
  return { missing, extra, changed };
}

/** True when a diff found nothing. */
export function inventoriesMatch(diff: InventoryDiff): boolean {
  return (
    diff.missing.length === 0 &&
    diff.extra.length === 0 &&
    diff.changed.length === 0
  );
}

/**
 * Parses an inventory written as JSON by `serializeInventory`, and checks
 * that its totals and digest agree with its entries, so a truncated or edited
 * file is refused instead of compared.
 */
export function parseInventory(text: string): Inventory {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('not an inventory: the file is not JSON');
  }
  if (
    typeof raw !== 'object' ||
    raw === null ||
    (raw as { format?: unknown }).format !== INVENTORY_FORMAT
  ) {
    throw new Error(`not an inventory: format is not ${INVENTORY_FORMAT}`);
  }
  const file = raw as {
    keys?: unknown;
    bytes?: unknown;
    digest?: unknown;
    entries?: unknown;
  };
  if (!Array.isArray(file.entries)) {
    throw new Error('not an inventory: entries is not a list');
  }
  const entries = file.entries.map((entry: unknown, index): InventoryEntry => {
    if (
      !Array.isArray(entry) ||
      entry.length !== 3 ||
      typeof entry[0] !== 'string' ||
      !Number.isSafeInteger(entry[1]) ||
      (entry[1] as number) < 0 ||
      typeof entry[2] !== 'string' ||
      !/^[0-9a-f]{64}$/.test(entry[2])
    ) {
      throw new Error(`not an inventory: entry ${index} is malformed`);
    }
    return { key: entry[0], size: entry[1] as number, sha256: entry[2] };
  });
  const inventory = makeInventory(entries);
  if (
    inventory.keys !== file.keys ||
    inventory.bytes !== file.bytes ||
    inventory.digest !== file.digest
  ) {
    throw new Error(
      'the inventory does not add up: its totals or digest differ from its entries'
    );
  }
  return inventory;
}

/** Writes an inventory as JSON, one entry per line, for parseInventory. */
export function serializeInventory(inventory: Inventory): string {
  const lines = inventory.entries.map(
    (entry) => `    ${JSON.stringify([entry.key, entry.size, entry.sha256])}`
  );
  return `{
  "format": ${JSON.stringify(inventory.format)},
  "keys": ${inventory.keys},
  "bytes": ${inventory.bytes},
  "digest": ${JSON.stringify(inventory.digest)},
  "entries": [
${lines.join(',\n')}
  ]
}
`;
}

// Orders keys by UTF-16 code unit, the same on every machine and locale.
function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}
