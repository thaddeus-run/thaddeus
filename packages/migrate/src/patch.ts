import { structuredPatch } from 'diff';

import { MigrationError } from './errors';

/**
 * The most line insertions and deletions a patch looks for in a small file.
 * A file that needs more is shown as one hunk that deletes every old line
 * and adds every new one.
 */
export const PATCH_MAX_EDIT_LENGTH = 4_000;

/**
 * Lines times edits a patch may cost. jsdiff's work grows with the lines of
 * both sides times the edits it tries, so a larger file gets a lower cap:
 * `min(PATCH_MAX_EDIT_LENGTH, floor(PATCH_EDIT_BUDGET / lines))`. The cap
 * depends on the file alone, never on the clock, so every machine builds
 * the same patch. On the KVM host no file took more than about 1.6 s. A
 * `patches` slice also ends once the pairs it diffed add up to this much
 * work (see `patchWork`).
 */
export const PATCH_EDIT_BUDGET = 200_000_000;

/**
 * The most bytes, both sides together, of a change that gets a diff and
 * stored text. A larger change is stored as whole, decided without opening
 * either side, so the memory of building a patch stays a few times this.
 */
export const PATCH_TEXT_BYTES: number = 4 * 1024 * 1024;

/**
 * The most lines, both sides together, of a change that gets a diff and
 * stored text. jsdiff holds every line as a string of its own, about 74
 * bytes each, so a file of many short lines costs far more than its bytes.
 */
export const PATCH_TEXT_LINES = 200_000;

// Lines of context around each change, as git writes by default.
const CONTEXT = 3;

// A file is binary when a NUL byte is in its first 8 KiB, the hub's rule.
const BINARY_PREFIX = 8 * 1024;

const NO_NEWLINE = '\\ No newline at end of file';

// What git's marker adds after a last line with no newline: the newline the
// line lacks, the marker and its own newline.
const MARKER = new TextEncoder().encode(`\n${NO_NEWLINE}\n`);
const MARKER_BYTES = MARKER.length;

// The bytes of a newline and of the signs a whole patch puts before lines.
const NEWLINE = 0x0a;
const MINUS = 0x2d;
const PLUS = 0x2b;
// What starts a context line and a hunk header in a patch's text.
const SPACE = 0x20;
const AT = 0x40;

// 32-bit FNV-1a, to hash lines for the edit lower bound.
const FNV_OFFSET = 0x81_1c_9d_c5;
const FNV_PRIME = 0x01_00_01_93;

// Keeps a byte order mark as text, so a change to it shows in the patch.
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

/**
 * One file's change in one version. `text` is the change in git's patch
 * format, which Pierre's `processFile` reads; null for a binary file.
 */
export interface FilePatch {
  readonly path: string;
  readonly kind: 'added' | 'deleted' | 'modified';
  readonly binary: boolean;
  readonly text: string | null;
}

/**
 * A patch as the migration stores it and `patchesAt` reads it back. A
 * `whole` patch deletes every old line and adds every new one: an added or
 * deleted file, or a change over PATCH_TEXT_BYTES or PATCH_TEXT_LINES or
 * past the edit cap. Its text is not stored, since it is as large as both
 * versions; `wholeFilePatch` builds it from them. `text` is set only for a
 * modified text file within those bounds.
 */
export interface StoredFilePatch extends FilePatch {
  readonly whole: boolean;
}

/**
 * What decides a file's side of a patch without reading its text: its
 * size, whether it is binary (a NUL byte in its first 8 KiB) and how many
 * lines it has, counted as jsdiff splits them. `putMany` stores them for
 * each file it seals, so the patches step can decide without opening it.
 */
export interface FileFacts {
  readonly size: number;
  readonly binary: boolean;
  readonly lines: number;
}

/** The facts of a file's bytes, as `putMany` records them. */
export function fileFacts(bytes: Uint8Array): FileFacts {
  return {
    size: bytes.length,
    binary: isBinary(bytes),
    lines: countLines(bytes),
  };
}

/**
 * The patch a change gets when the facts of its sides settle it without
 * opening either: binary when a side is binary, and whole for an added or
 * deleted file or a change over PATCH_TEXT_BYTES or PATCH_TEXT_LINES. Null
 * for a change of two text sides within both bounds, which needs the diff.
 */
