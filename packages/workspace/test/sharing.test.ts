import { proveChangePolicy, proveRevoke } from '@thaddeus.run/authority';
import { Identity } from '@thaddeus.run/identity';
import { address } from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';

import { MEMBERS, type WorkspaceMember, workspacePrefix } from '../src';
import {
  authorize,
  bytes,
  editor,
  HEAD_FILES,
  type Holder,
  holder,
  migrated,
  refused,
  type Service,
  service,
  text,
} from './helpers';

const id = (content: string): string => address(bytes(content));

// One migrated repository with three agents. alice and bob hold read and
// edit over everything; carol holds them over docs/ only.
let s: Service;
let owner: Identity;
let alice: Holder;
let bob: Holder;
let carol: Holder;
let retries = 0;
const retry = (): string => `retry-${retries++}`;

beforeAll(async () => {
  s = await service();
  const a = Identity.create();
  const b = Identity.create();
  const c = Identity.create();
  ({ owner } = await migrated(s, [
    { who: a, grants: editor() },
    { who: b, grants: editor() },
    { who: c, grants: editor(['docs/**']) },
  ]));
  alice = await holder(s, a);
  bob = await holder(s, b);
  carol = await holder(s, c, editor(['docs/**']));
});

async function open(by: Holder = alice) {
  return s.workspaces.create(await by.can('edit'), { retry: retry() });
}

const member = (
  who: Holder,
  scopes: ('read' | 'edit')[] = ['read', 'edit'],
  paths: string[] = ['**']
): WorkspaceMember => ({ did: who.who.did, scopes, paths });

async function content(
  by: Holder,
  workspace: string,
  path: string
): Promise<string> {
  const { files } = await s.workspaces.read(
    await by.can('read', [path]),
    workspace,
    { files: [{ path }] }
  );
  return text(files[0]?.bytes);
}

const write = async (
  by: Holder,
  workspace: string,
  path: string,
  body: string,
  expect?: string | null
) =>
  s.workspaces.write(await by.can('edit', [path]), workspace, {
    retry: retry(),
    edits: [
      {
        kind: 'write',
        path,
        bytes: bytes(body),
        ...(expect === undefined ? {} : { expect }),
      },
    ],
  });

