import { proveChangePolicy, proveRevoke } from '@thaddeus.run/authority';
import { Identity } from '@thaddeus.run/identity';
import { beforeAll, describe, expect, test } from 'bun:test';

import {
  MEMBERS,
  type PageCursor,
  type QueryCursor,
  type WorkspaceMember,
  workspacePrefix,
} from '../src';
import {
  authorize,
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
  text,
} from './helpers';

const LIB = HEAD_FILES['src/lib.rs'];
const GUIDE = HEAD_FILES['docs/guide.md'];

let s: Service;
let owner: Identity;
let alice: Holder;
let bob: Holder;
let carol: Holder;
let seq = 0;
const rid = (): string => `s-${seq++}`;

beforeAll(async () => {
  s = await service();
  const [a, b, c] = [Identity.create(), Identity.create(), Identity.create()];
  ({ owner } = await migrated(s, [
    { who: a, grants: editor() },
    { who: b, grants: editor() },
    { who: c, grants: editor(['docs/**']) },
  ]));
  alice = await holder(s, a);
  bob = await holder(s, b);
  carol = await holder(s, c, editor(['docs/**']));
});

const open = async (by: Holder = alice) =>
  s.workspaces.create(await by.can('edit'), { retry: rid() });
const mem = (
  who: Holder,
  scopes: ('read' | 'edit')[] = ['read', 'edit'],
  paths: string[] = ['**']
): WorkspaceMember => ({ did: who.who.did, scopes, paths });
const readBody = async (by: Holder, ws: string, path: string) =>
  text(
    (
      await s.workspaces.read(await by.can('read', [path]), ws, {
        files: [{ path }],
      })
    ).files[0]?.bytes
  );
const writeOne = async (
  by: Holder,
  ws: string,
  path: string,
  body: string,
  exp?: string | null
) =>
  s.workspaces.write(await by.can('edit', [path]), ws, {
    retry: rid(),
    edits: [put(path, body, exp)],
  });

