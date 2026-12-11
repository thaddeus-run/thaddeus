import type { Authorization } from '@thaddeus.run/authority';
import { Identity } from '@thaddeus.run/identity';
import { contentKey, trustedPrefix } from '@thaddeus.run/migrate';
import { address, decodeRecord, encodeRecord } from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';

import {
  CALL_BYTES,
  CALL_FILES,
  FILE_BYTES,
  type JournalEntry,
  journalKey,
  type QueryCursor,
  workspacePrefix,
} from '../src';
import {
  bytes,
  editor,
  HEAD_FILES,
  type Holder,
  holder,
  migrated,
  refused,
  type Service,
  service,
  stored,
  text,
} from './helpers';

const id = (content: string): string => address(bytes(content));
const prefix = trustedPrefix('acme', 'web');

// One migrated repository and one agent for the whole file. Every test
// opens its own workspace, so none sees another's changes.
let s: Service;
let alice: Holder;
let edit: Authorization;
let read: Authorization;
let retries = 0;
const retry = (): string => `retry-${retries++}`;

beforeAll(async () => {
  s = await service();
  const who = Identity.create();
  await migrated(s, [{ who, grants: editor() }]);
  alice = await holder(s, who);
  edit = await alice.can('edit');
  read = await alice.can('read');
});

async function open(name?: string) {
  return s.workspaces.create(edit, {
    retry: retry(),
    ...(name === undefined ? {} : { name }),
  });
}

const paths = async (workspace: string): Promise<string[]> =>
  (await s.workspaces.files(read, workspace)).entries.map((e) => e.path);

async function content(workspace: string, path: string): Promise<string> {
  const { files } = await s.workspaces.read(read, workspace, {
    files: [{ path }],
  });
  return text(files[0]?.bytes);
}