describe('workspaces are separate until shared', () => {
  test('a second key cannot see, read, change or list another key’s workspace', async () => {
    const ws = await open(alice);
    await write(alice, ws.id, 'src/secret.rs', 'alice only\n');
    const missing = await refused(
      s.workspaces.get(await bob.can('read'), '0'.repeat(32)),
      'not_found'
    );
    const hidden = await refused(
      s.workspaces.get(await bob.can('read'), ws.id),
      'not_found'
    );
    // The same answer as for a workspace that does not exist.
    expect(hidden.message.replace(ws.id, 'X')).toBe(
      missing.message.replace('0'.repeat(32), 'X')
    );
    await refused(
      s.workspaces.read(await bob.can('read'), ws.id, {
        files: [{ path: 'src/secret.rs' }],
      }),
      'not_found'
    );
    await refused(
      s.workspaces.files(await bob.can('read'), ws.id),
      'not_found'
    );
    await refused(
      s.workspaces.changes(await bob.can('read'), ws.id),
      'not_found'
    );
    await refused(
      s.workspaces.query(await bob.can('read'), ws.id, { text: 'alice' }),
      'not_found'
    );
    await refused(
      s.workspaces.members(await bob.can('read'), ws.id),
      'not_found'
    );
    await refused(
      write(bob, ws.id, 'src/secret.rs', 'bob was here\n'),
      'not_found'
    );
    await refused(
      s.workspaces.share(await bob.can('edit'), ws.id, {
        expectedVersion: 0,
        members: [member(bob)],
      }),
      'not_found'
    );
    const listed = await s.workspaces.list(await bob.can('read'));
    expect(listed.workspaces.map((w) => w.id)).not.toContain(ws.id);
    expect(await content(alice, ws.id, 'src/secret.rs')).toBe('alice only\n');
    // The repository's owner and admin is no member of the workspace either.
    await refused(
      s.workspaces.get(
        await authorize(s, owner, 'read', { kind: 'human' }),
        ws.id
      ),
      'not_found'
    );
  });

  test('two agent sessions of one member are separate from each other', async () => {
    const first = Identity.create();
    const second = Identity.create();
    const one = await holder(s, first, editor(), { via: alice.who });
    const two = await holder(s, second, editor(), { via: alice.who });
    const ws = await open(one);
    expect(ws.owner).toMatchObject({
      principal: alice.who.did,
      subject: first.did,
      kind: 'agent',
    });
    await write(one, ws.id, 'a.txt', 'one\n');
    await refused(s.workspaces.get(await two.can('read'), ws.id), 'not_found');
    await refused(write(two, ws.id, 'a.txt', 'two\n'), 'not_found');
    // Nor does the member that issued the sessions reach it with its own key.
    await refused(
      s.workspaces.get(await alice.can('read'), ws.id),
      'not_found'
    );
    expect(
      (await s.workspaces.list(await one.can('read'))).workspaces.map(
        (w) => w.id
      )
    ).toEqual([ws.id]);
    expect((await s.workspaces.list(await two.can('read'))).workspaces).toEqual(
      []
    );
  });

  test('each key lists its own workspaces, a page at a time', async () => {
    const who = Identity.create();
    const dave = await holder(s, who, editor(), { via: bob.who });
    const made: string[] = [];
    for (let i = 0; i < 5; i += 1) made.push((await open(dave)).id);
    const read = await dave.can('read');
    const first = await s.workspaces.list(read, { limit: 2 });
    expect(first.workspaces).toHaveLength(2);
    const second = await s.workspaces.list(read, {
      limit: 2,
      after: first.next as string,
    });
    const third = await s.workspaces.list(read, {
      limit: 2,
      after: second.next as string,
    });
    expect(third.next).toBeNull();
    const all = [
      ...first.workspaces,
      ...second.workspaces,
      ...third.workspaces,
    ];
    expect(all.map((w) => w.id)).toEqual([...made].sort());
  });
});

