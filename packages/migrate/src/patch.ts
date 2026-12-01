import { structuredPatch } from 'diff';

import { MigrationError } from './errors';

/**
 * The most line insertions and deletions a patch looks for. A file that
 * needs more is shown as one hunk that deletes every old line and adds every
 * new one, so one pathological file cannot stall a migration step.
 */
export const PATCH_MAX_EDIT_LENGTH = 4_000;

// Lines of context around each change, as git writes by default.
const CONTEXT = 3;

// A file is binary when a NUL byte is in its first 8 KiB, the hub's rule.
const BINARY_PREFIX = 8 * 1024;

const NO_NEWLINE = '\\ No newline at end of file';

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
 * lines of context. A file whose change needs more than
 * PATCH_MAX_EDIT_LENGTH edits gets one hunk that deletes every old line and
 * adds every new one. A binary file on either side has no text.
 */
export function patchFor(
  path: string,
  before: Uint8Array | null,
  after: Uint8Array | null
): FilePatch {
  if (before === null && after === null) {
    throw new MigrationError(
      'malformed',
      `a patch of ${path} needs the file on at least one side`
    );
  }
  const kind =
    before === null ? 'added' : after === null ? 'deleted' : 'modified';
  if (isBinary(before) || isBinary(after)) {
    return { path, kind, binary: true, text: null };
  }
  const old = splitLines(before === null ? '' : decoder.decode(before));
  const now = splitLines(after === null ? '' : decoder.decode(after));
  const hunks = kind === 'modified' ? diffHunks(old, now) : wholeFile(old, now);
  return {
    path,
    kind,
    binary: false,
    text:
      fileHeader(path, before !== null, after !== null, hunks.length > 0) +
      hunks.map(formatHunk).join(''),
  };
}

function isBinary(bytes: Uint8Array | null): boolean {
  return bytes !== null && bytes.subarray(0, BINARY_PREFIX).includes(0);
}

// Splits text into the lines jsdiff compares: each with its newline, the
// last without one when the text does not end in a newline.
function splitLines(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  while (start < text.length) {
    const end = text.indexOf('\n', start);
    if (end < 0) {
      out.push(text.slice(start));
      break;
    }
    out.push(text.slice(start, end + 1));
    start = end + 1;
  }
  return out;
}

// The hunks of a changed file. `structuredPatch` tries every edit length up
// to the cap before it gives up, which takes seconds for a large file, so a
// file that certainly needs more edits skips it: every copy of a line that
// one side has more of than the other must be inserted or deleted.
function diffHunks(old: readonly string[], now: readonly string[]): Hunk[] {
  const surplus = new Map<string, number>();
  for (const line of old) surplus.set(line, (surplus.get(line) ?? 0) + 1);
  for (const line of now) surplus.set(line, (surplus.get(line) ?? 0) - 1);
  let edits = 0;
  for (const count of surplus.values()) edits += Math.abs(count);
  if (edits <= PATCH_MAX_EDIT_LENGTH) {
    const patch = structuredPatch(
      '',
      '',
      old.join(''),
      now.join(''),
      undefined,
      undefined,
      { context: CONTEXT, maxEditLength: PATCH_MAX_EDIT_LENGTH }
    );
    if (patch !== undefined) return patch.hunks;
  }
  return wholeFile(old, now);
}

// One hunk that deletes every old line and adds every new one; none when
// both sides are empty.
function wholeFile(old: readonly string[], now: readonly string[]): Hunk[] {
  if (old.length === 0 && now.length === 0) return [];
  return [
    {
      oldStart: 1,
      oldLines: old.length,
      newStart: 1,
      newLines: now.length,
      lines: [...marked('-', old), ...marked('+', now)],
    },
  ];
}

function marked(sign: '-' | '+', lines: readonly string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    if (line.endsWith('\n')) {
      out.push(sign + line.slice(0, -1));
    } else {
      out.push(sign + line, NO_NEWLINE);
    }
  }
  return out;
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
function formatHunk(hunk: Hunk): string {
  const range = (start: number, count: number): string =>
    `${count === 0 ? start - 1 : start}${count === 1 ? '' : `,${count}`}`;
  return `@@ -${range(hunk.oldStart, hunk.oldLines)} +${range(hunk.newStart, hunk.newLines)} @@\n${hunk.lines.join('\n')}\n`;
}
