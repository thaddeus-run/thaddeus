import { expect, test } from 'bun:test';

import {
  anchoredTop,
  type ChangedFile,
  ChangeWindow,
  FILE_LINES,
  itemLines,
  itemOf,
  readParts,
  screenRange,
  WINDOW_LINES,
  windowLabel,
} from '../src/components/change-stream';

// A stream that hands out `chunks` one per read and notes how many it has
// handed out, so a test can tell what had arrived when something happened.
function chunked(chunks: Uint8Array[]): {
  body: ReadableStream<Uint8Array>;
  sent: () => number;
} {
  let sent = 0;
  return {
    body: new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks[sent];
        if (chunk === undefined) {
          controller.close();
          return;
        }
        sent += 1;
        controller.enqueue(chunk);
      },
    }),
    sent: () => sent,
  };
}

// The bytes of `text` cut every `size` bytes, so pieces end inside a JSON
// line and inside a multi-byte character.
function cut(text: string, size: number): Uint8Array[] {
  const bytes = new TextEncoder().encode(text);
  const out: Uint8Array[] = [];
  for (let at = 0; at < bytes.length; at += size)
    out.push(bytes.slice(at, at + size));
  return out;
}

const line = (file: ChangedFile) => `${JSON.stringify(file)}\n`;

const files: ChangedFile[] = [
  {
    path: 'src/a.ts',
    kind: 'modified',
    binary: false,
    patch: 'diff --git a/src/a.ts b/src/a.ts\n-a = 1\n+a = 2 ü 😀\n',
  },
  { path: 'bin.dat', kind: 'added', binary: true, patch: null },
  {
    path: 'src/long.ts',
    kind: 'added',
    binary: false,
    patch: `+${'é'.repeat(5_000)}\n`,
  },
];

test('readParts calls onFile once per line even when a line spans chunks', async () => {
  const { body, sent } = chunked(cut(files.map(line).join(''), 7));
  const seen: { file: ChangedFile; sent: number }[] = [];
  await readParts(body, (file) => seen.push({ file, sent: sent() }));
  expect(seen.map((s) => s.file)).toEqual(files);
  // Each file comes as soon as its line is whole, not when the part ends:
  // the first two lines are whole long before the last chunk.
  expect(seen[0]?.sent).toBeLessThan(sent());
  expect(seen[1]?.sent).toBeLessThan(sent());
});

test('readParts rejects a part that ends partway through a line', async () => {
  const text = files.map(line).join('');
  const { body } = chunked(cut(text.slice(0, -20), 64));
  const seen: string[] = [];
  const failure = await readParts(body, (file) => seen.push(file.path)).then(
    () => null,
    (error: unknown) => String(error)
  );
  expect(failure).toContain('partway through a line');
  expect(seen).toEqual(['src/a.ts', 'bin.dat']);
});

// A change of `paths` in `parts`, served from memory into a window whose
// view is an array of the ids it shows. Each request for a part is noted,
// and the part's lines come back whole unless `cut` says how many lines of
// that request to send, or `extra` says to send one more line, for a path
// `x`, after them. Each file weighs `lines(path)` lines. `screen` says
// which of the shown files are on screen, as offsets into what is shown; by
// default the first one.
function windowed(
  options: {
    paths?: string[];
    parts?: { start: number; count: number }[];
    lines?: (path: string) => number;
    budget?: number;
    step?: number;
    cut?: (request: number) => number | undefined;
    extra?: (request: number) => boolean;
    // The paths the parts hold, when they differ from the page data's.
    served?: string[];
  } = {}
) {
  const paths = options.paths ?? ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  const parts = options.parts ?? [
    { start: 0, count: 2 },
    { start: 2, count: 2 },
    { start: 4, count: 1 },
    { start: 5, count: 2 },
  ];
  const requested: number[] = [];
  const ids: string[] = [];
  const calls: string[] = [];
  let screen = (shown: readonly string[]) =>
    shown.length === 0 ? null : { first: 0, last: 0 };
  const win = new ChangeWindow<string>({
    paths,
    parts,
    fetch: (n) => {
      requested.push(n);
      const range = parts[n] ?? { start: 0, count: 0 };
      const sent = (options.served ?? paths)
        .slice(range.start, range.start + range.count)
        .slice(0, options.cut?.(requested.length));
      if (options.extra?.(requested.length) === true) sent.push('x');
      const body = sent
        .map((path) =>
          line({ path, kind: 'modified', binary: false, patch: '' })
        )
        .join('');
      return Promise.resolve(new Response(body));
    },
    parse: (file) => file.path,
    lines: (path) => options.lines?.(path) ?? 1,
    view: {
      append: (items) => {
        ids.push(...items);
        calls.push(`append ${items.join(',')}`);
      },
      replace: (items) => {
        ids.splice(0, ids.length, ...items);
        calls.push(`replace ${items.join(',')}`);
      },
      onScreen: () => screen(ids),
    },
    changed: () => undefined,
    budget: options.budget,
    step: options.step,
  });
  // What the view shows is exactly the window's files, each once.
  const holds = (want: string[]) => {
    expect(ids).toEqual(want);
    const { first, end } = win.status();
    expect(ids).toEqual(paths.slice(first, end));
  };
  return {
    win,
    paths,
    requested,
    ids,
    calls,
    holds,
    onScreen: (
      next: (shown: readonly string[]) => { first: number; last: number } | null
    ) => {
      screen = next;
    },
  };
}