describe('explicit sharing with scoped membership', () => {
  test('a member reads and writes only the paths and scopes it was given', async () => {
    const ws = await open(alice);
    await write(alice, ws.id, 'docs/notes.md', 'notes\n');
    await write(alice, ws.id, 'src/private.rs', 'private\n');
    const shared = await s.workspaces.share(await alice.can('edit'), ws.id, {
      expectedVersion: 0,
      members: [member(bob, ['read'], ['docs/**'])],
    });
    expect(shared.version).toBe(1);
    expect(shared.members).toEqual([
      { did: bob.who.did, scopes: ['read'], paths: ['docs/**'] },
    ]);
    const status = await s.workspaces.get(await bob.can('read'), ws.id);
    expect(status.shared).toBe(true);
    expect(status.access).toEqual({
      owner: false,
      scopes: ['read'],
      paths: ['docs/**'],
      except: [],
    });
    expect(await content(bob, ws.id, 'docs/notes.md')).toBe('notes\n');
    expect(await content(bob, ws.id, 'docs/guide.md')).toBe('guide two\n');
    // Outside the member's paths: bob's own credential covers src/, the
    // membership does not.
    const denied = await refused(
      s.workspaces.read(await bob.can('read'), ws.id, {
        files: [{ path: 'src/private.rs' }],
      }),
      'scope_denied'
    );
    expect(denied.details).toEqual({ path: 'src/private.rs' });
    const files = await s.workspaces.files(await bob.can('read'), ws.id);
    expect(files.entries.map((e) => e.path)).toEqual([
      'docs/guide.md',
      'docs/notes.md',
    ]);
    const changes = await s.workspaces.changes(await bob.can('read'), ws.id);
    expect(changes.changes.map((c) => c.path)).toEqual(['docs/notes.md']);
    expect(changes.hidden).toBe(1);
    const found = await s.workspaces.query(await bob.can('read'), ws.id, {
      text: 'private',
    });
    expect(found.matches).toEqual([]);
    // Read was given, edit was not.
    await refused(
      write(bob, ws.id, 'docs/notes.md', 'bob\n', id('notes\n')),
      'scope_denied'
    );
    expect(
      (await s.workspaces.list(await bob.can('read'))).workspaces.map(
        (w) => w.id
      )
    ).toContain(ws.id);
    expect(
      (await s.workspaces.members(await bob.can('read'), ws.id)).members
    ).toEqual(shared.members);
  });

  test('a member is also bound by its own credential', async () => {
    const ws = await open(alice);
    await s.workspaces.share(await alice.can('edit'), ws.id, {
      expectedVersion: 0,
      members: [member(carol)],
    });
    // carol is a member over everything, but her credential covers docs/.
    expect(await content(carol, ws.id, 'docs/guide.md')).toBe('guide two\n');
    const files = await s.workspaces.files(
      await carol.can('read', ['docs/**']),
      ws.id,
      { paths: ['docs/**'] }
    );
    expect(files.entries.map((e) => e.path)).toEqual(['docs/guide.md']);
    await refused(carol.can('read', ['src/lib.rs']), 'scope_denied');
    await refused(
      s.workspaces.read(await carol.can('read', ['docs/**']), ws.id, {
        files: [{ path: 'src/lib.rs' }],
      }),
      'scope_denied'
    );
    await write(
      carol,
      ws.id,
      'docs/guide.md',
      'guide by carol\n',
      id(HEAD_FILES['docs/guide.md'])
    );
    expect(await content(alice, ws.id, 'docs/guide.md')).toBe(
      'guide by carol\n'
    );
  });

  test('only the owner changes membership, and a change names the version it replaces', async () => {
    const ws = await open(alice);
    const edit = await alice.can('edit');
    const first = await s.workspaces.share(edit, ws.id, {
      expectedVersion: 0,
      members: [member(bob)],
    });
    // The same change sent again after a lost answer.
    expect(
      await s.workspaces.share(edit, ws.id, {
        expectedVersion: 0,
        members: [member(bob)],
      })
    ).toEqual(first);
    const stale = await refused(
      s.workspaces.share(edit, ws.id, {
        expectedVersion: 0,
        members: [member(bob), member(carol)],
      }),
      'stale_members'
    );
    expect(stale.details).toEqual({ version: 1 });
    // A version ahead of the membership is as stale as one behind it, and
    // writes no record past the end of the log.
    const ahead = await refused(
      s.workspaces.share(edit, ws.id, {
        expectedVersion: 5,
        members: [member(carol)],
      }),
      'stale_members'
    );
    expect(ahead.details).toEqual({ version: 1 });
    expect(
      await s.backend.list(`${workspacePrefix('acme', 'web', ws.id)}members/`)
    ).toHaveLength(1);
    await refused(
      s.workspaces.share(await bob.can('edit'), ws.id, {
        expectedVersion: 1,
        members: [member(bob), member(carol)],
      }),
      'not_owner'
    );
    const second = await s.workspaces.share(edit, ws.id, {
      expectedVersion: 1,
      members: [member(carol, ['read'], ['docs/**'])],
    });
    expect(second.version).toBe(2);
    expect(second.members.map((m) => m.did)).toEqual([carol.who.did]);
    // bob was left out, so the workspace is gone for him and from his list.
    await refused(s.workspaces.get(await bob.can('read'), ws.id), 'not_found');
    expect(
      (await s.workspaces.list(await bob.can('read'))).workspaces.map(
        (w) => w.id
      )
    ).not.toContain(ws.id);
    expect(
      (
        await s.workspaces.list(await carol.can('read', ['docs/**']), {
          paths: ['docs/**'],
        })
      ).workspaces.map((w) => w.id)
    ).toContain(ws.id);
    // Sharing with nobody makes it the owner's alone again.
    const alone = await s.workspaces.share(edit, ws.id, {
      expectedVersion: 2,
      members: [],
    });
    expect(alone.members).toEqual([]);
    expect(
      (await s.workspaces.get(await alice.can('read'), ws.id)).shared
    ).toBe(false);
  });

  test('a member with an empty except list is taken as one with none', async () => {
    const ws = await open(alice);
    const shared = await s.workspaces.share(await alice.can('edit'), ws.id, {
      expectedVersion: 0,
      members: [
        { did: bob.who.did, scopes: ['read'], paths: ['docs/**'], except: [] },
      ],
    });
    expect(shared.members).toEqual([
      { did: bob.who.did, scopes: ['read'], paths: ['docs/**'] },
    ]);
    expect(await content(bob, ws.id, 'docs/guide.md')).toBe('guide two\n');
  });

  test('a membership list that is malformed is refused', async () => {
    const ws = await open(alice);
    const edit = await alice.can('edit');
    const share = (members: unknown) =>
      s.workspaces.share(edit, ws.id, {
        expectedVersion: 0,
        members,
      } as never);
    await refused(share([member(alice)]), 'malformed');
    await refused(share([member(bob), member(bob)]), 'malformed');
    await refused(
      share([{ did: 'did:key:nope', scopes: ['read'], paths: ['**'] }]),
      'malformed'
    );
    await refused(
      share([{ did: bob.who.did, scopes: ['integrate'], paths: ['**'] }]),
      'malformed'
    );
    await refused(
      share([{ did: bob.who.did, scopes: ['read'], paths: ['../x'] }]),
      'malformed'
    );
    await refused(
      share([{ did: bob.who.did, scopes: [], paths: ['**'] }]),
      'malformed'
    );
    await refused(
      share(
        Array.from({ length: MEMBERS + 1 }, () => ({
          did: Identity.create().did,
          scopes: ['read'],
          paths: ['**'],
        }))
      ),
      'malformed'
    );
    expect(
      (await s.workspaces.members(await alice.can('read'), ws.id)).version
    ).toBe(0);
  });
});

