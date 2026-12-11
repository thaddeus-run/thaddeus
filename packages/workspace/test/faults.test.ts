import { Identity } from '@thaddeus.run/identity';
import { revisionKey, type StoredContent } from '@thaddeus.run/migrate';
import { MemoryBackend } from '@thaddeus.run/persist';
import { address, decodeRecord, encodeRecord } from '@thaddeus.run/store';
import { describe, expect, test } from 'bun:test';

import {
  createWorkspaceHandler,
  entryId,
  indexKey,
  type JournalEntry,
  journalKey,
  openSession,
  WorkspaceClient,
  type WorkspaceMember,
  type WorkspaceRefusal,
} from '../src';
import {
  bytes,
  editor,
  HEAD_FILES,
  holder,
  migrated,
  refused,
  service,
  text,
} from './helpers';

const id = (content: string): string => address(bytes(content));

describe('a repository that is rolled back', () => {
  test('its workspaces are gone, also for a process that had them cached, and a new cutover starts clean', async () => {
    const s = await service();
    const alice = Identity.create();
    const repo = await migrated(s, [{ who: alice, grants: editor() }]);
    const a = await holder(s, alice);
    const ws = await s.workspaces.create(await a.can('edit'), { retry: 'ws' });
    await s.workspaces.write(await a.can('edit'), ws.id, {
      retry: 'w1',
      edits: [{ kind: 'write', path: 'x.txt', bytes: bytes('before\n') }],
    });
    // This process has the workspace folded in memory.
    expect((await s.workspaces.get(await a.can('read'), ws.id)).seq).toBe(1);

    await repo.rollback();
    await refused(s.workspaces.get(await a.can('read'), ws.id), 'wrong_state');
    await refused(
      s.workspaces.create(await a.can('edit'), { retry: 'ws' }),
      'wrong_state'
    );

    // The same source is moved in again. The workspace from before is no
    // workspace of this cutover, whatever this process remembers of it.
    await repo.again();
    await refused(s.workspaces.get(await a.can('read'), ws.id), 'not_found');
    await refused(
      s.workspaces.write(await a.can('edit'), ws.id, {
        retry: 'w2',
        edits: [{ kind: 'write', path: 'y.txt', bytes: bytes('ghost\n') }],
      }),
      'not_found'
    );
    expect((await s.workspaces.list(await a.can('read'))).workspaces).toEqual(
      []
    );

    // The same create, with the same retry id, opens a new workspace that
    // starts empty, under another id.
    const fresh = await s.workspaces.create(await a.can('edit'), {
      retry: 'ws',
    });
    expect(fresh.id).not.toBe(ws.id);
    expect(fresh).toMatchObject({ seq: 0, changed: 0, head: null });
    const written = await s.workspaces.write(await a.can('edit'), fresh.id, {
      retry: 'w1',
      edits: [{ kind: 'write', path: 'x.txt', bytes: bytes('after\n') }],
    });
    expect(written).toMatchObject({ seq: 1, retried: false });

    // A process that never saw either workspace reads the same state.
    const other = await s.reopen();
    const b = await holder(other, alice);
    const seen = await other.workspaces.get(await b.can('read'), fresh.id);
    expect(seen).toMatchObject({ seq: 1, changed: 1, head: written.entry });
    const { files } = await other.workspaces.read(
      await b.can('read'),
      fresh.id,
      { files: [{ path: 'x.txt' }] }
    );
    expect(text(files[0]?.bytes)).toBe('after\n');
    await refused(
      other.workspaces.get(await b.can('read'), ws.id),
      'not_found'
    );
  }, 60_000);

  test('a record a write left behind during a rollback is no workspace of the next cutover', async () => {
    const s = await service();
    const alice = Identity.create();
    const repo = await migrated(s, [{ who: alice, grants: editor() }]);
    const a = await holder(s, alice);
    const ws = await s.workspaces.create(await a.can('edit'), { retry: 'ws' });
    // What a write that raced the rollback's deletes leaves: the old
    // workspace's records, put back after the rollback removed them.
    const kept = new Map<string, Uint8Array>();
    for (const key of await s.backend.list('trusted/')) {
      if (key.includes('/workspace')) {
        kept.set(key, (await s.backend.get(key)) as Uint8Array);
      }
    }
    expect(kept.size).toBe(3);
    await repo.rollback();
    await repo.again();
    for (const [key, value] of kept) await s.backend.put(key, value);

    const fresh = await s.reopen();
    const b = await holder(fresh, alice);
    await refused(
      fresh.workspaces.get(await b.can('read'), ws.id),
      'not_found'
    );
    expect(
      (await fresh.workspaces.list(await b.can('read'))).workspaces
    ).toEqual([]);
    expect(
      (await fresh.workspaces.overview(await b.can('read'))).workspaces
    ).toEqual([]);
  }, 60_000);
});