// Resolves once the window has stopped reading.
async function settled(win: { status(): { reading: boolean } }): Promise<void> {
  for (let i = 0; i < 200 && win.status().reading; i++) await Bun.sleep(1);
  expect(win.status().reading).toBe(false);
}

test('the window shows the first part and keeps one more part read ahead', async () => {
  const { win, requested, holds } = windowed();
  win.start();
  await settled(win);
  holds(['a', 'b']);
  expect(requested).toEqual([0, 1]);
  // The next part shows at once from what was read ahead, and the one after
  // it is read next.
  win.more();
  holds(['a', 'b', 'c', 'd']);
  await settled(win);
  expect(requested).toEqual([0, 1, 2]);
  // A step already shown in full waits for the reader: nothing more shows
  // until the next call.
  win.more();
  holds(['a', 'b', 'c', 'd', 'e']);
  await settled(win);
  expect(requested).toEqual([0, 1, 2, 3]);
  win.more();
  holds(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
  expect(win.status()).toMatchObject({ first: 0, end: 7, failed: null });
});

test('a step shows at most its lines of a part, and the next step the rest', async () => {
  // One part of six files of 10 lines; a step is 25 lines.
  const { win, requested, holds } = windowed({
    paths: ['p0', 'q0', 'q1', 'q2', 'q3', 'q4'],
    parts: [
      { start: 0, count: 1 },
      { start: 1, count: 5 },
    ],
    lines: () => 10,
    step: 25,
  });
  win.start();
  await settled(win);
  holds(['p0']);
  win.more();
  // 10 + 10 + 10 reaches 25 lines: three files, then the step ends.
  holds(['p0', 'q0', 'q1', 'q2']);
  expect(win.status().loading).toBe(false);
  win.more();
  holds(['p0', 'q0', 'q1', 'q2', 'q3', 'q4']);
  expect(requested).toEqual([0, 1]);
});

test('past its budget the window drops files above the screen and keeps the screen', async () => {
  // Ten files of 10 lines in parts of two; the window holds 40 lines.
  const paths = 'abcdefghij'.split('');
  const { win, holds, calls, onScreen } = windowed({
    paths,
    parts: [0, 2, 4, 6, 8].map((start) => ({ start, count: 2 })),
    lines: () => 10,
    budget: 40,
    step: 20,
  });
  // The reader is at the end: the last shown file is on screen.
  onScreen((shown) =>
    shown.length === 0
      ? null
      : { first: shown.length - 1, last: shown.length - 1 }
  );
  win.start();
  await settled(win);
  win.more();
  holds(['a', 'b', 'c', 'd']);
  win.more();
  await settled(win);
  // Past 40 lines: a goes as e comes, b as f comes.
  holds(['c', 'd', 'e', 'f']);
  expect(calls.at(-1)).toBe('replace c,d,e,f');
  expect(win.status()).toMatchObject({ first: 2, end: 6 });
  // A file on screen stays even past the budget. With all four on screen,
  // g shows below them so the reader can go on; h would only add to what
  // is past the budget, so the step ends there.
  onScreen(() => ({ first: 0, last: 3 }));
  await settled(win);
  win.more();
  holds(['c', 'd', 'e', 'f', 'g']);
  expect(win.status().loading).toBe(false);
});

test('asking for more from the top of the window keeps it within its budget and still reaches the end', async () => {
  // Twenty files of 10 lines in parts of two; the window holds 40 lines.
  const paths = 'abcdefghijklmnopqrst'.split('');
  const { win, ids, holds, onScreen } = windowed({
    paths,
    parts: Array.from({ length: 10 }, (_, i) => ({ start: 2 * i, count: 2 })),
    lines: () => 10,
    budget: 40,
    step: 20,
  });
  // The reader stays at the top, as when pressing the button there.
  onScreen((shown) => (shown.length === 0 ? null : { first: 0, last: 0 }));
  win.start();
  await settled(win);
  for (let i = 0; i < 10; i++) {
    win.more();
    await settled(win);
    expect(ids.length * 10).toBeLessThanOrEqual(40);
  }
  holds(['a', 'b', 'c', 'd']);
  expect(win.status().loading).toBe(false);
  // Once the reader is at the end of the window, each step goes on, the
  // files above go, and the last file comes.
  onScreen((shown) =>
    shown.length === 0
      ? null
      : { first: shown.length - 1, last: shown.length - 1 }
  );
  for (let i = 0; i < 20 && ids.at(-1) !== 't'; i++) {
    win.more();
    await settled(win);
    expect(ids.length * 10).toBeLessThanOrEqual(40);
  }
  holds(['q', 'r', 's', 't']);
});

test('a read for above the window that the window moved past is not read again', async () => {
  const paths = 'abcdefghij'.split('');
  const { win, holds, requested, onScreen } = windowed({
    paths,
    parts: [0, 2, 4, 6, 8].map((start) => ({ start, count: 2 })),
    lines: () => 10,
    budget: 40,
    step: 20,
  });
  const atEnd = (shown: readonly string[]) =>
    shown.length === 0
      ? null
      : { first: shown.length - 1, last: shown.length - 1 };
  onScreen(atEnd);
  win.start();
  await settled(win);
  win.more();
  await settled(win);
  win.more();
  await settled(win);
  holds(['c', 'd', 'e', 'f']);
  expect(requested).toEqual([0, 1, 2, 3]);
  // The reader asks for what is above, then goes down before it arrives:
  // c and d go, so the files read for above c no longer fit.
  onScreen(() => ({ first: 0, last: 0 }));
  win.back();
  onScreen(atEnd);
  win.more();
  holds(['e', 'f', 'g', 'h']);
  await settled(win);
  holds(['e', 'f', 'g', 'h']);
  // Part 0 is not read again for a reader now at the bottom; only the next
  // part is read ahead.
  expect(requested).toEqual([0, 1, 2, 3, 0, 4]);
  expect(win.status().loading).toBe(false);
});

test('scrolling back reads the part before the window again and puts its files above', async () => {
  const paths = 'abcdefghij'.split('');
  const { win, holds, requested, onScreen } = windowed({
    paths,
    parts: [0, 2, 4, 6, 8].map((start) => ({ start, count: 2 })),
    lines: () => 10,
    budget: 40,
    step: 20,
  });
  onScreen((shown) =>
    shown.length === 0
      ? null
      : { first: shown.length - 1, last: shown.length - 1 }
  );
  win.start();
  await settled(win);
  win.more();
  win.more();
  await settled(win);
  holds(['c', 'd', 'e', 'f']);
  expect(requested).toEqual([0, 1, 2, 3]);
  // Back at the top of the window: part 0 is read again and a, b go above;
  // the files past the budget below the screen go.
  onScreen(() => ({ first: 0, last: 0 }));
  win.back();
  await settled(win);
  holds(['a', 'b', 'c', 'd']);
  expect(requested).toEqual([0, 1, 2, 3, 0]);
  expect(win.status()).toMatchObject({ first: 0, end: 4, loading: false });
  // At the start there is nothing before; going down again reads e and f
  // again from their part.
  win.back();
  onScreen((shown) => ({ first: shown.length - 1, last: shown.length - 1 }));
  win.more();
  await settled(win);
  holds(['c', 'd', 'e', 'f']);
  expect(requested.slice(5)).toEqual([2, 3]);
});

test('scrolling back within a part takes only the files before the window', async () => {
  // One part of six files after a small first one; the window starts at q2.
  const paths = ['p0', 'q0', 'q1', 'q2', 'q3', 'q4'];
  const { win, holds, requested } = windowed({
    paths,
    parts: [
      { start: 0, count: 1 },
      { start: 1, count: 5 },
    ],
    lines: () => 10,
    step: 15,
  });
  win.start();
  await settled(win);
  win.jump(3);
  await settled(win);
  // From q2 on, one step of 15 lines: q2 and q3.
  holds(['q2', 'q3']);
  win.back();
  await settled(win);
  // The part is read again; q1 and q0 come before q2, a step of 15 lines
  // takes q1 and q0.
  holds(['q0', 'q1', 'q2', 'q3']);
  win.back();
  await settled(win);
  holds(['p0', 'q0', 'q1', 'q2', 'q3']);
  expect(requested).toEqual([0, 1, 1, 1, 0]);
});

test('opening a file far outside the window starts a new window at it', async () => {
  const { win, holds, requested, calls } = windowed();
  win.start();
  await settled(win);
  holds(['a', 'b']);
  win.jump(6);
  // What was shown goes at once; the file's part is read.
  expect(calls.at(-1)).toBe('replace ');
  await settled(win);
  holds(['g']);
  expect(requested).toEqual([0, 1, 3]);
  expect(win.status()).toMatchObject({ first: 6, end: 7 });
  win.back();
  await settled(win);
  holds(['f', 'g']);
  win.back();
  await settled(win);
  holds(['e', 'f', 'g']);
  expect(requested).toEqual([0, 1, 3, 3, 2]);
});

test('each path shows at most once whatever the reader does', async () => {
  // Forty files of 1 to 9 lines in parts of 1 to 5, a window of 60 lines,
  // steps of 20, and 300 moves chosen by a fixed sequence.
  let seed = 7;
  const next = (n: number) => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed % n;
  };
  const paths = Array.from({ length: 40 }, (_, i) => `f${i}`);
  const parts: { start: number; count: number }[] = [];
  for (let start = 0; start < paths.length; ) {
    const count = Math.min(1 + next(5), paths.length - start);
    parts.push({ start, count });
    start += count;
  }
  const weights = new Map(paths.map((p) => [p, 1 + next(9)]));
  const linesOf = (shown: readonly string[]) =>
    shown.reduce((sum, p) => sum + (weights.get(p) ?? 0), 0);
  const { win, ids, holds, onScreen } = windowed({
    paths,
    parts,
    lines: (path) => weights.get(path) ?? 1,
    budget: 60,
    step: 20,
  });
  let at = 0;
  onScreen((shown) =>
    shown.length === 0
      ? null
      : {
          first: Math.min(at, shown.length - 1),
          last: Math.min(at + 1, shown.length - 1),
        }
  );
  win.start();
  for (let move = 0; move < 300; move++) {
    const kind = next(10);
    if (kind < 4) {
      at = Math.max(0, ids.length - 2);
      win.more();
    } else if (kind < 8) {
      at = 0;
      win.back();
    } else {
      at = 0;
      win.jump(next(paths.length));
    }
    if (next(2) === 0) await settled(win);
    // Whatever is under way, the view shows exactly the window's files,
    // within the budget but for the two files on screen and one below.
    holds([...ids]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(linesOf(ids)).toBeLessThanOrEqual(60 + 3 * 9);
  }
  await settled(win);
  holds([...ids]);
  expect(win.status().failed).toBeNull();
});

test('a retry after a short part shows each file once', async () => {
  // The first request for part 0 ends cleanly after one of its two lines.
  const { win, requested, holds } = windowed({
    cut: (request) => (request === 1 ? 1 : undefined),
  });
  win.start();
  await settled(win);
  expect(win.status()).toMatchObject({
    end: 1,
    failed: 'This part of the change did not load in full.',
  });
  holds(['a']);
  expect(requested).toEqual([0]);
  win.retry();
  await settled(win);
  // Part 0 is read again from its start; `a` is checked and skipped.
  expect(requested).toEqual([0, 0, 1]);
  holds(['a', 'b']);
  expect(win.status()).toMatchObject({ end: 2, failed: null });
  win.more();
  win.more();
  await settled(win);
  win.more();
  holds(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
});

test('a retry after a part with one record too many reads that part again', async () => {
  // The first request for part 0 sends a and b, then a line for x: refused
  // once both of part 0's files are in, so the next file to come is in part 1.
  const { win, requested, holds } = windowed({
    extra: (request) => request === 1,
  });
  win.start();
  await settled(win);
  expect(win.status()).toMatchObject({
    end: 2,
    failed:
      'This change no longer matches the page. Reload the page to see it.',
  });
  holds(['a', 'b']);
  expect(requested).toEqual([0]);
  win.retry();
  await settled(win);
  // Part 0 is read again and checked from its start; a and b are skipped.
  // Only then is part 1 read ahead.
  expect(requested).toEqual([0, 0, 1]);
  holds(['a', 'b']);
  expect(win.status().failed).toBeNull();
  win.more();
  win.more();
  await settled(win);
  win.more();
  holds(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
});

test('a retry after the last part had one record too many reads the last part again', async () => {
  // One part of two files. Once both are in, nothing is left to receive, so
  // a retry that went by what is still to come would request nothing.
  const { win, requested, holds } = windowed({
    paths: ['a', 'b'],
    parts: [{ start: 0, count: 2 }],
    extra: (request) => request === 1,
  });
  win.start();
  await settled(win);
  holds(['a', 'b']);
  expect(win.status().failed).toBe(
    'This change no longer matches the page. Reload the page to see it.'
  );
  win.retry();
  await settled(win);
  expect(requested).toEqual([0, 0]);
  holds(['a', 'b']);
  expect(win.status()).toMatchObject({ end: 2, failed: null });
  // A response that still holds the extra record fails again.
  const again = windowed({
    paths: ['a', 'b'],
    parts: [{ start: 0, count: 2 }],
    extra: () => true,
  });
  again.win.start();
  await settled(again.win);
  again.win.retry();
  await settled(again.win);
  expect(again.requested).toEqual([0, 0]);
  again.holds(['a', 'b']);
  expect(again.win.status().failed).not.toBeNull();
});

test('a retry after a read for above the window failed reads that part again for above', async () => {
  const paths = 'abcdefghij'.split('');
  const { win, holds, requested, onScreen } = windowed({
    paths,
    parts: [0, 2, 4, 6, 8].map((start) => ({ start, count: 2 })),
    lines: () => 10,
    budget: 40,
    step: 20,
    // The fifth request, the read of part 0 for above c, has a line too many.
    extra: (request) => request === 5,
  });
  onScreen((shown) =>
    shown.length === 0
      ? null
      : { first: shown.length - 1, last: shown.length - 1 }
  );
  win.start();
  await settled(win);
  win.more();
  win.more();
  await settled(win);
  holds(['c', 'd', 'e', 'f']);
  onScreen(() => ({ first: 0, last: 0 }));
  win.back();
  await settled(win);
  holds(['c', 'd', 'e', 'f']);
  expect(win.status().failed).not.toBeNull();
  win.retry();
  await settled(win);
  expect(requested).toEqual([0, 1, 2, 3, 0, 0]);
  holds(['a', 'b', 'c', 'd']);
  expect(win.status().failed).toBeNull();
});

test('a read for above the window is dropped for a reader who went to its end while it was read', async () => {
  // Ten files of 10 lines in parts of two; the window holds 40 lines.
  const setup = () => {
    const w = windowed({
      paths: 'abcdefghij'.split(''),
      parts: [0, 2, 4, 6, 8].map((start) => ({ start, count: 2 })),
      lines: () => 10,
      budget: 40,
      step: 20,
    });
    w.onScreen((shown) =>
      shown.length === 0
        ? null
        : { first: shown.length - 1, last: shown.length - 1 }
    );
    return w;
  };
  // The window is c to f, full, at the end of what was read.
  const left = setup();
  left.win.start();
  await settled(left.win);
  left.win.more();
  left.win.more();
  await settled(left.win);
  left.holds(['c', 'd', 'e', 'f']);
  // The reader asks for what is above from the top, then scrolls to f, the
  // last file, before part 0 arrives. Nothing below f could go to make room
  // for a and b, so they are not put above, and the window stays at 40.
  left.onScreen(() => ({ first: 0, last: 0 }));
  left.win.back();
  left.onScreen(() => ({ first: 3, last: 3 }));
  await settled(left.win);
  left.holds(['c', 'd', 'e', 'f']);
  expect(left.requested).toEqual([0, 1, 2, 3, 0]);
  expect(left.win.status()).toMatchObject({ loading: false, failed: null });
  // The request is over: nothing reads part 0 again until the reader asks.
  await settled(left.win);
  expect(left.requested).toEqual([0, 1, 2, 3, 0]);

  // A reader who stays at the top gets a and b; e and f go below.
  const stayed = setup();
  stayed.win.start();
  await settled(stayed.win);
  stayed.win.more();
  stayed.win.more();
  await settled(stayed.win);
  stayed.onScreen(() => ({ first: 0, last: 0 }));
  stayed.win.back();
  await settled(stayed.win);
  stayed.holds(['a', 'b', 'c', 'd']);
  expect(stayed.requested).toEqual([0, 1, 2, 3, 0]);
});

test('a reader who stays at the top gets the files before the window even past its budget', async () => {
  // File a alone weighs 50 lines, more than the window's 40.
  const { win, holds, onScreen } = windowed({
    paths: 'abcdefghij'.split(''),
    parts: [0, 2, 4, 6, 8].map((start) => ({ start, count: 2 })),
    lines: (path) => (path === 'a' ? 50 : 10),
    budget: 40,
    step: 20,
  });
  win.start();
  await settled(win);
  win.jump(2);
  await settled(win);
  holds(['c', 'd']);
  onScreen(() => ({ first: 0, last: 0 }));
  win.back();
  await settled(win);
  // a and b go above c, which stays on screen; d, below it, goes.
  holds(['a', 'b', 'c']);
});

test('a part that names other files stops the window with a message', async () => {
  const { win, holds } = windowed({
    served: ['a', 'b', 'x', 'd', 'e', 'f', 'g'],
  });
  win.start();
  await settled(win);
  win.more();
  await settled(win);
  holds(['a', 'b']);
  expect(win.status().failed).toBe(
    'This change no longer matches the page. Reload the page to see it.'
  );
});

test('the screen and the anchor are found from item tops', () => {
  // Items at 0, 100, 250 and 600, a screen 200 high.
  const tops = [0, 100, 250, 600];
  expect(screenRange(tops, 0, 200)).toEqual({ first: 0, last: 1 });
  expect(screenRange(tops, 120, 200)).toEqual({ first: 1, last: 2 });
  expect(screenRange(tops, 700, 200)).toEqual({ first: 3, last: 3 });
  expect(screenRange([], 0, 200)).toBeNull();
  // An item 30 px above the top of the screen moves to 1,030: the screen
  // follows to 1,060, so the item stays 30 px above it.
  expect(anchoredTop({ top: 70, scrollTop: 100 }, 1_030)).toBe(1_060);
  // An item 40 px down the screen that moves up by 500.
  expect(anchoredTop({ top: 540, scrollTop: 500 }, 40)).toBe(0);
});

test('the status line names the files in the window', () => {
  expect(windowLabel(1_200, 1_450, 2_000)).toBe(
    'files 1,201 to 1,450 of 2,000'
  );
  expect(windowLabel(0, 1, 3)).toBe('file 1 of 3');
  expect(windowLabel(4, 4, 6)).toBe('loading file 5 of 6');
});

test('a file weighs its patch rows and its header', () => {
  const diff = itemOf(
    {
      path: 'x.ts',
      kind: 'modified',
      binary: false,
      patch:
        'diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1,3 +1,3 @@\n ctx\n-a\n-b\n+c\n+d\n',
    },
    'acme/app@2'
  );
  expect(itemLines(diff)).toBe(5 + FILE_LINES);
  const note = itemOf(
    { path: 'b.dat', kind: 'added', binary: true, patch: null },
    'acme/app@2'
  );
  expect(itemLines(note)).toBe(1 + FILE_LINES);
  expect(WINDOW_LINES).toBe(300_000);
});

test('a patch the parser throws on shows as a note in its place', () => {
  const file: ChangedFile = {
    path: 'src/odd.ts',
    kind: 'modified',
    binary: false,
    patch: 'diff --git a/src/odd.ts b/src/odd.ts\n',
  };
  const item = itemOf(file, 'acme/app@2', () => {
    throw new Error('the parser gave up');
  });
  expect(item).toMatchObject({
    id: 'src/odd.ts',
    type: 'file',
    file: {
      name: 'src/odd.ts',
      contents: 'Could not show this patch, modified',
    },
  });
  // A binary file and a patch that parses, through the real parser.
  expect(
    itemOf({ ...file, binary: true, patch: null }, 'acme/app@2')
  ).toMatchObject({
    type: 'file',
    file: { contents: 'Binary file, modified' },
  });
  const parsed = itemOf(
    {
      ...file,
      kind: 'added',
      patch:
        'diff --git a/src/odd.ts b/src/odd.ts\n--- /dev/null\n+++ b/src/odd.ts\n@@ -0,0 +1 @@\n+x\n',
    },
    'acme/app@2'
  );
  expect(parsed).toMatchObject({
    id: 'src/odd.ts',
    type: 'diff',
    fileDiff: { type: 'new', isPartial: false },
  });
});