describe('a workspace on an immutable base', () => {
  test('opening one names the base and stores a meta record and two index entries, no content', async () => {
    const before = {
      content: await stored(s.backend, `${prefix}content/`),
      revisions: await stored(s.backend, `${prefix}revision/`),
      all: await stored(s.backend, prefix),
    };
    const ws = await open('fix-login');
    const head = await s.authority.head('acme', 'web', 'main');
    expect(ws.base).toEqual({
      view: 'main',
      version: 3,
      revision: head?.revision as string,
      head: head?.id as string,
    });
    expect(ws).toMatchObject({
      name: 'fix-login',
      repo: 'web',
      seq: 0,
      head: null,
      changed: 0,
      shared: false,
      access: { owner: true },
    });
    expect(ws.owner.subject).toBe(alice.who.did);
    expect(await stored(s.backend, `${prefix}content/`)).toBe(before.content);
    expect(await stored(s.backend, `${prefix}revision/`)).toBe(
      before.revisions
    );
    expect(await stored(s.backend, workspacePrefix('acme', 'web', ws.id))).toBe(
      1
    );
    expect(await stored(s.backend, prefix)).toBe(before.all + 3);
  });

  test('its files are the base files, read from the base sealed records', async () => {
    const ws = await open();
    const before = await stored(s.backend, `${prefix}content/`);
    expect(await paths(ws.id)).toEqual(Object.keys(HEAD_FILES));
    for (const [path, body] of Object.entries(HEAD_FILES)) {
      expect(await content(ws.id, path)).toBe(body);
    }
    const { entries } = await s.workspaces.files(read, ws.id);
    expect(entries.every((e) => !e.changed)).toBe(true);
    expect(entries.find((e) => e.path === 'src/lib.rs')?.contentId).toBe(
      id(HEAD_FILES['src/lib.rs'])
    );
    // Reading stored nothing: every file came from the base.
    expect(await stored(s.backend, `${prefix}content/`)).toBe(before);
  });

  test('a write stores only the changed paths and leaves the base as it was', async () => {
    const ws = await open();
    const other = await open();
    const before = await stored(s.backend, `${prefix}content/`);
    const result = await s.workspaces.write(edit, ws.id, {
      retry: retry(),
      edits: [
        { kind: 'write', path: 'src/new.rs', bytes: bytes('fn new() {}\n') },
        { kind: 'write', path: 'src/lib.rs', bytes: bytes('pub fn go() {}\n') },
      ],
    });
    expect(result.seq).toBe(1);
    expect(result.retried).toBe(false);
    expect(result.changed).toEqual([
      {
        path: 'src/lib.rs',
        before: id(HEAD_FILES['src/lib.rs']),
        after: id('pub fn go() {}\n'),
      },
      { path: 'src/new.rs', before: null, after: id('fn new() {}\n') },
    ]);
    expect(await stored(s.backend, `${prefix}content/`)).toBe(before + 2);
    expect(
      await stored(
        s.backend,
        `${workspacePrefix('acme', 'web', ws.id)}journal/`
      )
    ).toBe(1);
    expect(await content(ws.id, 'src/lib.rs')).toBe('pub fn go() {}\n');
    expect(await content(ws.id, 'src/new.rs')).toBe('fn new() {}\n');
    expect(await content(ws.id, 'src/main.rs')).toBe(HEAD_FILES['src/main.rs']);
    // The other workspace on the same base, and the repository, are untouched.
    expect(await paths(other.id)).toEqual(Object.keys(HEAD_FILES));
    expect(await content(other.id, 'src/lib.rs')).toBe(
      HEAD_FILES['src/lib.rs']
    );
    expect(text(await s.migrator.read(read, 'main', 'src/lib.rs'))).toBe(
      HEAD_FILES['src/lib.rs']
    );
    const status = await s.workspaces.get(read, ws.id);
    expect(status).toMatchObject({ seq: 1, changed: 2, head: result.entry });
  });

  test('two workspaces that write the same bytes to a path store them once', async () => {
    const a = await open();
    const b = await open();
    const before = await stored(s.backend, `${prefix}content/`);
    const same = bytes('shared between two workspaces\n');
    for (const ws of [a, b]) {
      await s.workspaces.write(edit, ws.id, {
        retry: retry(),
        edits: [{ kind: 'write', path: 'docs/shared.md', bytes: same }],
      });
    }
    expect(await stored(s.backend, `${prefix}content/`)).toBe(before + 1);
    expect(await content(a.id, 'docs/shared.md')).toBe(text(same));
    expect(await content(b.id, 'docs/shared.md')).toBe(text(same));
  });

  test('changes lists exactly the paths that differ from the base', async () => {
    const ws = await open();
    await s.workspaces.write(edit, ws.id, {
      retry: retry(),
      edits: [
        { kind: 'write', path: 'src/lib.rs', bytes: bytes('changed\n') },
        { kind: 'delete', path: 'src/util.rs' },
        { kind: 'write', path: 'a/new.txt', bytes: bytes('new\n') },
      ],
    });
    const listed = await s.workspaces.changes(read, ws.id);
    expect(listed.seq).toBe(1);
    expect(listed.base.version).toBe(3);
    expect(listed.hidden).toBe(0);
    expect(listed.changes).toEqual([
      { path: 'a/new.txt', before: null, after: id('new\n') },
      {
        path: 'src/lib.rs',
        before: id(HEAD_FILES['src/lib.rs']),
        after: id('changed\n'),
      },
      {
        path: 'src/util.rs',
        before: id(HEAD_FILES['src/util.rs']),
        after: null,
      },
    ]);
    expect(await paths(ws.id)).toEqual([
      'a/new.txt',
      'docs/guide.md',
      'src/lib.rs',
      'src/main.rs',
    ]);
    // Putting the base content back takes the path out of the changes.
    await s.workspaces.write(edit, ws.id, {
      retry: retry(),
      edits: [
        {
          kind: 'write',
          path: 'src/lib.rs',
          bytes: bytes(HEAD_FILES['src/lib.rs']),
        },
        {
          kind: 'write',
          path: 'src/util.rs',
          bytes: bytes(HEAD_FILES['src/util.rs']),
        },
        { kind: 'delete', path: 'a/new.txt' },
      ],
    });
    expect((await s.workspaces.changes(read, ws.id)).changes).toEqual([]);
    expect((await s.workspaces.get(read, ws.id)).changed).toBe(0);
    expect(await paths(ws.id)).toEqual(Object.keys(HEAD_FILES));
  });

  test('a workspace opened on an earlier version reads that version', async () => {
    const ws = await s.workspaces.create(edit, {
      retry: retry(),
      base: { version: 2 },
    });
    expect(ws.base.version).toBe(2);
    expect(await paths(ws.id)).toEqual([
      'README.md',
      'docs/guide.md',
      'src/lib.rs',
      'src/main.rs',
    ]);
    expect(await content(ws.id, 'README.md')).toBe('hello readme\n');
    expect(await content(ws.id, 'docs/guide.md')).toBe('guide one\n');
    const empty = await s.workspaces.create(edit, {
      retry: retry(),
      base: { version: 0 },
    });
    expect(await paths(empty.id)).toEqual([]);
  });

  test('a base that does not exist is refused', async () => {
    await refused(
      s.workspaces.create(edit, { retry: retry(), base: { version: 9 } }),
      'unknown_base'
    );
    await refused(
      s.workspaces.create(edit, { retry: retry(), base: { view: 'nope' } }),
      'unknown_base'
    );
  });

  test('the same create sent again returns the workspace it made', async () => {
    const first = await s.workspaces.create(edit, {
      retry: 'again',
      name: 'n',
    });
    const second = await s.workspaces.create(edit, {
      retry: 'again',
      name: 'n',
    });
    expect(second.id).toBe(first.id);
    expect(second.createdAt).toBe(first.createdAt);
    const err = await refused(
      s.workspaces.create(edit, { retry: 'again', name: 'other' }),
      'retry_reused'
    );
    expect(err.details).toEqual({ workspace: first.id });
    const listed = await s.workspaces.list(read);
    expect(listed.workspaces.filter((w) => w.id === first.id)).toHaveLength(1);
  });

  test('a workspace that does not exist answers not_found', async () => {
    await refused(s.workspaces.get(read, '0'.repeat(32)), 'not_found');
    await refused(s.workspaces.get(read, 'not-an-id'), 'not_found');
    await refused(
      s.workspaces.write(edit, 'f'.repeat(32), {
        retry: retry(),
        edits: [{ kind: 'delete', path: 'a' }],
      }),
      'not_found'
    );
  });
});

