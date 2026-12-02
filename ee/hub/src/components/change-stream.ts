// Reading a change's parts in the browser. A part is NDJSON, one line per
// file; readParts hands each file over as soon as its line is whole,
// ChangeWindow reads the parts, checks each against the page data, and
// keeps a bounded window of consecutive files in the view, and itemOf turns
// each file into what CodeView shows.

import { type CodeViewItem, processFile } from '@pierre/diffs';

/**
 * One line of a change part: a file's patch in git's format, or null for a
 * binary file and for a file too large to show: a whole patch whose two
 * sides pass 8 MiB together, or on a version without stored patches a file
 * past the part's read budget.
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

/**
 * The most patch lines the view holds at once, each file's header counted
 * as FILE_LINES, apart from the files on screen and one file below them.
 * Pierre draws a line 20 px high, so 300,000 lines are at most 6M px even
 * in the stacked layout, where every patch line is a row: half of the 12M
 * px past which CodeView pages its scroller, which a reader's wheel could
 * not get past at 10M lines. Files read ahead wait outside this budget,
 * parsed: up to about one step and one part (a part is at most 16 MiB of
 * patch text).
 */
export const WINDOW_LINES = 300_000;
/**
 * The most patch lines one step shows when the reader nears an end of the
 * window, so the window moves by a third of itself at a time.
 */
export const STEP_LINES = 100_000;
/** What a file's header and the gap after it take, in lines. */
export const FILE_LINES = 3;

/** What the page shows about the window. */
export interface WindowStatus {
  /** The index of the first file shown. */
  readonly first: number;
  /** One past the index of the last file shown. */
  readonly end: number;
  /** Whether a part is being read. */
  readonly reading: boolean;
  /** Whether files the reader asked for are still to come. */
  readonly loading: boolean;
  /** Why the last part stopped, until a retry. */
  readonly failed: string | null;
}

/** Where the window's files go: CodeView, or a list in a test. */
export interface WindowView<T> {
  /** Adds items below what is shown. */
  append(items: readonly T[]): void;
  /**
   * Shows exactly `items`, which keep every file now on screen, and keeps
   * those where they are on screen.
   */
  replace(items: readonly T[]): void;
  /**
   * The offsets, into what is shown, of the first and the last file on
   * screen, or null while nothing is.
   */
  onScreen(): { readonly first: number; readonly last: number } | null;
}

export interface ChangeWindowOptions<T> {
  /** Every changed path the page lists, in order. */
  readonly paths: readonly string[];
  /** The parts those files come in, from the page data. */
  readonly parts: readonly PartRange[];
  /** Requests part `n`. Any part may be requested again at any time. */
  readonly fetch: (n: number, signal: AbortSignal) => Promise<Response>;
  /** Turns a file into an item, as soon as its line is read. */
  readonly parse: (file: ChangedFile, index: number) => T;
  /** How many lines an item takes. */
  readonly lines: (item: T) => number;
  readonly view: WindowView<T>;
  /** Called whenever `status()` may have changed. */
  readonly changed: () => void;
  /** WINDOW_LINES unless a test wants less. */
  readonly budget?: number;
  /** STEP_LINES unless a test wants less. */
  readonly step?: number;
}

/**
 * A window of consecutive files of a change in the view, never more than
 * `budget` lines except for what is on screen. The parts are read one at a
 * time and every part is checked against the page data: its lines must name
 * the part's paths in order and be exactly as many. A part that ends short,
 * names other files or holds a line too many stops the window with a
 * message; `retry` reads that part again, for the same side of the window,
 * and skips the files that already arrived.
 *
 * - The first part shows as it arrives, and the one after it is read ahead.
 * - `more` (the reader nears the end) shows the next files, at most `step`
 *   lines of them, from what was read ahead or as they arrive; files above
 *   the screen past the budget go in the same change.
 * - `back` (the reader nears the top) reads the part before the window
 *   again and puts up to `step` lines of its files above; files below the
 *   screen past the budget go, and are read again when the reader comes
 *   back down. If the reader went down the window while the part was read
 *   and the files would not fit, they are dropped.
 * - `jump` starts a new window at a file: what was shown goes, and the
 *   file's part is read from that file on.
 *
 * Files [first, end) are shown, each once, in order.
 */
