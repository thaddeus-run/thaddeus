import { AuthorityError, proveAction } from '@thaddeus.run/authority';
import { Identity } from '@thaddeus.run/identity';
import { beforeAll, describe, expect, test } from 'bun:test';

import {
  actionFor,
  callWorkspace,
  parseInput,
  type WorkspaceCall,
  WorkspaceError,
  type WorkspaceOp,
  type WorkspaceStatus,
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

// One call signed by `who`, as a transport without a request digest would
// hand it over.
function signed(
  who: Holder,
  op: WorkspaceOp,
  input: Record<string, unknown>,
  workspace?: string
): WorkspaceCall {
  const action = actionFor(
    op,
    { tenant: 'acme', repo: 'web' },
    parseInput(op, input)
  );
  return {
    op,
    tenant: 'acme',
    repo: 'web',
    ...(workspace === undefined ? {} : { workspace }),
    input,
    token: who.token,
    proof: proveAction(who.who, who.token, action, { now: s.clock.now() }),
  };
}

describe('a host’s check once a call is authorized', () => {
  test('it runs after the credential is accepted, knows whether the call stores, and can refuse it', async () => {
    const seen: { op: string; stores: boolean; subject: string }[] = [];
    let full = false;
    const host = {
      authority: s.authority,
      workspaces: s.workspaces,
      authorized: (
        call: { op: WorkspaceOp; stores: boolean },
        authorization: { subject: string }
      ) => {
        seen.push({ ...call, subject: authorization.subject });
        if (full && call.stores) {
          throw new WorkspaceError('too_large', 'the host is full');
        }
      },
    };
    const ws = (await callWorkspace(
      host,
      signed(alice, 'create', { retry: 'ws' })
    )) as WorkspaceStatus;
    await callWorkspace(host, signed(alice, 'get', {}, ws.id));
    expect(seen).toEqual([
      { op: 'create', stores: true, subject: alice.who.did },
      { op: 'get', stores: false, subject: alice.who.did },
    ]);
    full = true;
    const write = {
      retry: 'w',
      edits: [{ kind: 'write', path: 'a.txt', bytes: bytes('a') }],
    };
    await refused(
      callWorkspace(host, signed(alice, 'write', write, ws.id)),
      'too_large'
    );
    // Reading goes on, and nothing of the refused write was stored.
    const status = (await callWorkspace(
      host,
      signed(alice, 'get', {}, ws.id)
    )) as WorkspaceStatus;
    expect(status).toMatchObject({ seq: 0, changed: 0 });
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
        }),
      }),
      'bad_proof'
    );
    expect(seen).toHaveLength(before);
  });

  test('the input is checked before the credential, and a call names a workspace only when it acts on one', async () => {
    const host = { authority: s.authority, workspaces: s.workspaces };
    const base = signed(alice, 'list', {});
    // Both the input and the token are bad: the input is what is refused.
    expect(
      await refused(
        callWorkspace(host, {
          ...base,
          op: 'write',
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
