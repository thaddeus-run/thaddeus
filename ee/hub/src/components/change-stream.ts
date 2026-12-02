// Reading a change's parts in the browser. A part is NDJSON, one line per
// file; readParts hands each file over as soon as its line is whole,
// PartLoader reads the parts in order, checks each against the page data,
// and decides when each part's files may show, and itemOf turns each file
// into what CodeView shows.

import { type CodeViewItem, processFile } from '@pierre/diffs';

/**
 * One line of a change part: a file's patch in git's format, or null for a
 * binary file and, on a version without stored patches, for a file too large
 * to show.
 */
export interface ChangedFile {
  readonly path: string;
  readonly kind: 'added' | 'deleted' | 'modified';
  readonly binary: boolean;
  readonly patch: string | null;
}

/** Where a part starts in the change's file list and how many files it holds. */
export interface PartRange {
  readonly start: number;
  readonly count: number;
}

/**
 * Reads one part's NDJSON body and calls `onFile` with each line as soon as
 * it is whole, even when a line arrives over many chunks. Rejects when the
 * body ends partway through a line or a line is not JSON. If `onFile`
 * throws, reading stops, the body is cancelled, and the error is rethrown.
 */
export async function readParts(
  body: ReadableStream<Uint8Array>,
  onFile: (file: ChangedFile) => void
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  // The text of the line so far, in the pieces it arrived in. Only the
  // newest piece is searched for the line's end, so a 20 MiB line costs one
  // pass, not one per chunk.
  let pending: string[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      const text = done
        ? decoder.decode()
        : decoder.decode(value, { stream: true });
      let from = 0;
      for (
        let end = text.indexOf('\n');
        end !== -1;
        end = text.indexOf('\n', from)
      ) {
        pending.push(text.slice(from, end));
        const line = pending.join('');
        pending = [];
        from = end + 1;
        if (line !== '') onFile(JSON.parse(line) as ChangedFile);
      }
      if (from < text.length) pending.push(text.slice(from));
      if (done) break;
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  if (pending.some((piece) => piece !== '')) {
    throw new Error('The part ended partway through a line.');
  }
}

const SHORT = 'This part of the change did not load in full.';
const MOVED =
  'This change no longer matches the page. Reload the page to see it.';

// A part that holds other files than the page data gives it, as when the
// change or the viewer's grant moved on since the page loaded.
class Moved extends Error {}

/** What the page shows about the loading. */
export interface LoaderStatus {
  /** How many files, from the first, have been handed to `show`. */
  readonly shown: number;
  /** Whether a part is being read. */
  readonly reading: boolean;
  /** Whether files the reader asked for are still to come. */
  readonly loading: boolean;
  /** Why the last part stopped, until a retry. */
  readonly failed: string | null;
}

export interface PartLoaderOptions<T> {
  /** Every changed path the page lists, in order. */
  readonly paths: readonly string[];
  /** The parts those files come in, from the page data. */
  readonly parts: readonly PartRange[];
  /** Requests part `n`. */
  readonly fetch: (n: number, signal: AbortSignal) => Promise<Response>;
  /** Turns a file into what `show` takes, as soon as its line is read. */
  readonly parse: (file: ChangedFile, index: number) => T;
  /** Shows the next files in order. */
  readonly show: (items: T[]) => void;
  /** Called whenever `status()` may have changed. */
  readonly changed: () => void;
}

/**
 * Reads a change's parts in order, one at a time, and shows their files in
 * order. The first part shows as it arrives. Each later part shows when the
 * page calls `more` (the reader nears the end of what is shown) or `through`
 * (the reader opens a file in it). One part past what may show is read
 * ahead and held, parsed, so `more` shows it at once.
 *
 * Each part is checked against the page data: its lines must name the
 * part's paths in order and be exactly as many. A part that ends short
 * stops the loader with a message; `retry` reads it again and skips the
 * files that already arrived.
 */
export class PartLoader<T> {
  readonly #options: PartLoaderOptions<T>;
  readonly #abort = new AbortController();
  // Files [0, received) have arrived whole; files [0, shown) are shown;
  // `held` holds files [shown, received), parsed.
  #received = 0;
  #shown = 0;
  #held: T[] = [];
  // Parts [0, released) may show.
  #released = 1;
  #reading = false;
  #failed: string | null = null;

  constructor(options: PartLoaderOptions<T>) {
    this.#options = options;
  }

  status(): LoaderStatus {
    return {
      shown: this.#shown,
      reading: this.#reading,
      loading: this.#failed === null && this.#shown < this.#releasedEnd(),
      failed: this.#failed,
    };
  }

  /** Starts reading the first part. */
  start(): void {
    void this.#run();
  }

  /** Stops reading for good, as when the page goes away. */
  stop(): void {
    this.#abort.abort();
  }

  /**
   * Lets the next part show once every part before it has, and reads the
   * one after it ahead.
   */
  more(): void {
    const { parts } = this.#options;
    if (this.#shown < this.#releasedEnd() || this.#released >= parts.length)
      return;
    this.#released += 1;
    this.#flush();
    void this.#run();
  }

  /** Lets every part up to the one holding file `index` show. */
  through(index: number): void {
    const part = this.#partOf(index);
    if (part < 0 || part < this.#released) return;
    this.#released = part + 1;
    this.#flush();
    void this.#run();
  }

  /** Reads the part that failed again. */
  retry(): void {
    this.#failed = null;
    this.#options.changed();
    void this.#run();
  }

  // The index of the part that holds file `index`, or -1.
  #partOf(index: number): number {
    const { parts } = this.#options;
    let low = 0;
    let high = parts.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const range = parts[mid];
      if (range === undefined) return -1;
      if (index < range.start) high = mid - 1;
      else if (index >= range.start + range.count) low = mid + 1;
      else return mid;
    }
    return -1;
  }

  // The index one past the last file that may show.
  #releasedEnd(): number {
    const last = this.#options.parts[this.#released - 1];
    return last === undefined ? 0 : last.start + last.count;
  }

  // Reads parts in order while the next file to arrive is in a part that
  // may show or in the one after it.
  async #run(): Promise<void> {
    if (this.#reading || this.#failed !== null) return;
    const { paths } = this.#options;
    const { signal } = this.#abort;
    this.#reading = true;
    this.#options.changed();
    try {
      while (!signal.aborted && this.#received < paths.length) {
        const part = this.#partOf(this.#received);
        if (part < 0 || part > this.#released) break;
        await this.#read(part, signal);
      }
    } catch (error) {
      if (!signal.aborted)
        this.#failed = error instanceof Moved ? MOVED : SHORT;
    } finally {
      this.#reading = false;
      if (!signal.aborted) this.#options.changed();
    }
  }

  // Reads part `n` from its start, checking each line's path, and keeps the
  // files that had not arrived before.
  async #read(n: number, signal: AbortSignal): Promise<void> {
    const { paths, parts } = this.#options;
    const range = parts[n];
    if (range === undefined) throw new Error(SHORT);
    const res = await this.#options.fetch(n, signal);
    if (!res.ok || res.body === null) throw new Error(SHORT);
    let line = 0;
    await readParts(res.body, (file) => {
      const index = range.start + line;
      if (line >= range.count || file.path !== paths[index]) throw new Moved();
      line += 1;
      if (index < this.#received) return;
      this.#held.push(this.#options.parse(file, index));
      this.#received += 1;
      this.#flush();
    });
    if (line !== range.count) throw new Error(SHORT);
  }

  // Shows the held files that may show.
  #flush(): void {
    const room = this.#releasedEnd() - this.#shown;
    if (room <= 0 || this.#held.length === 0) return;
    const items = this.#held.splice(0, room);
    this.#shown += items.length;
    this.#options.show(items);
    this.#options.changed();
  }
}

// A key for a patch's text in the worker pool's cache: its length and two
// 32-bit FNV-1a style hashes of its UTF-16 code units. The pool keeps
// highlighted diffs for the whole session, so the key must change when the
// text does, as after a repository is migrated again; one pass over the
// text costs far less than parsing it.
function textKey(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995);
  }
  return `${text.length.toString(36)}.${(a >>> 0).toString(36)}.${(b >>> 0).toString(36)}`;
}