export function patchFromFacts(
  path: string,
  before: FileFacts | null,
  after: FileFacts | null
): StoredFilePatch | null {
  if (before === null && after === null) {
    throw new MigrationError(
      'malformed',
      `a patch of ${path} needs the file on at least one side`
    );
  }
  const kind: FilePatch['kind'] =
    before === null ? 'added' : after === null ? 'deleted' : 'modified';
  if (before?.binary === true || after?.binary === true) {
    return { path, kind, binary: true, whole: false, text: null };
  }
  const whole: StoredFilePatch = {
    path,
    kind,
    binary: false,
    whole: true,
    text: null,
  };
  if (before === null || after === null) return whole;
  if (before.size + after.size > PATCH_TEXT_BYTES) return whole;
  if (before.lines + after.lines > PATCH_TEXT_LINES) return whole;
  return null;
}

// One hunk as `structuredPatch` gives it: each line with its +, - or space
// and no newline, followed by a NO_NEWLINE line where the file ends without
// one.
interface Hunk {
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  readonly lines: readonly string[];
}

/**
 * The patch of one file between two versions: `before` is null for an added
 * file and `after` for a deleted one. Text gets `diff --git a/p b/p`, `---`
 * and `+++` lines with /dev/null for the absent side, and hunks with three
 * lines of context. An added or deleted file, or a change over
 * PATCH_TEXT_BYTES or PATCH_TEXT_LINES or past the edit cap, gets one hunk
 * that deletes every old line and adds every new one. A binary file on
 * either side has no text.
 */
export function patchFor(
  path: string,
  before: Uint8Array | null,
  after: Uint8Array | null
): FilePatch {
  const { kind, binary, whole, text } = storedPatchFor(path, before, after);
  return {
    path,
    kind,
    binary,
    text: whole ? wholeFilePatch(path, kind, before, after) : text,
  };
}

/**
 * What the migration stores for one file's change: `patchFor`, except that
 * a whole patch is only marked, not written out. `patchFromFacts` decides
 * from the bytes' facts; only a modified text file within PATCH_TEXT_BYTES
 * and PATCH_TEXT_LINES runs jsdiff, and keeps text when its change is
 * within the edit cap. Two sides whose bytes differ but decode to the same
 * text are binary.
 */
export function storedPatchFor(
  path: string,
  before: Uint8Array | null,
  after: Uint8Array | null
): StoredFilePatch {
  const oldFacts = before === null ? null : fileFacts(before);
  const newFacts = after === null ? null : fileFacts(after);
  const known = patchFromFacts(path, oldFacts, newFacts);
  if (known !== null) return known;
  if (
    before === null ||
    after === null ||
    oldFacts === null ||
    newFacts === null
  ) {
    throw new Error('patchFromFacts left an added or deleted file undecided');
  }
  const whole: StoredFilePatch = {
    path,
    kind: 'modified',
    binary: false,
    whole: true,
    text: null,
  };
  const oldLines = oldFacts.lines;
  const newLines = newFacts.lines;
  const cap = editCap(oldLines, newLines);
  const old = decoder.decode(before);
  const now = decoder.decode(after);
  // Bytes that are not UTF-8 decode to U+FFFD, so two different files can
  // decode to the same text. A diff of it would show no change.
  if (old === now && !sameBytes(before, after)) {
    return { path, kind: 'modified', binary: true, whole: false, text: null };
  }
  if (leastEdits(old, oldLines, now, newLines) > cap) return whole;
  const patch = structuredPatch('', '', old, now, undefined, undefined, {
    context: CONTEXT,
    maxEditLength: cap,
  });
  if (patch === undefined) return whole;
  return {
    path,
    kind: 'modified',
    binary: false,
    whole: false,
    text:
      fileHeader(path, true, true, patch.hunks.length > 0) +
      hunksText(patch.hunks),
  };
}

// The most edits jsdiff looks for in a change of these line counts: fewer
// for a larger file, so the lines times the edits stay within
// PATCH_EDIT_BUDGET.
function editCap(oldLines: number, newLines: number): number {
  return Math.min(
    PATCH_MAX_EDIT_LENGTH,
    Math.floor(PATCH_EDIT_BUDGET / Math.max(1, oldLines + newLines))
  );
}

/**
 * The most work diffing a modified text file of these line counts may cost,
 * in the units of PATCH_EDIT_BUDGET: the lines of both sides times the edit
 * cap they get. It depends on the line counts alone, so a `patches` slice
 * that adds it up ends at the same pair on every machine, whatever its
 * clock says. A Worker's clock moves only on I/O, so a time budget there
 * may never end a slice of pairs that do no I/O while they are diffed.
 */
