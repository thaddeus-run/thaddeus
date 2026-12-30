import { Identity } from '@thaddeus.run/identity';
import { FileBackend, MemoryBackend } from '@thaddeus.run/persist';
import { decodeRecord, encodeRecord } from '@thaddeus.run/store';
import { describe, expect, test } from 'bun:test';

import {
  APPEND_TRIES,
  checkpointKey,
  closeSession,
  createWorkspaceHandler,
  entryId,
  type JournalEntry,
  journalKey,
  WorkspaceClient,
  workspacePrefix,
} from '../src';
import {
  bytes,
  editor,
  HEAD_FILES,
  type Holder,
  holder,
  id,
  interceptBackend,
  migrated,
  put,
  refused,
  type Service,
  service,
  tempDir,
  type TestBackend,
  text,
} from './helpers';

async function fleet(
  count: number,
  backend: TestBackend = new MemoryBackend()
) {
  const first = await service({ backend });
  const alice = Identity.create();
  const bob = Identity.create();
  await migrated(first, [
    { who: alice, grants: editor() },
    { who: bob, grants: editor() },
  ]);
  const services = [first];
  for (let i = 1; i < count; i += 1) services.push(await first.reopen());
  return { services, alice, bob, backend };
}

async function journalOf(s: Service, ws: string): Promise<JournalEntry[]> {
  const keys = await s.backend.list(
    `${workspacePrefix('acme', 'web', ws)}journal/`
  );
  const entries: JournalEntry[] = [];
  for (const key of [...keys].sort()) {
    entries.push(
      decodeRecord((await s.backend.get(key)) as Uint8Array) as JournalEntry
    );
  }
  return entries;
}

const thrown = (run: Promise<unknown>): Promise<Error> =>
  run.then(
    () => new Error('nothing was thrown'),
    (error: unknown) => error as Error
  );