describe('stale writes in a shared workspace', () => {
  test('the second of two writers to one path is refused and told what the path holds', async () => {
    const ws = await open(alice);
    await s.workspaces.share(await alice.can('edit'), ws.id, {
      expectedVersion: 0,
      members: [member(bob)],
    });
    const base = id(HEAD_FILES['src/lib.rs']);
    // Both read the file, then both write it.
    expect(await content(alice, ws.id, 'src/lib.rs')).toBe(
      await content(bob, ws.id, 'src/lib.rs')
    );
    const first = await write(alice, ws.id, 'src/lib.rs', 'by alice\n', base);
    expect(first.seq).toBe(1);
    const stale = await refused(
      write(bob, ws.id, 'src/lib.rs', 'by bob\n', base),
      'stale_write'
    );
    expect(stale.details).toEqual({
      seq: 1,
      conflicts: [
        { path: 'src/lib.rs', expected: base, actual: id('by alice\n') },
      ],
    });
    expect(await content(bob, ws.id, 'src/lib.rs')).toBe('by alice\n');
    // bob reads what is there and writes on top of it.
    const second = await write(
      bob,
      ws.id,
      'src/lib.rs',
      'by alice, then bob\n',
      id('by alice\n')
    );
    expect(second.seq).toBe(2);
    expect(await content(alice, ws.id, 'src/lib.rs')).toBe(
      'by alice, then bob\n'
    );
    // Writers of different paths do not get in each other's way.
    await write(alice, ws.id, 'a.txt', 'a\n', null);
    await write(bob, ws.id, 'b.txt', 'b\n', null);
    expect((await s.workspaces.get(await bob.can('read'), ws.id)).seq).toBe(4);
  });

  test('a shared workspace refuses a write that names no expectation, the owner’s too', async () => {
    const ws = await open(alice);
    // Alone, the owner may write without one.
    await write(alice, ws.id, 'src/lib.rs', 'alone\n');
    await s.workspaces.share(await alice.can('edit'), ws.id, {
      expectedVersion: 0,
      members: [member(bob)],
    });
    for (const who of [alice, bob]) {
      const blind = await refused(
        write(who, ws.id, 'src/lib.rs', 'last writer wins?\n'),
        'expectation_required'
      );
      expect(blind.details).toEqual({ seq: 1 });
    }
    await refused(
      s.workspaces.write(await bob.can('edit', ['src/util.rs']), ws.id, {
        retry: retry(),
        edits: [{ kind: 'delete', path: 'src/util.rs' }],
      }),
      'expectation_required'
    );
    expect(await content(alice, ws.id, 'src/lib.rs')).toBe('alone\n');
    // Naming the sequence the write was made at is an expectation too.
    const ok = await s.workspaces.write(
      await bob.can('edit', ['src/lib.rs']),
      ws.id,
      {
        retry: retry(),
        expect: { seq: 1 },
        edits: [{ kind: 'write', path: 'src/lib.rs', bytes: bytes('bob\n') }],
      }
    );
    expect(ok.seq).toBe(2);
    await refused(
      s.workspaces.write(await alice.can('edit', ['src/lib.rs']), ws.id, {
        retry: retry(),
        expect: { seq: 1 },
        edits: [{ kind: 'write', path: 'src/lib.rs', bytes: bytes('alice\n') }],
      }),
      'stale_write'
    );
    // A patch in a shared workspace needs one as well.
    const edit = await bob.can('edit', ['src/lib.rs']);
    const read = await bob.can('read', ['src/lib.rs']);
    const patch = (expect?: string) =>
      s.workspaces.patch(edit, read, ws.id, {
        retry: retry(),
        files: [
          {
            path: 'src/lib.rs',
            ...(expect === undefined ? {} : { expect }),
            edits: [{ find: 'bob', replace: 'bob again' }],
          },
        ],
        read: { proof: { timestamp: 0, nonce: 'unused', signature: '' } },
      });
    await refused(patch(), 'expectation_required');
    expect((await patch(id('bob\n'))).seq).toBe(3);
  });
});