describe('workspace isolation and explicit sharing', () => {
  test('workspaces and agent sessions are isolated until shared, and list paginates per key', async () => {
    const ws = await open(alice);
    await writeOne(alice, ws.id, 'src/secret.rs', 'alice only\n');

    const miss = await refused(
      s.workspaces.get(await bob.can('read'), '0'.repeat(32)),
      'not_found'
    );
    const hid = await refused(
      s.workspaces.get(await bob.can('read'), ws.id),
      'not_found'
    );
    expect(hid.message.replace(ws.id, 'X')).toBe(
      miss.message.replace('0'.repeat(32), 'X')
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
    await refused(writeOne(bob, ws.id, 'src/secret.rs', 'bob\n'), 'not_found');
    await refused(
      s.workspaces.share(await bob.can('edit'), ws.id, {
        expectedVersion: 0,
        members: [mem(bob)],
      }),
      'not_found'
    );
    await refused(
      s.workspaces.get(
        await authorize(s, owner, 'read', { kind: 'human' }),
        ws.id
      ),
      'not_found'
    );
    expect(
      (await s.workspaces.list(await bob.can('read'))).workspaces.map(
        (w) => w.id
      )
    ).not.toContain(ws.id);

    const one = await holder(s, Identity.create(), editor(), {
      via: alice.who,
    });
    const two = await holder(s, Identity.create(), editor(), {
      via: alice.who,
    });
    const aws = await open(one);
    expect(aws.owner).toMatchObject({
      principal: alice.who.did,
      subject: one.who.did,
      kind: 'agent',
    });
    await refused(s.workspaces.get(await two.can('read'), aws.id), 'not_found');
    await refused(
      s.workspaces.get(await alice.can('read'), aws.id),
      'not_found'
    );

    const dave = await holder(s, Identity.create(), editor(), { via: bob.who });
    const made: string[] = [];
    for (let i = 0; i < 5; i += 1) made.push((await open(dave)).id);
    const dr = await dave.can('read');
    const p1 = await s.workspaces.list(dr, { limit: 2 });
    const p2 = await s.workspaces.list(dr, {
      limit: 2,
      after: p1.next as string,
    });
    const p3 = await s.workspaces.list(dr, {
      limit: 2,
      after: p2.next as string,
    });
    expect(p3.next).toBeNull();
    expect(
      [...p1.workspaces, ...p2.workspaces, ...p3.workspaces].map((w) => w.id)
    ).toEqual([...made].sort());
  });

  test('scoped membership intersects credentials and blocks edit-only patch', async () => {
    const ws = await open(alice);
    await writeOne(alice, ws.id, 'docs/notes.md', 'notes\n');
    await writeOne(alice, ws.id, 'src/private.rs', 'private\n');
    const shared = await s.workspaces.share(await alice.can('edit'), ws.id, {
      expectedVersion: 0,
      members: [
        { did: bob.who.did, scopes: ['read'], paths: ['docs/**'], except: [] },
        mem(carol),
      ],
    });
    expect(shared.members.find((m) => m.did === bob.who.did)).toEqual({
      did: bob.who.did,
      scopes: ['read'],
      paths: ['docs/**'],
    });
    expect(await readBody(bob, ws.id, 'docs/notes.md')).toBe('notes\n');
    expect(
      (await s.workspaces.files(await bob.can('read'), ws.id)).entries.map(
        (e) => e.path
      )
    ).toEqual(['docs/guide.md', 'docs/notes.md']);
    const ch = await s.workspaces.changes(await bob.can('read'), ws.id);
    expect([ch.changes.map((c) => c.path), ch.hidden]).toEqual([
      ['docs/notes.md'],
      1,
    ]);
    expect(
      (
        await s.workspaces.query(await bob.can('read'), ws.id, {
          text: 'private',
        })
      ).matches
    ).toEqual([]);
    await refused(
      s.workspaces.read(await bob.can('read'), ws.id, {
        files: [{ path: 'src/private.rs' }],
      }),
      'scope_denied'
    );
    await refused(
      writeOne(bob, ws.id, 'docs/notes.md', 'bob\n', id('notes\n')),
      'scope_denied'
    );

    await refused(carol.can('read', ['src/lib.rs']), 'scope_denied');
    await refused(
      s.workspaces.read(await carol.can('read', ['docs/**']), ws.id, {
        files: [{ path: 'src/lib.rs' }],
      }),
      'scope_denied'
    );
    await writeOne(carol, ws.id, 'docs/guide.md', 'by carol\n', id(GUIDE));
    expect(await readBody(alice, ws.id, 'docs/guide.md')).toBe('by carol\n');

    await s.workspaces.share(await alice.can('edit'), ws.id, {
      expectedVersion: 1,
      members: [mem(bob, ['edit'], ['**'])],
    });
    await refused(
      s.workspaces.patch(
        await bob.can('edit', ['src/lib.rs']),
        await bob.can('read', ['src/lib.rs']),
        ws.id,
        {
          retry: rid(),
          files: [fp('src/lib.rs', 'run', 'go', { expect: id(LIB) })],
          read: DUMMY_READ,
        }
      ),
      'scope_denied'
    );
    expect(
      (await writeOne(bob, ws.id, 'src/lib.rs', 'pub fn go() {}\n', id(LIB)))
        .seq
    ).toBe(4);
  });

  test('only the owner updates membership with CAS version checks and input validation', async () => {
    const ws = await open(alice);
    const ed = await alice.can('edit');
    const v1 = await s.workspaces.share(ed, ws.id, {
      expectedVersion: 0,
      members: [mem(bob)],
    });
    expect(
      await s.workspaces.share(ed, ws.id, {
        expectedVersion: 0,
        members: [mem(bob)],
      })
    ).toEqual(v1);

    for (const ver of [0, 5]) {
      expect(
        (
          await refused(
            s.workspaces.share(ed, ws.id, {
              expectedVersion: ver,
              members: [mem(carol)],
            }),
            'stale_members'
          )
        ).details
      ).toEqual({ version: 1 });
    }
    expect(
      await s.backend.list(`${workspacePrefix('acme', 'web', ws.id)}members/`)
    ).toHaveLength(1);
    await refused(
      s.workspaces.share(await bob.can('edit'), ws.id, {
        expectedVersion: 1,
        members: [],
      }),
      'not_owner'
    );

    for (const bad of [
      [mem(alice)],
      [mem(bob), mem(bob)],
      [{ did: 'did:key:nope', scopes: ['read'], paths: ['**'] }],
      [{ did: bob.who.did, scopes: ['integrate'], paths: ['**'] }],
      [{ did: bob.who.did, scopes: ['read'], paths: ['../x'] }],
      [{ did: bob.who.did, scopes: [], paths: ['**'] }],
      Array.from({ length: MEMBERS + 1 }, () => ({
        did: Identity.create().did,
        scopes: ['read'],
        paths: ['**'],
      })),
    ]) {
      await refused(
        s.workspaces.share(ed, ws.id, {
          expectedVersion: 1,
          members: bad,
        } as never),
        'malformed'
      );
    }

    await s.workspaces.share(ed, ws.id, {
      expectedVersion: 1,
      members: [mem(carol, ['read'], ['docs/**'])],
    });
    await refused(s.workspaces.get(await bob.can('read'), ws.id), 'not_found');
    expect(
      (await s.workspaces.list(await bob.can('read'))).workspaces.map(
        (w) => w.id
      )
    ).not.toContain(ws.id);
    await s.workspaces.share(ed, ws.id, { expectedVersion: 2, members: [] });
    expect(
      (await s.workspaces.get(await alice.can('read'), ws.id)).shared
    ).toBe(false);
  });

  test('shared workspaces require expectations, report conflicts and isolate retry ids per key', async () => {
    const ws = await open(alice);
    await writeOne(alice, ws.id, 'src/lib.rs', 'alone\n');
    await s.workspaces.share(await alice.can('edit'), ws.id, {
      expectedVersion: 0,
      members: [mem(bob)],
    });

    for (const who of [alice, bob]) {
      await refused(
        writeOne(who, ws.id, 'src/lib.rs', 'blind\n'),
        'expectation_required'
      );
    }
    await refused(
      s.workspaces.patch(
        await bob.can('edit', ['src/lib.rs']),
        await bob.can('read', ['src/lib.rs']),
        ws.id,
        {
          retry: rid(),
          files: [fp('src/lib.rs', 'alone', 'x')],
          read: DUMMY_READ,
        }
      ),
      'expectation_required'
    );

    const ok = await s.workspaces.write(
      await bob.can('edit', ['src/lib.rs']),
      ws.id,
      {
        retry: rid(),
        expect: { seq: 1 },
        edits: [put('src/lib.rs', 'by bob\n')],
      }
    );
    expect(ok.seq).toBe(2);
    expect(
      (
        await refused(
          writeOne(alice, ws.id, 'src/lib.rs', 'a\n', id('alone\n')),
          'stale_write'
        )
      ).details
    ).toEqual({
      seq: 2,
      conflicts: [
        { path: 'src/lib.rs', expected: id('alone\n'), actual: id('by bob\n') },
      ],
    });

    const r1 = await s.workspaces.write(
      await alice.can('edit', ['a.txt']),
      ws.id,
      {
        retry: 'k',
        edits: [put('a.txt', 'a\n', null)],
      }
    );
    const r2 = await s.workspaces.write(
      await bob.can('edit', ['b.txt']),
      ws.id,
      {
        retry: 'k',
        edits: [put('b.txt', 'b\n', null)],
      }
    );
    expect([r1.seq, r2.seq]).toEqual([3, 4]);
    expect(
      await s.workspaces.write(await bob.can('edit', ['b.txt']), ws.id, {
        retry: 'k',
        edits: [put('b.txt', 'b\n', null)],
      })
    ).toMatchObject({ seq: 4, retried: true });
  });

  test('scoped pagination hides restricted paths behind base positions and rejects invalid cursors', async () => {
    const pSvc = await service({ pageInspect: 3 });
    const [a, b] = [Identity.create(), Identity.create()];
    await migrated(
      pSvc,
      [
        { who: a, grants: editor() },
        { who: b, grants: editor() },
      ],
      [
        {
          'a/1.txt': 'hit a1\n',
          'a/2.txt': 'hit a2\n',
          'a/3.txt': 'hit a3\n',
          'a/4.txt': 'hit a4\n',
          'a/5.txt': 'hit a5\n',
          'pub/1.txt': 'hit p1\n',
          'pub/2.txt': 'hit p2\n',
          'z/1.txt': 'hit z1\n',
          'z/2.txt': 'hit z2\n',
        },
      ]
    );
    const ha = await holder(pSvc, a);
    const hb = await holder(pSvc, b);
    const ws = await pSvc.workspaces.create(await ha.can('edit'), {
      retry: 'ws',
    });
    await pSvc.workspaces.share(await ha.can('edit'), ws.id, {
      expectedVersion: 0,
      members: [{ did: b.did, scopes: ['read'], paths: ['pub/**'] }],
    });
    await pSvc.workspaces.write(await ha.can('edit'), ws.id, {
      retry: 'w',
      expect: { seq: 0 },
      edits: [
        put('a/1.txt', 'c\n'),
        put('a/2.txt', 'c\n'),
        put('a/2x.txt', 'hit new\n'),
        put('a/3.txt', 'c\n'),
        put('a/4.txt', 'c\n'),
        put('o/new.txt', 'hit new\n'),
        put('pub/1.txt', 'hit p1 changed\n'),
        put('z/1.txt', 'c\n'),
        put('zz/last.txt', 'hit new\n'),
      ],
    });

    const fPages: { paths: string[]; next: PageCursor | null }[] = [];
    for (let after: PageCursor | undefined; ; ) {
      const pg = await pSvc.workspaces.files(
        await hb.can('read'),
        ws.id,
        after === undefined ? {} : { after }
      );
      fPages.push({ paths: pg.entries.map((e) => e.path), next: pg.next });
      if (pg.next === null) break;
      after = pg.next;
    }
    expect(fPages).toEqual([
      { paths: [], next: { position: 2 } },
      { paths: ['pub/1.txt'], next: 'pub/1.txt' },
      { paths: ['pub/2.txt'], next: { position: 8 } },
      { paths: [], next: null },
    ]);
    expect(JSON.stringify(fPages)).not.toMatch(/a\/|o\/|z\/|zz\//);

    const cPages: unknown[] = [];
    for (let after: PageCursor | undefined; ; ) {
      const pg = await pSvc.workspaces.changes(
        await hb.can('read'),
        ws.id,
        after === undefined ? {} : { after }
      );
      cPages.push({
        paths: pg.changes.map((c) => c.path),
        hidden: pg.hidden,
        next: pg.next,
      });
      if (pg.next === null) break;
      after = pg.next;
    }
    expect(cPages).toEqual([
      { paths: [], hidden: 4, next: { position: 2 } },
      { paths: ['pub/1.txt'], hidden: 2, next: 'pub/1.txt' },
      { paths: [], hidden: 2, next: null },
    ]);

    const found: string[] = [];
    const qCursors: (QueryCursor | null)[] = [];
    for (let after: QueryCursor | undefined; ; ) {
      const pg = await pSvc.workspaces.query(await hb.can('read'), ws.id, {
        text: 'hit',
        ...(after === undefined ? {} : { after }),
      });
      found.push(...pg.matches.map((m) => `${m.path}: ${m.text}`));
      qCursors.push(pg.next);
      if (pg.next === null) break;
      after = pg.next;
    }
    expect(found).toEqual(['pub/1.txt: hit p1 changed', 'pub/2.txt: hit p2']);
    expect(JSON.stringify(qCursors)).not.toMatch(/a\/|o\/|z\/|zz\//);

    for (const bad of [
      { position: 9 },
      { position: -1 },
      { position: 1.5 },
      {},
      7,
    ]) {
      await refused(
        pSvc.workspaces.files(await hb.can('read'), ws.id, {
          after: bad as never,
        }),
        'malformed'
      );
    }
    await refused(
      pSvc.workspaces.changes(await hb.can('read'), ws.id, {
        after: { position: 9 },
      }),
      'malformed'
    );
    await refused(
      pSvc.workspaces.query(await hb.can('read'), ws.id, {
        text: 'hit',
        after: { position: 9 },
      }),
      'malformed'
    );
  });
});

describe('credential and policy enforcement', () => {
  test('scope, path, expiry, renewal and revocation are enforced', async () => {
    const ws = await open(alice);
    await refused(
      s.workspaces.write(await alice.can('read'), ws.id, {
        retry: rid(),
        edits: [del('src/lib.rs')],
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
      s.workspaces.create(await alice.can('read'), { retry: rid() }),
      'scope_denied'
    );
    await refused(
      s.workspaces.get(await alice.can('edit'), ws.id),
      'scope_denied'
    );
    await refused(
      s.workspaces.write(await alice.can('edit', ['docs/**']), ws.id, {
        retry: rid(),
        edits: [put('src/x.rs', 'x')],
      }),
      'scope_denied'
    );

    const who = Identity.create();
    const short = await holder(s, who, editor(), {
      via: alice.who,
      ttlMs: 60_000,
    });
    const sws = await open(short);
    const pre = await short.can('edit', ['a.txt']);
    s.clock.advance(61_000);
    await refused(
      s.workspaces.write(pre, sws.id, {
        retry: rid(),
        edits: [put('a.txt', 'late')],
      }),
      'expired'
    );
    await refused(short.can('read'), 'expired');
    const renewed = await holder(s, who, editor(), { via: alice.who });
    await writeOne(renewed, sws.id, 'a.txt', 'renewed\n');
    expect(await readBody(renewed, sws.id, 'a.txt')).toBe('renewed\n');

    const rev = await holder(s, Identity.create(), editor(), { via: bob.who });
    const rws = await open(rev);
    const rAuth = await rev.can('read');
    const req = {
      service: s.authority.did,
      tenant: 'acme',
      actor: bob.who.did,
      target: { credential: rev.token },
    };
    await s.authority.revoke(
      req,
      proveRevoke(bob.who, req, { now: s.clock.now() })
    );
    await refused(s.workspaces.get(rAuth, rws.id), 'revoked');
    await refused(rev.can('edit'), 'revoked');
  });

  test('policy removal revokes access and unserved repositories are refused', async () => {
    const t = await service();
    const who = Identity.create();
    const { owner: admin } = await migrated(t, [
      { who, grants: [...editor(), ...editor(['**'], 'other')] },
    ]);
    const agent = await holder(t, who);
    const ws = await t.workspaces.create(await agent.can('edit'), {
      retry: 'r',
    });
    const rd = await agent.can('read');

    await refused(
      t.workspaces.create(await authorize(t, who, 'edit', { repo: 'other' }), {
        retry: 'r',
      }),
      'wrong_state'
    );
    await refused(
      t.workspaces.list(await authorize(t, who, 'read', { repo: 'other' })),
      'wrong_state'
    );

    const pol = t.authority.policy('acme');
    const ch = {
      service: t.authority.did,
      tenant: 'acme',
      admin: admin.did,
      expectedVersion: pol.version,
      policy: {
        admins: pol.admins,
        members: pol.members.filter((m) => m.subject !== who.did),
      },
    };
    await t.authority.changePolicy(
      ch,
      proveChangePolicy(admin, ch, { now: t.clock.now() })
    );
    await refused(t.workspaces.get(rd, ws.id), 'policy_denied');
  });
});
