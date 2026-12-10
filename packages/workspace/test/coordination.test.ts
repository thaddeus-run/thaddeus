import { Identity } from '@thaddeus.run/identity';
import { MemoryBackend } from '@thaddeus.run/persist';
import { address, decodeRecord } from '@thaddeus.run/store';
import { describe, expect, test } from 'bun:test';

import {
  APPEND_TRIES,
  type JournalEntry,
  type WorkspaceMember,
  workspacePrefix,
} from '../src';
import {
  bytes,
  editor,
  HEAD_FILES,
  holder,
  migrated,
  refused,
  type Service,
  service,
  text,
} from './helpers';

const id = (content: string): string => address(bytes(content));

// Several services over one backend, which is what separate processes look
// like to it: each has its own caches, and only the backend is shared.
async function fleet(count: number, backend = new MemoryBackend()) {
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

const journalOf = async (
  s: Service,
  workspace: string
): Promise<JournalEntry[]> => {
  const keys = await s.backend.list(
    `${workspacePrefix('acme', 'web', workspace)}journal/`
  );
  const entries: JournalEntry[] = [];
  for (const key of [...keys].sort()) {
    entries.push(
      decodeRecord((await s.backend.get(key)) as Uint8Array) as JournalEntry
    );
  }
  return entries;
};

describe('several processes over one backend', () => {
  test('a process with the workspace cached reads what another wrote since', async () => {
    const { services, alice } = await fleet(2);
    const [one, two] = services as [Service, Service];
    const a1 = await holder(one, alice);
    const a2 = await holder(two, alice);
    const ws = await one.workspaces.create(await a1.can('edit'), {
      retry: 'ws',
    });
    // The second process learns of the workspace and caches it.
    expect((await two.workspaces.get(await a2.can('read'), ws.id)).seq).toBe(0);
    await one.workspaces.write(await a1.can('edit'), ws.id, {
      retry: 'w1',
      edits: [{ kind: 'write', path: 'src/lib.rs', bytes: bytes('one\n') }],
    });
    const seen = await two.workspaces.read(await a2.can('read'), ws.id, {
      files: [{ path: 'src/lib.rs' }],
    });
    expect(seen.seq).toBe(1);
    expect(text(seen.files[0]?.bytes)).toBe('one\n');
    // And the first reads what the second writes on top.
    await two.workspaces.write(await a2.can('edit'), ws.id, {
      retry: 'w2',
      edits: [
        {
          kind: 'write',
          path: 'src/lib.rs',
          bytes: bytes('two\n'),
          expect: id('one\n'),
        },
      ],
    });
    const back = await one.workspaces.read(await a1.can('read'), ws.id, {
      files: [{ path: 'src/lib.rs' }],
    });
    expect(text(back.files[0]?.bytes)).toBe('two\n');
    expect(back.seq).toBe(2);
  });

  test('of two processes writing one path at once, one commits and the other is refused as stale', async () => {
    const { services, alice } = await fleet(2);
    const [one, two] = services as [Service, Service];
    const a1 = await holder(one, alice);
    const a2 = await holder(two, alice);
    const ws = await one.workspaces.create(await a1.can('edit'), {
      retry: 'ws',
    });
    const base = id(HEAD_FILES['src/lib.rs']);
    const attempt = async (s: Service, a: typeof a1, body: string) =>
      s.workspaces.write(await a.can('edit'), ws.id, {
        retry: `write-${body.trim()}`,
        edits: [
          {
            kind: 'write',
            path: 'src/lib.rs',
            bytes: bytes(body),
            expect: base,
          },
        ],
      });
    const results = await Promise.allSettled([
      attempt(one, a1, 'first\n'),
      attempt(two, a2, 'second\n'),
    ]);
    const won = results.filter((r) => r.status === 'fulfilled');
    const lost = results.filter((r) => r.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0].reason).toMatchObject({
      code: 'stale_write',
    });
    const journal = await journalOf(one, ws.id);
    expect(journal.map((e) => e.seq)).toEqual([1]);
    // Both processes agree on what the path holds.
    const reads = await Promise.all(
      [[one, a1] as const, [two, a2] as const].map(async ([s, a]) =>
        text(
          (
            await s.workspaces.read(await a.can('read'), ws.id, {
              files: [{ path: 'src/lib.rs' }],
            })
          ).files[0]?.bytes
        )
      )
    );
    expect(reads[0]).toBe(reads[1]);
    expect(id(reads[0])).toBe(journal[0]?.changes[0]?.after as string);
  });

  test('many processes writing different paths all commit, at one sequence each', async () => {
    const { services, alice } = await fleet(6);
    const holders = await Promise.all(services.map((s) => holder(s, alice)));
    const first = services[0];
    const ws = await first.workspaces.create(await holders[0].can('edit'), {
      retry: 'ws',
    });
    const writes = 4;
    // What a client does: on `conflict` it sends the same request again
    // with the same retry id, which can never commit twice.
    const persist = async (i: number, n: number) => {
      const s = services[i];
      for (;;) {
        try {
          return await s.workspaces.write(await holders[i].can('edit'), ws.id, {
            retry: `p${i}-w${n}`,
            edits: [
              {
                kind: 'write',
                path: `work/p${i}/f${n}.txt`,
                bytes: bytes(`process ${i} write ${n}\n`),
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
    expect(journal.map((e) => e.seq)).toEqual(
      Array.from({ length: total }, (_, i) => i + 1)
    );
    // Each entry names the one before it, and each retry id commits once.
    for (let i = 1; i < journal.length; i += 1) {
      expect(journal[i]?.previous).toBe(journal[i - 1]?.id);
    }
    expect(new Set(journal.map((e) => e.retry.id)).size).toBe(total);
    // A process that never saw the workspace folds the same state.
    const fresh = await first.reopen();
    const reader = await holder(fresh, alice);
    const listed = await fresh.workspaces.changes(
      await reader.can('read'),
      ws.id
    );
    expect(listed.seq).toBe(total);
    expect(listed.changes).toHaveLength(total);
    const status = await fresh.workspaces.get(await reader.can('read'), ws.id);
    expect(status.head).toBe(journal.at(-1)?.id as string);
  });

  test('a member removed in one process is refused by another on its next call', async () => {
    const { services, alice, bob } = await fleet(2);
    const [one, two] = services as [Service, Service];
    const a1 = await holder(one, alice);
    const b2 = await holder(two, bob);
    const ws = await one.workspaces.create(await a1.can('edit'), {
      retry: 'ws',
    });
    const member: WorkspaceMember = {
      did: bob.did,
      scopes: ['read', 'edit'],
      paths: ['**'],
    };
    await one.workspaces.share(await a1.can('edit'), ws.id, {
      expectedVersion: 0,
      members: [member],
    });
    // bob works through the second process, which caches the membership.
    await two.workspaces.write(await b2.can('edit'), ws.id, {
      retry: 'b1',
      edits: [
        { kind: 'write', path: 'b.txt', bytes: bytes('b\n'), expect: null },
      ],
    });
    await one.workspaces.share(await a1.can('edit'), ws.id, {
      expectedVersion: 1,
      members: [],
    });
    await refused(
      two.workspaces.write(await b2.can('edit'), ws.id, {
        retry: 'b2',
        edits: [
          {
            kind: 'write',
            path: 'b.txt',
            bytes: bytes('again\n'),
            expect: id('b\n'),
          },
        ],
      }),
      'not_found'
    );
    await refused(
      two.workspaces.read(await b2.can('read'), ws.id, {
        files: [{ path: 'b.txt' }],
      }),
      'not_found'
    );
  });

  test('two owners’ processes changing membership at once: one wins, the other is stale', async () => {
    const { services, alice, bob } = await fleet(2);
    const [one, two] = services as [Service, Service];
    const a1 = await holder(one, alice);
    const a2 = await holder(two, alice);
    const ws = await one.workspaces.create(await a1.can('edit'), {
      retry: 'ws',
    });
    await two.workspaces.get(await a2.can('read'), ws.id);
    const share = async (
      s: Service,
      a: typeof a1,
      scopes: ('read' | 'edit')[]
    ) =>
      s.workspaces.share(await a.can('edit'), ws.id, {
        expectedVersion: 0,
        members: [{ did: bob.did, scopes, paths: ['**'] }],
      });
    const results = await Promise.allSettled([
      share(one, a1, ['read']),
      share(two, a2, ['edit']),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lost = results.find((r) => r.status === 'rejected');
    expect((lost as PromiseRejectedResult).reason).toMatchObject({
      code: 'stale_members',
      details: { version: 1 },
    });
    const seen = await Promise.all([
      one.workspaces.members(await a1.can('read'), ws.id),
      two.workspaces.members(await a2.can('read'), ws.id),
    ]);
    expect(seen[0]).toEqual(seen[1]);
    expect(seen[0]?.version).toBe(1);
  });
});

// A backend that fails one chosen create: before making it, or after, so
// the write happened and its answer was lost.
function faulty(inner: MemoryBackend) {
  let fault: { match: RegExp; after: boolean } | null = null;
  const backend = new Proxy(inner, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== 'function') return value;
      const call = (...args: unknown[]) =>
        (value as (...a: unknown[]) => unknown).apply(target, args);
      if (prop !== 'putIfAbsent') return call;
      return async (...args: unknown[]) => {
        const armed = fault;
        if (armed === null || !armed.match.test(String(args[0]))) {
          return call(...args);
        }
        fault = null;
        if (armed.after) await call(...args);
        throw new Error('the connection to storage dropped');
      };
    },
  });
  return {
    backend,
    failNext: (match: RegExp, after: boolean) => {
      fault = { match, after };
    },
  };
}

// What `run` threw, which a storage fault makes a plain error.
const thrown = (run: Promise<unknown>): Promise<Error> =>
  run.then(
    () => new Error('nothing was thrown'),
    (error: unknown) => error as Error
  );

describe('faults at the commit point', () => {
  test('a journal create whose answer is lost has committed, and the retry answers from it', async () => {
    const { backend, failNext } = faulty(new MemoryBackend());
    const s = await service({ backend });
    const alice = Identity.create();
    await migrated(s, [{ who: alice, grants: editor() }]);
    const a = await holder(s, alice);
    const ws = await s.workspaces.create(await a.can('edit'), { retry: 'ws' });
    const input = {
      retry: 'lost',
      edits: [{ kind: 'write' as const, path: 'a.txt', bytes: bytes('a\n') }],
    };
    failNext(/\/journal\//, true);
    expect(
      (await thrown(s.workspaces.write(await a.can('edit'), ws.id, input)))
        .message
    ).toBe('the connection to storage dropped');
    // The entry exists, so the write is there for every reader.
    const seen = await s.workspaces.read(await a.can('read'), ws.id, {
      files: [{ path: 'a.txt' }],
    });
    expect(seen.seq).toBe(1);
    expect(text(seen.files[0]?.bytes)).toBe('a\n');
    const retried = await s.workspaces.write(await a.can('edit'), ws.id, input);
    expect(retried).toMatchObject({ seq: 1, retried: true });
    expect(await journalOf(s, ws.id)).toHaveLength(1);
  });

  test('a journal create that never happened leaves the workspace as it was, and the retry commits', async () => {
    const { backend, failNext } = faulty(new MemoryBackend());
    const s = await service({ backend });
    const alice = Identity.create();
    await migrated(s, [{ who: alice, grants: editor() }]);
    const a = await holder(s, alice);
    const ws = await s.workspaces.create(await a.can('edit'), { retry: 'ws' });
    const input = {
      retry: 'failed',
      edits: [
        { kind: 'write' as const, path: 'a.txt', bytes: bytes('a\n') },
        { kind: 'delete' as const, path: 'src/util.rs' },
      ],
    };
    failNext(/\/journal\//, false);
    expect(
      (await thrown(s.workspaces.write(await a.can('edit'), ws.id, input)))
        .message
    ).toBe('the connection to storage dropped');
    const status = await s.workspaces.get(await a.can('read'), ws.id);
    expect(status).toMatchObject({ seq: 0, changed: 0, head: null });
    expect(
      (await s.workspaces.files(await a.can('read'), ws.id)).entries.map(
        (e) => e.path
      )
    ).toEqual(Object.keys(HEAD_FILES));
    const done = await s.workspaces.write(await a.can('edit'), ws.id, input);
    expect(done).toMatchObject({ seq: 1, retried: false });
    expect(done.changed).toHaveLength(2);
  });

  test('a create whose answer is lost made the workspace, and the retry returns it', async () => {
    const { backend, failNext } = faulty(new MemoryBackend());
    const s = await service({ backend });
    const alice = Identity.create();
    await migrated(s, [{ who: alice, grants: editor() }]);
    const a = await holder(s, alice);
    failNext(/\/workspace\/[0-9a-f]{32}\/meta$/, true);
    expect(
      (
        await thrown(
          s.workspaces.create(await a.can('edit'), { retry: 'ws', name: 'n' })
        )
      ).message
    ).toBe('the connection to storage dropped');
    // The index entries were never written, so a listing does not show it
    // until the retry writes them.
    expect((await s.workspaces.list(await a.can('read'))).workspaces).toEqual(
      []
    );
    const ws = await s.workspaces.create(await a.can('edit'), {
      retry: 'ws',
      name: 'n',
    });
    expect(
      (await s.workspaces.list(await a.can('read'))).workspaces.map((w) => w.id)
    ).toEqual([ws.id]);
    expect(
      await backend.list(`${workspacePrefix('acme', 'web', ws.id)}meta`)
    ).toHaveLength(1);
  });

  test('a share whose index write failed is repaired by sending it again', async () => {
    const inner = new MemoryBackend();
    let failing = false;
    const backend = new Proxy(inner, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== 'function') return value;
        const call = (...args: unknown[]) =>
          (value as (...a: unknown[]) => unknown).apply(target, args);
        if (prop !== 'put') return call;
        return (...args: unknown[]) => {
          if (failing && String(args[0]).includes('/workspace-of/')) {
            return Promise.reject(
              new Error('the connection to storage dropped')
            );
          }
          return call(...args);
        };
      },
    });
    const s = await service({ backend });
    const alice = Identity.create();
    const bob = Identity.create();
    await migrated(s, [
      { who: alice, grants: editor() },
      { who: bob, grants: editor() },
    ]);
    const a = await holder(s, alice);
    const b = await holder(s, bob);
    const ws = await s.workspaces.create(await a.can('edit'), { retry: 'ws' });
    const share = async () =>
      s.workspaces.share(await a.can('edit'), ws.id, {
        expectedVersion: 0,
        members: [{ did: bob.did, scopes: ['read'], paths: ['**'] }],
      });
    failing = true;
    expect((await thrown(share())).message).toBe(
      'the connection to storage dropped'
    );
    failing = false;
    // The membership committed, so bob reaches the workspace by its id, but
    // his list does not show it yet.
    expect((await s.workspaces.get(await b.can('read'), ws.id)).shared).toBe(
      true
    );
    expect((await s.workspaces.list(await b.can('read'))).workspaces).toEqual(
      []
    );
    // The same change sent again writes the index entry.
    expect((await share()).version).toBe(1);
    expect(
      (await s.workspaces.list(await b.can('read'))).workspaces.map((w) => w.id)
    ).toEqual([ws.id]);
  });

  test('a late index delete does not hide a workspace from a member who was added again', async () => {
    // A backend that holds back deletes of index entries until told.
    const inner = new MemoryBackend();
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let waiting = (): void => {};
    const arrived = new Promise<void>((resolve) => {
      waiting = resolve;
    });
    let holding = false;
    const backend = new Proxy(inner, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== 'function') return value;
        const call = (...args: unknown[]) =>
          (value as (...a: unknown[]) => unknown).apply(target, args);
        if (prop !== 'delete') return call;
        return async (...args: unknown[]) => {
          if (holding && String(args[0]).includes('/workspace-of/')) {
            waiting();
            await held;
          }
          return call(...args);
        };
      },
    });
    const { services, alice, bob } = await fleet(2, backend);
    const [one, two] = services as [Service, Service];
    const a1 = await holder(one, alice);
    const a2 = await holder(two, alice);
    const b2 = await holder(two, bob);
    const ws = await one.workspaces.create(await a1.can('edit'), {
      retry: 'ws',
    });
    const withBob = [
      { did: bob.did, scopes: ['read' as const], paths: ['**'] },
    ];
    await one.workspaces.share(await a1.can('edit'), ws.id, {
      expectedVersion: 0,
      members: withBob,
    });
    // Process one removes bob. The removal commits, and its index delete is
    // still on its way when process two adds bob again.
    holding = true;
    const removing = one.workspaces.share(await a1.can('edit'), ws.id, {
      expectedVersion: 1,
      members: [],
    });
    // Whatever happens next, the held delete is let go, so the removal
    // settles and a failure here is the one that is reported.
    try {
      await Promise.race([arrived, removing]);
      await two.workspaces.share(await a2.can('edit'), ws.id, {
        expectedVersion: 2,
        members: withBob,
      });
    } finally {
      release();
    }
    // The removal answers what it committed, not what came after it.
    expect(await removing).toMatchObject({ version: 2, members: [] });
    // Bob is a member, and his listing shows the workspace, on both.
    const b1 = await holder(one, bob);
    for (const [s, b] of [
      [two, b2],
      [one, b1],
    ] as const) {
      expect(
        (await s.workspaces.list(await b.can('read'))).workspaces.map(
          (w) => w.id
        )
      ).toEqual([ws.id]);
    }
  });

  test('a share sent again answers what it matched, also when a newer change is read while it repairs the index', async () => {
    // While the retry writes its index entries, another process changes the
    // membership and this process reads that change.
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
          if (during !== null && String(args[0]).includes('/workspace-of/')) {
            const run = during;
            during = null;
            await run();
          }
          return call(...args);
        };
      },
    });
    const { services, alice, bob } = await fleet(2, backend);
    const [one, two] = services as [Service, Service];
    const a1 = await holder(one, alice);
    const a2 = await holder(two, alice);
    const ws = await one.workspaces.create(await a1.can('edit'), {
      retry: 'ws',
    });
    const first = {
      expectedVersion: 0,
      members: [{ did: bob.did, scopes: ['read' as const], paths: ['**'] }],
    };
    const shared = await one.workspaces.share(
      await a1.can('edit'),
      ws.id,
      first
    );
    during = async () => {
      await two.workspaces.share(await a2.can('edit'), ws.id, {
        expectedVersion: 1,
        members: [],
      });
      // Process one reads the newer membership.
      expect(
        (await one.workspaces.members(await a1.can('read'), ws.id)).version
      ).toBe(2);
    };
    const again = await one.workspaces.share(
      await a1.can('edit'),
      ws.id,
      first
    );
    expect(during).toBeNull();
    expect(again).toEqual(shared);
    expect(again.version).toBe(1);
  });

  test('a caller that changes its array during a write does not change what was written', async () => {
    // The caller's array is overwritten while the write looks up whether
    // the content is stored yet, after its content id was taken.
    const inner = new MemoryBackend();
    let overwrite = (): void => {};
    const backend = new Proxy(inner, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== 'function') return value;
        const call = (...args: unknown[]) =>
          (value as (...a: unknown[]) => unknown).apply(target, args);
        if (prop !== 'get') return call;
        return (...args: unknown[]) => {
          if (/\/content\//.test(String(args[0]))) overwrite();
          return call(...args);
        };
      },
    });
    const s = await service({ backend });
    const alice = Identity.create();
    await migrated(s, [{ who: alice, grants: editor() }]);
    const a = await holder(s, alice);
    const ws = await s.workspaces.create(await a.can('edit'), { retry: 'ws' });
    const mine = bytes('what was sent\n');
    overwrite = () => mine.fill(0x78);
    const wrote = await s.workspaces.write(await a.can('edit'), ws.id, {
      retry: 'w',
      edits: [{ kind: 'write', path: 'sent.txt', bytes: mine }],
    });
    overwrite = () => {};
    expect(text(mine)).toBe('x'.repeat(14));
    expect(wrote.files).toEqual([
      { path: 'sent.txt', contentId: id('what was sent\n') },
    ]);
    const { files } = await s.workspaces.read(await a.can('read'), ws.id, {
      files: [{ path: 'sent.txt' }],
    });
    expect(text(files[0]?.bytes)).toBe('what was sent\n');
  });

  test('a write that loses the append race too often is refused with conflict', async () => {
    const inner = new MemoryBackend();
    // Every journal create by this process loses to an entry another
    // process is imagined to have written first.
    let losing = false;
    let lost = 0;
    const backend = new Proxy(inner, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== 'function') return value;
        const call = (...args: unknown[]) =>
          (value as (...a: unknown[]) => unknown).apply(target, args);
        if (prop !== 'putIfAbsent') return call;
        return async (...args: unknown[]) => {
          const key = String(args[0]);
          if (!losing || !key.includes('/journal/')) return call(...args);
          lost += 1;
          await other.workspaces.write(await otherEdit(), ws.id, {
            retry: `other-${lost}`,
            edits: [
              {
                kind: 'write',
                path: `other/${lost}.txt`,
                bytes: bytes('x'),
              },
            ],
          });
          return call(...args);
        };
      },
    });
    const s = await service({ backend });
    const alice = Identity.create();
    await migrated(s, [{ who: alice, grants: editor() }]);
    const a = await holder(s, alice);
    const other = await s.reopen(inner);
    const o = await holder(other, alice);
    const otherEdit = () => o.can('edit');
    const ws = await s.workspaces.create(await a.can('edit'), { retry: 'ws' });
    losing = true;
    await refused(
      s.workspaces.write(await a.can('edit'), ws.id, {
        retry: 'mine',
        edits: [{ kind: 'write', path: 'mine.txt', bytes: bytes('m') }],
      }),
      'conflict'
    );
    losing = false;
    expect(lost).toBe(APPEND_TRIES);
    // Nothing of the refused write is in the journal, and it goes through
    // once the workspace is quiet.
    const journal = await journalOf(s, ws.id);
    expect(journal).toHaveLength(APPEND_TRIES);
    expect(journal.every((e) => e.retry.id.startsWith('other-'))).toBe(true);
    const done = await s.workspaces.write(await a.can('edit'), ws.id, {
      retry: 'mine',
      edits: [{ kind: 'write', path: 'mine.txt', bytes: bytes('m') }],
    });
    expect(done.seq).toBe(APPEND_TRIES + 1);
  });
});