describe('retry ids in a shared workspace', () => {
  test('a retry id belongs to the key that sent it', async () => {
    const ws = await open(alice);
    await s.workspaces.share(await alice.can('edit'), ws.id, {
      expectedVersion: 0,
      members: [member(bob)],
    });
    // Both keys call their first request `1`, for different requests.
    const mine = await s.workspaces.write(
      await alice.can('edit', ['a.txt']),
      ws.id,
      {
        retry: '1',
        edits: [
          { kind: 'write', path: 'a.txt', bytes: bytes('a\n'), expect: null },
        ],
      }
    );
    const theirs = await s.workspaces.write(
      await bob.can('edit', ['b.txt']),
      ws.id,
      {
        retry: '1',
        edits: [
          { kind: 'write', path: 'b.txt', bytes: bytes('b\n'), expect: null },
        ],
      }
    );
    expect([mine.seq, theirs.seq]).toEqual([1, 2]);
    expect([mine.retried, theirs.retried]).toEqual([false, false]);
    // Each one's retry finds its own entry.
    const again = await s.workspaces.write(
      await bob.can('edit', ['b.txt']),
      ws.id,
      {
        retry: '1',
        edits: [
          { kind: 'write', path: 'b.txt', bytes: bytes('b\n'), expect: null },
        ],
      }
    );
    expect(again).toMatchObject({ seq: 2, retried: true });
  });
});

