import type { KeyCustody } from '@thaddeus.run/authority';
import { Identity } from '@thaddeus.run/identity';
import { MemoryBackend } from '@thaddeus.run/persist';
import { decodeRecord, encodeRecord } from '@thaddeus.run/store';
import { describe, expect, test } from 'bun:test';
import { applyPatch } from 'diff';

import {
  changedPaths,
  type FileChange,
  type FilePatch,
  Migrator,
  PATCH_BYTES,
  PATCH_EDIT_BUDGET,
  PATCH_FILES,
  PATCH_MAX_EDIT_LENGTH,
  PATCH_TEXT_BYTES,
  PATCH_TEXT_LINES,
  patchFor,
  type Source,
  type StoredFilePatch,
  transfer,
  wholeFilePatch,
} from '../src';
import { digest, pad, utf8 } from '../src/codec';
import {
  fileFacts,
  patchFromFacts,
  patchLines,
  patchWork,
  storedPatchFor,
} from '../src/patch';
import {
  audited,
  Author,
  buildPatches,
  bytes,
  contains,
  keyless,
  readOnly,
  readSource,
  refused,
  type Service,
  service,
  type Steps,
  steps,
  storedBytes,
  tenant,
  text,
} from './helpers';

// `n` lines, "line 1" to "line n", each ending in a newline.
const lines = (n: number): string =>
  Array.from({ length: n }, (_, i) => `line ${i + 1}\n`).join('');

// The bytes git's "\ No newline at end of file" marker adds after a side.
const MARKER = '\n\\ No newline at end of file\n'.length;

// The lines of a served patch's text by their sign, counted the plain way:
// every line from the first hunk header on that starts with +, - or a
// space. Null text, as a binary file has, holds none.
function countedLines(text: string | null) {
  const all = (text ?? '').split('\n');
  const first = all.findIndex((l) => l.startsWith('@@'));
  const hunks = first === -1 ? [] : all.slice(first);
  const starting = (sign: string) =>
    hunks.filter((l) => l.startsWith(sign)).length;
  const additions = starting('+');
  const deletions = starting('-');
  return { additions, deletions, lines: additions + deletions + starting(' ') };
}

// The text a patch turns `before` into, as jsdiff applies it.
function applied(before: string, patch: FilePatch): string | false {
  if (patch.text === null) throw new Error(`${patch.path} has no text`);
  return applyPatch(before, patch.text);
}

