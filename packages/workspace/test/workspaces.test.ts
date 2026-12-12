import type { Authorization } from '@thaddeus.run/authority';
import { Identity } from '@thaddeus.run/identity';
import { trustedPrefix } from '@thaddeus.run/migrate';
import { address, decodeRecord } from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';

import {
  CALL_BYTES,
  CALL_FILES,
  createWorkspaceHandler,
  entryId,
  FILE_BYTES,
  type FileEdit,
  type FilePatchRequest,
  type JournalEntry,
  journalKey,
  NAME_LENGTH,
  openSession,
  type QueryCursor,
  WorkspaceClient,
  workspacePrefix,
  type WorkspaceRefusal,
} from '../src';
import {
  bytes,
  del,
  DUMMY_READ,
  editor,
  fp,
  HEAD_FILES,
  type Holder,
  holder,
  id,
  migrated,
  put,
  refused,
  type Service,
  service,
  stored,
  text,
} from './helpers';

const prefix = trustedPrefix('acme', 'web');
const LIB = HEAD_FILES['src/lib.rs'];
const MAIN = HEAD_FILES['src/main.rs'];
const UTIL = HEAD_FILES['src/util.rs'];

let s: Service;
let alice: Holder;
let edit: Authorization;
let read: Authorization;
let seq = 0;
const rid = (): string => `r-${seq++}`;

beforeAll(async () => {
  s = await service();
  const who = Identity.create();
  await migrated(s, [{ who, grants: editor() }]);
  alice = await holder(s, who);
  edit = await alice.can('edit');
  read = await alice.can('read');
});

const open = (name?: string) =>
  s.workspaces.create(edit, { retry: rid(), ...(name ? { name } : {}) });
const w = (
  ws: string,
  edits: FileEdit[],
  opts: { retry?: string; expect?: { seq: number } } = {}
) =>
  s.workspaces.write(edit, ws, {
    retry: opts.retry ?? rid(),
    edits,
    ...(opts.expect !== undefined ? { expect: opts.expect } : {}),
  });
const p = (ws: string, files: FilePatchRequest[], retry = rid()) =>
  s.workspaces.patch(edit, read, ws, { retry, files, read: DUMMY_READ });
const paths = async (ws: string) =>
  (await s.workspaces.files(read, ws)).entries.map((e) => e.path);
const body = async (ws: string, path: string) =>
  text(
    (await s.workspaces.read(read, ws, { files: [{ path }] })).files[0]?.bytes
  );

