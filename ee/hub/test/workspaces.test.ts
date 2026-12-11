import { Identity, ready } from '@thaddeus.run/identity';
import { address } from '@thaddeus.run/store';
import {
  closeSession,
  openSession,
  WorkspaceClient,
  WorkspaceRefusal,
} from '@thaddeus.run/workspace';
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from 'bun:test';

import type { WorkspaceRow } from '../src/server/workspace';
import { type CookieJar, signInByMagicLink } from './support/browser';
import { type Dev, startDev } from './support/dev';
import {
  createOrg,
  linkKeyByHook,
  setMember,
  tenantIdOf,
  userIdOf,
} from './support/hub';
import { migrateRepo } from './support/migrate';
import { call, evict } from './support/trusted';
import {
  meter,
  rowsOf,
  setLimit,
  settled,
  type TransferReport,
  usageOf,
} from './support/usage';

// Remote workspaces through ThadHub's signed routes, as external agents
// reach them: each agent has its own key and a session a member's linked
// machine opened for it, and talks to the hub only through the workspace
// client. Alice is an admin of `org` and moved `app` in; Bob is a member
// with read and edit on it. Each runs one agent.
setDefaultTimeout(60_000);

let dev: Dev;
let alice: CookieJar;
let bob: CookieJar;
let aliceKey: Identity;
let bobKey: Identity;
let orgId = '';
let service = '';
let url = '';
const org = `acme-${crypto.randomUUID().slice(0, 6)}`;
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const text = (data: Uint8Array | undefined): string =>
  new TextDecoder().decode(data ?? new Uint8Array());
const id = (content: string): string => address(bytes(content));

const FILES = {
  'README.md': 'hello\n',
  'src/main.rs': 'fn main() { run(); }\n',
  'src/lib.rs': 'pub fn run() {}\n',
};