describe('bounded reads and listings', () => {
  test('files pages in path order and filters by prefix', async () => {
    const ws = await open();
    await s.workspaces.write(edit, ws.id, {
      retry: retry(),
      edits: [
        { kind: 'write', path: 'src/a.rs', bytes: bytes('a\n') },
        { kind: 'write', path: 'zz.txt', bytes: bytes('z\n') },
        { kind: 'delete', path: 'src/lib.rs' },
      ],
    });
    const first = await s.workspaces.files(read, ws.id, { limit: 2 });
    expect(first.entries.map((e) => e.path)).toEqual([
      'docs/guide.md',
      'src/a.rs',
    ]);
    expect(first.entries.map((e) => e.changed)).toEqual([false, true]);
    expect(first.next).toBe('src/a.rs');
    const second = await s.workspaces.files(read, ws.id, {
      limit: 2,
      after: first.next as string,
    });
    expect(second.entries.map((e) => e.path)).toEqual([
      'src/main.rs',
      'src/util.rs',
    ]);
    const third = await s.workspaces.files(read, ws.id, {
      limit: 2,
      after: second.next as string,
    });
    expect(third.entries.map((e) => e.path)).toEqual(['zz.txt']);
    expect(third.next).toBeNull();
    const src = await s.workspaces.files(read, ws.id, { prefix: 'src/' });
    expect(src.entries.map((e) => e.path)).toEqual([
      'src/a.rs',
      'src/main.rs',
      'src/util.rs',
    ]);
    expect(src.next).toBeNull();
    const none = await s.workspaces.files(read, ws.id, { prefix: 'nothing/' });
    expect(none.entries).toEqual([]);
    // A page that ends with the last file names no next page.
    const exact = await s.workspaces.files(read, ws.id, { limit: 5 });
    expect(exact.entries).toHaveLength(5);
    expect(exact.next).toBeNull();
    const short = await s.workspaces.files(read, ws.id, { limit: 4 });
    expect(short.next).toBe('src/util.rs');
  });

  test('a read answers slices, absent paths and the content id of each file', async () => {
    const ws = await open();
    const { files, seq } = await s.workspaces.read(read, ws.id, {
      files: [
        { path: 'src/main.rs', offset: 3, length: 4 },
        { path: 'missing.txt' },
        { path: 'docs/guide.md' },
      ],
    });
    expect(seq).toBe(0);
    expect(files[0]).toMatchObject({
      path: 'src/main.rs',
      contentId: id(HEAD_FILES['src/main.rs']),
      size: HEAD_FILES['src/main.rs']?.length,
      offset: 3,
      deferred: false,
    });
    expect(text(files[0]?.bytes)).toBe('main');
    expect(files[1]).toEqual({
      path: 'missing.txt',
      contentId: null,
      size: null,
      offset: 0,
      bytes: null,
      deferred: false,
    });
    expect(text(files[2]?.bytes)).toBe('guide two\n');
  });

  test('one read answers at most CALL_BYTES and says what it left', async () => {
    const ws = await open();
    const big = new Uint8Array(5 * 1024 * 1024).fill(97);
    for (const path of ['big/one.txt', 'big/two.txt', 'big/three.txt']) {
      await s.workspaces.write(edit, ws.id, {
        retry: retry(),
        edits: [{ kind: 'write', path, bytes: big }],
      });
    }
    const { files } = await s.workspaces.read(read, ws.id, {
      files: [
        { path: 'big/one.txt' },
        { path: 'big/two.txt' },
        { path: 'big/three.txt' },
      ],
    });
    expect(files[0]?.bytes?.length).toBe(big.length);
    // The second file is cut where the budget ran out, and says its size.
    expect(files[1]?.bytes?.length).toBe(CALL_BYTES - big.length);
    expect(files[1]?.size).toBe(big.length);
    expect(files[2]).toMatchObject({ bytes: null, deferred: true });
    expect(files.reduce((sum, f) => sum + (f.bytes?.length ?? 0), 0)).toBe(
      CALL_BYTES
    );
    // The rest of the second file, from where the first answer stopped.
    const rest = await s.workspaces.read(read, ws.id, {
      files: [{ path: 'big/two.txt', offset: CALL_BYTES - big.length }],
    });
    expect(rest.files[0]?.bytes?.length).toBe(2 * big.length - CALL_BYTES);
  });

  test('a write over a bound is refused before anything is stored', async () => {
    const ws = await open();
    const before = await stored(s.backend, prefix);
    const tooBig = await refused(
      s.workspaces.write(edit, ws.id, {
        retry: retry(),
        edits: [
          {
            kind: 'write',
            path: 'huge.bin',
            bytes: new Uint8Array(CALL_BYTES + 1),
          },
        ],
      }),
      'too_large'
    );
    expect(tooBig.details).toEqual({ limit: CALL_BYTES });
    await refused(
      s.workspaces.write(edit, ws.id, {
        retry: retry(),
        edits: [
          { kind: 'write', path: 'a.bin', bytes: new Uint8Array(CALL_BYTES) },
          { kind: 'write', path: 'b.bin', bytes: new Uint8Array(1) },
        ],
      }),
      'too_large'
    );
    await refused(
      s.workspaces.write(edit, ws.id, {
        retry: retry(),
        edits: Array.from({ length: CALL_FILES + 1 }, (_, i) => ({
          kind: 'delete' as const,
          path: `f${i}`,
        })),
      }),
      'malformed'
    );
    expect(await stored(s.backend, prefix)).toBe(before);
    expect((await s.workspaces.get(read, ws.id)).seq).toBe(0);
  });

  test('a patch that would grow a file past the bound is refused', async () => {
    const ws = await open();
    await s.workspaces.write(edit, ws.id, {
      retry: retry(),
      edits: [
        {
          kind: 'write',
          path: 'nearly.txt',
          bytes: new Uint8Array(FILE_BYTES - 1).fill(97),
        },
      ],
    });
    const grown = await refused(
      s.workspaces.patch(edit, read, ws.id, {
        retry: retry(),
        files: [
          {
            path: 'nearly.txt',
            edits: [
              { find: 'a'.repeat(64), replace: 'b'.repeat(128), all: true },
            ],
          },
        ],
        read: { proof: { timestamp: 0, nonce: 'unused', signature: '' } },
      }),
      'too_large'
    );
    expect(grown.details).toEqual({ path: 'nearly.txt', limit: FILE_BYTES });
    expect((await s.workspaces.get(read, ws.id)).seq).toBe(1);
  });

  test('malformed requests are refused with malformed', async () => {
    const ws = await open();
    const bad: unknown[] = [
      {
        retry: 'r',
        edits: [{ kind: 'write', path: '../up', bytes: bytes('x') }],
      },
      {
        retry: 'r',
        edits: [{ kind: 'write', path: '/abs', bytes: bytes('x') }],
      },
      {
        retry: 'r',
        edits: [{ kind: 'write', path: 'src/**', bytes: bytes('x') }],
      },
      { retry: 'r', edits: [{ kind: 'write', path: 'a' }] },
      { retry: 'r', edits: [{ kind: 'rename', path: 'a' }] },
      { retry: 'r', edits: [] },
      { edits: [{ kind: 'delete', path: 'a' }] },
      {
        retry: 'r',
        edits: [
          { kind: 'delete', path: 'a' },
          { kind: 'write', path: 'a', bytes: bytes('x') },
        ],
      },
      { retry: 'r', edits: [{ kind: 'delete', path: 'a', expect: 'nope' }] },
      {
        retry: 'r',
        expect: { seq: -1 },
        edits: [{ kind: 'delete', path: 'a' }],
      },
      null,
      'text',
    ];
    for (const input of bad) {
      await refused(
        s.workspaces.write(edit, ws.id, input as never),
        'malformed'
      );
    }
    await refused(
      s.workspaces.read(read, ws.id, { files: [{ path: 'a' }, { path: 'a' }] }),
      'malformed'
    );
    await refused(s.workspaces.query(read, ws.id, { text: '' }), 'malformed');
    await refused(
      s.workspaces.files(read, ws.id, { limit: 100_000 }),
      'malformed'
    );
    expect((await s.workspaces.get(read, ws.id)).seq).toBe(0);
  });
});

