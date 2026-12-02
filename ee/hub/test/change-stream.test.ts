import { expect, test } from 'bun:test';

import {
  type ChangedFile,
  itemOf,
  PartLoader,
  readParts,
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

// A change of seven files in four parts, served from memory: each request
// for a part is noted, and the part's lines come back whole unless `cut`
// says how many lines of that request to send.
function change(
  cut: (request: number) => number | undefined = () => undefined
) {
  const paths = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  const parts = [
    { start: 0, count: 2 },
    { start: 2, count: 2 },
    { start: 4, count: 1 },
    { start: 5, count: 2 },
  ];
  const requested: number[] = [];
  const shown: string[] = [];
  const loader = new PartLoader<string>({
    paths,
    parts,
    fetch: (n) => {
      requested.push(n);
      const range = parts[n] ?? { start: 0, count: 0 };
      const body = paths
        .slice(range.start, range.start + range.count)
        .slice(0, cut(requested.length))
        .map((path) =>
          line({ path, kind: 'modified', binary: false, patch: '' })
        )
        .join('');
      return Promise.resolve(new Response(body));
    },
    parse: (file) => file.path,
    show: (items) => shown.push(...items),
    changed: () => undefined,
  });
  return { loader, requested, shown };
}

// Resolves once the loader has stopped reading.
async function settled(loader: {
  status(): { reading: boolean };
}): Promise<void> {
  for (let i = 0; i < 100 && loader.status().reading; i++) await Bun.sleep(1);
  expect(loader.status().reading).toBe(false);
}

test('the loader shows the first part and keeps one more part read ahead', async () => {
  const { loader, requested, shown } = change();
  loader.start();
  await settled(loader);
  expect(shown).toEqual(['a', 'b']);
  expect(requested).toEqual([0, 1]);
  // The next part shows at once from what was read ahead, and the one after
  // it is read next.
  loader.more();
  expect(shown).toEqual(['a', 'b', 'c', 'd']);
  await settled(loader);
  expect(requested).toEqual([0, 1, 2]);
  // Opening the last file reads every part up to it and shows them in order.
  loader.through(6);
  await settled(loader);
  expect(shown).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
  expect(requested).toEqual([0, 1, 2, 3]);
  expect(loader.status()).toMatchObject({ shown: 7, failed: null });
});

test('a retry after a short part shows each file once', async () => {
  // The first request for part 0 ends cleanly after one of its two lines.
  const { loader, requested, shown } = change((request) =>
    request === 1 ? 1 : undefined
  );
  loader.start();
  await settled(loader);
  expect(loader.status()).toMatchObject({
    shown: 1,
    failed: 'This part of the change did not load in full.',
  });
  expect(shown).toEqual(['a']);
  expect(requested).toEqual([0]);
  loader.retry();
  await settled(loader);
  // Part 0 is read again from its start; `a` is checked and skipped.
  expect(requested).toEqual([0, 0, 1]);
  expect(shown).toEqual(['a', 'b']);
  expect(loader.status()).toMatchObject({ shown: 2, failed: null });
  loader.through(6);
  await settled(loader);
  expect(shown).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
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