describe('credentials', () => {
  test('a read authorization cannot write and an edit authorization cannot read', async () => {
    const ws = await open(alice);
    await refused(
      s.workspaces.write(await alice.can('read'), ws.id, {
        retry: retry(),
        edits: [{ kind: 'delete', path: 'src/lib.rs' }],
      }),
      'scope_denied'
    );
    await refused(
      s.workspaces.read(await alice.can('edit'), ws.id, {
        files: [{ path: 'src/lib.rs' }],
      }),
      'scope_denied'
    );
    await refused(
      s.workspaces.create(await alice.can('read'), { retry: retry() }),
      'scope_denied'
    );
    await refused(
      s.workspaces.get(await alice.can('edit'), ws.id),
      'scope_denied'
    );
  });

  test('a write outside the paths of the authorization is refused', async () => {
    const ws = await open(alice);
    await refused(
      s.workspaces.write(await alice.can('edit', ['docs/**']), ws.id, {
        retry: retry(),
        edits: [{ kind: 'write', path: 'src/x.rs', bytes: bytes('x') }],
      }),
      'scope_denied'
    );
    expect((await s.workspaces.get(await alice.can('read'), ws.id)).seq).toBe(
      0
    );
  });

  test('an expired credential is refused, and a new one for the same key goes on', async () => {
    const who = Identity.create();
    const short = await holder(s, who, editor(), {
      via: alice.who,
      ttlMs: 60_000,
    });
    const ws = await open(short);
    const edit = await short.can('edit', ['a.txt']);
    s.clock.advance(61_000);
    // The authorization made before the expiry is refused when it is used.
    await refused(
      s.workspaces.write(edit, ws.id, {
        retry: retry(),
        edits: [{ kind: 'write', path: 'a.txt', bytes: bytes('late') }],
      }),
      'expired'
    );
    await refused(short.can('read'), 'expired');
    const renewed = await holder(s, who, editor(), { via: alice.who });
    await write(renewed, ws.id, 'a.txt', 'after renewal\n');
    expect(await content(renewed, ws.id, 'a.txt')).toBe('after renewal\n');
  });

  test('a revoked credential is refused from the next call on', async () => {
    const who = Identity.create();
    const agent = await holder(s, who, editor(), { via: bob.who });
    const ws = await open(agent);
    const read = await agent.can('read');
    expect((await s.workspaces.get(read, ws.id)).seq).toBe(0);
    const request = {
      service: s.authority.did,
      tenant: 'acme',
      actor: bob.who.did,
      target: { credential: agent.token },
    };
    await s.authority.revoke(
      request,
      proveRevoke(bob.who, request, { now: s.clock.now() })
    );
    await refused(s.workspaces.get(read, ws.id), 'revoked');
    await refused(agent.can('edit'), 'revoked');
  });

  test('a grant taken out of the policy stops the workspace for that key', async () => {
    const t = await service();
    const who = Identity.create();
    const { owner: admin } = await migrated(t, [{ who, grants: editor() }]);
    const agent = await holder(t, who);
    const ws = await t.workspaces.create(await agent.can('edit'), {
      retry: 'r',
    });
    const read = await agent.can('read');
    const policy = t.authority.policy('acme');
    const change = {
      service: t.authority.did,
      tenant: 'acme',
      admin: admin.did,
      expectedVersion: policy.version,
      policy: {
        admins: policy.admins,
        members: policy.members.filter((m) => m.subject !== who.did),
      },
    };
    await t.authority.changePolicy(
      change,
      proveChangePolicy(admin, change, { now: t.clock.now() })
    );
    await refused(t.workspaces.get(read, ws.id), 'policy_denied');
  });

  test('a repository the service does not serve has no workspaces', async () => {
    const t = await service();
    const who = Identity.create();
    await migrated(t, [
      {
        who,
        grants: [...editor(), ...editor(['**'], 'other')],
      },
    ]);
    const edit = await authorize(t, who, 'edit', { repo: 'other' });
    await refused(t.workspaces.create(edit, { retry: 'r' }), 'wrong_state');
    await refused(
      t.workspaces.list(await authorize(t, who, 'read', { repo: 'other' })),
      'wrong_state'
    );
  });
});
