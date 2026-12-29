import type { BackendScan } from '@thaddeus.run/store';

export interface PaginationConfig {
  readonly defaultPageSize: number;
  readonly maxPageSize: number;
  readonly maxPageResponseBytes: number;
  readonly cursorCapacity: number;
  readonly cursorTtlMs: number;
}

export interface PageRequest {
  readonly limit: number;
  readonly cursor?: string;
}

export interface PageSource<T> {
  read(maxEntries: number): Promise<{
    items: readonly T[];
    done: boolean;
  }>;
  close(): Promise<void>;
}

export type PaginationErrorCode =
  | 'invalid_pagination'
  | 'pagination_cursor_invalid'
  | 'pagination_snapshot_changed'
  | 'pagination_capacity_exceeded'
  | 'page_item_too_large';

/** Carries one stable pagination failure code without request-derived data. */
export class PaginationError extends Error {
  readonly code: PaginationErrorCode;
  readonly status: number;

  constructor(code: PaginationErrorCode) {
    super(code);
    this.name = 'PaginationError';
    this.code = code;
    this.status =
      code === 'invalid_pagination'
        ? 400
        : code === 'pagination_cursor_invalid'
          ? 410
          : code === 'pagination_snapshot_changed'
            ? 409
            : code === 'pagination_capacity_exceeded'
              ? 429
              : 422;
  }
}

interface CursorSession {
  readonly binding: string;
  readonly resource?: string;
  readonly revision: number;
  readonly revisionNow: () => number;
  readonly source: BufferedPageSource<unknown>;
  pending?: AbortController;
  expiresAt: number;
  timer?: ReturnType<typeof setTimeout>;
  // Set by release(): the source is closed and the next page must fail.
  released?: boolean;
}

// Only commit observations for the items that survived byte packing, after
// validating the cursor and reserving any continuation the page needs.
export type PreparePage<T> = (
  candidates: readonly T[],
  signal: AbortSignal
) => Promise<(selected: readonly T[]) => Promise<void>>;

interface PageInput<T> {
  readonly request: PageRequest;
  readonly binding: string;
  // What the pages read, such as a repository name, so its owner can find and
  // release the cursors that keep it in memory.
  readonly resource?: string;
  readonly revisionNow: () => number;
  readonly createSource: () => Promise<PageSource<T>>;
  // Resolve per-request data before the synchronous wire-size checks.
  readonly prepare?: PreparePage<T>;
  readonly render: (items: readonly T[], nextCursor: string | null) => unknown;
  readonly maxBytes?: number;
  // Upper bound on the bytes an item adds to the empty rendered page.
  readonly itemBytes?: (item: T) => number;
  readonly isWithinLimit?: (body: unknown) => boolean;
}

export interface PageResult {
  readonly body: unknown;
  readonly nextCursor: string | null;
}

const CURSOR_BYTES = 32;
const CURSOR_LENGTH = 43;
const CURSOR_PLACEHOLDER = 'x'.repeat(CURSOR_LENGTH);
const encoder = new TextEncoder();

/** Parses strict, duplicate-free public pagination parameters. */
export function parsePagination(
  url: URL,
  config: Pick<PaginationConfig, 'defaultPageSize' | 'maxPageSize'>
): PageRequest {
  const limits = url.searchParams.getAll('limit');
  const cursors = url.searchParams.getAll('cursor');
  if (limits.length > 1 || cursors.length > 1) {
    throw new PaginationError('invalid_pagination');
  }
  let limit = config.defaultPageSize;
  if (limits.length === 1) {
    const raw = limits[0];
    if (!/^[1-9]\d*$/.test(raw)) {
      throw new PaginationError('invalid_pagination');
    }
    limit = Number(raw);
    if (!Number.isSafeInteger(limit) || limit > config.maxPageSize) {
      throw new PaginationError('invalid_pagination');
    }
  }
  if (cursors.length === 1 && cursors[0].length === 0) {
    throw new PaginationError('invalid_pagination');
  }
  return {
    limit,
    ...(cursors.length === 1 ? { cursor: cursors[0] } : {}),
  };
}