describe('a damaged store', () => {
  // A repository with one workspace that holds one write, and the service
  // over HTTP with what it reported as a fault.
  async function served() {
    const s = await service();
    const alice = Identity.create();
    await migrated(s, [{ who: alice, kind: 'human', grants: editor() }]);
    const faults: unknown[] = [];
    const handler = createWorkspaceHandler({
      authority: s.authority,
      workspaces: s.workspaces,
      onError: (error) => faults.push(error),
    });
    const server = Bun.serve({ port: 0, fetch: handler });
    const url = `http://localhost:${server.port}/acme`;
    const key = Identity.create();
    const session = await openSession({
      url,
      tenant: 'acme',
      service: s.authority.did,
      principal: alice,
      subject: key.did,
      grants: editor(),
    });
    const client = new WorkspaceClient({
      url,
      tenant: 'acme',
      repo: 'web',
      key,
      token: session.token,
    });
    return { s, alice, client, faults, server };
  }

  test('a record that is not what its place calls for answers 500 and is reported as a fault', async () => {
    const { s, client, faults, server } = await served();
    try {
      const ws = await client.create();
      await client.write(ws.id, [
        { kind: 'write', path: 'a.txt', bytes: bytes('a\n') },
      ]);
      // A refusal the caller caused is not a fault.
      const stale = (await refused(
        client.write(ws.id, [
          {
            kind: 'write',
            path: 'a.txt',
            bytes: bytes('b\n'),
            expect: id('other'),
          },
        ]),
        'stale_write'
      )) as WorkspaceRefusal;
      expect(stale.status).toBe(409);
      expect(faults).toEqual([]);
      // The sealed file is swapped for another path's.
      const keys = await s.backend.list('trusted/');
      const content = keys.find(
        (k) => k.includes('/content/') && k.endsWith(id('a\n'))
      ) as string;
      const other = keys.find(
        (k) =>
          k.includes('/content/') && k.endsWith(id(HEAD_FILES['src/lib.rs']))
      ) as string;
      await s.backend.put(content, (await s.backend.get(other)) as Uint8Array);
      const broken = (await refused(
        client.read(ws.id, ['a.txt']),
        'invalid_record'
      )) as WorkspaceRefusal;
      expect(broken.status).toBe(500);
      expect(faults).toHaveLength(1);
      expect((faults[0] as { code: string }).code).toBe('invalid_record');
    } finally {
      await server.stop(true);
    }
  });

  test('a stored file whose ciphertext is damaged answers 500 too, not a refusal of the caller', async () => {
    const { s, client, faults, server } = await served();
    try {
      const ws = await client.create();
      await client.write(ws.id, [
        { kind: 'write', path: 'a.txt', bytes: bytes('a\n') },
      ]);
      // One byte of the sealed file changes in storage; the record keeps
      // its place, its path and its content id.
      const key = (await s.backend.list('trusted/')).find(
        (k) => k.includes('/content/') && k.endsWith(id('a\n'))
      ) as string;
      const record = decodeRecord(
        (await s.backend.get(key)) as Uint8Array
      ) as StoredContent;
      const ciphertext = Uint8Array.from(record.sealed.ciphertext);
      ciphertext[ciphertext.length - 1] ^= 1;
      await s.backend.put(
        key,
        encodeRecord({ ...record, sealed: { ...record.sealed, ciphertext } })
      );
      const broken = (await refused(
        client.read(ws.id, ['a.txt']),
        'invalid_record'
      )) as WorkspaceRefusal;
      expect(broken.status).toBe(500);
      expect(broken.details).toEqual({ path: 'a.txt' });
      expect(faults).toHaveLength(1);
      expect((faults[0] as { code: string }).code).toBe('invalid_record');
    } finally {
      await server.stop(true);
    }
  });

  test('a base revision changed in storage is refused by a process that loads it', async () => {
    const { s, alice } = await served().then(async (made) => {
      await made.server.stop(true);
      return made;
    });
    const a = await holder(s, alice, editor(), { kind: 'human' });
    const ws = await s.workspaces.create(await a.can('edit'), { retry: 'ws' });
    const key = revisionKey('acme', 'web', ws.base.revision);
    const record = decodeRecord((await s.backend.get(key)) as Uint8Array) as {
      v: number;
      id: string;
      entries: [string, string][];
    };
    // The record keeps its id and gains a file the revision never held.
    await s.backend.put(
      key,
      encodeRecord({
        ...record,
        entries: [...record.entries, ['planted.txt', id('planted')]],
      })
    );
    const other = await s.reopen();
    const b = await holder(other, alice, editor(), { kind: 'human' });
    await refused(
      other.workspaces.files(await b.can('read'), ws.id),
      'invalid_record'
    );
    await refused(
      other.workspaces.read(await b.can('read'), ws.id, {
        files: [{ path: 'planted.txt' }],
      }),
      'invalid_record'
    );
  });

  test('a journal entry that changes a path from content the workspace does not hold is refused', async () => {
    const s = await service();
    const alice = Identity.create();
    await migrated(s, [{ who: alice, grants: editor() }]);
    const a = await holder(s, alice);
    const ws = await s.workspaces.create(await a.can('edit'), { retry: 'ws' });
    await s.workspaces.write(await a.can('edit'), ws.id, {
      retry: 'w1',
      edits: [{ kind: 'write', path: 'a.txt', bytes: bytes('one\n') }],
    });
    await s.workspaces.write(await a.can('edit'), ws.id, {
      retry: 'w2',
      edits: [{ kind: 'write', path: 'a.txt', bytes: bytes('two\n') }],
    });
    // Entry 2 rewritten to start from content entry 1 never produced, with
    // an id that matches its new fields, so only the fold can tell.
    const key = journalKey('acme', 'web', ws.id, 2);
    const { id: _, ...body } = decodeRecord(
      (await s.backend.get(key)) as Uint8Array
    ) as JournalEntry;
    const forged = {
      ...body,
      changes: [{ path: 'a.txt', before: id('never\n'), after: id('two\n') }],
    };
    await s.backend.put(key, encodeRecord({ ...forged, id: entryId(forged) }));
    const other = await s.reopen();
    const b = await holder(other, alice);
    await refused(
      other.workspaces.get(await b.can('read'), ws.id),
      'invalid_record'
    );
  });
});