describe('version checks', () => {
  test('an edit that expects other content than the path holds is refused as stale, with what it holds', async () => {
    const ws = await open();
    const base = id(HEAD_FILES['src/lib.rs']);
    const first = await s.workspaces.write(edit, ws.id, {
      retry: retry(),
      edits: [
        {
          kind: 'write',
          path: 'src/lib.rs',
          bytes: bytes('one\n'),
          expect: base,
        },
      ],
    });
    expect(first.files).toEqual([
      { path: 'src/lib.rs', contentId: id('one\n') },
    ]);
    const stale = await refused(
      s.workspaces.write(edit, ws.id, {
        retry: retry(),
        edits: [
          {
            kind: 'write',
            path: 'src/lib.rs',
            bytes: bytes('two\n'),
            expect: base,
          },
          { kind: 'write', path: 'src/other.rs', bytes: bytes('other\n') },
        ],
      }),
      'stale_write'
    );
    expect(stale.details).toEqual({
      seq: 1,
      conflicts: [{ path: 'src/lib.rs', expected: base, actual: id('one\n') }],
    });
    // Nothing of the refused transaction applied, the second file included.
    expect(await content(ws.id, 'src/lib.rs')).toBe('one\n');
    expect(await paths(ws.id)).not.toContain('src/other.rs');
    expect((await s.workspaces.get(read, ws.id)).seq).toBe(1);
    // With what the path holds now, the write goes through.
    const ok = await s.workspaces.write(edit, ws.id, {
      retry: retry(),
      edits: [
        {
          kind: 'write',
          path: 'src/lib.rs',
          bytes: bytes('two\n'),
          expect: id('one\n'),
        },
      ],
    });
    expect(ok.seq).toBe(2);
  });

  test('expect null means the path must hold no file', async () => {
    const ws = await open();
    await refused(
      s.workspaces.write(edit, ws.id, {
        retry: retry(),
        edits: [
          {
            kind: 'write',
            path: 'src/lib.rs',
            bytes: bytes('x'),
            expect: null,
          },
        ],
      }),
      'stale_write'
    );
    await s.workspaces.write(edit, ws.id, {
      retry: retry(),
      edits: [
        { kind: 'write', path: 'fresh.txt', bytes: bytes('x'), expect: null },
      ],
    });
    const again = await refused(
      s.workspaces.write(edit, ws.id, {
        retry: retry(),
        edits: [
          { kind: 'write', path: 'fresh.txt', bytes: bytes('y'), expect: null },
        ],
      }),
      'stale_write'
    );
    expect(again.details).toMatchObject({
      conflicts: [{ path: 'fresh.txt', expected: null, actual: id('x') }],
    });
    // A delete that expects content the path does not hold is stale too.
    await refused(
      s.workspaces.write(edit, ws.id, {
        retry: retry(),
        edits: [{ kind: 'delete', path: 'fresh.txt', expect: id('other') }],
      }),
      'stale_write'
    );
    await refused(
      s.workspaces.write(edit, ws.id, {
        retry: retry(),
        edits: [{ kind: 'delete', path: 'gone.txt', expect: id('x') }],
      }),
      'stale_write'
    );
  });

  test('a write made at an older sequence is refused as stale', async () => {
    const ws = await open();
    await s.workspaces.write(edit, ws.id, {
      retry: retry(),
      expect: { seq: 0 },
      edits: [{ kind: 'write', path: 'a.txt', bytes: bytes('a') }],
    });
    const stale = await refused(
      s.workspaces.write(edit, ws.id, {
        retry: retry(),
        expect: { seq: 0 },
        edits: [{ kind: 'write', path: 'b.txt', bytes: bytes('b') }],
      }),
      'stale_write'
    );
    expect(stale.details).toEqual({ seq: 1, expected: 0 });
    await s.workspaces.write(edit, ws.id, {
      retry: retry(),
      expect: { seq: 1 },
      edits: [{ kind: 'write', path: 'b.txt', bytes: bytes('b') }],
    });
    expect((await s.workspaces.get(read, ws.id)).seq).toBe(2);
  });

  test('the same write sent again answers from the entry it committed', async () => {
    const ws = await open();
    const input = {
      retry: 'lost-answer',
      expect: { seq: 0 },
      edits: [
        { kind: 'write' as const, path: 'a.txt', bytes: bytes('a') },
        { kind: 'delete' as const, path: 'src/util.rs' },
      ],
    };
    const first = await s.workspaces.write(edit, ws.id, input);
    const second = await s.workspaces.write(edit, ws.id, input);
    expect(second).toEqual({ ...first, retried: true });
    expect(
      await stored(
        s.backend,
        `${workspacePrefix('acme', 'web', ws.id)}journal/`
      )
    ).toBe(1);
    // Later entries do not change what the retry answers.
    await s.workspaces.write(edit, ws.id, {
      retry: retry(),
      edits: [{ kind: 'write', path: 'a.txt', bytes: bytes('later') }],
    });
    const third = await s.workspaces.write(edit, ws.id, input);
    expect(third.seq).toBe(1);
    expect(third.changed).toEqual(first.changed);
    // It answers what the request wrote, not what a later entry put there.
    expect(third.files).toEqual(first.files);
    expect(await content(ws.id, 'a.txt')).toBe('later');
    const reused = await refused(
      s.workspaces.write(edit, ws.id, {
        retry: 'lost-answer',
        edits: [{ kind: 'write', path: 'a.txt', bytes: bytes('different') }],
      }),
      'retry_reused'
    );
    expect(reused.details).toEqual({ seq: 1 });
  });

  test('a write that changes nothing still commits, so its retry is answered', async () => {
    const ws = await open();
    const input = {
      retry: 'noop',
      edits: [
        {
          kind: 'write' as const,
          path: 'src/lib.rs',
          bytes: bytes(HEAD_FILES['src/lib.rs']),
        },
        { kind: 'delete' as const, path: 'never-there.txt' },
      ],
    };
    const first = await s.workspaces.write(edit, ws.id, input);
    expect(first.seq).toBe(1);
    expect(first.changed).toEqual([]);
    expect(first.files).toEqual([
      { path: 'src/lib.rs', contentId: id(HEAD_FILES['src/lib.rs']) },
      { path: 'never-there.txt', contentId: null },
    ]);
    expect((await s.workspaces.get(read, ws.id)).changed).toBe(0);
    expect(await s.workspaces.write(edit, ws.id, input)).toEqual({
      ...first,
      retried: true,
    });
  });
});