describe('patchFor', () => {
  test('patchFor writes one hunk with three lines of context', () => {
    const before = lines(10),
      after = lines(10).replace('line 5\n', 'five\n');
    expect(patchFor('a.ts', utf8(before), utf8(after)).text).toBe(
      'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -2,7 +2,7 @@\n line 2\n line 3\n line 4\n-line 5\n+five\n line 6\n line 7\n line 8\n'
    );
  });

  test('a full rewrite of 100,000 lines becomes one deletion and one addition within 1 s', () => {
    const before = lines(100_000);
    const after = before.replaceAll('line', 'other');
    const started = performance.now();
    const patch = patchFor('big.txt', utf8(before), utf8(after));
    const elapsed = performance.now() - started;

    const minus = before.replaceAll(/^/gm, '-').slice(0, -1);
    const plus = after.replaceAll(/^/gm, '+').slice(0, -1);
    expect(patch).toEqual({
      path: 'big.txt',
      kind: 'modified',
      binary: false,
      text: `diff --git a/big.txt b/big.txt\n--- a/big.txt\n+++ b/big.txt\n@@ -1,100000 +1,100000 @@\n${minus}${plus}`,
    });
    expect(elapsed).toBeLessThan(1_000);
    expect(applied(before, patch)).toBe(after);
  });

  test('a change past the edit cap that shares every line is one deletion and one addition too', () => {
    // Reversed, 2,100 distinct lines need 4,198 edits: past the cap, though
    // both sides hold the same lines.
    const before = lines(2_100);
    const after = before
      .split(/(?<=\n)/)
      .reverse()
      .join('');
    const patch = patchFor('order.txt', utf8(before), utf8(after));
    expect(patch.text?.split('\n').slice(0, 5)).toEqual([
      'diff --git a/order.txt b/order.txt',
      '--- a/order.txt',
      '+++ b/order.txt',
      '@@ -1,2100 +1,2100 @@',
      '-line 1',
    ]);
    expect(patch.text?.split('\n')[2_103]).toBe('-line 2100');
    expect(patch.text?.split('\n')[2_104]).toBe('+line 2100');
    expect(applied(before, patch)).toBe(after);
  });

  test('a change UTF-8 decoding hides is binary, not a patch with no hunks', () => {
    // 0x80 and 0x81 both decode to U+FFFD, so the texts are equal though the
    // bytes differ.
    const before = new Uint8Array([0x61, 0x80, 0x0a]);
    const after = new Uint8Array([0x61, 0x81, 0x0a]);
    expect(storedPatchFor('odd.txt', before, after)).toEqual({
      path: 'odd.txt',
      kind: 'modified',
      binary: true,
      whole: false,
      text: null,
    });
  });

  test('an added file diffs against /dev/null', () => {
    expect(patchFor('src/new.ts', null, utf8('a\nb\n'))).toEqual({
      path: 'src/new.ts',
      kind: 'added',
      binary: false,
      text: 'diff --git a/src/new.ts b/src/new.ts\n--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1,2 @@\n+a\n+b\n',
    });
    expect(patchFor('gone.ts', utf8('only\n'), null)).toEqual({
      path: 'gone.ts',
      kind: 'deleted',
      binary: false,
      text: 'diff --git a/gone.ts b/gone.ts\n--- a/gone.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-only\n',
    });
    // An empty file has no hunks, so git writes no file headers either.
    expect(patchFor('empty', null, new Uint8Array()).text).toBe(
      'diff --git a/empty b/empty\n'
    );
    // A name with a space ends with a tab, as git writes it.
    expect(patchFor('my notes.md', null, utf8('x\n')).text).toBe(
      'diff --git a/my notes.md b/my notes.md\n--- /dev/null\n+++ b/my notes.md\t\n@@ -0,0 +1 @@\n+x\n'
    );
  });

  test('a file without a final newline is marked as git marks it', () => {
    const patch = patchFor('a.rs', utf8('a\nb'), utf8('a\nc'));
    expect(patch.text).toBe(
      'diff --git a/a.rs b/a.rs\n--- a/a.rs\n+++ b/a.rs\n@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+c\n\\ No newline at end of file\n'
    );
    expect(applied('a\nb', patch)).toBe('a\nc');
    // Only adding the final newline is a change of the last line.
    expect(patchFor('a.rs', utf8('a\nb'), utf8('a\nb\n')).text).toBe(
      'diff --git a/a.rs b/a.rs\n--- a/a.rs\n+++ b/a.rs\n@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+b\n'
    );
    expect(patchFor('one', null, utf8('x')).text).toBe(
      'diff --git a/one b/one\n--- /dev/null\n+++ b/one\n@@ -0,0 +1 @@\n+x\n\\ No newline at end of file\n'
    );
    // Past the edit cap, the whole-file hunk keeps the marker.
    const before = lines(5_000).slice(0, -1);
    const after = before.replaceAll('line', 'row');
    const whole = patchFor('w.txt', utf8(before), utf8(after));
    expect(
      whole.text?.endsWith('+row 5000\n\\ No newline at end of file\n')
    ).toBe(true);
    expect(whole.text).toContain(
      '-line 5000\n\\ No newline at end of file\n+row 1\n'
    );
    expect(applied(before, whole)).toBe(after);
  });

  test('a binary file has no text', () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]);
    expect(patchFor('logo.png', png, utf8('now text\n'))).toEqual({
      path: 'logo.png',
      kind: 'modified',
      binary: true,
      text: null,
    });
    expect(patchFor('logo.png', null, png)).toEqual({
      path: 'logo.png',
      kind: 'added',
      binary: true,
      text: null,
    });
    // A NUL byte after the first 8 KiB leaves a file text.
    const late = new Uint8Array(8 * 1024 + 1).fill(0x61);
    late[8 * 1024] = 0;
    expect(patchFor('late.txt', null, late).binary).toBe(false);
  });

  test('the edit cap shrinks as files grow, so a large file with many scattered edits is whole', () => {
    // 100,000 lines a side: the cap is 200,000,000 / 200,000 = 1,000 edits.
    // A replaced line is one deletion and one addition.
    const before = lines(100_000);
    const replaced = (every: number): string =>
      before.replaceAll(/^line (\d+)$/gm, (line, n: string) =>
        Number(n) % every === 0 ? `edit ${n}` : line
      );
    const within = replaced(250); // 400 lines, 800 edits
    const past = replaced(160); // 625 lines, 1,250 edits
    const small = storedPatchFor('f.txt', utf8(before), utf8(within));
    expect(small.whole).toBe(false);
    expect(small.text?.match(/^@@ /gm)).toHaveLength(400);
    const large = storedPatchFor('f.txt', utf8(before), utf8(past));
    expect(large).toEqual({
      path: 'f.txt',
      kind: 'modified',
      binary: false,
      whole: true,
      text: null,
    });
    const patch = patchFor('f.txt', utf8(before), utf8(past));
    expect(patch.text).toBe(
      wholeFilePatch('f.txt', 'modified', utf8(before), utf8(past))
    );
    expect(applied(before, patch)).toBe(past);
  });

  test('a 1,300,000-line file with 2,000 scattered edits produces its patch within 2 s', () => {
    const rows: string[] = [];
    for (let i = 0; i < 1_300_000; i++) rows.push(`line ${i}\n`);
    const before = utf8(rows.join(''));
    for (let i = 0; i < rows.length; i += 650) rows[i] = `edit ${i}\n`;
    const after = utf8(rows.join(''));
    rows.length = 0;
    expect(before.length).toBeGreaterThan(15 * 1024 * 1024);

    const started = performance.now();
    const patch = patchFor('big.log', before, after);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(2_000);
    // Past the cap of 200,000,000 / 2,600,000 = 76 edits.
    const head =
      'diff --git a/big.log b/big.log\n--- a/big.log\n+++ b/big.log\n@@ -1,1300000 +1,1300000 @@\n-line 0\n';
    expect(patch.text?.slice(0, head.length)).toBe(head);
  });

  test('a change of more than PATCH_TEXT_BYTES, both sides together, is whole', () => {
    // One line of 2 MiB a side, differing in one character: 4 MiB in all
    // gets a diff, one byte more does not.
    const side = PATCH_TEXT_BYTES / 2;
    const old = new Uint8Array(side).fill(0x61);
    const now = old.slice();
    now[side - 1] = 0x62;
    const diffed = storedPatchFor('min.js', old, now);
    expect(diffed.whole).toBe(false);
    expect(diffed.text?.split('\n', 4)[3]).toBe('@@ -1 +1 @@');
    const longer = new Uint8Array(side + 1).fill(0x61);
    expect(storedPatchFor('min.js', old, longer)).toEqual({
      path: 'min.js',
      kind: 'modified',
      binary: false,
      whole: true,
      text: null,
    });
    expect(patchFor('min.js', old, longer).text).toBe(
      wholeFilePatch('min.js', 'modified', old, longer)
    );
  });

  test('a change of more than PATCH_TEXT_LINES lines, both sides together, is whole', () => {
    // 100,000 lines a side with one changed gets a diff; one line more on
    // a side does not, though it is far under PATCH_TEXT_BYTES.
    const before = lines(100_000);
    const after = before.replace('line 7\n', 'seven\n');
    const diffed = storedPatchFor('f.txt', utf8(before), utf8(after));
    expect(diffed.whole).toBe(false);
    expect(diffed.text).toContain('-line 7\n+seven\n');
    const longer = storedPatchFor(
      'f.txt',
      utf8(before),
      utf8(`${after}one more\n`)
    );
    expect(longer.whole).toBe(true);
    expect(utf8(before).length * 2).toBeLessThan(PATCH_TEXT_BYTES);
  });

  test('patchFromFacts settles binary and whole changes and leaves the diff', () => {
    const text = (size: number, lines: number) => ({
      size,
      binary: false,
      lines,
    });
    const whole = { binary: false, whole: true, text: null };
    // A binary side settles it, whatever the other side.
    expect(
      patchFromFacts('a', { size: 9, binary: true, lines: 1 }, text(9, 1))
    ).toMatchObject({ kind: 'modified', binary: true, whole: false });
    expect(
      patchFromFacts('a', null, { size: 9, binary: true, lines: 1 })
    ).toMatchObject({ kind: 'added', binary: true, whole: false });
    // Added and deleted text files are whole.
    expect(patchFromFacts('a', null, text(9, 1))).toMatchObject({
      kind: 'added',
      ...whole,
    });
    expect(patchFromFacts('a', text(9, 1), null)).toMatchObject({
      kind: 'deleted',
      ...whole,
    });
    // Over either bound is whole.
    const half = PATCH_TEXT_BYTES / 2;
    expect(
      patchFromFacts('a', text(half, 10), text(half + 1, 10))
    ).toMatchObject(whole);
    expect(
      patchFromFacts('a', text(10, 100_000), text(10, 100_001))
    ).toMatchObject(whole);
    // Within both bounds it needs the diff.
    expect(patchFromFacts('a', text(half, 10), text(half, 10))).toBeNull();
    expect(
      patchFromFacts('a', text(10, 100_000), text(10, 100_000))
    ).toBeNull();
  });

  test('wholeFilePatch is the patch patchFor gives an added, deleted or rewritten file', () => {
    const one = utf8('a\nb\n');
    const two = utf8('c\nd');
    expect(wholeFilePatch('x', 'added', null, one)).toBe(
      patchFor('x', null, one).text as string
    );
    expect(wholeFilePatch('x', 'deleted', two, null)).toBe(
      patchFor('x', two, null).text as string
    );
    expect(wholeFilePatch('x', 'modified', one, two)).toBe(
      'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n-a\n-b\n+c\n+d\n\\ No newline at end of file\n'
    );
    expect(wholeFilePatch('empty', 'added', null, new Uint8Array())).toBe(
      'diff --git a/empty b/empty\n'
    );
    // The kind must agree with the sides given.
    for (const [kind, before, after] of [
      ['added', one, two],
      ['deleted', null, two],
      ['modified', one, null],
    ] as const) {
      expect(() => wholeFilePatch('x', kind, before, after)).toThrow();
    }
  });

  test('wholeFilePatch writes the text it wrote when it built a string per line', () => {
    // The way wholeFilePatch wrote a side before: decode it, then each line
    // with its sign on its own, and git's marker after a last line with no
    // newline.
    const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
    const lineByLine = (sign: string, side: Uint8Array | null) => {
      const text = side === null ? '' : decoder.decode(side);
      const out: string[] = [];
      let start = 0;
      while (start < text.length) {
        const end = text.indexOf('\n', start);
        if (end < 0) {
          out.push(
            `${sign}${text.slice(start)}\n\\ No newline at end of file\n`
          );
          break;
        }
        out.push(sign + text.slice(start, end + 1));
        start = end + 1;
      }
      return { text: out.join(''), lines: out.length };
    };
    const range = (count: number) =>
      `${count === 0 ? 0 : 1}${count === 1 ? '' : `,${count}`}`;
    const before = (
      path: string,
      a: Uint8Array | null,
      b: Uint8Array | null
    ) => {
      const minus = lineByLine('-', a);
      const plus = lineByLine('+', b);
      const head = `diff --git a/${path} b/${path}\n`;
      if (minus.lines === 0 && plus.lines === 0) return head;
      return `${head}--- ${a === null ? '/dev/null' : `a/${path}`}\n+++ ${b === null ? '/dev/null' : `b/${path}`}\n@@ -${range(minus.lines)} +${range(plus.lines)} @@\n${minus.text}${plus.text}`;
    };
    const bytes = (...parts: (string | number[])[]) =>
      new Uint8Array(
        parts.flatMap((p) =>
          typeof p === 'string' ? [...new TextEncoder().encode(p)] : p
        )
      );
    const sides: Uint8Array[] = [
      bytes(''),
      bytes('\n'),
      bytes('\n\n'),
      bytes('one line'),
      bytes('a\nb\n'),
      bytes('a\nb'),
      bytes('crlf\r\nlone\rcr\r\n'),
      bytes('sep line para\n'),
      bytes('ü é 😀 中文\n末尾'),
      bytes('﻿bom first\n'),
      // Not UTF-8: a sequence cut short by a newline, one cut short at the
      // end, a stray continuation byte and a byte that never starts one.
      bytes('a', [0xe2, 0x82], '\nb\n'),
      bytes('a\n', [0xe2, 0x82]),
      bytes([0x80], 'x\n', [0xff], '\n'),
      bytes(lines(1_000)),
    ];
    for (const a of sides) {
      for (const b of sides) {
        expect(wholeFilePatch('m.txt', 'modified', a, b)).toBe(
          before('m.txt', a, b)
        );
      }
      expect(wholeFilePatch('n.txt', 'added', null, a)).toBe(
        before('n.txt', null, a)
      );
      expect(wholeFilePatch('d.txt', 'deleted', a, null)).toBe(
        before('d.txt', a, null)
      );
    }
  });

  test('patchLines counts what a patch adds, deletes and holds, without mistaking its header or its text for signs', () => {
    const lines = (path: string, old: string | null, now: string | null) => {
      const before = old === null ? null : bytes(old);
      const after = now === null ? null : bytes(now);
      return patchLines(
        storedPatchFor(path, before, after),
        before === null ? null : fileFacts(before),
        after === null ? null : fileFacts(after)
      );
    };
    // One line of ten changed: a deletion, an addition, three lines of
    // context on each side. The `---` and `+++` of the header are no edits.
    const old = Array.from({ length: 10 }, (_, i) => `line ${i + 1}\n`).join(
      ''
    );
    expect(lines('a.txt', old, old.replace('line 5\n', 'five\n'))).toEqual({
      additions: 1,
      deletions: 1,
      lines: 8,
    });
    // Lines whose own text starts with the signs, and with a hunk header.
    expect(
      lines(
        'signs.txt',
        'keep\n-- gone\n@@ -1 +1 @@\nlast\n',
        'keep\n++ here\n@@ -1 +1 @@\nlast\n'
      )
    ).toEqual({ additions: 1, deletions: 1, lines: 5 });
    // git's marker for a missing final newline is no line of the file.
    expect(lines('end.txt', 'a\nb', 'a\nc')).toEqual({
      additions: 1,
      deletions: 1,
      lines: 3,
    });
    // A whole patch is counted from the facts of its sides alone.
    expect(lines('new.txt', null, 'one\ntwo\nthree')).toEqual({
      additions: 3,
      deletions: 0,
      lines: 3,
    });
    expect(lines('old.txt', 'one\ntwo\n', null)).toEqual({
      additions: 0,
      deletions: 2,
      lines: 2,
    });
    expect(lines('empty.txt', null, '')).toEqual({
      additions: 0,
      deletions: 0,
      lines: 0,
    });
    expect(lines('logo.png', 'PNG\u0000one\n', 'PNG\u0000two\n')).toEqual({
      additions: 0,
      deletions: 0,
      lines: 0,
    });
    // Every form agrees with a plain count over the text the hub serves.
    for (const [path, a, b] of [
      ['a.txt', old, old.replace('line 5\n', 'five\n')],
      ['signs.txt', 'keep\n-- gone\nlast\n', 'keep\n++ here\nlast\n'],
      ['end.txt', 'a\nb', 'a\nc'],
      ['new.txt', null, 'one\ntwo\nthree'],
      ['old.txt', 'one\ntwo\n', null],
    ] as const) {
      expect(lines(path, a, b)).toEqual(
        countedLines(
          patchFor(
            path,
            a === null ? null : bytes(a),
            b === null ? null : bytes(b)
          ).text
        )
      );
    }
  });

  test('the patch limits are the numbers the hub bounds requests with', () => {
    expect(PATCH_MAX_EDIT_LENGTH).toBe(4_000);
    expect(PATCH_EDIT_BUDGET).toBe(200_000_000);
    expect(PATCH_FILES).toBe(200);
    expect(PATCH_BYTES).toBe(64 * 1024 * 1024);
    expect(PATCH_TEXT_BYTES).toBe(4 * 1024 * 1024);
    expect(PATCH_TEXT_LINES).toBe(200_000);
  });
});