// A one-line note in a file's place: a binary file, a file too large to
// show, or a patch Pierre could not read.
function noteItem(path: string, note: string): CodeViewItem<undefined> {
  return {
    id: path,
    type: 'file',
    file: {
      name: path,
      contents: note,
      lang: 'text',
      cacheKey: `note:${note}`,
    },
  };
}

/**
 * What CodeView shows for one line of a part: the file's patch as a partial
 * diff, parsed by `parse` (Pierre's processFile), whose context can be
 * expanded; or a one-line note for a binary file, a file too large to show
 * (only on a version migrated without stored patches), or a patch the
 * parser rejects or throws on. It never throws, so one bad patch cannot
 * stop its part. `keyBase` names the change in the pool's cache keys.
 */
export function itemOf(
  file: ChangedFile,
  keyBase: string,
  parse: typeof processFile = processFile
): CodeViewItem<undefined> {
  if (file.binary) return noteItem(file.path, `Binary file, ${file.kind}`);
  if (file.patch === null)
    return noteItem(file.path, `Too large to show on this page, ${file.kind}`);
  let fileDiff: ReturnType<typeof processFile>;
  try {
    fileDiff = parse(file.patch, {
      cacheKey: `${keyBase}:${file.path}:${textKey(file.patch)}`,
    });
  } catch {
    fileDiff = undefined;
  }
  if (fileDiff === undefined)
    return noteItem(file.path, `Could not show this patch, ${file.kind}`);
  // The patches carry no `new file` or `deleted file` line, so Pierre reads
  // every patch as a change with context left to load. An added or deleted
  // file's patch is already the whole file, so it says so, and Pierre offers
  // no context to expand.
  if (file.kind !== 'modified') {
    fileDiff.type = file.kind === 'added' ? 'new' : 'deleted';
    fileDiff.isPartial = false;
  }
  return { id: file.path, type: 'diff', fileDiff };
}