export class ChangeWindow<T> {
  readonly #options: ChangeWindowOptions<T>;
  readonly #budget: number;
  readonly #step: number;
  // Files [lo, hi) are shown: `shown` holds their items, `weights` their
  // lines and `total` the sum.
  #lo = 0;
  #hi = 0;
  #shown: T[] = [];
  #weights: number[] = [];
  #total = 0;
  // Files [hi, hi + ahead.length) have arrived, parsed, and wait to show.
  #ahead: { item: T; lines: number }[] = [];
  #aheadLines = 0;
  // Files [hi, releasedEnd) show as soon as they arrive, until `stepLeft`
  // more lines have shown.
  #releasedEnd = 0;
  #stepLeft = 0;
  // Whether the reader asked for the files before lo.
  #backWanted = false;
  // Whether to read a part ahead of what may show. Not after files below
  // the screen were dropped for files above it, until the reader comes
  // back down.
  #readAhead = true;
  // The read under way and what stops it.
  #reading: 'forward' | 'back' | null = null;
  #stopRead: AbortController | null = null;
  #stopped = false;
  #failed: string | null = null;
  // The read that failed, which `retry` runs again: a part can fail after
  // all its files are in, as when it holds one line too many, so the part
  // still to come is not always the one that failed.
  #failedRead: { kind: 'forward' | 'back'; part: number } | null = null;

  constructor(options: ChangeWindowOptions<T>) {
    this.#options = options;
    this.#budget = options.budget ?? WINDOW_LINES;
    this.#step = options.step ?? STEP_LINES;
  }

  status(): WindowStatus {
    return {
      first: this.#lo,
      end: this.#hi,
      reading: this.#reading !== null,
      loading: this.#failed === null && (this.#wanted() || this.#backWanted),
      failed: this.#failed,
    };
  }