describe('patches', () => {
  test('a patch edits the file on the service and commits one entry', async () => {
    const ws = await open();
    const result = await s.workspaces.patch(edit, read, ws.id, {
      retry: retry(),
      files: [
        {
          path: 'src/main.rs',
          expect: id(HEAD_FILES['src/main.rs']),
          edits: [
            { find: 'run();', replace: 'run(); util();' },
            { find: 'fn main', replace: 'pub fn main' },
          ],
        },
        {
          path: 'docs/guide.md',
          edits: [{ find: 'two', replace: 'three' }],
        },
      ],
      read: { proof: { timestamp: 0, nonce: 'unused', signature: '' } },
    });
    expect(result.seq).toBe(1);
    expect(await content(ws.id, 'src/main.rs')).toBe(
      'pub fn main() { run(); util(); }\n'
    );
    expect(await content(ws.id, 'docs/guide.md')).toBe('guide three\n');
    expect(result.files).toEqual([
      {
        path: 'src/main.rs',
        contentId: id('pub fn main() { run(); util(); }\n'),
      },
      { path: 'docs/guide.md', contentId: id('guide three\n') },
    ]);
    expect(result.changed.map((c) => c.path)).toEqual([
      'docs/guide.md',
      'src/main.rs',
    ]);
    const entry = decodeRecord(
      (await s.backend.get(journalKey('acme', 'web', ws.id, 1))) as Uint8Array
    ) as JournalEntry;
    expect(entry.kind).toBe('patch');
    expect(entry.actor.subject).toBe(alice.who.did);
  });

  const patch = (workspace: string, files: unknown) =>
    s.workspaces.patch(edit, read, workspace, {
      retry: retry(),
      files,
      read: { proof: { timestamp: 0, nonce: 'unused', signature: '' } },
    } as never);

  test('text that is missing or found twice refuses the whole patch and says which edit', async () => {
    const ws = await open();
    await s.workspaces.write(edit, ws.id, {
      retry: retry(),
      edits: [{ kind: 'write', path: 'twice.txt', bytes: bytes('ab ab ab\n') }],
    });
    const none = await refused(
      patch(ws.id, [
        { path: 'docs/guide.md', edits: [{ find: 'two', replace: '2' }] },
        { path: 'src/lib.rs', edits: [{ find: 'absent', replace: 'x' }] },
      ]),
      'patch_failed'
    );
    expect(none.details).toEqual({
      path: 'src/lib.rs',
      reason: 'no_match',
      edit: 0,
    });
    // The first file's edit did not apply either.
    expect(await content(ws.id, 'docs/guide.md')).toBe('guide two\n');
    const twice = await refused(
      patch(ws.id, [
        { path: 'twice.txt', edits: [{ find: 'ab', replace: 'c' }] },
      ]),
      'patch_failed'
    );
    expect(twice.details).toEqual({
      path: 'twice.txt',
      reason: 'ambiguous',
      edit: 0,
      matches: 3,
    });
    await patch(ws.id, [
      { path: 'twice.txt', edits: [{ find: 'ab', replace: 'c', all: true }] },
    ]);
    expect(await content(ws.id, 'twice.txt')).toBe('c c c\n');
    expect((await s.workspaces.get(read, ws.id)).seq).toBe(2);
  });

  test('a patch of a missing or binary file is refused', async () => {
    const ws = await open();
    await s.workspaces.write(edit, ws.id, {
      retry: retry(),
      edits: [
        {
          kind: 'write',
          path: 'image.bin',
          bytes: new Uint8Array([0, 1, 2, 0, 255, 254]),
        },
      ],
    });
    const missing = await refused(
      patch(ws.id, [
        { path: 'nope.txt', edits: [{ find: 'a', replace: 'b' }] },
      ]),
      'patch_failed'
    );
    expect(missing.details).toEqual({ path: 'nope.txt', reason: 'missing' });
    const binary = await refused(
      patch(ws.id, [
        { path: 'image.bin', edits: [{ find: 'a', replace: 'b' }] },
      ]),
      'patch_failed'
    );
    expect(binary.details).toEqual({ path: 'image.bin', reason: 'binary' });
  });

  test('a patch keeps a byte order mark it did not touch', async () => {
    const ws = await open();
    const marked = new Uint8Array([0xef, 0xbb, 0xbf, ...bytes('hello\n')]);
    await s.workspaces.write(edit, ws.id, {
      retry: retry(),
      edits: [{ kind: 'write', path: 'bom.txt', bytes: marked }],
    });
    await patch(ws.id, [
      { path: 'bom.txt', edits: [{ find: 'hello', replace: 'world' }] },
    ]);
    const { files } = await s.workspaces.read(read, ws.id, {
      files: [{ path: 'bom.txt' }],
    });
    expect([...(files[0]?.bytes ?? [])]).toEqual([
      0xef,
      0xbb,
      0xbf,
      ...bytes('world\n'),
    ]);
  });

  test('a replacement of every match is sized before it is built', async () => {
    const ws = await open();
    await s.workspaces.write(edit, ws.id, {
      retry: retry(),
      edits: [
        {
          kind: 'write',
          path: 'many.txt',
          bytes: new Uint8Array(1024 * 1024).fill(97),
        },
      ],
    });
    // A million matches, each replaced by 4,096 characters: 4 GiB if built.
    const grown = await refused(
      patch(ws.id, [
        {
          path: 'many.txt',
          edits: [{ find: 'a', replace: 'b'.repeat(4096), all: true }],
        },
      ]),
      'too_large'
    );
    expect(grown.details).toEqual({ path: 'many.txt', limit: FILE_BYTES });
    // One that stays within the bound goes through.
    await patch(ws.id, [
      {
        path: 'many.txt',
        edits: [{ find: 'a', replace: 'bb', all: true }],
      },
    ]);
    const { files } = await s.workspaces.read(read, ws.id, {
      files: [{ path: 'many.txt', length: 4 }],
    });
    expect(files[0]?.size).toBe(2 * 1024 * 1024);
    expect(text(files[0]?.bytes)).toBe('bbbb');
  });

  test('text found in two places that overlap is ambiguous, and both are counted', async () => {
    const ws = await open();
    await s.workspaces.write(edit, ws.id, {
      retry: retry(),
      edits: [{ kind: 'write', path: 'run.txt', bytes: bytes('aaa\n') }],
    });
    const twice = await refused(
      patch(ws.id, [
        { path: 'run.txt', edits: [{ find: 'aa', replace: 'b' }] },
      ]),
      'patch_failed'
    );
    expect(twice.details).toEqual({
      path: 'run.txt',
      reason: 'ambiguous',
      edit: 0,
      matches: 2,
    });
    // Every match is replaced from the left, one that does not overlap the
    // one before: `aa` once, and the last `a` stays.
    await patch(ws.id, [
      { path: 'run.txt', edits: [{ find: 'aa', replace: 'b', all: true }] },
    ]);
    expect(await content(ws.id, 'run.txt')).toBe('ba\n');
  });

  test('a replacement of every match takes the replacement as it stands', async () => {
    const ws = await open();
    await s.workspaces.write(edit, ws.id, {
      retry: retry(),
      edits: [
        { kind: 'write', path: 'cost.txt', bytes: bytes('a, a and a\n') },
      ],
    });
    // `$&` and `$$` mean something to a replace pattern. Here they are text.
    await patch(ws.id, [
      { path: 'cost.txt', edits: [{ find: 'a', replace: '$& $$', all: true }] },
    ]);
    expect(await content(ws.id, 'cost.txt')).toBe(
      '$& $$, $& $$ $& $$nd $& $$\n'
    );
  });

  test('a patch sent again answers what its files held then, also one it left as it was', async () => {
    const ws = await open();
    const lib = id(HEAD_FILES['src/lib.rs']);
    const input = {
      retry: 'patch-again',
      files: [
        // Changes the file.
        {
          path: 'docs/guide.md',
          edits: [{ find: 'two', replace: 'three' }],
        },
        // Replaces a text by itself, so the file stays as it is.
        { path: 'src/lib.rs', edits: [{ find: 'run', replace: 'run' }] },
      ],
      read: { proof: { timestamp: 0, nonce: 'unused', signature: '' } },
    };
    const first = await s.workspaces.patch(edit, read, ws.id, input);
    expect(first.changed.map((c) => c.path)).toEqual(['docs/guide.md']);
    expect(first.files).toEqual([
      { path: 'docs/guide.md', contentId: id('guide three\n') },
      { path: 'src/lib.rs', contentId: lib },
    ]);
    const entry = decodeRecord(
      (await s.backend.get(journalKey('acme', 'web', ws.id, 1))) as Uint8Array
    ) as JournalEntry;
    expect(entry.unchanged).toEqual([{ path: 'src/lib.rs', contentId: lib }]);
    // A later write changes the file the patch left alone.
    await s.workspaces.write(edit, ws.id, {
      retry: retry(),
      edits: [{ kind: 'write', path: 'src/lib.rs', bytes: bytes('later\n') }],
    });
    const again = await s.workspaces.patch(edit, read, ws.id, input);
    expect(again).toEqual({ ...first, retried: true });
  });

  test('a patch that expects other content is refused as stale', async () => {
    const ws = await open();
    const stale = await refused(
      patch(ws.id, [
        {
          path: 'src/lib.rs',
          expect: id('not what it holds'),
          edits: [{ find: 'run', replace: 'go' }],
        },
      ]),
      'stale_write'
    );
    expect(stale.details).toMatchObject({
      conflicts: [
        {
          path: 'src/lib.rs',
          actual: id(HEAD_FILES['src/lib.rs']),
        },
      ],
    });
  });

  test('a patch needs a read authorization from the same credential', async () => {
    const ws = await open();
    const input = {
      retry: retry(),
      files: [{ path: 'src/lib.rs', edits: [{ find: 'run', replace: 'go' }] }],
      read: { proof: { timestamp: 0, nonce: 'unused', signature: '' } },
    };
    // An edit authorization in place of the read one.
    await refused(s.workspaces.patch(edit, edit, ws.id, input), 'scope_denied');
    // A read authorization from another credential of the same key.
    const other = await holder(s, alice.who);
    await refused(
      s.workspaces.patch(edit, await other.can('read'), ws.id, input),
      'scope_denied'
    );
    expect(await content(ws.id, 'src/lib.rs')).toBe(HEAD_FILES['src/lib.rs']);
  });
});

