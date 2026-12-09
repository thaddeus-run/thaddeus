/**
 * A copy of `bytes` as a plain Uint8Array. `slice` on a Node Buffer returns a
 * view of the same memory, so it cannot be used to give a caller its own copy.
 */
export function copyBytes(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(bytes);
}

// A least-recently-used map of byte arrays with a budget in bytes. A Map
// iterates in insertion order, so moving an entry to the end on every hit
// keeps the oldest entry first, and eviction takes from the front.
export class ByteLru {
  readonly #max: number;
  readonly #entries = new Map<string, Uint8Array>();
  #bytes = 0;

  constructor(maxBytes: number) {
    this.#max = maxBytes;
  }

  get bytes(): number {
    return this.#bytes;
  }

  get size(): number {
    return this.#entries.size;
  }

  get(key: string): Uint8Array | undefined {
    const value = this.#entries.get(key);
    if (value !== undefined) {
      this.#entries.delete(key);
      this.#entries.set(key, value);
    }
    return value;
  }

  /**
   * Keeps `value` under `key`, evicting the least recently used entries
   * until it fits, and returns how many it evicted. A value larger than the
   * whole budget is not kept.
   */
  set(key: string, value: Uint8Array): number {
    this.delete(key);
    // A zero budget turns the tier off, even for empty values.
    if (this.#max === 0 || value.byteLength > this.#max) return 0;
    let evicted = 0;
    for (const [oldest, bytes] of this.#entries) {
      if (this.#bytes + value.byteLength <= this.#max) break;
      this.#entries.delete(oldest);
      this.#bytes -= bytes.byteLength;
      evicted += 1;
    }
    this.#entries.set(key, value);
    this.#bytes += value.byteLength;
    return evicted;
  }

  delete(key: string): boolean {
    const value = this.#entries.get(key);
    if (value === undefined) return false;
    this.#entries.delete(key);
    this.#bytes -= value.byteLength;
    return true;
  }
}