/** Owns one-use continuation sessions and closes every abandoned source. */
export class CursorRegistry {
  readonly #config: PaginationConfig;
  readonly #sessions = new Map<string, CursorSession>();
  // Pages being built, per resource. A continuation's session leaves
  // #sessions when its cursor is taken, and a first page has none yet, so
  // these count as held until page() returns.
  readonly #inFlight = new Map<string, number>();
  readonly #shutdown = new AbortController();

  constructor(config: PaginationConfig) {
    this.#config = config;
  }

  get activeCount(): number {
    return this.#sessions.size;
  }

  async page<T>(input: PageInput<T>): Promise<PageResult> {
    const { resource } = input;
    if (resource === undefined) return this.#page(input);
    this.#inFlight.set(resource, (this.#inFlight.get(resource) ?? 0) + 1);
    try {
      return await this.#page(input);
    } finally {
      const left = (this.#inFlight.get(resource) ?? 1) - 1;
      if (left > 0) this.#inFlight.set(resource, left);
      else this.#inFlight.delete(resource);
    }
  }

  async #page<T>(input: PageInput<T>): Promise<PageResult> {
    if (this.#shutdown.signal.aborted) {
      throw new PaginationError('pagination_cursor_invalid');
    }
    const initialRevision = input.revisionNow();
    await this.#cleanupExpired();
    let source: BufferedPageSource<T>;
    let capturedRevision: number;
    if (input.request.cursor === undefined) {
      capturedRevision = initialRevision;
      source = new BufferedPageSource(await input.createSource());
    } else {
      const session = this.#take(input.request.cursor);
      if (session === undefined || session.binding !== input.binding) {
        if (session !== undefined) await session.source.close();
        throw new PaginationError('pagination_cursor_invalid');
      }
      // Its owner released what it read; release() already closed the source.
      if (session.released === true) {
        throw new PaginationError('pagination_snapshot_changed');
      }
      capturedRevision = session.revision;
      source = session.source as BufferedPageSource<T>;
      // A cache eviction can replace the route's clock with a fresh instance.
      // The original clock must still agree before its retained source is used.
      if (session.revisionNow() !== capturedRevision) {
        await source.close();
        throw new PaginationError('pagination_snapshot_changed');
      }
    }

    if (
      capturedRevision % 2 !== 0 ||
      input.revisionNow() !== capturedRevision
    ) {
      await source.close();
      throw new PaginationError('pagination_snapshot_changed');
    }

    try {
      const maxBytes = input.maxBytes ?? this.#config.maxPageResponseBytes;
      const chunk = await source.readPage(input, maxBytes);
      if (chunk.items.length > input.request.limit) {
        throw new Error('page source exceeded its read budget');
      }
      let items = [...chunk.items];
      let done = chunk.done;
      let pending: AbortController | undefined;
      let commit: ((selected: readonly T[]) => Promise<void>) | undefined;
      if (input.prepare !== undefined) {
        pending = new AbortController();
        // Final pages have no cursor session for close() to walk.
        commit = await input.prepare(
          items,
          AbortSignal.any([pending.signal, this.#shutdown.signal])
        );
      }
      const knownToFit = chunk.fits === true && input.prepare === undefined;
      let body =
        knownToFit && !done && input.isWithinLimit === undefined
          ? undefined
          : input.render(items, done ? null : CURSOR_PLACEHOLDER);
      while (
        (!knownToFit && encodedBytes(body) > maxBytes) ||
        (input.isWithinLimit !== undefined && !input.isWithinLimit(body))
      ) {
        const item = items.pop();
        if (item === undefined) {
          throw new PaginationError('page_item_too_large');
        }
        source.prepend(item);
        done = false;
        if (items.length === 0) {
          throw new PaginationError('page_item_too_large');
        }
        body = input.render(items, CURSOR_PLACEHOLDER);
      }
      if (input.revisionNow() !== capturedRevision) {
        throw new PaginationError('pagination_snapshot_changed');
      }
      if (done) {
        await source.close();
        if (commit !== undefined) {
          await commit(items);
          body = input.render(items, null);
        }
        return { body, nextCursor: null };
      }
      const nextCursor = await this.#reserve({
        binding: input.binding,
        resource: input.resource,
        revision: capturedRevision,
        revisionNow: input.revisionNow,
        source: source as BufferedPageSource<unknown>,
        // Reserve capacity while the signer runs. The reader's time starts
        // only after the page is ready to return.
        pending,
        expiresAt: Infinity,
      });
      try {
        if (commit !== undefined) await commit(items);
        body = input.render(items, nextCursor);
        this.#activate(nextCursor);
        return { body, nextCursor };
      } catch (error) {
        this.#take(nextCursor);
        throw error;
      }
    } catch (error) {
      await source.close();
      throw error;
    }
  }