describe('what a key that cannot reach a workspace costs', () => {
  test('it gets not_found before the service loads the workspace’s base', async () => {
    const reads: string[] = [];
    const inner = new MemoryBackend();
    const backend = new Proxy(inner, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== 'function') return value;
        const call = (...args: unknown[]) =>
          (value as (...a: unknown[]) => unknown).apply(target, args);
        if (prop !== 'get') return call;
        return (...args: unknown[]) => {
          reads.push(String(args[0]));
          return call(...args);
        };
      },
    });
    const first = await service({ backend });
    const alice = Identity.create();
    const bob = Identity.create();
    await migrated(first, [
      { who: alice, grants: editor() },
      { who: bob, grants: editor() },
    ]);
    const a = await holder(first, alice);
    const ws = await first.workspaces.create(await a.can('edit'), {
      retry: 'ws',
    });
    // A process that has loaded no base yet, and a key with every grant on
    // the repository that is no member of the workspace.
    const cold = await first.reopen(backend);
    const b = await holder(cold, bob);
    const revisions = (): number =>
      reads.filter((key) => key.includes('/revision/')).length;
    const before = revisions();
    await refused(
      cold.workspaces.files(await b.can('read'), ws.id),
      'not_found'
    );
    await refused(
      cold.workspaces.read(await b.can('read'), ws.id, {
        files: [{ path: 'src/lib.rs' }],
      }),
      'not_found'
    );
    await refused(
      cold.workspaces.query(await b.can('read'), ws.id, { text: 'fn' }),
      'not_found'
    );
    await refused(
      cold.workspaces.write(await b.can('edit'), ws.id, {
        retry: 'w',
        edits: [{ kind: 'write', path: 'x.txt', bytes: bytes('x') }],
      }),
      'not_found'
    );
    expect(revisions()).toBe(before);
    // The owner's first read loads it.
    const owner = await holder(cold, alice);
    await cold.workspaces.files(await owner.can('read'), ws.id);
    expect(revisions()).toBe(before + 1);
  });
});

