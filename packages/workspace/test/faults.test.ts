import { Identity } from '@thaddeus.run/identity';
import {
  contentKey,
  revisionKey,
  type StoredContent,
} from '@thaddeus.run/migrate';
import { MemoryBackend } from '@thaddeus.run/persist';
import { decodeRecord, encodeRecord } from '@thaddeus.run/store';
import { describe, expect, test } from 'bun:test';

import {
  createWorkspaceHandler,
  entryId,
  indexKey,
  type JournalEntry,
  journalKey,
  openSession,
  WorkspaceClient,
  workspacePrefix,
  type WorkspaceRefusal,
} from '../src';
import {
  bytes,
  editor,
  HEAD_FILES,
  holder,
  id,
  interceptBackend,
  migrated,
  refused,
  service,
  text,
} from './helpers';

describe('rollback cleanup and storage integrity', () => {
  test('rollback invalidates cached workspaces, starts the next cutover clean and ignores stale records', async () => {
    const s = await service();
    const alice = Identity.create();
    const repo = await migrated(s, [{ who: alice, grants: editor() }]);
    const a = await holder(s, alice);
    const ws = await s.workspaces.create(await a.can('edit'), { retry: 'ws' });
    await s.workspaces.write(await a.can('edit'), ws.id, {
      retry: 'w1',
      edits: [{ kind: 'write', path: 'x.txt', bytes: bytes('before\n') }],
    });
    expect((await s.workspaces.get(await a.can('read'), ws.id)).seq).toBe(1);

    // Snapshot pre-rollback workspace records to simulate writes racing rollback cleanup.
    const staleRecords = new Map<string, Uint8Array>();
    for (const key of await s.backend.list('trusted/')) {
      if (key.includes('/workspace')) {
        staleRecords.set(key, (await s.backend.get(key)) as Uint8Array);
      }
    }

    await repo.rollback();
    await refused(s.workspaces.get(await a.can('read'), ws.id), 'wrong_state');
    await refused(
      s.workspaces.create(await a.can('edit'), { retry: 'ws' }),
      'wrong_state'
    );

    await repo.again();
    await refused(s.workspaces.get(await a.can('read'), ws.id), 'not_found');
    expect((await s.workspaces.list(await a.can('read'))).workspaces).toEqual(
      []
    );

    // Restoring old workspace records into storage does not resurrect them under the new cutover.
    for (const [key, value] of staleRecords) await s.backend.put(key, value);
    const afterRestore = await s.reopen();
    const aAfter = await holder(afterRestore, alice);
    await refused(
      afterRestore.workspaces.get(await aAfter.can('read'), ws.id),
      'not_found'
    );
    expect(
      (await afterRestore.workspaces.list(await aAfter.can('read'))).workspaces
    ).toEqual([]);
    expect(
      (await afterRestore.workspaces.overview(await aAfter.can('read')))
        .workspaces
    ).toEqual([]);

    // Reusing the same retry id creates a clean workspace with a new id.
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

    const other = await s.reopen();
    const b = await holder(other, alice);
    expect(
      text(
        (
          await other.workspaces.read(await b.can('read'), fresh.id, {
            files: [{ path: 'x.txt' }],
          })
        ).files[0]?.bytes
      )
    ).toBe('after\n');
    await refused(
      other.workspaces.get(await b.can('read'), ws.id),
      'not_found'
    );
  }, 60_000);

  test('damaged content records and ciphertext answer HTTP 500 invalid_record and invoke onError', async () => {
    const s = await service();
    const alice = Identity.create();
    await migrated(s, [{ who: alice, kind: 'human', grants: editor() }]);
    const faults: unknown[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: createWorkspaceHandler({
        authority: s.authority,
        workspaces: s.workspaces,
        onError: (error) => faults.push(error),
      }),
    });
    try {
      const url = `http://localhost:${server.port}/acme`;
      const key = Identity.create();
      const sess = await openSession({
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
        token: sess.token,
      });
      const ws = await client.create();
      await client.write(ws.id, [
        { kind: 'write', path: 'a.txt', bytes: bytes('a\n') },
        { kind: 'write', path: 'b.txt', bytes: bytes('b\n') },
        { kind: 'write', path: 'swap.txt', bytes: bytes('the real one\n') },
      ]);
      const otherWs = await client.create();
      await client.write(otherWs.id, [
        { kind: 'write', path: 'swap.txt', bytes: bytes('an impostor\n') },
      ]);

      // Caller error (409) does not report a service fault.
      const stale = (await refused(
        client.write(ws.id, [
          {
            kind: 'write',
            path: 'a.txt',
            bytes: bytes('x\n'),
            expect: id('wrong'),
          },
        ]),
        'stale_write'
      )) as WorkspaceRefusal;
      expect(stale.status).toBe(409);
      expect(faults).toEqual([]);

      // 1) Cross-path record swap -> 500 invalid_record + onError.
      const keys = await s.backend.list('trusted/');
      const aKey = keys.find(
        (k) => k.includes('/content/') && k.endsWith(id('a\n'))
      ) as string;
      const libKey = keys.find(
        (k) =>
          k.includes('/content/') && k.endsWith(id(HEAD_FILES['src/lib.rs']))
      ) as string;
      await s.backend.put(aKey, (await s.backend.get(libKey)) as Uint8Array);
      const swapped = (await refused(
        client.read(ws.id, ['a.txt']),
        'invalid_record'
      )) as WorkspaceRefusal;
      expect(swapped.status).toBe(500);
      expect(faults).toHaveLength(1);

      // 2) Bit-flipped ciphertext -> 500 invalid_record with path + onError.
      const bKey = keys.find(
        (k) => k.includes('/content/') && k.endsWith(id('b\n'))
      ) as string;
      const bRec = decodeRecord(
        (await s.backend.get(bKey)) as Uint8Array
      ) as StoredContent;
      const badCipher = Uint8Array.from(bRec.sealed.ciphertext);
      badCipher[badCipher.length - 1] ^= 1;
      await s.backend.put(
        bKey,
        encodeRecord({
          ...bRec,
          sealed: { ...bRec.sealed, ciphertext: badCipher },
        })
      );
      const tampered = (await refused(
        client.read(ws.id, ['b.txt']),
        'invalid_record'
      )) as WorkspaceRefusal;
      expect(tampered).toMatchObject({
        status: 500,
        details: { path: 'b.txt' },
      });
      expect(faults).toHaveLength(2);

      // 3) Same-path impostor filed under another content id -> invalid_record (both rewritten and original contentId).
      const realKey = contentKey('acme', 'web', {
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
        realKey,
        encodeRecord({ ...impostor, contentId: id('the real one\n') })
      );
      expect(
        (
          (await refused(
            client.read(ws.id, ['swap.txt']),
            'invalid_record'
          )) as WorkspaceRefusal
        ).details
      ).toEqual({
        path: 'swap.txt',
      });
      await s.backend.put(realKey, encodeRecord(impostor));
      await refused(client.read(ws.id, ['swap.txt']), 'invalid_record');
    } finally {
      await server.stop(true);
    }
  });

  test('tampered meta, base revision and journal records are refused on load or fold', async () => {
    const s = await service();
    const alice = Identity.create();
    await migrated(s, [{ who: alice, grants: editor() }]);
    const a = await holder(s, alice);
    const ws1 = await s.workspaces.create(await a.can('edit'), {
      retry: 'ws1',
    });
    const ws2 = await s.workspaces.create(await a.can('edit'), {
      retry: 'ws2',
    });
    await s.workspaces.write(await a.can('edit'), ws1.id, {
      retry: 'w1',
      edits: [{ kind: 'write', path: 'a.txt', bytes: bytes('one\n') }],
    });
    await s.workspaces.write(await a.can('edit'), ws1.id, {
      retry: 'w2',
      edits: [{ kind: 'write', path: 'a.txt', bytes: bytes('two\n') }],
    });

    const reopenRead = async () => {
      const fresh = await s.reopen();
      return { fresh, read: await (await holder(fresh, alice)).can('read') };
    };

    // Meta copied under another workspace id.
    const meta1 = (await s.backend.get(
      `${workspacePrefix('acme', 'web', ws1.id)}meta`
    )) as Uint8Array;
    const meta2Key = `${workspacePrefix('acme', 'web', ws2.id)}meta`;
    const meta2Orig = (await s.backend.get(meta2Key)) as Uint8Array;
    await s.backend.put(meta2Key, meta1);
    const rMeta = await reopenRead();
    await refused(
      rMeta.fresh.workspaces.get(rMeta.read, ws2.id),
      'invalid_record'
    );
    await s.backend.put(meta2Key, meta2Orig);

    // Journal entry forged: mismatched changes, shifted seq, and rehashed entry with impossible `before`.
    const j2Key = journalKey('acme', 'web', ws1.id, 2);
    const j2 = decodeRecord(
      (await s.backend.get(j2Key)) as Uint8Array
    ) as JournalEntry;
    const { id: _, ...j2Body } = j2;
    const forgedBefore = {
      ...j2Body,
      changes: [{ path: 'a.txt', before: id('never\n'), after: id('two\n') }],
    };
    for (const mutated of [
      {
        ...j2,
        changes: [{ path: 'a.txt', before: id('one\n'), after: id('forged') }],
      },
      { ...j2, seq: 3 },
      { ...forgedBefore, id: entryId(forgedBefore) },
    ]) {
      await s.backend.put(j2Key, encodeRecord(mutated));
      const r = await reopenRead();
      await refused(r.fresh.workspaces.get(r.read, ws1.id), 'invalid_record');
    }

    // Tampered base revision refused on files and read.
    const revKey = revisionKey('acme', 'web', ws2.base.revision);
    const rev = decodeRecord((await s.backend.get(revKey)) as Uint8Array) as {
      v: number;
      id: string;
      entries: [string, string][];
    };
    await s.backend.put(
      revKey,
      encodeRecord({
        ...rev,
        entries: [...rev.entries, ['planted.txt', id('x')]],
      })
    );
    const rRev = await reopenRead();
    await refused(
      rRev.fresh.workspaces.files(rRev.read, ws2.id),
      'invalid_record'
    );
    await refused(
      rRev.fresh.workspaces.read(rRev.read, ws2.id, {
        files: [{ path: 'planted.txt' }],
      }),
      'invalid_record'
    );
  });

  test('non-members get not_found before loading base revision and orphan index entries stay hidden', async () => {
    const reads: string[] = [];
    const backend = interceptBackend(new MemoryBackend(), {
      get: (key, next) => {
        reads.push(key);
        return next();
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

    // Orphan index entry for bob does not expose the workspace.
    await backend.put(
      indexKey('acme', 'web', bob.did, ws.id),
      encodeRecord({ v: 1, id: ws.id })
    );

    const cold = await first.reopen(backend);
    const b = await holder(cold, bob);
    const revReads = (): number =>
      reads.filter((k) => k.includes('/revision/')).length;
    const before = revReads();
    expect(
      (await cold.workspaces.list(await b.can('read'))).workspaces
    ).toEqual([]);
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
    expect(revReads()).toBe(before);

    const owner = await holder(cold, alice);
    await cold.workspaces.files(await owner.can('read'), ws.id);
    expect(revReads()).toBe(before + 1);
  });
});