  /** The resources that live, unreleased cursors or pages being built read. */
  heldResources(): Set<string> {
    const held = new Set<string>(this.#inFlight.keys());
    for (const session of this.#sessions.values()) {
      if (session.resource !== undefined && session.released !== true) {
        held.add(session.resource);
      }
    }
    return held;
  }

  /**
   * Closes the source of every live cursor that reads this resource, so the
   * memory it holds is freed now, and keeps each cursor so its next page fails
   * with pagination_snapshot_changed rather than reading a closed source.
   */
  async release(resource: string): Promise<void> {
    const closing: Promise<void>[] = [];
    for (const [token, session] of this.#sessions) {
      if (session.resource !== resource || session.released === true) continue;
      session.released = true;
      // A reservation has no reader yet. Only issued cursors need a tombstone.
      if (session.pending !== undefined) {
        this.#sessions.delete(token);
        session.pending.abort();
      }
      closing.push(session.source.close());
    }
    await Promise.all(closing);
  }

  /** Idempotently invalidates every outstanding cursor and releases resources. */
  async close(): Promise<void> {
    if (this.#shutdown.signal.aborted && this.#sessions.size === 0) return;
    this.#shutdown.abort();
    const sessions = [...this.#sessions.values()];
    this.#sessions.clear();
    await Promise.all(
      sessions.map(async (session) => {
        if (session.timer !== undefined) clearTimeout(session.timer);
        await session.source.close();
      })
    );
  }

  #take(token: string): CursorSession | undefined {
    const session = this.#sessions.get(token);
    if (session === undefined) return undefined;
    // Delete synchronously before any await so concurrent replay has one winner.
    this.#sessions.delete(token);
    if (session.timer !== undefined) clearTimeout(session.timer);
    if (session.expiresAt <= Date.now()) {
      void session.source.close().catch(() => {});
      return undefined;
    }
    return session;
  }

  async #reserve(session: CursorSession): Promise<string> {
    await this.#cleanupExpired();
    // The snapshot may have changed while cleanup ran, and its owner may have
    // released this resource before the cursor was registered for release()
    // to find. Refuse the cursor rather than keep the old snapshot alive.
    if (session.revisionNow() !== session.revision) {
      await session.source.close();
      throw new PaginationError('pagination_snapshot_changed');
    }
    if (this.#shutdown.signal.aborted) {
      await session.source.close();
      throw new PaginationError('pagination_cursor_invalid');
    }
    if (this.#sessions.size >= this.#config.cursorCapacity) {
      await session.source.close();
      throw new PaginationError('pagination_capacity_exceeded');
    }
    let token: string;
    do {
      token = Buffer.from(
        crypto.getRandomValues(new Uint8Array(CURSOR_BYTES))
      ).toString('base64url');
    } while (this.#sessions.has(token));
    this.#sessions.set(token, session);
    return token;
  }

  #activate(token: string): void {
    const session = this.#sessions.get(token);
    if (session === undefined) {
      throw new PaginationError('pagination_cursor_invalid');
    }
    if (
      session.released === true ||
      session.revisionNow() !== session.revision
    ) {
      throw new PaginationError('pagination_snapshot_changed');
    }
    session.pending = undefined;
    session.expiresAt = Date.now() + this.#config.cursorTtlMs;
    session.timer = setTimeout(
      () => {
        if (this.#sessions.get(token) !== session) return;
        this.#sessions.delete(token);
        void session.source.close().catch(() => {});
      },
      this.#config.cursorTtlMs
    );
    session.timer.unref?.();
  }

  async #cleanupExpired(): Promise<void> {
    const current = Date.now();
    const expired: CursorSession[] = [];
    for (const [token, session] of this.#sessions) {
      if (session.expiresAt > current) continue;
      this.#sessions.delete(token);
      if (session.timer !== undefined) clearTimeout(session.timer);
      expired.push(session);
    }
    await Promise.all(expired.map((session) => session.source.close()));
  }
}

/** Adds pushback needed when response-byte packing stops before a source page. */
class BufferedPageSource<T> implements PageSource<T> {
  readonly #source: PageSource<T>;
  readonly #pending: T[] = [];
  #closed = false;