export function patchWork(oldLines: number, newLines: number): number {
  return Math.max(1, oldLines + newLines) * editCap(oldLines, newLines);
}

/**
 * The patch that deletes every line of `before` and adds every line of
 * `after`, in the same format as `patchFor`: what it gives an added or
 * deleted file and a change over the text bounds or past the edit cap. The
 * hub builds a stored
 * whole patch with it from both versions of the file. For text files only.
 */
export function wholeFilePatch(
  path: string,
  kind: FilePatch['kind'],
  before: Uint8Array | null,
  after: Uint8Array | null
): string {
  if (
    (kind === 'added') !== (before === null) ||
    (kind === 'deleted') !== (after === null)
  ) {
    throw new MigrationError(
      'malformed',
      `a ${kind} file has ${before === null ? 'no' : 'a'} version before and ${after === null ? 'no' : 'a'} version after`
    );
  }
  const old = before ?? new Uint8Array();
  const now = after ?? new Uint8Array();
  const oldLines = countLines(old);
  const newLines = countLines(now);
  if (oldLines === 0 && newLines === 0) {
    return fileHeader(path, before !== null, after !== null, false);
  }
  // Both sides with their signs go into one buffer, decoded once, so the
  // text costs no string per line: 16 MiB of short lines would otherwise be
  // millions of strings, past a Worker's 128 MB. The signs and markers are
  // ASCII and each follows a newline or ends the buffer, so decoding it
  // whole gives the text that decoding each side and then signing each
  // line gives.
  const body = new Uint8Array(
    signedSize(old, oldLines) + signedSize(now, newLines)
  );
  writeSigned(body, writeSigned(body, 0, MINUS, old), PLUS, now);
  return (
    fileHeader(path, before !== null, after !== null, true) +
    hunkHeader(1, oldLines, 1, newLines) +
    decoder.decode(body)
  );
}

/**
 * The most bytes of text `wholeFilePatch` writes for a file whose sides
 * have these facts, without reading either: the headers, every line of
 * both sides with its sign, and git's marker after each side that has
 * lines, in case it ends without a newline. It is exact but for those
 * markers when the text is UTF-8; a byte that is not becomes U+FFFD, three
 * bytes, so such a file's patch can be longer. A change page sizes its
 * parts with it.
 */
export function wholePatchBytes(
  path: string,
  before: FileFacts | null,
  after: FileFacts | null
): number {
  const oldLines = before?.lines ?? 0;
  const newLines = after?.lines ?? 0;
  const hunks = oldLines > 0 || newLines > 0;
  const head =
    fileHeader(path, before !== null, after !== null, hunks) +
    (hunks ? hunkHeader(1, oldLines, 1, newLines) : '');
  const side = (facts: FileFacts | null): number =>
    facts === null || facts.lines === 0
      ? 0
      : facts.size + facts.lines + MARKER_BYTES;
  return Buffer.byteLength(head, 'utf8') + side(before) + side(after);
}

/**
 * How many lines a patch adds and deletes, and how many it holds in all with
 * the context around them. A change page adds them up over a version without
 * reading any patch.
 */
export interface PatchLines {
  readonly additions: number;
  readonly deletions: number;
  readonly lines: number;
}

/**
 * The lines of a stored patch, from the patch and the facts of the sides it
 * was built from. A whole patch deletes every old line and adds every new
 * one, so its counts are the sides' line counts and neither side is opened.
 * Stored text is counted line by line. A binary file has no lines.
 */
export function patchLines(
  patch: StoredFilePatch,
  before: FileFacts | null,
  after: FileFacts | null
): PatchLines {
  if (patch.binary) return { additions: 0, deletions: 0, lines: 0 };
  if (patch.whole) {
    const deletions = before?.lines ?? 0;
    const additions = after?.lines ?? 0;
    return { additions, deletions, lines: additions + deletions };
  }
  return textLines(patch.text ?? '');
}