// A keyless repository with text and binary files, read for migration, and
// a service that has accepted its consent. Its (version, path) pairs:
//   main 0     the empty tree createRepo signs: none
//   main 1     adds README.md, docs/guide.md, img/logo.png, src/main.rs
//   main 2     changes docs/guide.md and img/logo.png, adds src/lib.rs
//   main 3     deletes README.md, changes src/main.rs
//   release 0  main 3's four files, added
// 13 pairs: three of them img/logo.png, which is binary; docs/guide.md in
// main 2 and src/main.rs in main 3 are changes with stored text; the other
// eight are added or deleted files, stored as whole. Building them all
// seals 13 records and opens 4 sides, both sides of the two changes with
// text: the facts putMany stored settle the other eleven. Content records
// without those facts would need 16 opens.
const PAIRS = 13;
const OPENS = 4;

async function begun() {
  const owner = Identity.create();
  const delegate = Identity.create();
  const server = keyless();
  const web = await Author.create(server, owner, 'acme/web');
  await web.publish({
    'README.md': 'hello readme\n',
    'docs/guide.md': lines(10),
    'img/logo.png': 'PNG\u0000one',
    'src/main.rs': 'fn main() {}\n',
  });
  await web.publish({
    'docs/guide.md': lines(10).replace('line 5\n', 'five\n'),
    'img/logo.png': 'PNG\u0000two',
    'src/lib.rs': 'pub fn run() {}',
  });
  await web.publish({
    'README.md': null,
    'src/main.rs': 'fn main() { run(); }\n',
  });
  await web.client.createView('acme/web', web.repo, 'release', [
    ...web.repo.log.heads('main'),
  ]);
  const s = await service();
  await tenant(s, 'acme', [
    { who: owner, repos: ['web', 'api'] },
    { who: delegate, repos: ['web'] },
  ]);
  const source = await readSource(server, owner, 'acme/web');
  const token = source.consent(owner, {
    service: s.authority.did,
    tenant: 'acme',
    repo: 'web',
  });
  const st = await steps(s, owner, 'acme', 'web');
  const { files } = await s.migrator.begin(st.edit, token, source.evidence);
  return { owner, delegate, s, source, token, st, files };
}

// `begun`, with every file uploaded, every patch built, verified and cut
// over.
async function migrated() {
  const world = await begun();
  const { owner, s, source, token, st } = world;
  await transfer(source, owner, s.migrator, st.edit, token);
  await buildPatches(s.migrator, st);
  await s.migrator.verify(st.read);
  await s.migrator.cutover(st.integrate, await source.latest());
  return world;
}

// A MemoryBackend that remembers every key read, so a test can say whether
// a step read a content record.
class Counting extends MemoryBackend {
  readonly gets: string[] = [];

  override async get(key: string): Promise<Uint8Array | undefined> {
    this.gets.push(key);
    return super.get(key);
  }
}

// big.log's side: 5,000 lines of 500 bytes, about 2.4 MiB.
const WIDE = 5_000 * 500;

