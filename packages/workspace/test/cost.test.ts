import { Identity } from '@thaddeus.run/identity';
import { MemoryBackend } from '@thaddeus.run/persist';
import { describe, expect, test } from 'bun:test';

import { bytes, editor, holder, migrated, service } from './helpers';

// What a call reads from and writes to the backend, so a test can say what
// a call's cost depends on. `keys` are the keys it read.
class Counted {
  gets = 0;
  puts = 0;
  lists = 0;
  keys: string[] = [];
  readonly backend: MemoryBackend;

  constructor(inner: MemoryBackend) {
    this.backend = new Proxy(inner, {
      get: (target, prop) => {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== 'function') return value;
        const call = (...args: unknown[]) =>
          (value as (...a: unknown[]) => unknown).apply(target, args);
        if (prop === 'get') {
          return (...args: unknown[]) => {
            this.gets += 1;
            this.keys.push(String(args[0]));
            return call(...args);
          };
        }
        if (prop === 'put' || prop === 'putIfAbsent') {
          return (...args: unknown[]) => {
            this.puts += 1;
            return call(...args);
          };
        }
        if (prop === 'list') {
          return (...args: unknown[]) => {
            this.lists += 1;
            return call(...args);
          };
        }
        return call;
      },
    });
  }

  // The backend calls `run` makes.
  async during(run: () => Promise<unknown>) {
    const before = { gets: this.gets, puts: this.puts, lists: this.lists };
    const from = this.keys.length;
    await run();
    return {
      gets: this.gets - before.gets,
      puts: this.puts - before.puts,
      lists: this.lists - before.lists,
      keys: this.keys.slice(from),
    };
  }
}

// A migrated repository of `files` files, and what each workspace call
// costs on it: as the first call a fresh service takes, and once warm.
async function costs(files: number) {
  const counted = new Counted(new MemoryBackend());
  const first = await service({ backend: counted.backend });
  const alice = Identity.create();
  const tree: Record<string, string> = {};
  for (let i = 0; i < files; i += 1) {
    tree[`src/f${String(i).padStart(4, '0')}.ts`] =
      `export const f${i} = ${i};\n`;
  }
  await migrated(first, [{ who: alice, grants: editor() }], [tree]);

  // A fresh process: nothing of the repository is cached in it.
  const s = await first.reopen(counted.backend);
  const a = await holder(s, alice);
  const edit = await a.can('edit');
  const read = await a.can('read');
  let created = '';
  const coldCreate = await counted.during(async () => {
    created = (await s.workspaces.create(edit, { retry: 'cold' })).id;
  });
  const coldRead = await counted.during(() =>
    s.workspaces.read(read, created, { files: [{ path: 'src/f0001.ts' }] })
  );

  // Warm: the base is parsed and the workspace folded.
  let ws = '';
  const create = await counted.during(async () => {
    ws = (await s.workspaces.create(edit, { retry: 'warm' })).id;
  });
  const secondRead = await counted.during(() =>
    s.workspaces.read(read, ws, { files: [{ path: 'src/f0002.ts' }] })
  );
  const write = await counted.during(() =>
    s.workspaces.write(edit, ws, {
      retry: 'w',
      edits: [{ kind: 'write', path: 'new.ts', bytes: bytes('new\n') }],
    })
  );
  const patch = await counted.during(() =>
    s.workspaces.patch(edit, read, ws, {
      retry: 'p',
      files: [
        { path: 'src/f0003.ts', edits: [{ find: '= 3;', replace: '= 4;' }] },
      ],
      read: { proof: { timestamp: 0, nonce: 'unused', signature: '' } },
    })
  );
  const list = await counted.during(() =>
    s.workspaces.files(read, ws, { limit: 5 })
  );
  const changes = await counted.during(() => s.workspaces.changes(read, ws));
  const get = await counted.during(() => s.workspaces.get(read, ws));
  return {
    coldCreate,
    coldRead,
    create,
    secondRead,
    write,
    patch,
    list,
    changes,
    get,
  };
}

const counts = (c: { gets: number; puts: number; lists: number }) => ({
  gets: c.gets,
  puts: c.puts,
  lists: c.lists,
});
const revisions = (c: { keys: string[] }): number =>
  c.keys.filter((key) => key.includes('/revision/')).length;

describe('what a call costs', () => {
  test('opening a workspace never reads the revision, and costs the same whatever the repository holds', async () => {
    const small = await costs(8);
    const large = await costs(400);
    for (const run of [small, large]) {
      expect(revisions(run.coldCreate)).toBe(0);
      expect(revisions(run.create)).toBe(0);
      // The meta record and two index entries.
      expect(run.create.puts).toBe(3);
    }
    expect(counts(large.coldCreate)).toEqual(counts(small.coldCreate));
    expect(counts(large.create)).toEqual(counts(small.create));
  }, 60_000);

  test('a process that has not seen a workspace reads its journal in few reads', async () => {
    const counted = new Counted(new MemoryBackend());
    const first = await service({ backend: counted.backend });
    const alice = Identity.create();
    await migrated(first, [{ who: alice, grants: editor() }]);
    const writer = await holder(first, alice);
    const short = await first.workspaces.create(await writer.can('edit'), {
      retry: 'short',
    });
    const long = await first.workspaces.create(await writer.can('edit'), {
      retry: 'long',
    });
    const write = (workspace: string, n: number) =>
      writer.can('edit').then((edit) =>
        first.workspaces.write(edit, workspace, {
          retry: `w${n}`,
          edits: [{ kind: 'write', path: `f${n}.txt`, bytes: bytes(`${n}\n`) }],
        })
      );
    await write(short.id, 0);
    for (let n = 0; n < 100; n += 1) await write(long.id, n);
    const journalReads = async (workspace: string) => {
      const fresh = await first.reopen(counted.backend);
      const reader = await holder(fresh, alice);
      const read = await reader.can('read');
      const cost = await counted.during(async () => {
        const status = await fresh.workspaces.get(read, workspace);
        expect(status.seq).toBe(workspace === short.id ? 1 : 100);
      });
      return cost.keys.filter((key) => key.includes('/journal/')).length;
    };
    // One entry: itself, and the read that finds no second one.
    expect(await journalReads(short.id)).toBe(2);
    // A hundred entries: no more than twice as many reads, in a few rounds.
    const reads = await journalReads(long.id);
    expect(reads).toBeGreaterThanOrEqual(101);
    expect(reads).toBeLessThanOrEqual(200);
  }, 60_000);

  test('the base revision is loaded once per process, by the first call that needs a path of it', async () => {
    const run = await costs(40);
    expect(revisions(run.coldRead)).toBe(1);
    // A second workspace on the same base, and every later call, reuse it.
    for (const call of [
      run.secondRead,
      run.write,
      run.patch,
      run.list,
      run.changes,
      run.get,
    ]) {
      expect(revisions(call)).toBe(0);
    }
  }, 60_000);

  test('reads and edits on a warm service cost the same in a repository fifty times the size', async () => {
    const small = await costs(8);
    const large = await costs(400);
    for (const call of [
      'secondRead',
      'write',
      'patch',
      'list',
      'changes',
      'get',
    ] as const) {
      expect([call, counts(large[call])]).toEqual([call, counts(small[call])]);
    }
    // One file written: its facts, its sealed content, the audit record of
    // the seal, and the journal entry.
    expect(small.write.puts).toBe(4);
  }, 60_000);
});