  constructor(source: PageSource<T>) {
    this.#source = source;
  }

  prepend(item: T): void {
    this.#pending.unshift(item);
  }

  // When the route knows each record's wire size, stop encoding at the
  // byte limit and keep just the first record that didn't fit.
  async readPage(
    input: PageInput<T>,
    maxBytes: number
  ): Promise<{ items: readonly T[]; done: boolean; fits?: boolean }> {
    const { limit } = input.request;
    if (input.itemBytes === undefined) return this.read(limit);
    let remaining =
      maxBytes - encodedBytes(input.render([], CURSOR_PLACEHOLDER));
    const items: T[] = [];
    let done = false;
    while (!done && items.length < limit) {
      const page = await this.read(1);
      if (page.items.length > 1) {
        throw new Error('page source exceeded its read budget');
      }
      done = page.done;
      if (page.items.length === 0) break;
      const item = page.items[0];
      const bytes = input.itemBytes(item);
      if (bytes > remaining) {
        if (items.length > 0) {
          this.prepend(item);
          done = false;
          break;
        }
        // A lone item may fit without a cursor. If even that fails,
        // refuse it before asking the source to encode another record.
        if (encodedBytes(input.render([item], null)) > maxBytes) {
          throw new PaginationError('page_item_too_large');
        }
      }
      remaining -= bytes;
      items.push(item);
    }
    return { items, done, fits: remaining >= 0 };
  }

  async read(
    maxEntries: number
  ): Promise<{ items: readonly T[]; done: boolean }> {
    const items = this.#pending.splice(0, maxEntries);
    if (items.length === maxEntries) return { items, done: false };
    const page = await this.#source.read(maxEntries - items.length);
    items.push(...page.items);
    return { items, done: page.done && this.#pending.length === 0 };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#pending.length = 0;
    await this.#source.close();
  }
}

/** Adapts an in-memory array to the same bounded page-source contract. */
export function arrayPageSource<T>(items: readonly T[]): PageSource<T> {
  let offset = 0;
  return {
    read: async (maxEntries) => {
      const page = items.slice(offset, offset + maxEntries);
      offset += page.length;
      return { items: page, done: offset >= items.length };
    },
    close: async () => {
      offset = items.length;
    },
  };
}

/** Adapts an async generator while pulling no more than the requested budget. */
export function asyncIteratorPageSource<T>(
  iterator: AsyncIterator<T>
): PageSource<T> {
  let done = false;
  return {
    read: async (maxEntries) => {
      const items: T[] = [];
      for (let inspected = 0; inspected < maxEntries; inspected += 1) {
        const entry = await iterator.next();
        if (entry.done === true) {
          done = true;
          break;
        }
        items.push(entry.value);
      }
      return { items, done };
    },
    close: async () => {
      if (done) return;
      done = true;
      await iterator.return?.();
    },
  };
}

/** Maps one bounded backend scan page without ever falling back to `list()`. */
export function backendPageSource<T>(
  scan: BackendScan,
  map: (key: string) => Promise<T | undefined>
): PageSource<T> {
  return {
    read: async (maxEntries) => {
      const page = await scan.read(maxEntries);
      const items: T[] = [];
      for (const key of page.keys) {
        const item = await map(key);
        if (item !== undefined) items.push(item);
      }
      return { items, done: page.done };
    },
    close: () => scan.close(),
  };
}

/** Maps a pagination failure to its stable, privacy-safe response body. */
export function paginationErrorBody(error: PaginationError): {
  error: string;
  code: PaginationErrorCode;
} {
  const messages: Record<PaginationErrorCode, string> = {
    invalid_pagination: 'invalid pagination parameters',
    pagination_cursor_invalid: 'pagination cursor is invalid',
    pagination_snapshot_changed: 'pagination snapshot changed',
    pagination_capacity_exceeded: 'pagination cursor capacity exceeded',
    page_item_too_large: 'stored page item is too large',
  };
  return { error: messages[error.code], code: error.code };
}

function encodedBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).length;
}
