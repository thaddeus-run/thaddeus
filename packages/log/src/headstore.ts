import {
  type Backend,
  type ConditionalBackend,
  decodeRecord,
  encodeRecord,
} from '@thaddeus.run/store';

import {
  type HeadRecord,
  type HeadVerification,
  verifyHead,
  verifyHeadChain,
} from './head';

const KEY_PATTERN = /^head\/([^/]+)\/(\d{16})$/;

function keyFor(view: string, version: number): string {
  return `head/${encodeURIComponent(view)}/${version.toString().padStart(16, '0')}`;
}

// A fence occupies an otherwise empty next slot. It names its signed parent,
// never contributes a head, and cannot be mistaken for a signed record.
const FENCE = /^thaddeus\.head-fence\.v1:([0-9a-f]{64}):[0-9a-f-]{36}$/;
// Only HeadStore can publish through a slot, after verifying the successor.
let publishSlot: (
  slot: HeadSlot,
  record: HeadRecord,
  bytes: Uint8Array
) => Promise<boolean>;

function fenceParent(raw: unknown): string | undefined {
  return typeof raw === 'string' ? FENCE.exec(raw)?.[1] : undefined;
}

/** Bind an attempted publication and its recovery to the same empty slot.
 * Expiry can then fence a delayed create without overwriting a signed winner.
 */
export class HeadSlot {
  readonly #backend: Backend & ConditionalBackend;
  readonly #key: string;
  readonly #previous: string;
  readonly version: string | null;

  private constructor(
    backend: Backend & ConditionalBackend,
    key: string,
    previous: string,
    version: string | null
  ) {
    this.#backend = backend;
    this.#key = key;
    this.#previous = previous;
    this.version = version;
  }

  static async open(
    backend: Backend & ConditionalBackend,
    record: HeadRecord
  ): Promise<HeadSlot | undefined> {
    if (record.previous === null)
      throw new TypeError('expected a signed successor');
    const key = keyFor(record.view, record.version);
    const current = await backend.getVersioned(key);
    if (
      current !== undefined &&
      fenceParent(decodeRecord(current.bytes)) !== record.previous
    )
      return undefined;
    return new HeadSlot(
      backend,
      key,
      record.previous,
      current?.version ?? null
    );
  }

  async #replace(bytes: Uint8Array): Promise<boolean> {
    const written = await this.#backend.putIf(
      this.#key,
      bytes,
      this.version === null ? { absent: true } : { version: this.version }
    );
    return written.status === 'written';
  }

  fence(): Promise<boolean> {
    return this.#replace(
      encodeRecord(
        `thaddeus.head-fence.v1:${this.#previous}:${crypto.randomUUID()}`
      )
    );
  }

  static {
    publishSlot = (slot, record, bytes) => {
      if (
        keyFor(record.view, record.version) !== slot.#key ||
        record.previous !== slot.#previous
      )
        throw new TypeError('head slot does not match successor');
      return slot.version === null && slot.#backend.putIfAbsent !== undefined
        ? slot.#backend.putIfAbsent(slot.#key, bytes)
        : slot.#replace(bytes);
    };
  }
}

function fail(verification: Exclude<HeadVerification, { ok: true }>): never {
  throw new HeadVerificationError(verification);
}

// Keep caller-owned mutable arrays out of the store and never expose the
// store's own signature bytes through its read APIs.
function copyRecord(record: HeadRecord): HeadRecord {
  const signature = new Uint8Array(record.sig);
  const copy = {
    ...record,
    heads: Object.freeze([...record.heads]),
  } as HeadRecord;
  Object.defineProperty(copy, 'sig', {
    enumerable: true,
    get: () => new Uint8Array(signature),
  });
  return Object.freeze(copy);
}

export class HeadVerificationError extends Error {
  readonly verification: Exclude<HeadVerification, { ok: true }>;

  constructor(verification: Exclude<HeadVerification, { ok: true }>) {
    super(verification.message);
    this.name = 'HeadVerificationError';
    this.verification = verification;
  }
}

// Durable owner-authored history. There is no mutable current pointer: current
// is always the final record in a completely verified contiguous chain.
export class HeadStore {
  readonly #repo: string;
  readonly #backend: Backend | undefined;
  readonly #histories = new Map<string, HeadRecord[]>();
  #mutations: Promise<void> = Promise.resolve();
  #owner: string | undefined;

  constructor(repo: string, backend?: Backend) {
    if (typeof repo !== 'string' || repo.length === 0) {
      throw new TypeError('head store repo must be a non-empty string');
    }
    this.#repo = repo;
    this.#backend = backend;
  }