describe('multi-process coordination over a shared backend', () => {
  test('THA-83: a peer can revoke access or move the journal during a call', async () => {
    const {
      services: [peer],
      alice,
      backend,
    } = await fleet(1);
    let interrupt: (() => Promise<void>) | undefined;
    let onRetry: (() => Promise<void>) | undefined;
    const writer = await peer.reopen(
      interceptBackend(backend, {
        async get(key, next) {
          if (onRetry !== undefined && key.includes('/journal/')) {
            const close = onRetry;
            onRetry = undefined;
            await close();
          }
          return next();
        },
        async putIfAbsent(key, _, next) {
          if (
            interrupt !== undefined &&
            (key.startsWith('authority/publication/') ||
              /\/(journal|checkpoint)\//.test(key))
          ) {
            const race = interrupt;
            interrupt = undefined;
            await race();
          }
          return next();
        },
      })
    );
    const { workspaces } = writer;
    const owner = await holder(writer, alice);
    const edit = await owner.can('edit');
    const { id } = await workspaces.create(edit, { retry: 'open' });
    const save = { retry: 'draft', edits: [put('draft', 'first')] };
    const close = (actor: Holder) => async () => {
      await closeSession({
        tenant: 'acme',
        service: peer.identity.did,
        url: 'http://service.test/acme',
        fetch: createWorkspaceHandler(peer),
        actor: alice,
        target: { credential: actor.token },
      });
    };
    interrupt = close(owner);
    await refused(workspaces.write(edit, id, save), 'revoked');
    const fresh = await holder(writer, alice);
    const next = await fresh.can('edit');
    expect(await workspaces.write(next, id, save)).toMatchObject({
      seq: 1,
      retried: false,
    });
    interrupt = close(fresh);
    await refused(
      workspaces.checkpoint(next, id, { name: 'one', retry: 'one' }),
      'revoked'
    );
    const direct = await holder(writer, alice);
    const editAgain = await direct.can('edit');
    onRetry = close(direct);
    await refused(workspaces.write(editAgain, id, save), 'revoked');
    const retry = await holder(writer, alice);
    const client = new WorkspaceClient({
      url: 'http://service.test/acme',
      tenant: 'acme',
      repo: 'web',
      key: alice,
      token: retry.token,
      fetch: createWorkspaceHandler(writer),
    });
    expect(
      (await client.write(id, save.edits, { retry: save.retry })).retried
    ).toBe(true);
    onRetry = close(retry);
    await refused(
      client.write(id, [put('draft', 'other', null)], { retry: 'stale' }),
      'revoked'
    );
    const reader = await holder(writer, alice);
    const readClient = new WorkspaceClient({
      url: 'http://127.0.0.1/acme',
      tenant: 'acme',
      repo: 'web',
      key: alice,
      token: reader.token,
      fetch: createWorkspaceHandler(writer),
    });
    onRetry = close(reader);
    await refused(
      readClient.deliver({
        service: writer.identity.did,
        at: ['workspace', id, 0, null, 0],
        paths: ['draft'],
      }),
      'revoked'
    );
    expect(onRetry).toBeUndefined();
    const querier = await holder(writer, alice);
    const queryClient = new WorkspaceClient({
      url: 'http://127.0.0.1/acme',
      tenant: 'acme',
      repo: 'web',
      key: alice,
      token: querier.token,
      fetch: createWorkspaceHandler(writer),
    });
    onRetry = close(querier);
    await refused(
      queryClient.indexed(
        id,
        { kind: 'history', path: 'draft' },
        { version: '0'.repeat(64) }
      ),
      'revoked'
    );
    expect(onRetry).toBeUndefined();
    const other = await holder(peer, alice);
    const checkpoint = await holder(writer, alice);
    interrupt = async () => {
      await peer.workspaces.write(await other.can('edit'), id, {
        retry: 'next',
        edits: [put('draft', 'second')],
      });
    };
    await refused(
      workspaces.checkpoint(await checkpoint.can('edit'), id, {
        name: 'tip',
        retry: 'tip',
        expect: { seq: 1 },
      }),
      'stale_write'
    );
    const cold = await peer.reopen();
    const read = await (await holder(cold, alice)).can('read');
    expect((await cold.workspaces.checkpoints(read, id)).checkpoints).toEqual(
      []
    );
    const updater = await holder(writer, alice);
    const updateEdit = await updater.can('edit');
    const baseRetry = { expect: { seq: 2 }, retry: 'base-retry' };
    expect(
      await workspaces.updateBase(updateEdit, id, baseRetry)
    ).toMatchObject({ state: 'current', retried: false });
    onRetry = close(updater);
    await refused(workspaces.updateBase(updateEdit, id, baseRetry), 'revoked');
    expect(onRetry).toBeUndefined();
    const sharer = await holder(writer, alice);
    const peerSharer = await holder(peer, alice);
    interrupt = async () => {
      await peer.workspaces.share(await peerSharer.can('edit'), id, {
        expectedVersion: 0,
        members: [],
      });
      await close(sharer)();
    };
    await refused(
      workspaces.share(await sharer.can('edit'), id, {
        expectedVersion: 0,
        members: [],
      }),
      'revoked'
    );
    const burst = await holder(peer, alice);
    const burstEdit = await burst.can('edit');
    const burstIds = await Promise.all(
      Array.from({ length: APPEND_TRIES + 8 }, (_, i) =>
        peer.workspaces.create(burstEdit, { retry: `burst-${i}` })
      )
    );
    const saved = await Promise.all(
      burstIds.map(({ id: ws }, i) =>
        peer.workspaces.write(burstEdit, ws, {
          retry: `save-${i}`,
          edits: [put('draft', `v${i}`)],
        })
      )
    );
    expect(saved.every((r) => r.seq === 1 && !r.retried)).toBe(true);
  });

  test('THA-85: cached and restarted services refuse a gap before a later write', async () => {
    const {
      services: [reader, writer, appender],
      alice,
      backend,
    } = await fleet(3);
    const open = await holder(reader, alice);
    const other = await holder(writer, alice);
    const lagging = await holder(appender, alice);
    const { id } = await reader.workspaces.create(await open.can('edit'), {
      retry: 'create',
    });
    const save = (retry: string) => ({ retry, edits: [put('a', retry)] });
    const after = await reader.workspaces.write(
      await open.can('edit'),
      id,
      save('first')
    );
    await appender.workspaces.get(await lagging.can('read'), id, { after });
    const edit = await other.can('edit');
    await writer.workspaces.write(edit, id, save('second'));
    await writer.workspaces.write(edit, id, save('third'));
    const last = await writer.workspaces.write(edit, id, save('fourth'));
    const missing = journalKey('acme', 'web', id, 2);
    await backend.delete(missing);
    await backend.delete(journalKey('acme', 'web', id, 3));
    await refused(
      writer.workspaces.write(edit, id, { ...save('fifth'), expect: last }),
      'invalid_record'
    );
    await refused(
      reader.workspaces.sync(await open.can('read'), id, { after }),
      'invalid_record'
    );
    await refused(
      appender.workspaces.write(await lagging.can('edit'), id, {
        ...save('replacement'),
        expect: after,
      }),
      'invalid_record'
    );
    expect(await backend.get(missing)).toBeUndefined();
    const cold = await reader.reopen();
    const fresh = await holder(cold, alice);
    await refused(
      cold.workspaces.sync(await fresh.can('read'), id, { after }),
      'invalid_record'
    );
    const restarted = await reader.reopen();
    const agent = await holder(restarted, alice);
    await refused(
      restarted.workspaces.checkpoint(await agent.can('edit'), id, {
        expect: after,
        name: 'broken',
        retry: 'broken',
      }),
      'invalid_record'
    );
    expect(
      await backend.get(checkpointKey('acme', 'web', id, 1))
    ).toBeUndefined();
  });

  test('THA-85: revoking the owner during the journal check stops a base update', async () => {
    const {
      services: [one, two],
      alice,
      backend,
    } = await fleet(2);
    let checking = false;
    const service = await one.reopen(
      interceptBackend(backend, {
        async get(key, next) {
          if (checking && key === journalKey('acme', 'web', id, 1)) {
            checking = false;
            await closeSession({
              tenant: 'acme',
              service: one.authority.did,
              url: 'http://service.test/acme',
              fetch: createWorkspaceHandler(two),
              actor: alice,
              target: { credential: owner.token },
            });
          }
          return next();
        },
      })
    );
    const owner = await holder(service, alice);
    const edit = await owner.can('edit');
    const { id } = await service.workspaces.create(edit, { retry: 'open' });
    await service.workspaces.write(edit, id, {
      retry: 'first',
      edits: [put('a', 'one')],
    });
    checking = true;
    await refused(
      service.workspaces.updateBase(edit, id, {
        expect: { seq: 1 },
        retry: 'signal',
      }),
      'revoked'
    );
    expect(await backend.get(journalKey('acme', 'web', id, 2))).toBeUndefined();
  });

  test('THA-11: a shared edit on another node invalidates the owner’s boundary', async () => {
    const {
      services: [one, two],
      alice,
      bob,
    } = await fleet(2);
    const owner = await holder(one, alice);
    const member = await holder(two, bob);
    const edit = await owner.can('edit');
    const w = one.workspaces;
    const ws = await w.create(edit, { retry: 'open', base: { version: 1 } });
    await w.share(edit, ws.id, {
      expectedVersion: 0,
      members: [{ did: bob.did, scopes: ['edit'], paths: ['**'] }],
    });
    const signal = { expect: { seq: 0 }, retry: 'boundary' };
    const other = await member.can('edit');
    await refused(two.workspaces.updateBase(other, ws.id, signal), 'not_owner');
    await refused(
      w.updateBase(await owner.can('edit', ['src/**']), ws.id, signal),
      'scope_denied'
    );
    await refused(
      w.updateBase(edit, ws.id, signal, {
        storing: async () => {
          await two.workspaces.write(other, ws.id, {
            retry: 'winning-edit',
            expect: { seq: 0 },
            edits: [put('draft', 'pending')],
          });
        },
      }),
      'stale_write'
    );
    const read = await owner.can('read');
    expect(await w.get(read, ws.id)).toMatchObject({
      seq: 1,
      base: ws.base,
      changed: 1,
    });
    const request = { retry: 'fresh', expect: { seq: 1 } };
    const result = await w.updateBase(edit, ws.id, request);
    expect(result).toMatchObject({ state: 'advanced', to: { version: 3 } });
    await refused(
      w.updateBase(edit, ws.id, { ...request, expect: { seq: 2 } }),
      'retry_reused'
    );
    expect((await w.list(read)).workspaces[0].base).toEqual(result.to);
  });

  test('visibility, conflicting writes, member removal and membership CAS hold over FileBackend', async () => {
    const { dir, cleanup } = tempDir();
    try {
      const { services, alice, bob } = await fleet(2, new FileBackend(dir));
      const [one, two] = services as [Service, Service];
      const a1 = await holder(one, alice);
      const a2 = await holder(two, alice);
      const b2 = await holder(two, bob);
      const ws = await one.workspaces.create(await a1.can('edit'), {
        retry: 'ws',
      });

      // Cached second instance picks up writes from the first and builds on top.
      expect((await two.workspaces.get(await a2.can('read'), ws.id)).seq).toBe(
        0
      );
      await one.workspaces.write(await a1.can('edit'), ws.id, {
        retry: 'w1',
        edits: [{ kind: 'write', path: 'src/lib.rs', bytes: bytes('one\n') }],
      });
      const seen = await two.workspaces.read(await a2.can('read'), ws.id, {
        files: [{ path: 'src/lib.rs' }],
      });
      expect(seen.seq).toBe(1);
      expect(text(seen.files[0]?.bytes)).toBe('one\n');

      // Simultaneous conflicting writes to the same path: one commits, one is stale.
      const base = id('one\n');
      const race = await Promise.allSettled([
        one.workspaces.write(await a1.can('edit'), ws.id, {
          retry: 'race-1',
          edits: [
            {
              kind: 'write',
              path: 'src/lib.rs',
              bytes: bytes('first\n'),
              expect: base,
            },
          ],
        }),
        two.workspaces.write(await a2.can('edit'), ws.id, {
          retry: 'race-2',
          edits: [
            {
              kind: 'write',
              path: 'src/lib.rs',
              bytes: bytes('second\n'),
              expect: base,
            },
          ],
        }),
      ]);
      expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const lostWrite = race.find(
        (r) => r.status === 'rejected'
      ) as PromiseRejectedResult;
      expect(lostWrite.reason).toMatchObject({ code: 'stale_write' });
      const [r1, r2] = await Promise.all([
        one.workspaces.read(await a1.can('read'), ws.id, {
          files: [{ path: 'src/lib.rs' }],
        }),
        two.workspaces.read(await a2.can('read'), ws.id, {
          files: [{ path: 'src/lib.rs' }],
        }),
      ]);
      expect(text(r1.files[0]?.bytes)).toBe(text(r2.files[0]?.bytes));

      // Simultaneous membership updates: one wins, the other gets stale_members.
      const shareRace = await Promise.allSettled([
        one.workspaces.share(await a1.can('edit'), ws.id, {
          expectedVersion: 0,
          members: [{ did: bob.did, scopes: ['read', 'edit'], paths: ['**'] }],
        }),
        two.workspaces.share(await a2.can('edit'), ws.id, {
          expectedVersion: 0,
          members: [{ did: bob.did, scopes: ['read'], paths: ['**'] }],
        }),
      ]);
      expect(shareRace.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const lostShare = shareRace.find(
        (r) => r.status === 'rejected'
      ) as PromiseRejectedResult;
      expect(lostShare.reason).toMatchObject({
        code: 'stale_members',
        details: { version: 1 },
      });

      // Ensure bob has edit access on two, then remove him on one and verify two refuses him.
      await one.workspaces.share(await a1.can('edit'), ws.id, {
        expectedVersion: 1,
        members: [{ did: bob.did, scopes: ['read', 'edit'], paths: ['**'] }],
      });
      await two.workspaces.write(await b2.can('edit'), ws.id, {
        retry: 'b1',
        edits: [
          { kind: 'write', path: 'b.txt', bytes: bytes('b\n'), expect: null },
        ],
      });
      await one.workspaces.share(await a1.can('edit'), ws.id, {
        expectedVersion: 2,
        members: [],
      });
      await refused(
        two.workspaces.read(await b2.can('read'), ws.id, {
          files: [{ path: 'b.txt' }],
        }),
        'not_found'
      );
      await refused(
        two.workspaces.write(await b2.can('edit'), ws.id, {
          retry: 'b2',
          edits: [
            {
              kind: 'write',
              path: 'b.txt',
              bytes: bytes('c\n'),
              expect: id('b\n'),
            },
          ],
        }),
        'not_found'
      );
    } finally {
      cleanup();
    }
  });

  test('many processes writing distinct paths all commit sequentially and fold identically', async () => {
    const { services, alice } = await fleet(6);
    const holders = await Promise.all(services.map((s) => holder(s, alice)));
    const first = services[0];
    const ws = await first.workspaces.create(await holders[0].can('edit'), {
      retry: 'ws',
    });
    const writes = 4;
    const persist = async (i: number, n: number) => {
      const svc = services[i];
      const h = holders[i];
      for (;;) {
        try {
          return await svc.workspaces.write(await h.can('edit'), ws.id, {
            retry: `p${i}-w${n}`,
            edits: [
              {
                kind: 'write',
                path: `work/p${i}/f${n}.txt`,
                bytes: bytes(`p${i}-${n}\n`),
              },
            ],
          });
        } catch (error) {
          if ((error as { code?: string }).code !== 'conflict') throw error;
        }
      }
    };
    const results = await Promise.all(
      services.flatMap((_, i) =>
        Array.from({ length: writes }, (__, n) => persist(i, n))
      )
    );
    const total = services.length * writes;
    expect(results.map((r) => r.seq).sort((a, b) => a - b)).toEqual(
      Array.from({ length: total }, (_, i) => i + 1)
    );
    const journal = await journalOf(first, ws.id);
    for (let i = 1; i < journal.length; i += 1) {
      expect(journal[i]?.previous).toBe(journal[i - 1]?.id);
    }
    expect(new Set(journal.map((e) => e.retry.id)).size).toBe(total);

    const fresh = await first.reopen();
    const reader = await holder(fresh, alice);
    expect(
      (await fresh.workspaces.changes(await reader.can('read'), ws.id)).changes
    ).toHaveLength(total);
    expect(
      (await fresh.workspaces.get(await reader.can('read'), ws.id)).head
    ).toBe(journal.at(-1)?.id as string);
  });

  test('autosave batch order holds across processes, restarts and concurrent sends, and each key counts its own (THA-153)', async () => {
    const { dir, cleanup } = tempDir();
    try {
      const { services, alice, bob } = await fleet(2, new FileBackend(dir));
      const [one, two] = services as [Service, Service];
      const a1 = await holder(one, alice);
      const a2 = await holder(two, alice);
      const ws = await one.workspaces.create(await a1.can('edit'), {
        retry: 'ws',
      });
      const save = async (
        s: Service,
        h: Holder,
        retry: string,
        at: number,
        seq: number
      ) =>
        s.workspaces.write(await h.can('edit'), ws.id, {
          retry,
          expect: { seq: at },
          batch: { client: 'tab', seq },
          edits: [{ kind: 'write', path: 'a.txt', bytes: bytes(retry) }],
        });

      await save(one, a1, 't1', 0, 1);
      const t2 = await save(one, a1, 't2', 1, 2);
      // A process that never served the workspace reads the order from the
      // journal.
      for (const seq of [2, 4]) {
        expect(
          (await refused(save(two, a2, `x${seq}`, 2, seq), 'batch_sequence'))
            .details
        ).toEqual({ expected: 3, received: seq });
      }

      // One batch sent to both processes at once commits once.
      const twice = await Promise.all([
        save(one, a1, 't3', 2, 3),
        save(two, a2, 't3', 2, 3),
      ]);
      expect(twice.filter((r) => !r.retried)).toHaveLength(1);
      expect(twice[0].entry).toBe(twice[1].entry);
      // Two sends of one number under different retry ids: one commits.
      const clash = await Promise.allSettled([
        save(one, a1, 't4-one', 3, 4),
        save(two, a2, 't4-two', 3, 4),
      ]);
      expect(clash.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(
        (clash.find((r) => r.status === 'rejected') as PromiseRejectedResult)
          .reason
      ).toMatchObject({
        code: 'batch_sequence',
        details: { expected: 5, received: 4 },
      });

      // After a restart a lost response still replays, and the run goes on.
      const three = await one.reopen();
      const a3 = await holder(three, alice);
      expect(await save(three, a3, 't2', 1, 2)).toEqual({
        ...t2,
        retried: true,
      });
      await refused(save(three, a3, 't6', 4, 6), 'batch_sequence');
      expect((await save(three, a3, 't5', 4, 5)).seq).toBe(5);

      // A second key runs its own count under the same client label, and
      // its write makes the first key's next batch stale without using up
      // that batch's number.
      await three.workspaces.share(await a3.can('edit'), ws.id, {
        expectedVersion: 0,
        members: [{ did: bob.did, scopes: ['read', 'edit'], paths: ['**'] }],
      });
      const b2 = await holder(two, bob);
      expect((await save(two, b2, 'bob-1', 5, 1)).seq).toBe(6);
      await refused(save(three, a3, 't6', 5, 6), 'stale_write');
      expect((await save(three, a3, 't6', 6, 6)).seq).toBe(7);

      const journal = await journalOf(three, ws.id);
      expect(
        journal.map((e) => [
          e.actor.subject === bob.did ? 'bob' : 'alice',
          e.batch?.seq,
        ])
      ).toEqual([
        ['alice', 1],
        ['alice', 2],
        ['alice', 3],
        ['alice', 4],
        ['alice', 5],
        ['bob', 1],
        ['alice', 6],
      ]);

      // A stored entry whose batch skips a number is refused on fold, even
      // with its id hashed again.
      const { id: _, ...last } = journal.at(-1) as JournalEntry;
      const forged = { ...last, batch: { client: 'tab', seq: 8 } };
      await three.backend.put(
        journalKey('acme', 'web', ws.id, 7),
        encodeRecord({ ...forged, id: entryId(forged) })
      );
      const four = await one.reopen();
      await refused(
        four.workspaces.get(
          await (await holder(four, alice)).can('read'),
          ws.id
        ),
        'invalid_record'
      );
    } finally {
      cleanup();
    }
  });
});

describe('commit-point faults, index repair and race recovery', () => {
  test('a fault before publication leaves the workspace unchanged and a committed save recovers once', async () => {
    let fault: { match: RegExp; after: boolean } | null = null;
    const backend = interceptBackend(new MemoryBackend(), {
      putIfAbsent: async (key, _val, next) => {
        if (fault === null || !fault.match.test(key)) return next();
        const armed = fault;
        fault = null;
        if (armed.after) await next();
        throw new Error('storage dropped');
      },
    });
    const s = await service({ backend });
    const alice = Identity.create();
    await migrated(s, [{ who: alice, grants: editor() }]);
    const a = await holder(s, alice);
    const ws = await s.workspaces.create(await a.can('edit'), { retry: 'ws' });

    const preFail = {
      retry: 'before-commit',
      batch: { client: 'editor', seq: 1 },
      expect: { seq: 0 },
      edits: [
        { kind: 'write' as const, path: 'a.txt', bytes: bytes('a\n') },
        { kind: 'delete' as const, path: 'src/util.rs' },
      ],
    };
    fault = { match: /^authority\/publication\//, after: false };
    expect(
      (await thrown(s.workspaces.write(await a.can('edit'), ws.id, preFail)))
        .message
    ).toBe('storage dropped');
    expect(await s.workspaces.get(await a.can('read'), ws.id)).toMatchObject({
      seq: 0,
      changed: 0,
      head: null,
    });
    expect(
      (await s.workspaces.write(await a.can('edit'), ws.id, preFail)).seq
    ).toBe(1);

    const lostAck = {
      retry: 'after-commit',
      batch: { client: 'editor', seq: 2 },
      expect: { seq: 1 },
      edits: [{ kind: 'write' as const, path: 'b.txt', bytes: bytes('b\n') }],
    };
    fault = { match: /\/journal\//, after: true };
    expect(
      (await thrown(s.workspaces.write(await a.can('edit'), ws.id, lostAck)))
        .message
    ).toBe('storage dropped');
    const seen = await s.workspaces.read(await a.can('read'), ws.id, {
      files: [{ path: 'b.txt' }],
    });
    expect(seen.seq).toBe(2);
    expect(text(seen.files[0]?.bytes)).toBe('b\n');
    expect(
      await s.workspaces.write(await a.can('edit'), ws.id, lostAck)
    ).toMatchObject({
      seq: 2,
      retried: true,
    });
    const interrupted = {
      retry: 'interrupted',
      edits: [put('c.txt', 'recovered')],
    };
    fault = { match: /\/journal\//, after: false };
    expect(
      (
        await thrown(
          s.workspaces.write(await a.can('edit'), ws.id, interrupted)
        )
      ).message
    ).toBe('storage dropped');
    const cold = await s.reopen();
    const edit = await (await holder(cold, alice)).can('edit');
    expect(await cold.workspaces.write(edit, ws.id, interrupted)).toMatchObject(
      { seq: 3, retried: true }
    );
    expect(await journalOf(s, ws.id)).toHaveLength(3);
  });

  test('partial create/share index writes repair on retry and late deletes do not hide re-added members', async () => {
    let failMetaAfter = false;
    let failIndexPut = false;
    let duringIndexPut: (() => Promise<void>) | null = null;
    let holdDelete = false;
    let releaseDelete = (): void => {};
    let markDeleteArrived = (): void => {};
    const deleteHeld = new Promise<void>((r) => {
      releaseDelete = r;
    });
    const deleteArrived = new Promise<void>((r) => {
      markDeleteArrived = r;
    });

    const backend = interceptBackend(new MemoryBackend(), {
      putIfAbsent: async (key, _val, next) => {
        if (failMetaAfter && /\/workspace\/[0-9a-f]{32}\/meta$/.test(key)) {
          failMetaAfter = false;
          await next();
          throw new Error('storage dropped');
        }
        return next();
      },
      put: async (key, _val, next) => {
        if (failIndexPut && key.includes('/workspace-of/'))
          throw new Error('storage dropped');
        if (duringIndexPut !== null && key.includes('/workspace-of/')) {
          const run = duringIndexPut;
          duringIndexPut = null;
          await run();
        }
        return next();
      },
      delete: async (key, next) => {
        if (holdDelete && key.includes('/workspace-of/')) {
          markDeleteArrived();
          await deleteHeld;
        }
        return next();
      },
    });
    const { services, alice, bob } = await fleet(2, backend);
    const [one, two] = services as [Service, Service];
    const a1 = await holder(one, alice);
    const a2 = await holder(two, alice);
    const b1 = await holder(one, bob);
    const b2 = await holder(two, bob);

    // Lost create after meta: list empty until retry repairs index.
    failMetaAfter = true;
    expect(
      (
        await thrown(
          one.workspaces.create(await a1.can('edit'), {
            retry: 'ws',
            name: 'n',
          })
        )
      ).message
    ).toBe('storage dropped');
    expect(
      (await one.workspaces.list(await a1.can('read'))).workspaces
    ).toEqual([]);
    const ws = await one.workspaces.create(await a1.can('edit'), {
      retry: 'ws',
      name: 'n',
    });
    expect(
      (await one.workspaces.list(await a1.can('read'))).workspaces.map(
        (w) => w.id
      )
    ).toEqual([ws.id]);

    // Share with failed index put: bob can get, list empty until retry repairs index.
    const addBob = {
      expectedVersion: 0,
      members: [{ did: bob.did, scopes: ['read' as const], paths: ['**'] }],
    };
    failIndexPut = true;
    expect(
      (await thrown(one.workspaces.share(await a1.can('edit'), ws.id, addBob)))
        .message
    ).toBe('storage dropped');
    failIndexPut = false;
    expect((await one.workspaces.get(await b1.can('read'), ws.id)).shared).toBe(
      true
    );
    expect(
      (await one.workspaces.list(await b1.can('read'))).workspaces
    ).toEqual([]);
    const shared = await one.workspaces.share(
      await a1.can('edit'),
      ws.id,
      addBob
    );
    expect(shared.version).toBe(1);
    expect(
      (await one.workspaces.list(await b1.can('read'))).workspaces.map(
        (w) => w.id
      )
    ).toEqual([ws.id]);

    // Late index delete from removal racing re-add does not hide workspace.
    holdDelete = true;
    const removing = one.workspaces.share(await a1.can('edit'), ws.id, {
      expectedVersion: 1,
      members: [],
    });
    try {
      await Promise.race([deleteArrived, removing]);
      await two.workspaces.share(await a2.can('edit'), ws.id, {
        expectedVersion: 2,
        members: addBob.members,
      });
    } finally {
      holdDelete = false;
      releaseDelete();
    }
    expect(await removing).toMatchObject({ version: 2, members: [] });
    expect(
      (await two.workspaces.list(await b2.can('read'))).workspaces.map(
        (w) => w.id
      )
    ).toEqual([ws.id]);

    // Retrying share while another process advances membership still returns the matched version.
    duringIndexPut = async () => {
      await two.workspaces.share(await a2.can('edit'), ws.id, {
        expectedVersion: 3,
        members: [],
      });
      expect(
        (await one.workspaces.members(await a1.can('read'), ws.id)).version
      ).toBe(4);
    };
    const replayed = await one.workspaces.share(await a1.can('edit'), ws.id, {
      expectedVersion: 2,
      members: addBob.members,
    });
    expect(duringIndexPut).toBeNull();
    expect(replayed.version).toBe(3);
  });

  test('losing APPEND_TRIES journal races refuses with conflict and succeeds once quiet', async () => {
    const inner = new MemoryBackend();
    let losing = false;
    let lost = 0;
    let other!: Service;
    let otherEdit!: () => ReturnType<Awaited<ReturnType<typeof holder>>['can']>;
    let wsId = '';
    const backend = interceptBackend(inner, {
      putIfAbsent: async (key, _val, next) => {
        if (!losing || !key.startsWith('authority/publication/')) return next();
        lost += 1;
        await other.workspaces.write(await otherEdit(), wsId, {
          retry: `other-${lost}`,
          edits: [
            { kind: 'write', path: `other/${lost}.txt`, bytes: bytes('x') },
          ],
        });
        return next();
      },
    });
    const s = await service({ backend });
    const alice = Identity.create();
    await migrated(s, [{ who: alice, grants: editor() }]);
    const a = await holder(s, alice);
    other = await s.reopen(inner);
    const o = await holder(other, alice);
    otherEdit = () => o.can('edit');
    wsId = (await s.workspaces.create(await a.can('edit'), { retry: 'ws' })).id;

    losing = true;
    await refused(
      s.workspaces.write(await a.can('edit'), wsId, {
        retry: 'mine',
        edits: [{ kind: 'write', path: 'mine.txt', bytes: bytes('m') }],
      }),
      'conflict'
    );
    losing = false;
    expect(lost).toBe(APPEND_TRIES);
    expect(await journalOf(s, wsId)).toHaveLength(APPEND_TRIES);
    const done = await s.workspaces.write(await a.can('edit'), wsId, {
      retry: 'mine',
      edits: [{ kind: 'write', path: 'mine.txt', bytes: bytes('m') }],
    });
    expect(done.seq).toBe(APPEND_TRIES + 1);
  });

  test('concurrent commit during sealing restarts as stale_write and caller buffer mutation is isolated', async () => {
    const inner = new MemoryBackend();
    let duringFacts: (() => Promise<void>) | null = null;
    let onContentGet = (): void => {};
    const backend = interceptBackend(inner, {
      put: async (key, _val, next) => {
        if (duringFacts !== null && key.includes('/content-facts/')) {
          const run = duringFacts;
          duringFacts = null;
          await run();
        }
        return next();
      },
      get: (key, next) => {
        if (key.includes('/content/')) onContentGet();
        return next();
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

    // Caller mutating its Uint8Array mid-write cannot corrupt sealed content.
    const mine = bytes('what was sent\n');
    onContentGet = () => mine.fill(0x78);
    const wrote = await one.workspaces.write(await a.can('edit'), ws.id, {
      retry: 'buf',
      edits: [{ kind: 'write', path: 'sent.txt', bytes: mine }],
    });
    onContentGet = () => {};
    expect(wrote.files).toEqual([
      { path: 'sent.txt', contentId: id('what was sent\n') },
    ]);
    const readBack = await one.workspaces.read(await a.can('read'), ws.id, {
      files: [{ path: 'sent.txt' }],
    });
    expect(text(readBack.files[0]?.bytes)).toBe('what was sent\n');

    // Commit landing while another write seals facts forces restart and stale_write.
    await one.workspaces.share(await a.can('edit'), ws.id, {
      expectedVersion: 0,
      members: [{ did: bob.did, scopes: ['read', 'edit'], paths: ['**'] }],
    });
    const base = id(HEAD_FILES['src/lib.rs']);
    const aRead = await a.can('read');
    const bEdit = await b.can('edit', ['src/lib.rs']);
    duringFacts = async () => {
      await two.workspaces.write(bEdit, ws.id, {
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
      expect((await one.workspaces.get(aRead, ws.id)).seq).toBe(2);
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
      seq: 2,
      conflicts: [
        { path: 'src/lib.rs', expected: base, actual: id('by bob\n') },
      ],
    });
    expect(
      text(
        (
          await one.workspaces.read(aRead, ws.id, {
            files: [{ path: 'src/lib.rs' }],
          })
        ).files[0]?.bytes
      )
    ).toBe('by bob\n');
  });
});