// A migration with every file uploaded and no patch built, whose main 2
// changes one line of each of three files:
//   big.log    two sides over PATCH_TEXT_BYTES, few lines
//   many.log   two sides over PATCH_TEXT_LINES, few bytes
//   small.txt  within both bounds
// Main 1 adds all three, so there are 6 pairs.
async function bounded(backend?: MemoryBackend) {
  const owner = Identity.create();
  const server = keyless();
  const web = await Author.create(server, owner, 'acme/web');
  const wide = Array.from(
    { length: 5_000 },
    (_, i) => `${String(i).padStart(10, '0')}${'w'.repeat(489)}\n`
  ).join('');
  const many = 'x\n'.repeat(110_000);
  expect(wide.length * 2).toBeGreaterThan(PATCH_TEXT_BYTES);
  await web.publish({
    'big.log': wide,
    'many.log': many,
    'small.txt': lines(10),
  });
  await web.publish({
    'big.log': wide.replace('0000000007', 'seven00007'),
    'many.log': `y\n${many.slice(2)}`,
    'small.txt': lines(10).replace('line 5\n', 'five\n'),
  });
  const s = await service({ backend });
  await tenant(s, 'acme', [{ who: owner, repos: ['web'] }]);
  const source = await readSource(server, owner, 'acme/web');
  const token = source.consent(owner, {
    service: s.authority.did,
    tenant: 'acme',
    repo: 'web',
  });
  const st = await steps(s, owner, 'acme', 'web');
  const { files } = await s.migrator.begin(st.edit, token, source.evidence);
  await transfer(source, owner, s.migrator, st.edit, token);
  return { owner, s, source, st, files };
}

// Checks every patch a cut-over migration stored against storedPatchFor of
// the owner's own files, and that each whole one, built with
// wholeFilePatch, is the patch patchFor makes. Returns how many of each
// form there are.
async function expectStoredPatches(
  s: Service,
  st: Steps,
  source: Source,
  owner: Identity
): Promise<{ text: number; whole: number; binary: number }> {
  const forms = { text: 0, whole: 0, binary: 0 };
  for (const view of source.views) {
    let before: (typeof view.history)[number]['entries'] = [];
    for (const version of view.history) {
      const paths = changedPaths(before, version.entries);
      const side = async (
        entries: typeof before,
        path: string
      ): Promise<Uint8Array | null> => {
        const entry = entries.find((e) => e.path === path);
        return entry === undefined ? null : source.plaintext(owner, entry);
      };
      const stored = await s.migrator.patchesAt(
        st.read,
        view.view,
        version.version,
        paths
      );
      const sizes = await s.migrator.patchSizes(
        st.read,
        view.view,
        version.version,
        paths
      );
      const stats = await s.migrator.patchStats(
        st.read,
        view.view,
        version.version,
        paths
      );
      for (const [i, path] of paths.entries()) {
        const old = await side(before, path);
        const now = await side(version.entries, path);
        const patch = stored[i] as StoredFilePatch;
        expect(patch).toEqual(storedPatchFor(path, old, now));
        const served = patch.whole
          ? wholeFilePatch(path, patch.kind, old, now)
          : patch.text;
        expect(served).toBe(patchFor(path, old, now).text);
        // The stored size is the text's, or for a whole patch at most git's
        // marker on each side over it: the facts do not say whether a file
        // ends with a newline.
        const bytes = Buffer.byteLength(served ?? '', 'utf8');
        const size = sizes[i] as number;
        if (patch.whole) {
          expect(size).toBeGreaterThanOrEqual(bytes);
          expect(size).toBeLessThanOrEqual(bytes + 2 * MARKER);
        } else {
          expect(size).toBe(bytes);
        }
        // Beside the size, the lines of the text the hub serves.
        expect(stats[i]).toEqual({ bytes: size, lines: countedLines(served) });
        forms[patch.binary ? 'binary' : patch.whole ? 'whole' : 'text'] += 1;
      }
      before = version.entries;
    }
  }
  return forms;
}

// Where `patches` stores the patch of `path` at one version of a view.
const patchKey = (view: string, version: number, path: string): string =>
  `trusted/acme/${digest('thaddeus.migrate.name', 'web')}/patch/${digest('thaddeus.migrate.view', view)}/${pad(version)}/${digest('thaddeus.migrate.path', path)}`;