  static async load(repo: string, backend?: Backend): Promise<HeadStore> {
    const store = new HeadStore(repo, backend);
    if (backend === undefined) {
      return store;
    }
    const grouped = new Map<string, Map<number, HeadRecord>>();
    const fences: { view: string; version: number; previous: string }[] = [];
    for (const key of await backend.list('head/')) {
      const match = key.match(KEY_PATTERN);
      if (match === null) {
        throw new Error(`corrupt signed-head key: ${key}`);
      }
      let view: string;
      try {
        view = decodeURIComponent(match[1] ?? '');
      } catch {
        throw new Error(`corrupt signed-head view key: ${key}`);
      }
      if (view.length === 0 || encodeURIComponent(view) !== match[1]) {
        throw new Error(`non-canonical signed-head view key: ${key}`);
      }
      const version = Number(match[2]);
      if (!Number.isSafeInteger(version)) {
        throw new Error(`corrupt signed-head version key: ${key}`);
      }
      const bytes = await backend.get(key);
      if (bytes === undefined) {
        throw new Error(`signed-head record disappeared while loading: ${key}`);
      }
      let record: HeadRecord;
      try {
        const raw = decodeRecord(bytes);
        const previous = fenceParent(raw);
        if (previous !== undefined) {
          fences.push({ view, version, previous });
          continue;
        }
        record = raw as HeadRecord;
      } catch {
        throw new Error(`corrupt signed-head record: ${key}`);
      }
      const verified = verifyHead(record);
      if (!verified.ok) {
        fail(verified);
      }
      if (
        record.repo !== repo ||
        record.view !== view ||
        record.version !== version ||
        keyFor(view, version) !== key
      ) {
        throw new Error(`signed-head record does not match its key: ${key}`);
      }
      const versions = grouped.get(view) ?? new Map<number, HeadRecord>();
      if (versions.has(version)) {
        throw new Error(
          `conflicting signed-head records at ${view}@${version}`
        );
      }
      versions.set(version, record);
      grouped.set(view, versions);
    }

    for (const [view, versions] of grouped) {
      const chain = [...versions.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, record]) => record);
      const verified = verifyHeadChain(chain, {
        repo,
        view,
        owner: store.#owner,
      });
      if (!verified.ok) {
        fail(verified);
      }
      store.#owner ??= chain[0]?.owner;
      store.#histories.set(view, chain.map(copyRecord));
    }
    for (const { view, version, previous } of fences) {
      const current = store.current(view);
      if (current?.id !== previous || current.version + 1 !== version)
        throw new Error('head fence does not follow signed history');
    }
    return store;
  }

  get owner(): string | undefined {
    return this.#owner;
  }

  views(): readonly string[] {
    return [...this.#histories.keys()].sort();
  }

  /** Iterates view names in cursor order without copying the complete key set. */
  *iterateViews(): IterableIterator<string> {
    yield* this.#histories.keys();
  }

  history(view: string): readonly HeadRecord[] {
    return (this.#histories.get(view) ?? []).map(copyRecord);
  }

  /** Iterates defensive history records without first copying the full chain. */
  *iterateHistory(view: string): IterableIterator<HeadRecord> {
    for (const record of this.#histories.get(view) ?? []) {
      yield copyRecord(record);
    }
  }

  current(view: string): HeadRecord | undefined {
    const record = this.#histories.get(view)?.at(-1);
    return record === undefined ? undefined : copyRecord(record);
  }

  /** Catch commits made during a cold open without rereading the verified prefix. */
  async refresh(view: string): Promise<void> {
    const backend = this.#backend;
    if (backend === undefined) return;
    await this.#serialize(async () => {
      const history = this.#histories.get(view);
      if (history === undefined) return;
      for (;;) {
        const bytes = await backend.get(keyFor(view, history.length));
        if (bytes === undefined) return;
        const raw = decodeRecord(bytes);
        if (fenceParent(raw) === history.at(-1)?.id) return;
        const record = raw as HeadRecord;
        if (record.view !== view || record.version !== history.length)
          throw new Error('signed-head record does not match its key');
        this.#validateAdvance(record)?.push(copyRecord(record));
      }
    });
  }

  async bootstrap(record: HeadRecord): Promise<void> {
    return this.#serialize(() => this.#bootstrap(record));
  }

  async #bootstrap(record: HeadRecord): Promise<void> {
    const verified = verifyHeadChain([record], {
      repo: this.#repo,
      view: record.view,
      owner: this.#owner,
    });
    if (!verified.ok) {
      fail(verified);
    }
    if (this.#histories.has(record.view)) {
      const current = this.current(record.view);
      if (current?.id === record.id) {
        return;
      }
      fail({
        ok: false,
        code: 'fork',
        message: `signed head view ${record.view} already exists`,
      });
    }
    await this.#write(record);
    this.#owner ??= record.owner;
    this.#histories.set(record.view, [copyRecord(record)]);
  }

  async advance(record: HeadRecord, slot?: HeadSlot): Promise<void> {
    return this.#serialize(() => this.#advance(record, slot));
  }

  async #advance(record: HeadRecord, slot?: HeadSlot): Promise<void> {
    const history = this.#validateAdvance(record);
    if (history === undefined) return;
    await this.#write(record, slot);
    history.push(copyRecord(record));
  }

  // Both catch-up reads and new writes must extend the verified prefix.
  #validateAdvance(record: HeadRecord): HeadRecord[] | undefined {
    const history = this.#histories.get(record.view);
    if (history === undefined) {
      fail({
        ok: false,
        code: 'gap',
        message: `signed head view ${record.view} has no genesis record`,
      });
    }
    const recordVerification = verifyHead(record);
    if (!recordVerification.ok) {
      fail(recordVerification);
    }
    const current = history.at(-1);
    if (current?.id === record.id) {
      return;
    }
    if (current !== undefined && record.version <= current.version) {
      fail({
        ok: false,
        code: record.version === current.version ? 'fork' : 'rollback',
        message:
          record.version === current.version
            ? 'head record conflicts at the current version'
            : 'head record is older than the current version',
      });
    }
    if (current !== undefined && record.version > current.version + 1) {
      fail({
        ok: false,
        code: 'gap',
        message: 'head record skips one or more versions',
      });
    }
    const verified = verifyHeadChain([...history, record], {
      repo: this.#repo,
      view: record.view,
      owner: this.#owner,
      prefix: history,
    });
    if (!verified.ok) {
      fail(verified);
    }
    if (record.version !== history.length) {
      fail({
        ok: false,
        code: record.version < history.length ? 'rollback' : 'gap',
        message: 'head record is not the direct successor',
      });
    }
    return history;
  }

  async import(
    chain: readonly HeadRecord[],
    expectedOwner?: string
  ): Promise<void> {
    return this.#serialize(async () => {
      const first = chain[0];
      const view = first?.view;
      const local = view === undefined ? [] : this.history(view);
      const verified = verifyHeadChain(chain, {
        repo: this.#repo,
        view,
        owner: expectedOwner ?? this.#owner,
        prefix: local,
      });
      if (!verified.ok) {
        fail(verified);
      }
      if (first === undefined) {
        return;
      }
      for (const record of chain.slice(local.length)) {
        if (record.version === 0) {
          await this.#bootstrap(record);
        } else {
          await this.#advance(record);
        }
      }
    });
  }

  // One store publishes mutations in call order. The backend's atomic create
  // below extends the same fork protection across separate HeadStore instances.
  #serialize<T>(mutation: () => Promise<T>): Promise<T> {
    const result = this.#mutations.then(mutation, mutation);
    this.#mutations = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  async #write(record: HeadRecord, slot?: HeadSlot): Promise<void> {
    if (this.#backend === undefined) {
      return;
    }
    const key = keyFor(record.view, record.version);
    const bytes = encodeRecord(record);
    if (slot !== undefined) {
      if (await publishSlot(slot, record, bytes)) return;
    } else if (this.#backend.putIfAbsent !== undefined) {
      if (await this.#backend.putIfAbsent(key, bytes)) {
        return;
      }
    } else if ((await this.#backend.get(key)) === undefined) {
      await this.#backend.put(key, bytes);
      return;
    }

    const existingBytes = await this.#backend.get(key);
    if (existingBytes === undefined) {
      throw new Error(`signed-head record disappeared during create: ${key}`);
    }
    let existing: HeadRecord;
    try {
      existing = decodeRecord(existingBytes) as HeadRecord;
    } catch {
      throw new Error(`corrupt signed-head record already exists: ${key}`);
    }
    if (fenceParent(existing) !== undefined)
      fail({
        ok: false,
        code: 'fork',
        message: 'signed-head slot was fenced during publication',
      });
    const verified = verifyHead(existing);
    if (!verified.ok) {
      fail(verified);
    }
    if (existing.id !== record.id) {
      fail({
        ok: false,
        code: 'fork',
        message: `conflicting signed-head record already exists: ${key}`,
      });
    }
  }
}
