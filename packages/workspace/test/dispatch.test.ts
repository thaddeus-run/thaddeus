import { AuthorityError, proveAction } from '@thaddeus.run/authority';
import { Identity } from '@thaddeus.run/identity';
import { address, encodeRecord } from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';

import {
  actionFor,
  callWorkspace,
  parseInput,
  type PatchInput,
  readActionFor,
  type WorkspaceCall,
  WorkspaceError,
  type WorkspaceOp,
  type WorkspaceStatus,
  type WriteResult,
} from '../src';
import {
  bytes,
  editor,
  type Holder,
  holder,
  migrated,
  refused,
  type Service,
  service,
} from './helpers';

// Calls as a host hands them to the dispatcher from its own transport,
// with no HTTP in between.
let s: Service;
let alice: Holder;
let bob: Holder;

beforeAll(async () => {
  s = await service();
  const a = Identity.create();
  const b = Identity.create();
  await migrated(s, [
    { who: a, grants: editor() },
    { who: b, grants: editor() },
  ]);
  alice = await holder(s, a);
  bob = await holder(s, b);
});

// What this test's transport signs a call under and works out again from
// what it received: a digest of the call, its workspace and its whole input.
const digestOf = (
  op: WorkspaceOp,
  input: Record<string, unknown>,
  workspace?: string
): string => address(encodeRecord({ op, workspace: workspace ?? null, input }));

// The digest a patch's second proof is bound by: the same call, no input.
const readDigestOf = (workspace: string): string =>
  address(encodeRecord({ op: 'patch', workspace, input: null }));

// One call signed by `who`, as a host's own transport hands it over.
function signed(
  who: Holder,
  op: WorkspaceOp,
  input: Record<string, unknown>,
  workspace?: string
): WorkspaceCall {
  const digest = digestOf(op, input, workspace);
  const action = actionFor(
    op,
    { tenant: 'acme', repo: 'web' },
    parseInput(op, input),
    digest
  );
  return {
    op,
    tenant: 'acme',
    repo: 'web',
    ...(workspace === undefined ? {} : { workspace }),
    input,
    token: who.token,
    proof: proveAction(who.who, who.token, action, { now: s.clock.now() }),
    digest,
  };
}

// A patch signed by `who`: its request, and inside it the read proof.
function signedPatch(
  who: Holder,
  workspace: string,
  retry: string,
  files: {
    path: string;
    expect?: string;
    edits: { find: string; replace: string }[];
  }[]
): WorkspaceCall {
  const readDigest = readDigestOf(workspace);
  const read = proveAction(
    who.who,
    who.token,
    readActionFor(
      { tenant: 'acme', repo: 'web' },
      { files } as unknown as PatchInput,
      readDigest
    ),
    { now: s.clock.now() }
  );
  return {
    ...signed(who, 'patch', { retry, files, read: { proof: read } }, workspace),
    readDigest,
  };
}