describe('patches built during migration', () => {
  test('patches builds one sealed patch per changed file per version', async () => {
    const { owner, s, source, token, st, files } = await begun();
    await transfer(source, owner, s.migrator, st.edit, token);
    expect(await audited(s, 'plaintext.write')).toBe(files);
    expect(await audited(s, 'plaintext.read')).toBe(0);

    expect(await s.migrator.patches(st.read, st.edit, 200)).toEqual({
      done: true,
      built: PAIRS,
      total: PAIRS,
    });
    // Custody recorded every side it opened and every patch it sealed.
    expect(await audited(s, 'plaintext.read')).toBe(OPENS);
    expect(await audited(s, 'plaintext.write')).toBe(files + PAIRS);
    const keys = (await s.backend.list('trusted/acme/')).filter((k) =>
      k.includes('/patch/')
    );
    expect(keys).toHaveLength(PAIRS);
    // No stored byte holds a patch's text.
    expect(
      contains(await storedBytes(s.backend), bytes('-line 5\n+five\n'))
    ).toBe(false);

    await s.migrator.verify(st.read);
    await s.migrator.cutover(st.integrate, await source.latest());
    expect(
      await s.migrator.patchesAt(st.read, 'main', 2, [
        'docs/guide.md',
        'img/logo.png',
        'src/lib.rs',
        'src/main.rs',
      ])
    ).toEqual([
      {
        path: 'docs/guide.md',
        kind: 'modified',
        binary: false,
        whole: false,
        text: 'diff --git a/docs/guide.md b/docs/guide.md\n--- a/docs/guide.md\n+++ b/docs/guide.md\n@@ -2,7 +2,7 @@\n line 2\n line 3\n line 4\n-line 5\n+five\n line 6\n line 7\n line 8\n',
      },
      {
        path: 'img/logo.png',
        kind: 'modified',
        binary: true,
        whole: false,
        text: null,
      },
      // An added file is whole: the hub builds it from the file itself.
      {
        path: 'src/lib.rs',
        kind: 'added',
        binary: false,
        whole: true,
        text: null,
      },
      // src/main.rs did not change in version 2.
      null,
    ]);
    // Only the two changes within the cap stored patch text.
    expect(await expectStoredPatches(s, st, source, owner)).toEqual({
      text: 2,
      whole: 8,
      binary: 3,
    });
  });

  test('patches resumes from its cursor', async () => {
    const { owner, s, source, token, st, files } = await begun();
    await transfer(source, owner, s.migrator, st.edit, token);
    expect(await s.migrator.patches(st.read, st.edit, 2)).toEqual({
      done: false,
      built: 2,
      total: PAIRS,
    });
    expect(await s.migrator.patches(st.read, st.edit, 3)).toEqual({
      done: false,
      built: 5,
      total: PAIRS,
    });

    // A new process carries on after the five already built.
    const after = await s.reopen();
    const st2 = await steps(after, owner, 'acme', 'web');
    expect(await after.migrator.patches(st2.read, st2.edit, 4)).toEqual({
      done: false,
      built: 9,
      total: PAIRS,
    });
    expect(await after.migrator.patches(st2.read, st2.edit, 200)).toEqual({
      done: true,
      built: PAIRS,
      total: PAIRS,
    });
    // Each pair was built once.
    expect(await audited(after, 'plaintext.read')).toBe(OPENS);
    expect(await audited(after, 'plaintext.write')).toBe(files + PAIRS);

    // Once done, a call builds nothing more.
    expect(await after.migrator.patches(st2.read, st2.edit, 200)).toEqual({
      done: true,
      built: PAIRS,
      total: PAIRS,
    });
    expect(await audited(after, 'plaintext.read')).toBe(OPENS);
  });

  test('a patches slice ends after its byte budget, builds at least one pair, and changes no patch', async () => {
    const { owner, s, source, token, st } = await begun();
    await transfer(source, owner, s.migrator, st.edit, token);
    // A one-byte budget: one pair a slice.
    const bytes = new Migrator({
      authority: s.authority,
      custody: s.custody,
      backend: s.backend,
      now: s.clock.now,
      patchBytes: 1,
    });
    for (let built = 1; built < PAIRS; built++) {
      expect(await bytes.patches(st.read, st.edit, 200)).toEqual({
        done: false,
        built,
        total: PAIRS,
      });
    }
    expect(await bytes.patches(st.read, st.edit, 200)).toEqual({
      done: true,
      built: PAIRS,
      total: PAIRS,
    });
    expect(await audited(s, 'plaintext.read')).toBe(OPENS);

    // The patches are the ones one slice builds.
    await s.migrator.verify(st.read);
    await s.migrator.cutover(st.integrate, await source.latest());
    expect(await expectStoredPatches(s, st, source, owner)).toEqual({
      text: 2,
      whole: 8,
      binary: 3,
    });
  });

  test('a patches slice ends once the pairs it diffed reach the work budget, whatever the clock says', async () => {
    // Three files of 40,000 lines, then a version that changes one line of
    // each. A side of 40,000 lines gets an edit cap of 2,500, so diffing one
    // such pair costs the whole budget.
    expect(patchWork(40_000, 40_000)).toBe(PATCH_EDIT_BUDGET);
    const owner = Identity.create();
    const server = keyless();
    const heavy = await Author.create(server, owner, 'acme/heavy');
    const names = ['a.log', 'b.log', 'c.log'];
    await heavy.publish(
      Object.fromEntries(names.map((name) => [name, lines(40_000)]))
    );
    await heavy.publish(
      Object.fromEntries(
        names.map((name) => [
          name,
          lines(40_000).replace('line 20000\n', 'changed\n'),
        ])
      )
    );
    const total = 2 * names.length;

    // Each slice runs under its own clock: one that never moves, as a
    // Worker's does while it only computes, and one that jumps an hour on
    // every read. Neither changes where a slice ends.
    for (const step of [0, 60 * 60 * 1000]) {
      const s = await service();
      await tenant(s, 'acme', [{ who: owner, repos: ['heavy'] }]);
      const source = await readSource(server, owner, 'acme/heavy');
      const token = source.consent(owner, {
        service: s.authority.did,
        tenant: 'acme',
        repo: 'heavy',
      });
      const st = await steps(s, owner, 'acme', 'heavy');
      await s.migrator.begin(st.edit, token, source.evidence);
      await transfer(source, owner, s.migrator, st.edit, token);
      let at = s.clock.now();
      const clocked = new Migrator({
        authority: s.authority,
        custody: s.custody,
        backend: s.backend,
        now: () => (at += step),
      });
      const built: number[] = [];
      for (;;) {
        const progress = await clocked.patches(st.read, st.edit, PATCH_FILES);
        built.push(progress.built);
        if (progress.done) break;
      }
      // The three added files cost nothing to diff, so the first slice
      // builds them and the first change; each change after that ends a
      // slice of its own.
      expect(built).toEqual([4, 5, 6]);
      expect(built.at(-1)).toBe(total);
      // Both sides of each change were opened and diffed.
      expect(await audited(s, 'plaintext.read')).toBe(2 * names.length);
    }
  });

  test('a slice stopped part way keeps every pair it finished', async () => {
    const { owner, s, source, token, st, files } = await begun();
    await transfer(source, owner, s.migrator, st.edit, token);
    // Custody that stops working at the fourth seal, as a request killed
    // for its CPU time stops.
    let seals = 0;
    const stopping = {
      seal: (...args: Parameters<KeyCustody['seal']>) => {
        seals += 1;
        if (seals > 3) throw new Error('stopped');
        return s.custody.seal(...args);
      },
      open: (...args: Parameters<KeyCustody['open']>) =>
        s.custody.open(...args),
    } as unknown as KeyCustody;
    const stopped = new Migrator({
      authority: s.authority,
      custody: stopping,
      backend: s.backend,
      now: s.clock.now,
    });
    let caught: unknown;
    try {
      await stopped.patches(st.read, st.edit, 200);
    } catch (error) {
      caught = error;
    }
    expect((caught as Error).message).toBe('stopped');

    // The next request starts at the fourth pair: each pair is sealed once.
    expect(await s.migrator.patches(st.read, st.edit, 200)).toEqual({
      done: true,
      built: PAIRS,
      total: PAIRS,
    });
    expect(await audited(s, 'plaintext.write')).toBe(files + PAIRS);
  });

  test('a pair over the text bounds is stored whole without opening either side', async () => {
    const backend = new Counting();
    const { s, st, source, owner, files } = await bounded(backend);
    // Only the two sides of small.txt's change are opened, and no other
    // content record is read: the facts come from their own records.
    expect(await audited(s, 'plaintext.read')).toBe(0);
    backend.gets.length = 0;
    await buildPatches(s.migrator, st);
    expect(await audited(s, 'plaintext.read')).toBe(2);
    const content = backend.gets.filter((k) => k.includes('/content/'));
    expect(content).toHaveLength(2);
    expect(new Set(content).size).toBe(2);
    // Every side looked up: three added files, then both sides of three
    // changes.
    expect(
      backend.gets.filter((k) => k.includes('/content-facts/'))
    ).toHaveLength(9);
    expect(await audited(s, 'plaintext.write')).toBe(files + 6);
    await s.migrator.verify(st.read);
    await s.migrator.cutover(st.integrate, await source.latest());

    const [wide, many, small] = await s.migrator.patchesAt(st.read, 'main', 2, [
      'big.log',
      'many.log',
      'small.txt',
    ]);
    const whole = {
      kind: 'modified' as const,
      binary: false,
      whole: true,
      text: null,
    };
    expect(wide).toEqual({ path: 'big.log', ...whole });
    expect(many).toEqual({ path: 'many.log', ...whole });
    expect(small?.text).toContain('-line 5\n+five\n');
    // The record keeps both sizes and no text.
    const record = decodeRecord(
      (await s.backend.get(patchKey('main', 2, 'big.log'))) as Uint8Array
    ) as { before: number; after: number; size: number };
    expect(record).toMatchObject({ before: WIDE, after: WIDE, size: 0 });
    expect(await expectStoredPatches(s, st, source, owner)).toEqual({
      text: 1,
      whole: 5,
      binary: 0,
    });
  });

  test('a file uploaded before facts were recorded is opened alone to learn them', async () => {
    const { s, st, source, owner } = await bounded();
    // A file uploaded before facts were recorded has no facts record.
    for (const key of await s.backend.list('trusted/acme/')) {
      if (key.includes('/content-facts/')) await s.backend.delete(key);
    }
    await buildPatches(s.migrator, st);
    // Every side is opened alone to learn its facts: the three added files
    // (3) and both sides of the three changes (6). Only small.txt's change
    // is within both bounds, so its sides are opened again, together, for
    // the diff (2).
    expect(await audited(s, 'plaintext.read')).toBe(11);
    await s.migrator.verify(st.read);
    await s.migrator.cutover(st.integrate, await source.latest());
    // The patches are the ones the facts give.
    expect(await expectStoredPatches(s, st, source, owner)).toEqual({
      text: 1,
      whole: 5,
      binary: 0,
    });
  });

  test("patches needs the owner's read and edit authorizations for one repository", async () => {
    const { owner, delegate, s, source, token, st } = await begun();
    await transfer(source, owner, s.migrator, st.edit, token);
    const theirs = await steps(s, delegate, 'acme', 'web');
    const api = await steps(s, owner, 'acme', 'api');
    const narrow = await readOnly(s, owner, ['src/**']);

    await refused(s.migrator.patches(st.edit, st.edit, 5), 'scope_denied');
    await refused(s.migrator.patches(st.read, st.read, 5), 'scope_denied');
    await refused(s.migrator.patches(narrow, st.edit, 5), 'scope_denied');
    await refused(s.migrator.patches(theirs.read, st.edit, 5), 'not_owner');
    await refused(s.migrator.patches(st.read, theirs.edit, 5), 'not_owner');
    await refused(s.migrator.patches(api.read, st.edit, 5), 'wrong_target');
    await refused(s.migrator.patches(st.read, st.edit, 0), 'malformed');
    await refused(s.migrator.patches(st.read, st.edit, 1.5), 'malformed');
    // Nothing was opened or sealed.
    expect(await audited(s, 'plaintext.read')).toBe(0);
    expect(
      (await s.backend.list('trusted/acme/')).filter((k) =>
        k.includes('/patch/')
      )
    ).toEqual([]);
  });

  test('verify refuses until patches are done', async () => {
    const { owner, s, source, token, st, files } = await begun();
    await transfer(source, owner, s.migrator, st.edit, token, { limit: 3 });
    // Patches open both sides, so they wait for every upload. The pairs
    // built before the first missing file are kept.
    await refused(s.migrator.patches(st.read, st.edit, 200), 'incomplete');

    await transfer(source, owner, s.migrator, st.edit, token);
    let error = await refused(s.migrator.verifyNext(st.read, 7), 'incomplete');
    expect(error.message).toBe('patches are not built yet');
    expect(await s.migrator.patches(st.read, st.edit, 200)).toMatchObject({
      done: true,
    });
    expect(await audited(s, 'plaintext.write')).toBe(files + PAIRS);

    // A rollback withdraws the patches, so the same consent builds them again.
    await s.migrator.rollback(st.integrate);
    await s.migrator.begin(st.edit, token, source.evidence);
    await transfer(source, owner, s.migrator, st.edit, token);
    expect(await s.migrator.patches(st.read, st.edit, 4)).toEqual({
      done: false,
      built: 4,
      total: PAIRS,
    });
    error = await refused(s.migrator.verify(st.read), 'incomplete');
    expect(error.message).toBe('patches are not built yet');
    expect((await s.migrator.status('acme', 'web'))?.state).toBe('importing');

    await buildPatches(s.migrator, st);
    expect((await s.migrator.verify(st.read)).files).toBe(files);
    expect((await s.migrator.status('acme', 'web'))?.state).toBe('verified');
  });
});