  /** Starts reading the first part. */
  start(): void {
    if (this.#options.parts.length === 0) return;
    this.#releasedEnd = this.#partEnd(0);
    this.#stepLeft = this.#step;
    this.#pump();
  }

  /** Stops reading for good, as when the page goes away. */
  stop(): void {
    this.#stopped = true;
    this.#stopRead?.abort();
  }

  /** Shows the next files once the last step is shown. */
  more(): void {
    if (this.#failed !== null || this.#hi >= this.#options.paths.length) return;
    if (this.#wanted()) return;
    this.#releasedEnd = this.#partEnd(this.#partOf(this.#hi));
    this.#stepLeft = this.#step;
    this.#readAhead = true;
    this.#flush();
    this.#pump();
    this.#options.changed();
  }

  /**
   * Reads the files before the window, once something is shown. A read
   * ahead stops for it; a read of files the reader asked for finishes first.
   */
  back(): void {
    if (this.#failed !== null || this.#backWanted) return;
    if (this.#lo === 0 || this.#hi === this.#lo) return;
    this.#backWanted = true;
    if (this.#reading === 'forward' && !this.#wanted()) this.#stopRead?.abort();
    this.#pump();
    this.#options.changed();
  }

  /** Starts a new window at file `index`. */
  jump(index: number): void {
    if (index < 0 || index >= this.#options.paths.length) return;
    this.#stopRead?.abort();
    this.#lo = index;
    this.#hi = index;
    this.#shown = [];
    this.#weights = [];
    this.#total = 0;
    this.#ahead = [];
    this.#aheadLines = 0;
    this.#releasedEnd = this.#partEnd(this.#partOf(index));
    this.#stepLeft = this.#step;
    this.#backWanted = false;
    this.#readAhead = true;
    this.#failed = null;
    this.#failedRead = null;
    this.#options.view.replace([]);
    this.#pump();
    this.#options.changed();
  }

  /**
   * Reads the part that failed again, for below or above the window as it
   * was read, checked from its start; the files already shown or read ahead
   * are skipped.
   */
  retry(): void {
    if (this.#failed === null) return;
    const read = this.#failedRead;
    this.#failed = null;
    this.#failedRead = null;
    if (read !== null && !this.#stopped && this.#reading === null) {
      void this.#run(read.kind, read.part);
    } else {
      this.#pump();
    }
    this.#options.changed();
  }

  // Whether files the reader asked for below the window are still to show.
  #wanted(): boolean {
    return this.#hi < this.#releasedEnd && this.#stepLeft > 0;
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

  // One past the index of part `n`'s last file.
  #partEnd(n: number): number {
    const range = this.#options.parts[n];
    return range === undefined ? 0 : range.start + range.count;
  }

  // Starts the next read, if one is due and none is under way: the files
  // before the window when the reader asked for them, else the next files
  // below, if the reader asked for them or to read one part ahead of what
  // may show.
  #pump(): void {
    if (this.#stopped || this.#failed !== null || this.#reading !== null)
      return;
    if (this.#backWanted && this.#lo > 0 && this.#hi > this.#lo) {
      void this.#run('back', this.#partOf(this.#lo - 1));
      return;
    }
    const received = this.#hi + this.#ahead.length;
    if (received >= this.#options.paths.length) return;
    const part = this.#partOf(received);
    const ahead =
      this.#readAhead &&
      this.#aheadLines < this.#step &&
      part <= this.#partOf(Math.max(this.#releasedEnd, 1) - 1) + 1;
    if (this.#wanted() || ahead) void this.#run('forward', part);
  }

  // Runs one read of part `n` and starts the next one after it. A read that
  // was stopped, by `jump`, `back` or `stop`, is not a failure.
  async #run(kind: 'forward' | 'back', n: number): Promise<void> {
    const stop = new AbortController();
    this.#reading = kind;
    this.#stopRead = stop;
    this.#options.changed();
    try {
      if (kind === 'forward') await this.#readForward(n, stop.signal);
      else await this.#readBack(n, stop.signal);
    } catch (error) {
      if (!stop.signal.aborted) {
        this.#failed = error instanceof Moved ? MOVED : SHORT;
        this.#failedRead = { kind, part: n };
      }
    } finally {
      this.#reading = null;
      this.#stopRead = null;
    }
    if (this.#stopped) return;
    this.#pump();
    this.#options.changed();
  }

  // Reads part `n` from its start, checking each line's path, and holds the
  // files from the next one to arrive on.
  async #readForward(n: number, signal: AbortSignal): Promise<void> {
    await this.#read(n, signal, (file, index) => {
      if (index !== this.#hi + this.#ahead.length) return;
      const item = this.#options.parse(file, index);
      const lines = this.#options.lines(item);
      this.#ahead.push({ item, lines });
      this.#aheadLines += lines;
      this.#flush();
    });
  }

  // Reads part `n` again for the files before the window, and puts the
  // last `step` lines of them above it. A reader who went down the window
  // while the part was read, as to its last file, gets them only if the
  // window stays within its budget apart from the files on screen: files
  // below the screen can make room, but with the last file on screen there
  // are none. Otherwise the files are dropped and the request ends; a
  // reader who comes back to the top asks again.
  async #readBack(n: number, signal: AbortSignal): Promise<void> {
    const lo = this.#lo;
    const from = this.#options.view.onScreen();
    const before: { file: ChangedFile; index: number }[] = [];
    await this.#read(n, signal, (file, index) => {
      if (index < lo) before.push({ file, index });
    });
    // The window moved while the part was read, as when the reader went
    // down: the files no longer fit above it, and a reader back at the top
    // asks again.
    if (this.#lo !== lo) {
      this.#backWanted = false;
      return;
    }
    const items: T[] = [];
    const weights: number[] = [];
    let added = 0;
    for (let i = before.length - 1; i >= 0 && added < this.#step; i--) {
      const { file, index } = before[i] ?? {};
      if (file === undefined || index === undefined) break;
      const item = this.#options.parse(file, index);
      const lines = this.#options.lines(item);
      items.push(item);
      weights.push(lines);
      added += lines;
    }
    items.reverse();
    weights.reverse();
    const screen = this.#options.view.onScreen();
    if (screen !== null && from !== null && screen.first > from.first) {
      let above = 0;
      for (let i = 0; i < screen.first; i++) above += this.#weights[i] ?? 0;
      if (added + above > this.#budget) {
        this.#backWanted = false;
        return;
      }
    }
    this.#lo -= items.length;
    this.#shown = [...items, ...this.#shown];
    this.#weights = [...weights, ...this.#weights];
    this.#total += added;
    this.#backWanted = false;
    this.#trimBottom(
      screen === null ? this.#shown.length - 1 : screen.last + items.length
    );
    this.#options.view.replace(this.#shown);
  }

  // Reads part `n`, checks that each line names the next path of the part
  // and that the part holds exactly its count, and hands each file over
  // with its index.
  async #read(
    n: number,
    signal: AbortSignal,
    onFile: (file: ChangedFile, index: number) => void
  ): Promise<void> {
    const { paths, parts } = this.#options;
    const range = parts[n];
    if (range === undefined) throw new Error(SHORT);
    const res = await this.#options.fetch(n, signal);
    if (!res.ok || res.body === null) throw new Error(SHORT);
    let line = 0;
    await readParts(res.body, (file) => {
      if (signal.aborted) throw new Error(SHORT);
      const index = range.start + line;
      if (line >= range.count || file.path !== paths[index]) throw new Moved();
      line += 1;
      onFile(file, index);
    });
    if (line !== range.count) throw new Error(SHORT);
  }

  // Shows the held files the reader asked for, and drops files above the
  // screen past the budget in the same change. A file that would leave the
  // window past its budget even once the files above the screen go ends the
  // step, as when the reader asks for more from the top of the window;
  // while no file shown is below the screen, one shows anyway, so a reader
  // at the end can always go on.
  #flush(): void {
    const added: T[] = [];
    const screen =
      this.#ahead.length > 0 && this.#wanted()
        ? this.#options.view.onScreen()
        : null;
    let above = 0;
    for (let i = 0; screen !== null && i < screen.first; i++)
      above += this.#weights[i] ?? 0;
    let full = false;
    while (this.#ahead.length > 0 && this.#wanted()) {
      const next = this.#ahead[0];
      if (next === undefined) break;
      const below = screen !== null && this.#shown.length - 1 > screen.last;
      if (below && this.#total + next.lines - above > this.#budget) {
        full = true;
        break;
      }
      this.#ahead.shift();
      this.#aheadLines -= next.lines;
      this.#shown.push(next.item);
      this.#weights.push(next.lines);
      this.#total += next.lines;
      this.#hi += 1;
      this.#stepLeft -= next.lines;
      added.push(next.item);
    }
    if (full) this.#stepLeft = 0;
    if (this.#stepLeft <= 0) this.#releasedEnd = this.#hi;
    if (added.length === 0) {
      if (full) this.#options.changed();
      return;
    }
    if (this.#trimTop()) this.#options.view.replace(this.#shown);
    else this.#options.view.append(added);
    this.#options.changed();
  }

  // Drops files from the top while the window is past its budget and the
  // file is above the screen. Says whether any went.
  #trimTop(): boolean {
    if (this.#total <= this.#budget) return false;
    const screen = this.#options.view.onScreen();
    if (screen === null) return false;
    let drop = 0;
    while (this.#total > this.#budget && drop < screen.first) {
      this.#total -= this.#weights[drop] ?? 0;
      drop += 1;
    }
    if (drop === 0) return false;
    this.#shown.splice(0, drop);
    this.#weights.splice(0, drop);
    this.#lo += drop;
    return true;
  }

  // Drops files from the bottom while the window is past its budget and the
  // file is below the one at offset `last`, the last on screen. What was
  // read ahead follows files no longer shown, so it goes too, and is read
  // again when the reader comes back down.
  #trimBottom(last: number): void {
    let keep = this.#shown.length;
    while (this.#total > this.#budget && keep - 1 > last) {
      keep -= 1;
      this.#total -= this.#weights[keep] ?? 0;
    }
    if (keep === this.#shown.length) return;
    this.#shown.length = keep;
    this.#weights.length = keep;
    this.#hi = this.#lo + keep;
    this.#ahead = [];
    this.#aheadLines = 0;
    this.#releasedEnd = this.#hi;
    this.#stepLeft = 0;
    this.#readAhead = false;
  }
}

/**
 * The offsets, into a list of item tops in px from the top of the view, of
 * the first and the last item a screen `height` high at `top` reaches, or
 * null for no items.
 */
export function screenRange(
  tops: readonly number[],
  top: number,
  height: number
): { first: number; last: number } | null {
  if (tops.length === 0) return null;
  let first = 0;
  while (first + 1 < tops.length && (tops[first + 1] ?? 0) <= top) first += 1;
  let last = first;
  while (last + 1 < tops.length && (tops[last + 1] ?? 0) < top + height)
    last += 1;
  return { first, last };
}

/**
 * Where the view must scroll to keep an item where it was on screen: the
 * item's new top, less how far below the top of the screen it was.
 */
export function anchoredTop(
  before: { readonly top: number; readonly scrollTop: number },
  top: number
): number {
  return top - (before.top - before.scrollTop);
}

/** The status line's words for files [first, end) of `total`. */
export function windowLabel(first: number, end: number, total: number): string {
  const n = (x: number) => x.toLocaleString('en-US');
  if (end <= first) return `loading file ${n(first + 1)} of ${n(total)}`;
  if (end - first === 1) return `file ${n(first + 1)} of ${n(total)}`;
  return `files ${n(first + 1)} to ${n(end)} of ${n(total)}`;
}

/**
 * The lines an item takes in the window: its patch's rows in the stacked
 * layout, the taller one, or 1 for a note, and its header.
 */
export function itemLines(item: CodeViewItem<undefined>): number {
  return (
    FILE_LINES + (item.type === 'diff' ? item.fileDiff.unifiedLineCount : 1)
  );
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
 * (an added, deleted or rewritten file whose sides pass 8 MiB together, or a
 * file on a version migrated without stored patches), or a patch the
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