// The lines of a patch's text by their sign. Everything before the first
// hunk header is the file header, whose `---` and `+++` lines are no edits.
// From there every line is a hunk header, a line with its sign, or git's
// marker for a missing final newline, which is no line of the file.
function textLines(text: string): PatchLines {
  let additions = 0;
  let deletions = 0;
  let context = 0;
  let inHunks = false;
  for (let at = 0; at < text.length; ) {
    const sign = text.charCodeAt(at);
    if (sign === AT) inHunks = true;
    else if (inHunks && sign === PLUS) additions += 1;
    else if (inHunks && sign === MINUS) deletions += 1;
    else if (inHunks && sign === SPACE) context += 1;
    const end = text.indexOf('\n', at);
    at = end === -1 ? text.length : end + 1;
  }
  return { additions, deletions, lines: additions + deletions + context };
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

function isBinary(bytes: Uint8Array | null): boolean {
  return bytes !== null && bytes.subarray(0, BINARY_PREFIX).includes(0);
}

// The lines jsdiff splits a file into: one per newline, and one more for
// text after the last newline. Counted on the bytes, since UTF-8 decoding
// never adds or removes a newline.
function countLines(bytes: Uint8Array): number {
  let lines = 0;
  for (let at = bytes.indexOf(10); at >= 0; at = bytes.indexOf(10, at + 1)) {
    lines += 1;
  }
  const last = bytes.at(-1);
  return last !== undefined && last !== 10 ? lines + 1 : lines;
}

// A lower bound on the line insertions and deletions any diff of the two
// sides needs: every copy of a line that one side has more of must be
// inserted or deleted. Lines are compared by 32-bit hash, so two lines that
// collide count as equal and the bound only gets lower. A full rewrite is
// past the cap here at once, without jsdiff's token arrays.
function leastEdits(
  old: string,
  oldLines: number,
  now: string,
  newLines: number
): number {
  const a = lineHashes(old, oldLines);
  const b = lineHashes(now, newLines);
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    const x = a[i] ?? 0;
    const y = b[j] ?? 0;
    if (x === y) {
      i += 1;
      j += 1;
    } else if (x < y) {
      i += 1;
      edits += 1;
    } else {
      j += 1;
      edits += 1;
    }
  }
  return edits + (a.length - i) + (b.length - j);
}

// The sorted hashes of each line of `text`, newline included.
function lineHashes(text: string, lines: number): Uint32Array {
  const out = new Uint32Array(lines);
  let at = 0;
  let hash = FNV_OFFSET;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    hash = Math.imul(hash ^ code, FNV_PRIME);
    if (code === 10) {
      out[at] = hash;
      at += 1;
      hash = FNV_OFFSET;
    }
  }
  if (at < lines) out[at] = hash;
  return out.sort();
}

// The bytes `writeSigned` writes for `side` of `lines` lines: each byte, a
// sign per line, and git's marker when the last line has no newline.
function signedSize(side: Uint8Array, lines: number): number {
  const last = side.at(-1);
  if (last === undefined) return 0;
  return side.length + lines + (last === NEWLINE ? 0 : MARKER_BYTES);
}

// Writes every line of `side` into `out` from `at` with `sign` in front,
// and git's marker after a last line with no newline, one byte at a time,
// so no line becomes an object of its own. Returns where it stopped.
function writeSigned(
  out: Uint8Array,
  at: number,
  sign: number,
  side: Uint8Array
): number {
  let to = at;
  let lineStart = true;
  for (const byte of side) {
    if (lineStart) {
      out[to] = sign;
      to += 1;
    }
    out[to] = byte;
    to += 1;
    lineStart = byte === NEWLINE;
  }
  if (!lineStart) {
    out.set(MARKER, to);
    to += MARKER.length;
  }
  return to;
}

// git's file header. With no hunks, as for an empty file, git writes no
// `---` and `+++` lines. A name that holds a space ends with a tab there, so
// a reader knows where it ends.
function fileHeader(
  path: string,
  before: boolean,
  after: boolean,
  hunks: boolean
): string {
  const a = `a/${path}`;
  const b = `b/${path}`;
  const head = `diff --git ${a} ${b}\n`;
  if (!hunks) return head;
  const label = (name: string): string =>
    name.includes(' ') ? `${name}\t` : name;
  return `${head}--- ${before ? label(a) : '/dev/null'}\n+++ ${after ? label(b) : '/dev/null'}\n`;
}

// A hunk header as git writes it: a side with no lines starts at the line
// before, and a count of one is left out.
function hunkHeader(
  oldStart: number,
  oldLines: number,
  newStart: number,
  newLines: number
): string {
  const range = (start: number, count: number): string =>
    `${count === 0 ? start - 1 : start}${count === 1 ? '' : `,${count}`}`;
  return `@@ -${range(oldStart, oldLines)} +${range(newStart, newLines)} @@\n`;
}

function hunksText(hunks: readonly Hunk[]): string {
  return hunks
    .map(
      (h) =>
        hunkHeader(h.oldStart, h.oldLines, h.newStart, h.newLines) +
        `${h.lines.join('\n')}\n`
    )
    .join('');
}