// Migrates a keyless repository `name` with `history`, one published
// version each, into acme/web on `s`, as far as its patches.
async function migrateInto(
  s: Service,
  owner: Identity,
  name: string,
  history: Record<string, string | null>[]
) {
  const server = keyless(`http://${name.replace('/', '-')}.test`);
  const author = await Author.create(server, owner, name);
  for (const files of history) await author.publish(files);
  const source = await readSource(server, owner, name);
  const token = source.consent(owner, {
    service: s.authority.did,
    tenant: 'acme',
    repo: 'web',
  });
  const st = await steps(s, owner, 'acme', 'web');
  await s.migrator.begin(st.edit, token, source.evidence);
  await transfer(source, owner, s.migrator, st.edit, token);
  await buildPatches(s.migrator, st);
  return { source, st };
}

describe('reading stored patches', () => {
  test('patchesAt refuses a path outside the read grant', async () => {
    const { owner, s } = await migrated();
    const narrow = await readOnly(s, owner, ['src/**']);
    const reads = await audited(s, 'plaintext.read');

    const [main] = await s.migrator.patchesAt(narrow, 'main', 3, [
      'src/main.rs',
    ]);
    expect(main?.text).toBe(
      'diff --git a/src/main.rs b/src/main.rs\n--- a/src/main.rs\n+++ b/src/main.rs\n@@ -1 +1 @@\n-fn main() {}\n+fn main() { run(); }\n'
    );
    expect(await audited(s, 'plaintext.read')).toBe(reads + 1);

    // README.md changed in version 3 too, but this grant cannot read it: the
    // call is refused before anything is opened, not answered without it.
    for (const paths of [
      ['src/main.rs', 'README.md'],
      ['README.md'],
      ['docs/never-there.md'],
    ]) {
      await refused(
        s.migrator.patchesAt(narrow, 'main', 3, paths),
        'scope_denied'
      );
    }
    expect(await audited(s, 'plaintext.read')).toBe(reads + 1);
    await refused(
      s.migrator.patchesAt(narrow, 'main', 9, []),
      'not_in_evidence'
    );
  });

  test('a patch moved to another version or view, or with changed sizes, is refused', async () => {
    const { s, st } = await migrated();
    const guide = await s.backend.get(patchKey('main', 2, 'docs/guide.md'));
    const main = await s.backend.get(patchKey('release', 0, 'src/main.rs'));
    const lib = await s.backend.get(patchKey('main', 2, 'src/lib.rs'));
    if (guide === undefined || main === undefined || lib === undefined) {
      throw new Error('patches missing');
    }
    // docs/guide.md did not change in main 3; its main 2 patch moved there
    // decrypts, since it is sealed under the same path, but says main 2.
    await s.backend.put(patchKey('main', 3, 'docs/guide.md'), guide);
    // release 0 added src/main.rs; that record put in main 3's place.
    await s.backend.put(patchKey('main', 3, 'src/main.rs'), main);
    for (const path of ['docs/guide.md', 'src/main.rs']) {
      await refused(
        s.migrator.patchesAt(st.read, 'main', 3, [path]),
        'invalid_evidence'
      );
    }
    // The sizes in the record must be the ones sealed with it.
    const record = decodeRecord(lib) as Record<string, unknown>;
    await s.backend.put(
      patchKey('main', 2, 'src/lib.rs'),
      encodeRecord({ ...record, after: 1 })
    );
    await refused(
      s.migrator.patchesAt(st.read, 'main', 2, ['src/lib.rs']),
      'invalid_evidence'
    );
    // The untouched patches still read.
    expect(
      (await s.migrator.patchesAt(st.read, 'main', 2, ['docs/guide.md']))[0]
        ?.text
    ).toContain('+five\n');
  });

  test('seedPatches refuses on a migrator made without testHooks', async () => {
    const { s, st } = await migrated();
    const writes = await audited(s, 'plaintext.write');
    await refused(
      s.migrator.seedPatches(
        st.edit,
        'main',
        2,
        { offset: 0, limit: 1 },
        () => ({
          before: utf8(lines(3)),
          after: utf8(lines(4)),
        })
      ),
      'scope_denied'
    );
    expect(await audited(s, 'plaintext.write')).toBe(writes);
  });

  test('seedPatches replaces a slice of stored patches with storedPatchFor of the given sides, sealed through custody', async () => {
    const { s, st } = await migrated();
    const seeding = new Migrator({
      authority: s.authority,
      custody: s.custody,
      backend: s.backend,
      testHooks: true,
    });
    // Main 2 changed docs/guide.md, img/logo.png and src/lib.rs (added).
    const paths = ['docs/guide.md', 'img/logo.png', 'src/lib.rs'];
    const rewrite = (n: number) => (change: FileChange) => ({
      before: change.before === null ? null : utf8(lines(n)),
      after: change.after === null ? null : utf8(lines(n).replaceAll('l', 'L')),
    });
    const before = await s.migrator.patchesAt(st.read, 'main', 2, paths);
    const writes = await audited(s, 'plaintext.write');
    await refused(
      seeding.seedPatches(
        st.read,
        'main',
        2,
        { offset: 0, limit: 1 },
        rewrite(3)
      ),
      'scope_denied'
    );
    // Patches a real one of that size would store whole are refused, before
    // anything is sealed: src/lib.rs is added, and a rewrite of 2,100 lines
    // needs 4,200 edits, past PATCH_MAX_EDIT_LENGTH.
    await refused(
      seeding.seedPatches(
        st.edit,
        'main',
        2,
        { offset: 1, limit: 2 },
        rewrite(3)
      ),
      'malformed'
    );
    await refused(
      seeding.seedPatches(
        st.edit,
        'main',
        2,
        { offset: 0, limit: 1 },
        rewrite(2_100)
      ),
      'malformed'
    );
    expect(await audited(s, 'plaintext.write')).toBe(writes);
    expect(await s.migrator.patchesAt(st.read, 'main', 2, paths)).toEqual(
      before
    );

    expect(
      await seeding.seedPatches(
        st.edit,
        'main',
        2,
        { offset: 0, limit: 2 },
        rewrite(3)
      )
    ).toEqual({ seeded: 2, total: 3 });
    expect(await audited(s, 'plaintext.write')).toBe(writes + 2);
    const stored = await s.migrator.patchesAt(st.read, 'main', 2, paths);
    const sizes = await s.migrator.patchSizes(st.read, 'main', 2, paths);
    const expected = paths.slice(0, 2).map((path) => {
      const { before: old, after: now } = rewrite(3)({
        path,
        before: 'x',
        after: 'x',
      });
      return storedPatchFor(path, old, now);
    });
    expect(stored.slice(0, 2)).toEqual(expected);
    expect(expected.every((p) => !p.whole && p.text !== null)).toBe(true);
    expect(sizes.slice(0, 2)).toEqual(
      expected.map((p) => Buffer.byteLength(p.text ?? '', 'utf8'))
    );
    // The seeded patches' size records hold the seeded text's lines.
    const stats = await s.migrator.patchStats(st.read, 'main', 2, paths);
    expect(stats.slice(0, 2).map((p) => p?.lines)).toEqual(
      expected.map((p) => countedLines(p.text))
    );
    // After the slice, the patch the migration built stays.
    expect(stored[2]).toEqual(before[2]);
  });

  test('a patch sealed for another revision of the version is not served', async () => {
    // Two migrations into acme/web on one service. The first, from
    // acme/one, builds its patches and is rolled back before cutover; the
    // second, from acme/two, holds other files at main 2 and is cut over.
    const owner = Identity.create();
    const s = await service();
    await tenant(s, 'acme', [{ who: owner, repos: ['web'] }]);
    const migrate = (name: string, history: Record<string, string | null>[]) =>
      migrateInto(s, owner, name, history);
    const first = await migrate('acme/one', [
      { 'docs/guide.md': lines(10) },
      { 'docs/guide.md': lines(10).replace('line 5\n', 'five\n') },
    ]);
    // Its main 2 patch, sealed with main 2's revision in acme/one.
    const stale = await s.backend.get(patchKey('main', 2, 'docs/guide.md'));
    if (stale === undefined) throw new Error('patch missing');
    await s.migrator.rollback(first.st.integrate);

    const second = await migrate('acme/two', [
      { 'docs/guide.md': lines(10), 'notes.txt': 'one\n' },
      { 'notes.txt': 'two\n' },
    ]);
    await s.migrator.verify(second.st.read);
    await s.migrator.cutover(second.st.integrate, await second.source.latest());
    // docs/guide.md did not change in acme/two's main 2, so nothing was
    // stored for it there. Put back the first migration's record, as one
    // left from an earlier consent would be: it opens, and its header names
    // main 2, but another revision of it.
    await s.backend.put(patchKey('main', 2, 'docs/guide.md'), stale);
    expect(
      await s.migrator.patchesAt(second.st.read, 'main', 2, [
        'docs/guide.md',
        'notes.txt',
      ])
    ).toEqual([
      null,
      {
        path: 'notes.txt',
        kind: 'modified',
        binary: false,
        whole: false,
        text: 'diff --git a/notes.txt b/notes.txt\n--- a/notes.txt\n+++ b/notes.txt\n@@ -1 +1 @@\n-one\n+two\n',
      },
    ]);
  });

  test('a patch sealed against another tree before its version is not served', async () => {
    // Two migrations hold the same tree at main 2, so main 2 has the same
    // revision in both, but their trees at main 1 differ. docs/guide.md
    // changed at main 2 in the first and did not in the second.
    const owner = Identity.create();
    const s = await service();
    await tenant(s, 'acme', [{ who: owner, repos: ['web'] }]);
    const changed = lines(10).replace('line 5\n', 'five\n');
    const first = await migrateInto(s, owner, 'acme/one', [
      { 'docs/guide.md': lines(10) },
      { 'docs/guide.md': changed },
    ]);
    const stale = await s.backend.get(patchKey('main', 2, 'docs/guide.md'));
    if (stale === undefined) throw new Error('patch missing');
    await s.migrator.rollback(first.st.integrate);

    const second = await migrateInto(s, owner, 'acme/two', [
      { 'docs/guide.md': changed, 'old.txt': 'old\n' },
      { 'old.txt': null },
    ]);
    await s.migrator.verify(second.st.read);
    await s.migrator.cutover(second.st.integrate, await second.source.latest());
    // The first migration's record, left as an earlier consent's would be:
    // its header names main 2 and main 2's revision, but another tree
    // before it.
    await s.backend.put(patchKey('main', 2, 'docs/guide.md'), stale);
    expect(
      await s.migrator.patchesAt(second.st.read, 'main', 2, ['docs/guide.md'])
    ).toEqual([null]);
  });

  test('patchesAt answers null for a version migrated without patches', async () => {
    const { s, st } = await migrated();
    // A repository migrated before patches were built has none stored.
    for (const key of await s.backend.list('trusted/acme/')) {
      if (key.includes('/patch/')) await s.backend.delete(key);
    }
    expect(
      await s.migrator.patchesAt(st.read, 'main', 3, [
        'README.md',
        'src/main.rs',
      ])
    ).toEqual([null, null]);
    expect(
      text(await s.migrator.readAt(st.read, 'main', 3, 'src/main.rs'))
    ).toBe('fn main() { run(); }\n');
  });

  test('patchSizes answers from small records, opens nothing and refuses a path outside the grant', async () => {
    const { owner, s } = await migrated();
    const narrow = await readOnly(s, owner, ['src/**']);
    const reads = await audited(s, 'plaintext.read');
    // src/main.rs changed with stored text in main 3; src/lib.rs did not
    // change there.
    expect(
      await s.migrator.patchSizes(narrow, 'main', 3, [
        'src/main.rs',
        'src/lib.rs',
      ])
    ).toEqual([
      Buffer.byteLength(
        'diff --git a/src/main.rs b/src/main.rs\n--- a/src/main.rs\n+++ b/src/main.rs\n@@ -1 +1 @@\n-fn main() {}\n+fn main() { run(); }\n'
      ),
      null,
    ]);
    for (const paths of [
      ['src/main.rs', 'README.md'],
      ['README.md'],
      ['docs/never-there.md'],
    ]) {
      await refused(
        s.migrator.patchSizes(narrow, 'main', 3, paths),
        'scope_denied'
      );
    }
    await refused(
      s.migrator.patchSizes(narrow, 'main', 9, []),
      'not_in_evidence'
    );
    expect(await audited(s, 'plaintext.read')).toBe(reads);
  });

  test('patchSizes answers null without a size record or for one of another revision', async () => {
    const { s, st } = await migrated();
    const sizeKey = (path: string) =>
      patchKey('main', 2, path).replace('/patch/', '/patch-size/');
    const guide = await s.backend.get(sizeKey('docs/guide.md'));
    if (guide === undefined) throw new Error('size record missing');
    // One left from an earlier consent's history names other revisions.
    const record = decodeRecord(guide) as Record<string, unknown>;
    await s.backend.put(
      sizeKey('docs/guide.md'),
      encodeRecord({ ...record, previous: 'another' })
    );
    // A patch built before size records were stored has none.
    await s.backend.delete(sizeKey('src/lib.rs'));
    expect(
      await s.migrator.patchSizes(st.read, 'main', 2, [
        'docs/guide.md',
        'src/lib.rs',
        'img/logo.png',
      ])
    ).toEqual([null, null, 0]);
  });

  test('patchStats answers each patch its lines, and null lines for a record stored before them', async () => {
    const { owner, s, st } = await migrated();
    const sizeKey = (path: string) =>
      patchKey('main', 2, path).replace('/patch/', '/patch-size/');
    const paths = ['docs/guide.md', 'img/logo.png', 'src/lib.rs'];
    const reads = await audited(s, 'plaintext.read');
    const stats = await s.migrator.patchStats(st.read, 'main', 2, paths);
    expect(stats.map((p) => p?.lines)).toEqual([
      // One line of ten changed, with three lines of context on each side.
      { additions: 1, deletions: 1, lines: 8 },
      // Binary.
      { additions: 0, deletions: 0, lines: 0 },
      // Added whole, one line with no final newline.
      { additions: 1, deletions: 0, lines: 1 },
    ]);
    expect(stats.map((p) => p?.bytes ?? null)).toEqual(
      await s.migrator.patchSizes(st.read, 'main', 2, paths)
    );
    // A size record written before lines were stored has only its bytes.
    const guide = await s.backend.get(sizeKey('docs/guide.md'));
    if (guide === undefined) throw new Error('size record missing');
    const { additions, deletions, lines, ...sized } = decodeRecord(
      guide
    ) as Record<string, unknown>;
    expect([additions, deletions, lines]).toEqual([1, 1, 8]);
    await s.backend.put(sizeKey('docs/guide.md'), encodeRecord(sized));
    // One whose counts are not whole numbers is read the same way.
    const lib = decodeRecord(
      (await s.backend.get(sizeKey('src/lib.rs'))) ?? new Uint8Array()
    ) as Record<string, unknown>;
    await s.backend.put(
      sizeKey('src/lib.rs'),
      encodeRecord({ ...lib, additions: -1 })
    );
    expect(await s.migrator.patchStats(st.read, 'main', 2, paths)).toEqual([
      { bytes: stats[0]?.bytes ?? -1, lines: null },
      stats[1] ?? null,
      { bytes: stats[2]?.bytes ?? -1, lines: null },
    ]);
    // Refused as patchSizes is, and nothing is opened.
    const narrow = await readOnly(s, owner, ['src/**']);
    await refused(
      s.migrator.patchStats(narrow, 'main', 2, ['docs/guide.md']),
      'scope_denied'
    );
    expect(await audited(s, 'plaintext.read')).toBe(reads);
  });

  test('countPatchLines counts the patches stored without lines, a slice a call, and stores what the patches step stores', async () => {
    const { owner, s, st } = await migrated();
    const sizeKey = (path: string) =>
      patchKey('main', 2, path).replace('/patch/', '/patch-size/');
    // A text patch, a binary one and a whole one.
    const paths = ['docs/guide.md', 'img/logo.png', 'src/lib.rs'];
    const stored = async () => {
      const out: unknown[] = [];
      for (const path of paths) {
        const bytes = await s.backend.get(sizeKey(path));
        out.push(bytes === undefined ? null : decodeRecord(bytes));
      }
      return out;
    };
    // As a repository migrated before lines were stored holds its records.
    const forget = async () => {
      for (const path of paths) {
        const bytes = await s.backend.get(sizeKey(path));
        if (bytes === undefined) throw new Error('size record missing');
        const {
          additions: _additions,
          deletions: _deletions,
          lines: _lines,
          ...sized
        } = decodeRecord(bytes) as Record<string, unknown>;
        await s.backend.put(sizeKey(path), encodeRecord(sized));
      }
    };
    const stats = () => s.migrator.patchStats(st.read, 'main', 2, paths);
    const count = (limit: { patches: number; bytes: number }) =>
      s.migrator.countPatchLines(st.read, 'main', 2, paths, limit);
    const built = { records: await stored(), stats: await stats() };

    await forget();
    expect((await stats()).map((p) => p?.lines)).toEqual([null, null, null]);
    // One patch a call: each call counts the next one and says what is left.
    const wide = 1024 * 1024;
    expect(await count({ patches: 1, bytes: wide })).toEqual({
      counted: 1,
      left: 2,
    });
    expect((await stats()).map((p) => p?.lines ?? null)).toEqual([
      built.stats[0]?.lines ?? null,
      null,
      null,
    ]);
    expect(await count({ patches: 1, bytes: wide })).toEqual({
      counted: 1,
      left: 1,
    });
    expect(await count({ patches: 1, bytes: wide })).toEqual({
      counted: 1,
      left: 0,
    });
    // The counts, and the whole record, are what the patches step stored.
    expect(await stats()).toEqual(built.stats);
    expect(await stored()).toEqual(built.records);

    // Counted patches are not opened again.
    const reads = await audited(s, 'plaintext.read');
    expect(await count({ patches: 10, bytes: wide })).toEqual({
      counted: 0,
      left: 0,
    });
    expect(await audited(s, 'plaintext.read')).toBe(reads);

    // A call ends once the text it opened passes its bytes, after at least
    // one patch: the text patch is first and holds more than a byte.
    await forget();
    expect(await count({ patches: 10, bytes: 1 })).toEqual({
      counted: 1,
      left: 2,
    });
    expect(await count({ patches: 10, bytes: wide })).toEqual({
      counted: 2,
      left: 0,
    });
    expect(await stats()).toEqual(built.stats);

    // A patch with no size record, as one built before sizes were stored,
    // is counted too. Its record gets lines and no size, so a page that cut
    // its parts without the size cuts them the same way afterwards.
    const linesOnly = built.stats.map((p) => ({
      bytes: null,
      lines: p?.lines ?? null,
    }));
    for (const path of paths) await s.backend.delete(sizeKey(path));
    expect(await stats()).toEqual([null, null, null]);
    expect(await count({ patches: 10, bytes: wide })).toEqual({
      counted: 3,
      left: 0,
    });
    expect(await stats()).toEqual(linesOnly);
    expect(await s.migrator.patchSizes(st.read, 'main', 2, paths)).toEqual([
      null,
      null,
      null,
    ]);

    // So is a file with no stored patch at all, as before patches were
    // built: it gets the lines of the patch the patches step would build.
    // No patch is stored for it.
    for (const path of paths) {
      await s.backend.delete(sizeKey(path));
      await s.backend.delete(patchKey('main', 2, path));
    }
    expect(await stats()).toEqual([null, null, null]);
    expect(await count({ patches: 10, bytes: wide })).toEqual({
      counted: 3,
      left: 0,
    });
    expect(await stats()).toEqual(linesOnly);
    expect(await s.migrator.patchesAt(st.read, 'main', 2, paths)).toEqual([
      null,
      null,
      null,
    ]);
    // A repository that old has no facts records either. Each side is then
    // opened to learn its facts, and those bytes count toward the call's
    // bytes: with a budget of one byte a call ends after its first file.
    for (const key of await s.backend.list('trusted/acme/')) {
      if (key.includes('/content-facts/')) await s.backend.delete(key);
    }
    for (const path of paths) await s.backend.delete(sizeKey(path));
    const before = await audited(s, 'plaintext.read');
    expect(await count({ patches: 10, bytes: 1 })).toEqual({
      counted: 1,
      left: 2,
    });
    expect(await audited(s, 'plaintext.read')).toBeGreaterThan(before);
    expect(await count({ patches: 10, bytes: 1 })).toEqual({
      counted: 1,
      left: 1,
    });
    expect(await count({ patches: 10, bytes: 1 })).toEqual({
      counted: 1,
      left: 0,
    });
    expect(await stats()).toEqual(linesOnly);
    // A file that cannot be counted, the side before the change gone from
    // storage, still spends the call's bytes: its other side was opened to
    // learn its facts. The call ends after it and hands the rest back.
    const { changed } = await s.migrator.changes(st.read, 'main', 2);
    const guide = changed.find((c) => c.path === 'docs/guide.md');
    const gone = (await s.backend.list('trusted/acme/')).filter(
      (k) => k.includes('/content/') && k.endsWith(`/${guide?.before}`)
    );
    expect(gone.length).toBe(1);
    await s.backend.delete(gone[0] ?? '');
    for (const path of paths) await s.backend.delete(sizeKey(path));
    expect(await count({ patches: 10, bytes: 1 })).toEqual({
      counted: 0,
      left: 2,
    });
    expect(
      await s.migrator.countPatchLines(st.read, 'main', 2, paths.slice(1), {
        patches: 10,
        bytes: wide,
      })
    ).toEqual({ counted: 2, left: 0 });
    expect(await stats()).toEqual([null, linesOnly[1], linesOnly[2]]);
    // A path the version did not change has nothing to count.
    expect(
      await s.migrator.countPatchLines(st.read, 'main', 2, ['README.md'], {
        patches: 10,
        bytes: wide,
      })
    ).toEqual({ counted: 0, left: 0 });

    // Refused as patchStats is, and for a limit that is no count.
    const narrow = await readOnly(s, owner, ['src/**']);
    await refused(
      s.migrator.countPatchLines(narrow, 'main', 2, ['docs/guide.md'], {
        patches: 10,
        bytes: wide,
      }),
      'scope_denied'
    );
    await refused(count({ patches: 0, bytes: wide }), 'malformed');
  });
});