describe('a host’s check before a call stores something new', () => {
  test('it runs for a new create, write, patch and share once the caller is authorized, and can refuse them', async () => {
    const seen: { op: string; subject: string }[] = [];
    let full = false;
    const host = {
      authority: s.authority,
      workspaces: s.workspaces,
      storing: (
        call: { op: WorkspaceOp },
        authorization: { subject: string }
      ) => {
        seen.push({ ...call, subject: authorization.subject });
        if (full) throw new WorkspaceError('too_large', 'the host is full');
      },
    };
    const ws = (await callWorkspace(
      host,
      signed(alice, 'create', { retry: 'ws' })
    )) as WorkspaceStatus;
    await callWorkspace(host, signed(alice, 'get', {}, ws.id));
    const write = {
      retry: 'w',
      edits: [{ kind: 'write', path: 'a.txt', bytes: bytes('a') }],
    };
    const wrote = (await callWorkspace(
      host,
      signed(alice, 'write', write, ws.id)
    )) as WriteResult;
    const patch = [
      { path: 'docs/guide.md', edits: [{ find: 'two', replace: 'three' }] },
    ];
    const patched = (await callWorkspace(
      host,
      signedPatch(alice, ws.id, 'p', patch)
    )) as WriteResult;
    const share = {
      expectedVersion: 0,
      members: [{ did: bob.who.did, scopes: ['read'], paths: ['**'] }],
    };
    await callWorkspace(host, signed(alice, 'share', share, ws.id));
    // Each storing call was checked once, and the read was not.
    expect(seen).toEqual(
      ['create', 'write', 'patch', 'share'].map((op) => ({
        op,
        subject: alice.who.did,
      }))
    );

    full = true;
    await refused(
      callWorkspace(host, signed(alice, 'create', { retry: 'other' })),
      'too_large'
    );
    await refused(
      callWorkspace(
        host,
        signed(
          alice,
          'write',
          {
            retry: 'w2',
            edits: [
              {
                kind: 'write',
                path: 'b.txt',
                bytes: bytes('b'),
                expect: null,
              },
            ],
          },
          ws.id
        )
      ),
      'too_large'
    );
    // The workspace is shared by now, so an edit says what it expects.
    await refused(
      callWorkspace(
        host,
        signedPatch(alice, ws.id, 'p2', [
          {
            path: 'docs/guide.md',
            expect: address(bytes('guide three\n')),
            edits: [{ find: 'three', replace: 'four' }],
          },
        ])
      ),
      'too_large'
    );
    // A write that is stale is told so, not that the host is full: it can
    // act on what the path holds, and it stores nothing either way.
    const stale = await refused(
      callWorkspace(
        host,
        signed(
          alice,
          'write',
          {
            retry: 'w3',
            edits: [
              {
                kind: 'write',
                path: 'a.txt',
                bytes: bytes('c'),
                expect: address(bytes('other')),
              },
            ],
          },
          ws.id
        )
      ),
      'stale_write'
    );
    expect((stale as WorkspaceError).details).toMatchObject({
      conflicts: [{ path: 'a.txt', actual: address(bytes('a')) }],
    });
    await refused(
      callWorkspace(
        host,
        signed(alice, 'share', { expectedVersion: 1, members: [] }, ws.id)
      ),
      'too_large'
    );
    // Reading goes on, and nothing of the refused calls was stored.
    const status = (await callWorkspace(
      host,
      signed(alice, 'get', {}, ws.id)
    )) as WorkspaceStatus;
    expect(status).toMatchObject({ seq: 2, changed: 2, shared: true });
    expect(
      (
        (await callWorkspace(host, signed(alice, 'list', {}))) as {
          workspaces: { id: string }[];
        }
      ).workspaces.map((w) => w.id)
    ).toEqual([ws.id]);
    // A caller whose proof does not hold never reaches the host's check.
    const before = seen.length;
    const forged = signed(alice, 'write', write, ws.id);
    await refused(
      callWorkspace(host, {
        ...forged,
        proof: proveAction(Identity.create(), alice.token, {
          scope: 'edit',
          tenant: 'acme',
          repo: 'web',
          paths: ['a.txt'],
          digest: forged.digest,
        }),
      }),
      'bad_proof'
    );
    expect(seen).toHaveLength(before);
    // What the two accepted writes answered: one entry each.
    expect([wrote.seq, patched.seq]).toEqual([1, 2]);
  });

  test('a request sent again is answered from what it committed, also when the host refuses new storage', async () => {
    let checks = 0;
    let full = false;
    const host = {
      authority: s.authority,
      workspaces: s.workspaces,
      storing: (): void => {
        checks += 1;
        if (full) throw new WorkspaceError('too_large', 'the host is full');
      },
    };
    const create = { retry: 'again', name: 'kept' };
    const ws = (await callWorkspace(
      host,
      signed(alice, 'create', create)
    )) as WorkspaceStatus;
    const write = {
      retry: 'w',
      edits: [{ kind: 'write', path: 'a.txt', bytes: bytes('a') }],
    };
    const wrote = (await callWorkspace(
      host,
      signed(alice, 'write', write, ws.id)
    )) as WriteResult;
    const patch = [
      { path: 'docs/guide.md', edits: [{ find: 'two', replace: 'three' }] },
    ];
    const patched = (await callWorkspace(
      host,
      signedPatch(alice, ws.id, 'p', patch)
    )) as WriteResult;
    const share = {
      expectedVersion: 0,
      members: [{ did: bob.who.did, scopes: ['read'], paths: ['**'] }],
    };
    const shared = await callWorkspace(
      host,
      signed(alice, 'share', share, ws.id)
    );

    // The host is full now. Each request, sent again as after a lost
    // answer, gets the answer it would have had.
    full = true;
    expect(
      await callWorkspace(host, signed(alice, 'write', write, ws.id))
    ).toEqual({ ...wrote, retried: true });
    expect(
      await callWorkspace(host, signedPatch(alice, ws.id, 'p', patch))
    ).toEqual({ ...patched, retried: true });
    expect(
      await callWorkspace(host, signed(alice, 'share', share, ws.id))
    ).toEqual(shared);
    const again = (await callWorkspace(
      host,
      signed(alice, 'create', create)
    )) as WorkspaceStatus;
    expect(again).toMatchObject({ id: ws.id, name: 'kept', seq: 2 });
    // A create that reuses the retry id for another request is told so.
    await refused(
      callWorkspace(
        host,
        signed(alice, 'create', { retry: 'again', name: 'other' })
      ),
      'retry_reused'
    );
    // The host was asked once for each of the four first sends, and for
    // none of the requests sent again: a host that counts or reserves
    // storage in its check counts nothing twice.
    expect(checks).toBe(4);
  });
});