describe('queries', () => {
  test('a query finds lines in base files and changed files, and skips deleted and binary ones', async () => {
    const ws = await open();
    await s.workspaces.write(edit, ws.id, {
      retry: retry(),
      edits: [
        {
          kind: 'write',
          path: 'src/new.rs',
          bytes: bytes('// first\nfn fresh() {}\nFN SHOUT() {}\n'),
        },
        { kind: 'delete', path: 'src/util.rs' },
        {
          kind: 'write',
          path: 'src/blob.bin',
          bytes: new Uint8Array([102, 110, 32, 0, 102, 110, 32]),
        },
      ],
    });
    const found = await s.workspaces.query(read, ws.id, { text: 'fn ' });
    expect(found.matches).toEqual([
      { path: 'src/lib.rs', line: 1, column: 5, text: 'pub fn run() {}' },
      { path: 'src/main.rs', line: 1, column: 1, text: 'fn main() { run(); }' },
      { path: 'src/new.rs', line: 2, column: 1, text: 'fn fresh() {}' },
    ]);
    expect(found.next).toBeNull();
    expect(found.scanned.files).toBe(5);
    const loose = await s.workspaces.query(read, ws.id, {
      text: 'fn ',
      ignoreCase: true,
      prefix: 'src/new',
    });
    expect(loose.matches.map((m) => m.line)).toEqual([2, 3]);
    expect(loose.scanned.files).toBe(1);
  });

  test('a query pages by matches and goes on inside a file', async () => {
    const ws = await open();
    await s.workspaces.write(edit, ws.id, {
      retry: retry(),
      edits: [
        {
          kind: 'write',
          path: 'many.txt',
          bytes: bytes(
            Array.from({ length: 7 }, (_, i) => `hit ${i}`).join('\n')
          ),
        },
        { kind: 'write', path: 'z-last.txt', bytes: bytes('one more hit\n') },
      ],
    });
    const seen: string[] = [];
    let after: QueryCursor | undefined;
    let pages = 0;
    for (;;) {
      const page = await s.workspaces.query(read, ws.id, {
        text: 'hit',
        limit: 3,
        ...(after === undefined ? {} : { after }),
      });
      pages += 1;
      seen.push(...page.matches.map((m) => `${m.path}:${m.line}`));
      if (page.next === null) break;
      after = page.next;
      if (pages > 5) throw new Error('the search does not end');
    }
    expect(seen).toEqual([
      'many.txt:1',
      'many.txt:2',
      'many.txt:3',
      'many.txt:4',
      'many.txt:5',
      'many.txt:6',
      'many.txt:7',
      'z-last.txt:1',
    ]);
    expect(pages).toBe(3);
  });
});