describe('copy-on-write workspaces over an immutable base', () => {
  test('opening, reading, writing, deduplicating and reverting keep the base immutable', async () => {
    const c0 = await stored(s.backend, `${prefix}content/`);
    const r0 = await stored(s.backend, `${prefix}revision/`);
    const ws = await open('fix-login');
    const sib = await open();
    const head = await s.authority.head('acme', 'web', 'main');
    expect(ws).toMatchObject({
      name: 'fix-login',
      seq: 0,
      head: null,
      changed: 0,
      shared: false,
      base: {
        view: 'main',
        version: 3,
        revision: head?.revision,
        head: head?.id,
      },
    });
    expect(await stored(s.backend, `${prefix}content/`)).toBe(c0);
    expect(await stored(s.backend, `${prefix}revision/`)).toBe(r0);
    expect(await stored(s.backend, workspacePrefix('acme', 'web', ws.id))).toBe(
      1
    );
    expect(await paths(ws.id)).toEqual(Object.keys(HEAD_FILES));
    expect(await body(ws.id, 'src/lib.rs')).toBe(LIB);
    expect(await stored(s.backend, `${prefix}content/`)).toBe(c0);

    const wrote = await w(ws.id, [
      put('a/new.txt', 'new\n'),
      put('src/lib.rs', 'changed\n'),
      del('src/util.rs'),
    ]);
    expect(wrote).toMatchObject({ seq: 1, retried: false });
    expect(await stored(s.backend, `${prefix}content/`)).toBe(c0 + 2);
    expect(await body(ws.id, 'src/lib.rs')).toBe('changed\n');
    expect(await paths(sib.id)).toEqual(Object.keys(HEAD_FILES));
    expect(text(await s.migrator.read(read, 'main', 'src/lib.rs'))).toBe(LIB);

    const ch = await s.workspaces.changes(read, ws.id);
    expect(ch.changes).toEqual([
      { path: 'a/new.txt', before: null, after: id('new\n') },
      { path: 'src/lib.rs', before: id(LIB), after: id('changed\n') },
      { path: 'src/util.rs', before: id(UTIL), after: null },
    ]);

    await w(ws.id, [
      put('src/lib.rs', LIB),
      put('src/util.rs', UTIL),
      del('a/new.txt'),
    ]);
    expect((await s.workspaces.changes(read, ws.id)).changes).toEqual([]);
    expect((await s.workspaces.get(read, ws.id)).changed).toBe(0);

    const d0 = await stored(s.backend, `${prefix}content/`);
    await w(ws.id, [put('docs/shared.md', 'dedup\n')]);
    await w(sib.id, [put('docs/shared.md', 'dedup\n')]);
    expect(await stored(s.backend, `${prefix}content/`)).toBe(d0 + 1);
  });

  test('historical bases open cleanly while unknown bases and workspaces are refused', async () => {
    const v2 = await s.workspaces.create(edit, {
      retry: rid(),
      base: { version: 2 },
    });
    expect(v2.base.version).toBe(2);
    expect(await body(v2.id, 'README.md')).toBe('hello readme\n');
    const v0 = await s.workspaces.create(edit, {
      retry: rid(),
      base: { version: 0 },
    });
    expect(await paths(v0.id)).toEqual([]);

    await refused(
      s.workspaces.create(edit, { retry: rid(), base: { version: 9 } }),
      'unknown_base'
    );
    await refused(
      s.workspaces.create(edit, { retry: rid(), base: { view: 'nope' } }),
      'unknown_base'
    );
    await refused(s.workspaces.get(read, '0'.repeat(32)), 'not_found');
    await refused(s.workspaces.get(read, 'bad-id'), 'not_found');
    await refused(w('f'.repeat(32), [del('a')]), 'not_found');
  });

  test('create, write and no-op retries are idempotent and reject reused retry ids', async () => {
    const first = await s.workspaces.create(edit, {
      retry: 'c-dup',
      name: 'n',
    });
    expect(
      (await s.workspaces.create(edit, { retry: 'c-dup', name: 'n' })).id
    ).toBe(first.id);
    await refused(
      s.workspaces.create(edit, { retry: 'c-dup', name: 'other' }),
      'retry_reused'
    );

    const w1 = await w(first.id, [put('a.txt', 'a'), del('src/util.rs')], {
      retry: 'w-dup',
      expect: { seq: 0 },
    });
    expect(
      await w(first.id, [put('a.txt', 'a'), del('src/util.rs')], {
        retry: 'w-dup',
        expect: { seq: 0 },
      })
    ).toEqual({
      ...w1,
      retried: true,
    });
    await w(first.id, [put('a.txt', 'later')]);
    expect(
      await w(first.id, [put('a.txt', 'a'), del('src/util.rs')], {
        retry: 'w-dup',
        expect: { seq: 0 },
      })
    ).toMatchObject({
      seq: 1,
      files: w1.files,
    });
    expect(await body(first.id, 'a.txt')).toBe('later');
    await refused(
      w(first.id, [put('a.txt', 'diff')], { retry: 'w-dup' }),
      'retry_reused'
    );

    const noopWs = await open();
    const noop = await w(
      noopWs.id,
      [put('src/lib.rs', LIB), del('absent.txt')],
      { retry: 'noop' }
    );
    expect(noop).toMatchObject({ seq: 1, changed: [] });
    expect(
      await w(noopWs.id, [put('src/lib.rs', LIB), del('absent.txt')], {
        retry: 'noop',
      })
    ).toEqual({
      ...noop,
      retried: true,
    });
  });

  test('autosave binds the client and batch number to the request and preserves earlier journal ids (THA-153)', async () => {
    const ws = await open();
    const entry = async (n: number) =>
      decodeRecord(
        (await s.backend.get(journalKey('acme', 'web', ws.id, n))) as Uint8Array
      ) as JournalEntry;
    const save = (
      retry: string,
      at: number,
      batch: { client: string; seq: number } | undefined,
      edits: FileEdit[] = [put('a.txt', retry)]
    ) =>
      s.workspaces.write(edit, ws.id, {
        retry,
        expect: { seq: at },
        edits,
        ...(batch === undefined ? {} : { batch }),
      });
    const tab = (n: number) => ({ client: 'tab', seq: n });

    // A write sent before batches existed hashes as it did then.
    await save('plain', 0, undefined, [put('a.txt', 'a')]);
    expect((await entry(1)).retry.digest).toBe(
      '4ce22b42cfd80bdab82b428686ce154860f17b766f10c3cf971991532723d8fc'
    );
    expect((await entry(1)).batch).toBeUndefined();

    const b1 = await save('b1', 1, tab(1));
    expect(b1).toMatchObject({ seq: 2, retried: false, batch: tab(1) });
    const kept = await stored(s.backend, prefix);
    // The committed retry id with another batch, other content, or no
    // batch at all is another request.
    for (const changed of [
      () => save('b1', 1, tab(2)),
      () => save('b1', 1, tab(1), [put('a.txt', 'other')]),
      () => save('b1', 1, undefined),
    ]) {
      await refused(changed, 'retry_reused');
    }
    expect(await stored(s.backend, prefix)).toBe(kept);

    // Another client of the same key counts on its own.
    expect(await save('c1', 2, { client: 'cli', seq: 1 })).toMatchObject({
      seq: 3,
      batch: { client: 'cli', seq: 1 },
    });
    // The entry id binds the batch, and leaves an entry without one as it was.
    const { id: committed, ...body } = await entry(2);
    expect(entryId({ ...body, batch: tab(9) })).not.toBe(committed);
    expect(
      entryId({
        v: 1,
        workspace: '0'.repeat(32),
        seq: 1,
        previous: null,
        kind: 'write',
        changes: [{ path: 'a.txt', before: null, after: 'f'.repeat(64) }],
        retry: { id: 'r', digest: 'd' },
        actor: {
          principal: 'did:p',
          subject: 'did:s',
          kind: 'agent',
          credential: 'c',
        },
        at: 1000,
      })
    ).toBe('9f813cb4738e1c1ffd6c62e931871e9935957b05002f203088d12000754429bc');
  });

  test('bounded listings, slice reads, size bounds and malformed inputs are enforced', async () => {
    const ws = await open();
    await w(ws.id, [
      put('src/a.rs', 'a\n'),
      put('zz.txt', 'z\n'),
      del('src/lib.rs'),
    ]);

    const p1 = await s.workspaces.files(read, ws.id, { limit: 2 });
    expect(p1.entries.map((e) => [e.path, e.changed])).toEqual([
      ['docs/guide.md', false],
      ['src/a.rs', true],
    ]);
    const p2 = await s.workspaces.files(read, ws.id, {
      limit: 3,
      after: p1.next as string,
    });
    expect(p2.entries.map((e) => e.path)).toEqual([
      'src/main.rs',
      'src/util.rs',
      'zz.txt',
    ]);
    expect(p2.next).toBeNull();
    expect(
      (await s.workspaces.files(read, ws.id, { prefix: 'src/' })).entries.map(
        (e) => e.path
      )
    ).toEqual(['src/a.rs', 'src/main.rs', 'src/util.rs']);

    const sliced = await s.workspaces.read(read, ws.id, {
      files: [
        { path: 'src/main.rs', offset: 3, length: 4 },
        { path: 'missing.txt' },
      ],
    });
    expect(text(sliced.files[0]?.bytes)).toBe('main');
    expect(sliced.files[0]).toMatchObject({
      contentId: id(MAIN),
      size: MAIN.length,
      deferred: false,
    });
    expect(sliced.files[1]).toMatchObject({
      contentId: null,
      bytes: null,
      deferred: false,
    });

    const before = await stored(s.backend, prefix);
    await refused(
      w(ws.id, [put('huge.bin', new Uint8Array(CALL_BYTES + 1))]),
      'too_large'
    );
    await refused(
      w(ws.id, [
        put('a.bin', new Uint8Array(CALL_BYTES)),
        put('b.bin', new Uint8Array(1)),
      ]),
      'too_large'
    );
    await refused(
      w(
        ws.id,
        Array.from({ length: CALL_FILES + 1 }, (_, i) => del(`f${i}`))
      ),
      'malformed'
    );
    for (const bad of [
      { retry: 'r', edits: [put('../up', 'x')] },
      { retry: 'r', edits: [put('src/**', 'x')] },
      { retry: 'r', edits: [] },
      { retry: 'r', edits: [del('a'), put('a', 'x')] },
      { retry: 'r', expect: { seq: -1 }, edits: [del('a')] },
      null,
      // A batch says where the workspace stood, and is a bounded label with
      // a positive safe number.
      { retry: 'r', edits: [del('a')], batch: { client: 'tab', seq: 1 } },
      ...[
        { client: '', seq: 1 },
        { client: 'x'.repeat(NAME_LENGTH + 1), seq: 1 },
        { client: 'a\nb', seq: 1 },
        { seq: 1 },
        { client: 'tab', seq: 0 },
        { client: 'tab', seq: 1.5 },
        { client: 'tab', seq: 2 ** 53 },
        { client: 'tab', seq: '1' },
        'tab',
        null,
      ].map((batch) => ({
        retry: 'r',
        expect: { seq: 0 },
        edits: [del('a')],
        batch,
      })),
    ]) {
      await refused(s.workspaces.write(edit, ws.id, bad as never), 'malformed');
    }
    const badPatch = {
      files: [fp('src/lib.rs', 'a', 'b')],
      retry: 'r',
      read: DUMMY_READ,
      batch: { client: 'tab', seq: 1 },
    };
    await refused(s.workspaces.patch(edit, read, ws.id, badPatch), 'malformed');
    await refused(
      s.workspaces.read(read, ws.id, { files: [{ path: 'a' }, { path: 'a' }] }),
      'malformed'
    );
    await refused(s.workspaces.query(read, ws.id, { text: '' }), 'malformed');
    await refused(
      s.workspaces.files(read, ws.id, { limit: 100_000 }),
      'malformed'
    );
    expect(await stored(s.backend, prefix)).toBe(before);

    // Patch expansion exceeding FILE_BYTES is sized and refused before allocation.
    await w(ws.id, [put('many.txt', new Uint8Array(1024 * 1024).fill(97))]);
    expect(
      (
        await refused(
          p(ws.id, [fp('many.txt', 'a', 'b'.repeat(4096), { all: true })]),
          'too_large'
        )
      ).details
    ).toEqual({ path: 'many.txt', limit: FILE_BYTES });
    await p(ws.id, [fp('many.txt', 'a', 'bb', { all: true })]);
    expect(
      (
        await s.workspaces.read(read, ws.id, {
          files: [{ path: 'many.txt', length: 4 }],
        })
      ).files[0]?.size
    ).toBe(2 * 1024 * 1024);
  });

  test('content, absence and sequence expectations enforce atomic CAS', async () => {
    const ws = await open();
    const base = id(LIB);
    await w(ws.id, [put('src/lib.rs', 'one\n', base)], { expect: { seq: 0 } });
    const stale = await refused(
      w(ws.id, [put('src/lib.rs', 'two\n', base), put('other.rs', 'x')]),
      'stale_write'
    );
    expect(stale.details).toEqual({
      seq: 1,
      conflicts: [{ path: 'src/lib.rs', expected: base, actual: id('one\n') }],
    });
    expect(await paths(ws.id)).not.toContain('other.rs');

    expect(
      (
        await refused(
          w(ws.id, [put('b.txt', 'b')], { expect: { seq: 0 } }),
          'stale_write'
        )
      ).details
    ).toEqual({
      seq: 1,
      expected: 0,
    });
    await refused(w(ws.id, [put('src/lib.rs', 'x', null)]), 'stale_write');
    await w(ws.id, [put('fresh.txt', 'x', null)], { expect: { seq: 1 } });
    await refused(w(ws.id, [del('fresh.txt', id('other'))]), 'stale_write');
    await refused(w(ws.id, [del('gone.txt', id('x'))]), 'stale_write');
  });

  test('patches apply atomically, enforce match rules, retry idempotently and check read credential', async () => {
    const ws = await open();
    const res = await p(
      ws.id,
      [
        {
          path: 'src/main.rs',
          expect: id(MAIN),
          edits: [
            { find: 'run();', replace: 'run(); util();' },
            { find: 'fn main', replace: 'pub fn main' },
          ],
        },
        fp('src/lib.rs', 'run', 'run'),
      ],
      'p-again'
    );
    expect(res.seq).toBe(1);
    expect(await body(ws.id, 'src/main.rs')).toBe(
      'pub fn main() { run(); util(); }\n'
    );
    expect(
      (
        decodeRecord(
          (await s.backend.get(
            journalKey('acme', 'web', ws.id, 1)
          )) as Uint8Array
        ) as JournalEntry
      ).kind
    ).toBe('patch');

    await w(ws.id, [
      put('src/lib.rs', 'later\n'),
      put('run.txt', 'aaa\n'),
      put('lit.txt', 'a, a\n'),
      put('bom.txt', new Uint8Array([0xef, 0xbb, 0xbf, ...bytes('hello\n')])),
      put('img.bin', new Uint8Array([0, 1, 2, 0, 255])),
    ]);
    // Retried patch answers original contentIds even for unchanged files overwritten later.
    expect(
      await p(
        ws.id,
        [
          {
            path: 'src/main.rs',
            expect: id(MAIN),
            edits: [
              { find: 'run();', replace: 'run(); util();' },
              { find: 'fn main', replace: 'pub fn main' },
            ],
          },
          fp('src/lib.rs', 'run', 'run'),
        ],
        'p-again'
      )
    ).toEqual({ ...res, retried: true });

    expect(
      (
        await refused(
          p(ws.id, [
            fp('docs/guide.md', 'two', '2'),
            fp('src/lib.rs', 'absent', 'x'),
          ]),
          'patch_failed'
        )
      ).details
    ).toEqual({ path: 'src/lib.rs', reason: 'no_match', edit: 0 });
    expect(await body(ws.id, 'docs/guide.md')).toBe('guide two\n');
    expect(
      (await refused(p(ws.id, [fp('run.txt', 'aa', 'b')]), 'patch_failed'))
        .details
    ).toEqual({
      path: 'run.txt',
      reason: 'ambiguous',
      edit: 0,
      matches: 2,
    });

    await p(ws.id, [
      fp('run.txt', 'aa', 'b', { all: true }),
      fp('lit.txt', 'a', '$& $$', { all: true }),
      fp('bom.txt', 'hello', 'world'),
    ]);
    expect(await body(ws.id, 'run.txt')).toBe('ba\n');
    expect(await body(ws.id, 'lit.txt')).toBe('$& $$, $& $$\n');
    expect([
      ...((
        await s.workspaces.read(read, ws.id, { files: [{ path: 'bom.txt' }] })
      ).files[0]?.bytes ?? []),
    ]).toEqual([0xef, 0xbb, 0xbf, ...bytes('world\n')]);

    await refused(p(ws.id, [fp('nope.txt', 'a', 'b')]), 'patch_failed');
    await refused(p(ws.id, [fp('img.bin', 'a', 'b')]), 'patch_failed');
    await refused(
      p(ws.id, [fp('src/lib.rs', 'later', 'x', { expect: id('stale') })]),
      'stale_write'
    );

    const otherCred = await holder(s, alice.who);
    const req = {
      retry: rid(),
      files: [fp('src/lib.rs', 'later', 'x')],
      read: DUMMY_READ,
    };
    await refused(s.workspaces.patch(edit, edit, ws.id, req), 'scope_denied');
    await refused(
      s.workspaces.patch(edit, await otherCred.can('read'), ws.id, req),
      'scope_denied'
    );
  });

  test('queries scan base and modified text, skip binary/deleted files and paginate mid-file', async () => {
    const ws = await open();
    await w(ws.id, [
      put('src/new.rs', '// first\nfn fresh() {}\nFN SHOUT() {}\n'),
      del('src/util.rs'),
      put('src/blob.bin', new Uint8Array([102, 110, 32, 0, 102, 110, 32])),
      put(
        'many.txt',
        Array.from({ length: 7 }, (_, i) => `hit ${i}`).join('\n')
      ),
      put('z-last.txt', 'one more hit\n'),
    ]);
    expect(
      (await s.workspaces.query(read, ws.id, { text: 'fn ' })).matches.map(
        (m) => m.path
      )
    ).toEqual(['src/lib.rs', 'src/main.rs', 'src/new.rs']);
    expect(
      (
        await s.workspaces.query(read, ws.id, {
          text: 'fn ',
          ignoreCase: true,
          prefix: 'src/new',
        })
      ).matches.map((m) => m.line)
    ).toEqual([2, 3]);

    const seen: string[] = [];
    let after: QueryCursor | undefined;
    let pages = 0;
    for (;;) {
      const pg = await s.workspaces.query(read, ws.id, {
        text: 'hit',
        limit: 3,
        ...(after !== undefined ? { after } : {}),
      });
      pages += 1;
      seen.push(...pg.matches.map((m) => `${m.path}:${m.line}`));
      if (pg.next === null) break;
      after = pg.next;
    }
    expect(pages).toBe(3);
    expect(seen).toHaveLength(8);
  });

  test('oversized base files read in slices, skip query decryption and refuse patch before decrypting', async () => {
    const big = '0123456789abcde\n'.repeat((9 * 1024 * 1024) / 16);
    const bigSvc = await service();
    const who = Identity.create();
    await migrated(
      bigSvc,
      [{ who, kind: 'human', grants: editor() }],
      [{ 'data/big.txt': big, 'small.txt': 'small\n' }],
      64 * 1024 * 1024
    );
    const opened = async () =>
      (await bigSvc.authority.audit('acme')).filter(
        (r) => r.event === 'plaintext.read'
      ).length;

    let reqs = 0;
    const handler = createWorkspaceHandler({
      authority: bigSvc.authority,
      workspaces: bigSvc.workspaces,
    });
    const srv = Bun.serve({
      port: 0,
      fetch: (req) => {
        reqs += 1;
        return handler(req);
      },
    });
    try {
      const url = `http://localhost:${srv.port}/acme`;
      const key = Identity.create();
      const sess = await openSession({
        url,
        tenant: 'acme',
        service: bigSvc.authority.did,
        principal: who,
        subject: key.did,
        grants: editor(),
      });
      let afterRead: (() => Promise<unknown>) | null = null;
      const client = new WorkspaceClient({
        url,
        tenant: 'acme',
        repo: 'web',
        key,
        token: sess.token,
        fetch: async (req) => {
          const res = await fetch(req);
          if (afterRead !== null && req.url.endsWith('/read')) {
            const run = afterRead;
            afterRead = null;
            await run();
          }
          return res;
        },
      });
      const ws = await client.create();
      const first = await client.read(ws.id, ['data/big.txt', 'small.txt']);
      expect(first.files[0]?.bytes?.length).toBe(CALL_BYTES);
      expect(first.files[1]).toMatchObject({ bytes: null, deferred: true });
      const r0 = reqs;
      const whole = await client.readFile(ws.id, 'data/big.txt');
      expect(reqs - r0).toBe(2);
      expect(address(whole?.bytes as Uint8Array)).toBe(address(bytes(big)));

      const oq = await opened();
      expect(await client.query(ws.id, { text: 'small' })).toMatchObject({
        skipped: ['data/big.txt'],
        scanned: { files: 1, bytes: 6 },
        next: null,
      });
      expect(await opened()).toBe(oq + 1);

      const op = await opened();
      const bigFacts = (await bigSvc.backend.list('trusted/')).find(
        (k) => k.includes('/content-facts/') && k.endsWith(address(bytes(big)))
      );
      await bigSvc.backend.delete(bigFacts as string);
      await refused(
        client.patch(ws.id, [fp('data/big.txt', '0123456789abcde\n0', 'x')]),
        'too_large'
      );
      expect(await opened()).toBe(op);

      afterRead = () => client.write(ws.id, [del('data/big.txt')]);
      expect(
        (
          (await refused(
            client.readFile(ws.id, 'data/big.txt'),
            'stale_write'
          )) as WorkspaceRefusal
        ).status
      ).toBe(409);
      expect(await client.readFile(ws.id, 'data/big.txt')).toBeNull();
    } finally {
      await srv.stop(true);
    }
  }, 60_000);
});