describe('what binds a proof to its request', () => {
  test('a call with no digest is refused before its proof is spent', async () => {
    const host = { authority: s.authority, workspaces: s.workspaces };
    const call = signed(alice, 'create', { retry: 'bound' });
    const { digest: _, ...unbound } = call;
    await refused(
      callWorkspace(host, unbound as unknown as WorkspaceCall),
      'malformed'
    );
    await refused(callWorkspace(host, { ...call, digest: '' }), 'malformed');
    // The proof was not spent: the same call with its digest goes through.
    const ws = (await callWorkspace(host, call)) as WorkspaceStatus;
    // A patch needs the digest of its second proof too.
    const patch = signedPatch(alice, ws.id, 'p', [
      { path: 'docs/guide.md', edits: [{ find: 'two', replace: 'three' }] },
    ]);
    const { readDigest: __, ...half } = patch;
    await refused(callWorkspace(host, half), 'malformed');
    expect(((await callWorkspace(host, patch)) as WriteResult).seq).toBe(1);
  });

  test('a proof signed for one request does not pass for another workspace or other content', async () => {
    const host = { authority: s.authority, workspaces: s.workspaces };
    const one = (await callWorkspace(
      host,
      signed(alice, 'create', { retry: 'one' })
    )) as WorkspaceStatus;
    const two = (await callWorkspace(
      host,
      signed(alice, 'create', { retry: 'two' })
    )) as WorkspaceStatus;
    const write = (text: string) => ({
      retry: 'w',
      edits: [{ kind: 'write', path: 'a.txt', bytes: bytes(text) }],
    });
    // Alice signs a write of `safe` to her first workspace. Whoever carries
    // it swaps in her second workspace and other content, and the
    // transport works the digest out from what it received.
    const safe = signed(alice, 'write', write('safe'), one.id);
    await refused(
      callWorkspace(host, {
        ...safe,
        workspace: two.id,
        input: write('evil'),
        digest: digestOf('write', write('evil'), two.id),
      }),
      'bad_proof'
    );
    // Other content for the same workspace does not pass either.
    const other = signed(alice, 'write', write('safe'), one.id);
    await refused(
      callWorkspace(host, {
        ...other,
        input: write('evil'),
        digest: digestOf('write', write('evil'), one.id),
      }),
      'bad_proof'
    );
    // Neither workspace took a write.
    for (const ws of [one, two]) {
      expect(
        (await callWorkspace(
          host,
          signed(alice, 'get', {}, ws.id)
        )) as WorkspaceStatus
      ).toMatchObject({ seq: 0, changed: 0 });
    }
    // The request as it was signed goes through.
    const sent = signed(alice, 'write', write('safe'), one.id);
    expect(((await callWorkspace(host, sent)) as WriteResult).seq).toBe(1);
  });
});