describe('stored records', () => {
  test('a journal entry changed in storage is refused by a process that reads it', async () => {
    const ws = await open();
    await s.workspaces.write(edit, ws.id, {
      retry: retry(),
      edits: [{ kind: 'write', path: 'a.txt', bytes: bytes('a') }],
    });
    const key = journalKey('acme', 'web', ws.id, 1);
    const entry = decodeRecord(
      (await s.backend.get(key)) as Uint8Array
    ) as JournalEntry;
    await s.backend.put(
      key,
      encodeRecord({
        ...entry,
        changes: [{ path: 'a.txt', before: null, after: id('forged') }],
      })
    );
    const other = await s.reopen();
    const otherRead = await authorizeOn(other);
    await refused(other.workspaces.get(otherRead, ws.id), 'invalid_record');
    // An entry moved under another sequence is refused as well.
    await s.backend.put(key, encodeRecord({ ...entry, seq: 2 }));
    const third = await s.reopen();
    await refused(
      third.workspaces.get(await authorizeOn(third), ws.id),
      'invalid_record'
    );
  });

  test('a sealed file that does not hold the content it is filed under is refused', async () => {
    const ws = await open();
    await s.workspaces.write(edit, ws.id, {
      retry: retry(),
      edits: [
        { kind: 'write', path: 'swap.txt', bytes: bytes('the real one\n') },
      ],
    });
    // Another version of the same path, sealed under the same path so it
    // decrypts, filed under the first one's content id.
    const other = await open();
    await s.workspaces.write(edit, other.id, {
      retry: retry(),
      edits: [
        { kind: 'write', path: 'swap.txt', bytes: bytes('an impostor\n') },
      ],
    });
    const real = contentKey('acme', 'web', {
      path: 'swap.txt',
      contentId: id('the real one\n'),
    });
    const impostor = decodeRecord(
      (await s.backend.get(
        contentKey('acme', 'web', {
          path: 'swap.txt',
          contentId: id('an impostor\n'),
        })
      )) as Uint8Array
    ) as Record<string, unknown>;
    await s.backend.put(
      real,
      encodeRecord({ ...impostor, contentId: id('the real one\n') })
    );
    const err = await refused(
      s.workspaces.read(read, ws.id, { files: [{ path: 'swap.txt' }] }),
      'invalid_record'
    );
    expect(err.details).toEqual({ path: 'swap.txt' });
    // The record still naming its own content id is refused as well.
    await s.backend.put(real, encodeRecord(impostor));
    await refused(
      s.workspaces.read(read, ws.id, { files: [{ path: 'swap.txt' }] }),
      'invalid_record'
    );
  });

  test('a meta record copied under another id is refused', async () => {
    const a = await open();
    const b = await open();
    const meta = await s.backend.get(
      `${workspacePrefix('acme', 'web', a.id)}meta`
    );
    await s.backend.put(
      `${workspacePrefix('acme', 'web', b.id)}meta`,
      meta as Uint8Array
    );
    const other = await s.reopen();
    await refused(
      other.workspaces.get(await authorizeOn(other), b.id),
      'invalid_record'
    );
  });
});

// A read authorization for alice on another service over the same backend.
async function authorizeOn(other: Service): Promise<Authorization> {
  return (await holder(other, alice.who)).can('read');
}