describe('guards the first tests left unchecked', () => {
  test('an index entry for a workspace the key cannot reach shows nothing in its list', async () => {
    const s = await service();
    const alice = Identity.create();
    const bob = Identity.create();
    await migrated(s, [
      { who: alice, grants: editor() },
      { who: bob, grants: editor() },
    ]);
    const a = await holder(s, alice);
    const b = await holder(s, bob);
    const ws = await s.workspaces.create(await a.can('edit'), { retry: 'ws' });
    // As a removal that stopped before it deleted the entry would leave it.
    await s.backend.put(
      indexKey('acme', 'web', bob.did, ws.id),
      encodeRecord({ v: 1, id: ws.id })
    );
    expect((await s.workspaces.list(await b.can('read'))).workspaces).toEqual(
      []
    );
    await refused(s.workspaces.get(await b.can('read'), ws.id), 'not_found');
  });

  test('a member given edit without read cannot patch, since a patch reads the file', async () => {
    const s = await service();
    const alice = Identity.create();
    const bob = Identity.create();
    await migrated(s, [
      { who: alice, grants: editor() },
      { who: bob, grants: editor() },
    ]);
    const a = await holder(s, alice);
    const b = await holder(s, bob);
    const ws = await s.workspaces.create(await a.can('edit'), { retry: 'ws' });
    const member: WorkspaceMember = {
      did: bob.did,
      scopes: ['edit'],
      paths: ['**'],
    };
    await s.workspaces.share(await a.can('edit'), ws.id, {
      expectedVersion: 0,
      members: [member],
    });
    const base = id(HEAD_FILES['src/lib.rs']);
    const patch = () =>
      Promise.all([
        b.can('edit', ['src/lib.rs']),
        b.can('read', ['src/lib.rs']),
      ]).then(([edit, read]) =>
        s.workspaces.patch(edit, read, ws.id, {
          retry: 'p',
          files: [
            {
              path: 'src/lib.rs',
              expect: base,
              edits: [{ find: 'run', replace: 'go' }],
            },
          ],
          read: { proof: { timestamp: 0, nonce: 'unused', signature: '' } },
        })
      );
    await refused(patch(), 'scope_denied');
    // With exact bytes, which reads nothing, the same member may write.
    const written = await s.workspaces.write(
      await b.can('edit', ['src/lib.rs']),
      ws.id,
      {
        retry: 'w',
        edits: [
          {
            kind: 'write',
            path: 'src/lib.rs',
            bytes: bytes('pub fn go() {}\n'),
            expect: base,
          },
        ],
      }
    );
    expect(written.seq).toBe(1);
  });

  test('a write whose checks were made before another process’s entry arrived starts over, and is refused as stale', async () => {
    // Two services over one backend. While the first seals its file, the
    // second commits to the same path, and a read on the first applies that
    // entry to the state the first write is still holding.
    const inner = new MemoryBackend();
    let during: (() => Promise<void>) | null = null;
    const backend = new Proxy(inner, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== 'function') return value;
        const call = (...args: unknown[]) =>
          (value as (...a: unknown[]) => unknown).apply(target, args);
        if (prop !== 'put') return call;
        return async (...args: unknown[]) => {
          const run = during;
          if (run !== null && String(args[0]).includes('/content-facts/')) {
            during = null;
            await run();
          }
          return call(...args);
        };
      },
    });
    const one = await service({ backend });
    const alice = Identity.create();
    const bob = Identity.create();
    await migrated(one, [
      { who: alice, grants: editor() },
      { who: bob, grants: editor() },
    ]);
    const two = await one.reopen(inner);
    const a = await holder(one, alice);
    const b = await holder(two, bob);
    const ws = await one.workspaces.create(await a.can('edit'), {
      retry: 'ws',
    });
    await one.workspaces.share(await a.can('edit'), ws.id, {
      expectedVersion: 0,
      members: [{ did: bob.did, scopes: ['read', 'edit'], paths: ['**'] }],
    });
    const base = id(HEAD_FILES['src/lib.rs']);
    const aliceRead = await a.can('read');
    const bobEdit = await b.can('edit', ['src/lib.rs']);
    during = async () => {
      await two.workspaces.write(bobEdit, ws.id, {
        retry: 'bob',
        edits: [
          {
            kind: 'write',
            path: 'src/lib.rs',
            bytes: bytes('by bob\n'),
            expect: base,
          },
        ],
      });
      // A read in the first process brings its state up to bob's entry.
      expect((await one.workspaces.get(aliceRead, ws.id)).seq).toBe(1);
    };
    const stale = await refused(
      one.workspaces.write(await a.can('edit', ['src/lib.rs']), ws.id, {
        retry: 'alice',
        edits: [
          {
            kind: 'write',
            path: 'src/lib.rs',
            bytes: bytes('by alice\n'),
            expect: base,
          },
        ],
      }),
      'stale_write'
    );
    expect(stale.details).toEqual({
      seq: 1,
      conflicts: [
        { path: 'src/lib.rs', expected: base, actual: id('by bob\n') },
      ],
    });
    // bob's content stands, and the journal holds his entry alone.
    const { files } = await one.workspaces.read(aliceRead, ws.id, {
      files: [{ path: 'src/lib.rs' }],
    });
    expect(text(files[0]?.bytes)).toBe('by bob\n');
    expect((await one.workspaces.get(aliceRead, ws.id)).seq).toBe(1);
  });
});