describe('a call as a host hands it over', () => {
  test('the input is checked before the credential, and a call names a workspace only when it acts on one', async () => {
    const host = { authority: s.authority, workspaces: s.workspaces };
    const base = signed(alice, 'list', {});
    // Both the input and the token are bad: the input is what is refused.
    expect(
      await refused(
        callWorkspace(host, {
          ...base,
          op: 'write',
          // It names a workspace, so only its input can be what is wrong
          // with it before the token is looked at.
          workspace: '0'.repeat(32),
          input: { edits: 'nope' },
          token: 'not a token',
        }),
        'malformed'
      )
    ).toBeInstanceOf(WorkspaceError);
    await refused(
      callWorkspace(host, { ...base, workspace: '0'.repeat(32) }),
      'malformed'
    );
    const { workspace: _, ...unnamed } = signed(
      alice,
      'get',
      {},
      '0'.repeat(32)
    );
    await refused(callWorkspace(host, unnamed), 'malformed');
    // With good input, the token is what is refused, by the authority.
    expect(
      await refused(
        callWorkspace(host, { ...base, token: 'not a token' }),
        'malformed'
      )
    ).toBeInstanceOf(AuthorityError);
  });
});

describe('a host’s overview', () => {
  test('it lists every workspace of the repository with where it stands, and no path', async () => {
    const t = await service();
    const a = Identity.create();
    const b = Identity.create();
    const { owner } = await migrated(t, [
      { who: a, grants: editor() },
      { who: b, grants: editor() },
    ]);
    const one = await holder(t, a);
    const two = await holder(t, b);
    const first = await t.workspaces.create(await one.can('edit'), {
      retry: 'one',
      name: 'first',
    });
    const second = await t.workspaces.create(await two.can('edit'), {
      retry: 'two',
    });
    await t.workspaces.write(await two.can('edit'), second.id, {
      retry: 'w',
      edits: [
        { kind: 'write', path: 'secret/plan.md', bytes: bytes('plan\n') },
        { kind: 'delete', path: 'src/util.rs' },
      ],
    });
    await t.workspaces.share(await two.can('edit'), second.id, {
      expectedVersion: 0,
      members: [{ did: a.did, scopes: ['read'], paths: ['docs/**'] }],
    });
    // The host asks with a read authorization of someone it decided may
    // see them all; here the tenant's admin, who is a member of neither.
    const admin = await holder(t, owner, editor(), { kind: 'human' });
    const seen = await t.workspaces.overview(await admin.can('read'));
    expect(seen.next).toBeNull();
    const byId = new Map(seen.workspaces.map((w) => [w.id, w]));
    expect(byId.get(first.id)).toMatchObject({
      name: 'first',
      seq: 0,
      head: null,
      changed: 0,
      members: 0,
      shared: false,
    });
    expect(byId.get(second.id)).toMatchObject({
      seq: 1,
      changed: 2,
      members: 1,
      shared: true,
    });
    expect(byId.get(second.id)?.owner.subject).toBe(b.did);
    expect(JSON.stringify(seen)).not.toContain('plan.md');
    // The admin's own listing stays empty: an overview is not membership.
    expect(
      (await t.workspaces.list(await admin.can('read'))).workspaces
    ).toEqual([]);
    await refused(
      t.workspaces.get(await admin.can('read'), second.id),
      'not_found'
    );
    // It pages by id like a listing, and needs a read authorization.
    const page = await t.workspaces.overview(await admin.can('read'), {
      limit: 1,
    });
    expect(page.workspaces).toHaveLength(1);
    const rest = await t.workspaces.overview(await admin.can('read'), {
      limit: 1,
      after: page.next as string,
    });
    expect([page.workspaces[0]?.id, rest.workspaces[0]?.id].sort()).toEqual(
      [first.id, second.id].sort()
    );
    expect(rest.next).toBeNull();
    await refused(
      t.workspaces.overview(await admin.can('edit')),
      'scope_denied'
    );
  });

  test('a caller of another holder cannot use the dispatcher to reach it', async () => {
    const host = { authority: s.authority, workspaces: s.workspaces };
    const ws = (await callWorkspace(
      host,
      signed(alice, 'create', { retry: 'private' })
    )) as WorkspaceStatus;
    await refused(
      callWorkspace(host, signed(bob, 'get', {}, ws.id)),
      'not_found'
    );
    // The overview is no call: a host reaches it only in its own code.
    await refused(
      callWorkspace(host, {
        ...signed(bob, 'get', {}, ws.id),
        op: 'overview' as never,
      }),
      'malformed'
    );
  });
});