beforeAll(async () => {
  await ready();
  dev = await startDev();
  alice = await signInByMagicLink(dev.base, 'alice@hub.test');
  bob = await signInByMagicLink(dev.base, 'bob@hub.test');
  expect((await createOrg(alice, org)).status).toBe(201);
  aliceKey = Identity.create();
  bobKey = Identity.create();
  await linkKeyByHook(dev, 'alice@hub.test', aliceKey.did);
  await linkKeyByHook(dev, 'bob@hub.test', bobKey.did);
  await migrateRepo(dev, aliceKey, org, 'app', [FILES]);
  expect(
    (
      await setMember(alice, org, 'bob@hub.test', [
        { repo: 'app', scopes: ['read', 'edit'], paths: ['**'] },
      ])
    ).status
  ).toBe(204);
  orgId = await tenantIdOf(dev, org);
  service = await call<string>(dev, orgId, 'did');
  url = `${dev.base}/api/trusted/${org}`;
}, 300_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

// An agent: a fresh key that is linked to nobody, with a session the
// member's linked machine opens for it on the hub's issue route.
async function agent(machine: Identity, ttlMs?: number) {
  const key = Identity.create();
  const session = await openSession({
    url,
    tenant: orgId,
    service,
    principal: machine,
    subject: key.did,
    grants: [{ repo: 'app', scopes: ['read', 'edit'], paths: ['**'] }],
    ...(ttlMs === undefined ? {} : { ttlMs }),
  });
  const client = new WorkspaceClient({
    url,
    tenant: orgId,
    repo: 'app',
    key,
    token: session.token,
  });
  return { key, client, session };
}

async function refusal(work: Promise<unknown>): Promise<WorkspaceRefusal> {
  const caught = await work.then(
    () => null,
    (error: unknown) => error
  );
  expect(caught).toBeInstanceOf(WorkspaceRefusal);
  return caught as WorkspaceRefusal;
}

const rows = async (
  jar: CookieJar
): Promise<{ status: number; workspaces: WorkspaceRow[] }> => {
  const res = await jar.fetch(`/api/workspaces/${org}/app`);
  if (res.status !== 200) return { status: res.status, workspaces: [] };
  const body: { workspaces: WorkspaceRow[] } = await res.json();
  return { status: res.status, workspaces: body.workspaces };
};

describe('two agents on ThadHub', () => {
  test('each works in its own workspace, and neither reaches the other’s', async () => {
    const one = await agent(aliceKey);
    const two = await agent(bobKey);
    const first = await one.client.create({ name: 'agent one' });
    const second = await two.client.create({ name: 'agent two' });
    expect(first.base).toMatchObject({ view: 'main', version: 1 });
    expect(first.owner).toEqual({
      principal: aliceKey.did,
      subject: one.key.did,
      kind: 'agent',
    });
    expect(
      (await one.client.files(first.id)).entries.map((e) => e.path)
    ).toEqual(Object.keys(FILES).sort());

    const written = await one.client.write(first.id, [
      { kind: 'write', path: 'src/one.rs', bytes: bytes('fn one() {}\n') },
      {
        kind: 'write',
        path: 'src/lib.rs',
        bytes: bytes('pub fn run() { one() }\n'),
        expect: id(FILES['src/lib.rs']),
      },
    ]);
    expect(written.seq).toBe(1);
    await two.client.patch(second.id, [
      { path: 'src/lib.rs', edits: [{ find: 'run', replace: 'run_two' }] },
    ]);
    expect(
      text((await one.client.readFile(first.id, 'src/lib.rs'))?.bytes)
    ).toBe('pub fn run() { one() }\n');
    expect(
      text((await two.client.readFile(second.id, 'src/lib.rs'))?.bytes)
    ).toBe('pub fn run_two() {}\n');
    expect(await two.client.readFile(second.id, 'src/one.rs')).toBeNull();
    expect(
      (await two.client.query(second.id, { text: 'run_two' })).matches
    ).toEqual([
      { path: 'src/lib.rs', line: 1, column: 8, text: 'pub fn run_two() {}' },
    ]);
    expect((await one.client.changes(first.id)).changes).toHaveLength(2);

    const hidden = await refusal(two.client.get(first.id));
    expect([hidden.status, hidden.code]).toEqual([404, 'not_found']);
    expect(
      (await refusal(two.client.read(first.id, ['src/one.rs']))).code
    ).toBe('not_found');
    expect(
      (
        await refusal(
          two.client.write(first.id, [
            { kind: 'write', path: 'src/one.rs', bytes: bytes('two') },
          ])
        )
      ).code
    ).toBe('not_found');
    expect((await one.client.list()).workspaces.map((w) => w.id)).toEqual([
      first.id,
    ]);
    expect((await two.client.list()).workspaces.map((w) => w.id)).toEqual([
      second.id,
    ]);
    // The repository itself is as it was moved in.
    const tree = await alice.fetch(`/api/tree/${org}/app`);
    expect(tree.status).toBe(200);
    expect(JSON.stringify(await tree.json())).not.toContain('src/one.rs');
  });

  test('a shared workspace takes both agents’ edits and refuses the stale one', async () => {
    const one = await agent(aliceKey);
    const two = await agent(bobKey);
    const ws = await one.client.create();
    await one.client.share(
      ws.id,
      [{ did: two.key.did, scopes: ['read', 'edit'], paths: ['src/**'] }],
      0
    );
    const base = id(FILES['src/main.rs']);
    await one.client.write(ws.id, [
      {
        kind: 'write',
        path: 'src/main.rs',
        bytes: bytes('fn main() { one(); }\n'),
        expect: base,
      },
    ]);
    const stale = await refusal(
      two.client.write(ws.id, [
        {
          kind: 'write',
          path: 'src/main.rs',
          bytes: bytes('fn main() { two(); }\n'),
          expect: base,
        },
      ])
    );
    expect([stale.status, stale.code]).toEqual([409, 'stale_write']);
    expect(stale.details).toEqual({
      seq: 1,
      conflicts: [
        {
          path: 'src/main.rs',
          expected: base,
          actual: id('fn main() { one(); }\n'),
        },
      ],
    });
    const blind = await refusal(
      two.client.write(ws.id, [
        { kind: 'write', path: 'src/main.rs', bytes: bytes('blind\n') },
      ])
    );
    expect([blind.status, blind.code]).toEqual([428, 'expectation_required']);
    await two.client.patch(ws.id, [
      {
        path: 'src/main.rs',
        expect: id('fn main() { one(); }\n'),
        edits: [{ find: 'one();', replace: 'one(); two();' }],
      },
    ]);
    expect(text((await one.client.readFile(ws.id, 'src/main.rs'))?.bytes)).toBe(
      'fn main() { one(); two(); }\n'
    );
    const outside = await refusal(two.client.read(ws.id, ['README.md']));
    expect([outside.status, outside.code]).toEqual([403, 'scope_denied']);
    // Left out of the membership, the second agent loses the workspace.
    await one.client.share(ws.id, [], 1);
    expect((await refusal(two.client.get(ws.id))).code).toBe('not_found');
  });

  test('a workspace is there after the tenant object is evicted and after a restart', async () => {
    const one = await agent(aliceKey);
    const ws = await one.client.create({ name: 'survives' });
    const first = await one.client.write(
      ws.id,
      [{ kind: 'write', path: 'notes/a.md', bytes: bytes('before\n') }],
      { retry: 'kept' }
    );
    await evict(dev, orgId);
    expect(text((await one.client.readFile(ws.id, 'notes/a.md'))?.bytes)).toBe(
      'before\n'
    );
    await dev.restart();
    const after = await one.client.get(ws.id);
    expect(after).toMatchObject({
      name: 'survives',
      seq: 1,
      changed: 1,
      head: first.entry,
    });
    // The write sent again after the restart answers from what it committed.
    const again = await one.client.write(
      ws.id,
      [{ kind: 'write', path: 'notes/a.md', bytes: bytes('before\n') }],
      { retry: 'kept' }
    );
    expect(again).toMatchObject({ seq: 1, retried: true, entry: first.entry });
    await one.client.patch(ws.id, [
      { path: 'notes/a.md', edits: [{ find: 'before', replace: 'after' }] },
    ]);
    expect(text((await one.client.readFile(ws.id, 'notes/a.md'))?.bytes)).toBe(
      'after\n'
    );
  }, 300_000);
});

describe('what ThadHub shows', () => {
  test('an admin sees every workspace of the repository with where it stands; nobody else does', async () => {
    const one = await agent(aliceKey);
    const two = await agent(bobKey);
    const mine = await one.client.create({ name: 'shown one' });
    const theirs = await two.client.create({ name: 'shown two' });
    await two.client.write(theirs.id, [
      { kind: 'write', path: 'a.txt', bytes: bytes('a\n') },
      { kind: 'write', path: 'b.txt', bytes: bytes('b\n') },
    ]);
    await two.client.write(theirs.id, [{ kind: 'delete', path: 'README.md' }]);
    const seen = await rows(alice);
    expect(seen.status).toBe(200);
    const row = (wanted: string) =>
      seen.workspaces.find((w) => w.id === wanted) as WorkspaceRow;
    expect(row(mine.id)).toMatchObject({
      name: 'shown one',
      base: { view: 'main', version: 1 },
      owner: { key: one.key.did, member: aliceKey.did, kind: 'agent' },
      seq: 0,
      changed: 0,
      members: 0,
    });
    expect(row(theirs.id)).toMatchObject({
      name: 'shown two',
      owner: { key: two.key.did, member: bobKey.did, kind: 'agent' },
      seq: 2,
      changed: 3,
    });
    expect(row(theirs.id).updatedAt).toBeGreaterThanOrEqual(
      row(theirs.id).createdAt
    );
    // The listing names no path and holds no content.
    const raw = JSON.stringify(seen.workspaces);
    expect(raw).not.toContain('a.txt');
    expect(raw).not.toContain('README');
    // Bob is a member, not an admin: the shared 404, as on settings pages.
    expect((await rows(bob)).status).toBe(404);
    const anonymous = await fetch(`${dev.base}/api/workspaces/${org}/app`);
    expect(anonymous.status).toBe(401);
    expect(
      (await alice.fetch(`/api/workspaces/${org}/no-such-repo`)).status
    ).toBe(404);
  });
});

describe('sessions and limits on ThadHub', () => {
  test('a closed session is refused, and so is a credential without its key', async () => {
    const one = await agent(aliceKey);
    const ws = await one.client.create();
    expect(await one.client.session('edit')).toMatchObject({
      tenant: orgId,
      repo: 'app',
      principal: aliceKey.did,
      subject: one.key.did,
      kind: 'agent',
    });
    const thief = new WorkspaceClient({
      url,
      tenant: orgId,
      repo: 'app',
      key: Identity.create(),
      token: one.session.token,
    });
    const stolen = await refusal(thief.get(ws.id));
    expect([stolen.status, stolen.code]).toEqual([403, 'bad_proof']);
    const unsigned = await fetch(`${url}/app/workspaces/${ws.id}/get`, {
      method: 'POST',
    });
    expect(unsigned.status).toBe(401);
    await closeSession({
      url,
      tenant: orgId,
      service,
      actor: one.key,
      target: { credential: one.session.token },
    });
    const closed = await refusal(one.client.get(ws.id));
    expect([closed.status, closed.code]).toEqual([403, 'revoked']);
    // The member opens a new session for the same agent key, which still
    // owns the workspace.
    const renewed = await openSession({
      url,
      tenant: orgId,
      service,
      principal: aliceKey,
      subject: one.key.did,
      grants: [{ repo: 'app', scopes: ['read', 'edit'], paths: ['**'] }],
    });
    one.client.renew(renewed.token);
    expect((await one.client.get(ws.id)).id).toBe(ws.id);
  });

  test('a member who loses the repository loses the workspaces of their agents', async () => {
    const two = await agent(bobKey);
    const ws = await two.client.create();
    expect((await setMember(alice, org, 'bob@hub.test', [])).status).toBe(204);
    const denied = await refusal(two.client.get(ws.id));
    expect(denied.status).toBe(403);
    expect(['policy_denied', 'revoked']).toContain(denied.code);
    expect(
      (
        await setMember(alice, org, 'bob@hub.test', [
          { repo: 'app', scopes: ['read', 'edit'], paths: ['**'] },
        ])
      ).status
    ).toBe(204);
  });

  test('workspace calls are counted for the member behind the agent, in group machine', async () => {
    const aliceId = await userIdOf(dev, 'alice@hub.test');
    const report = () => meter(dev, `org|${orgId}`, 'report');
    const machine = (r: TransferReport) =>
      rowsOf(r, `user:${aliceId}`, 'machine').requests;
    const before = await settled(() => report());
    const one = await agent(aliceKey);
    const ws = await one.client.create();
    await one.client.write(ws.id, [
      { kind: 'write', path: 'counted.txt', bytes: bytes('counted\n') },
    ]);
    await one.client.read(ws.id, ['counted.txt']);
    // The session, the create, the write and the read.
    const after = await settled(async () => {
      const now = await report();
      return machine(now) >= machine(before) + 4 ? now : undefined;
    });
    expect(machine(after)).toBe(machine(before) + 4);
  });

  test('at the storage limit a write is refused and a read still answers', async () => {
    const one = await agent(aliceKey);
    const ws = await one.client.create({ retry: 'before-the-limit' });
    const kept = [
      { kind: 'write' as const, path: 'kept.txt', bytes: bytes('kept\n') },
    ];
    const wrote = await one.client.write(ws.id, kept, { retry: 'kept' });
    const used = (await usageOf(dev, org)).bytes;
    await setLimit(dev, org, { storage: used });
    try {
      const full = await refusal(
        one.client.write(ws.id, [
          { kind: 'write', path: 'more.txt', bytes: bytes('more\n') },
        ])
      );
      expect([full.status, full.code]).toEqual([403, 'storage_limit']);
      expect((await refusal(one.client.create())).code).toBe('storage_limit');
      expect(text((await one.client.readFile(ws.id, 'kept.txt'))?.bytes)).toBe(
        'kept\n'
      );
      expect((await one.client.get(ws.id)).seq).toBe(1);
      // What committed before the limit is answered when it is sent again,
      // as after a lost answer: it stores nothing new.
      expect(await one.client.write(ws.id, kept, { retry: 'kept' })).toEqual({
        ...wrote,
        retried: true,
      });
      expect((await one.client.create({ retry: 'before-the-limit' })).id).toBe(
        ws.id
      );
      // A stranger's signature learns nothing about the limit.
      const thief = new WorkspaceClient({
        url,
        tenant: orgId,
        repo: 'app',
        key: Identity.create(),
        token: one.session.token,
      });
      expect(
        (
          await refusal(
            thief.write(ws.id, [
              { kind: 'write', path: 'x.txt', bytes: bytes('x') },
            ])
          )
        ).code
      ).toBe('bad_proof');
    } finally {
      await setLimit(dev, org, { storage: null });
    }
    await one.client.write(ws.id, [
      { kind: 'write', path: 'more.txt', bytes: bytes('more\n') },
    ]);
    expect((await one.client.get(ws.id)).seq).toBe(2);
  });
});
