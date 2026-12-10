import { proveAction } from '@thaddeus.run/authority';
import { Identity } from '@thaddeus.run/identity';
import { address, decodeRecord, encodeRecord } from '@thaddeus.run/store';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import {
  actionFor,
  BODY_LIMIT,
  closeSession,
  createWorkspaceHandler,
  encodeProof,
  openSession,
  PROOF_HEADER,
  requestDigest,
  TOKEN_HEADER,
  WorkspaceClient,
  type WorkspaceRefusal,
} from '../src';
import {
  bytes,
  editor,
  HEAD_FILES,
  migrated,
  refused,
  type Service,
  service,
  text,
} from './helpers';

const id = (content: string): string => address(bytes(content));

// The workspace API served over real HTTP on a local port, and agents that
// reach it only through the client: their own key, a credential, requests.
let s: Service;
let server: ReturnType<typeof Bun.serve>;
let url: string;
let alice: Identity;
let bob: Identity;
// Every request body and status the server saw, newest last, with the
// credential it came with.
const seen: {
  path: string;
  bytes: number;
  status: number;
  token: string | null;
}[] = [];

beforeAll(async () => {
  s = await service();
  alice = Identity.create();
  bob = Identity.create();
  await migrated(s, [
    { who: alice, kind: 'human', grants: editor() },
    { who: bob, kind: 'human', grants: editor() },
  ]);
  const handler = createWorkspaceHandler({
    authority: s.authority,
    workspaces: s.workspaces,
    prefix: '/api/trusted',
    now: s.clock.now,
  });
  server = Bun.serve({
    port: 0,
    maxRequestBodySize: BODY_LIMIT * 2,
    fetch: async (request) => {
      const copy = request.clone();
      const response = await handler(request);
      seen.push({
        path: new URL(request.url).pathname,
        bytes: (await copy.arrayBuffer()).byteLength,
        status: response.status,
        token: request.headers.get(TOKEN_HEADER),
      });
      return response;
    },
  });
  url = `http://localhost:${server.port}/api/trusted/acme`;
});

afterAll(async () => {
  await server.stop(true);
});

// An agent: a fresh key, and a session the member `via` opens for it over
// HTTP. The agent's client signs with the agent key only.
async function agent(
  via: Identity,
  options: { paths?: string[]; ttlMs?: number } = {}
) {
  const key = Identity.create();
  const paths = options.paths ?? ['**'];
  const session = await openSession({
    url,
    tenant: 'acme',
    service: s.authority.did,
    principal: via,
    subject: key.did,
    grants: [{ repo: 'web', scopes: ['read', 'edit'], paths }],
    ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
  });
  const client = new WorkspaceClient({
    url,
    tenant: 'acme',
    repo: 'web',
    key,
    token: session.token,
    covered: { paths },
  });
  return { key, client, session };
}

describe('two agents over HTTP', () => {
  test('each opens its own workspace, edits it and sees only its own', async () => {
    const one = await agent(alice);
    const two = await agent(bob);
    const first = await one.client.create({ name: 'agent one' });
    const second = await two.client.create({ name: 'agent two' });
    expect(first.id).not.toBe(second.id);
    expect(first.base).toEqual(second.base);
    expect(first.owner).toEqual({
      principal: alice.did,
      subject: one.key.did,
      kind: 'agent',
    });

    const written = await one.client.write(first.id, [
      { kind: 'write', path: 'src/one.rs', bytes: bytes('fn one() {}\n') },
      {
        kind: 'write',
        path: 'src/lib.rs',
        bytes: bytes('pub fn run() { one() }\n'),
        expect: id(HEAD_FILES['src/lib.rs']),
      },
    ]);
    expect(written.seq).toBe(1);
    await two.client.patch(second.id, [
      {
        path: 'src/lib.rs',
        edits: [{ find: 'run', replace: 'run_two' }],
      },
    ]);

    expect(
      text((await one.client.readFile(first.id, 'src/lib.rs'))?.bytes)
    ).toBe('pub fn run() { one() }\n');
    expect(
      text((await two.client.readFile(second.id, 'src/lib.rs'))?.bytes)
    ).toBe('pub fn run_two() {}\n');
    expect(await two.client.readFile(second.id, 'src/one.rs')).toBeNull();
    expect(
      (await one.client.files(first.id, { prefix: 'src/' })).entries.map(
        (e) => e.path
      )
    ).toEqual(['src/lib.rs', 'src/main.rs', 'src/one.rs', 'src/util.rs']);
    expect((await one.client.changes(first.id)).changes).toHaveLength(2);
    expect(
      (await two.client.query(second.id, { text: 'run_two' })).matches
    ).toEqual([
      {
        path: 'src/lib.rs',
        line: 1,
        column: 8,
        text: 'pub fn run_two() {}',
      },
    ]);

    // Neither reaches the other's workspace, and each lists only its own.
    const hidden = (await refused(
      two.client.get(first.id),
      'not_found'
    )) as WorkspaceRefusal;
    expect(hidden.status).toBe(404);
    await refused(two.client.read(first.id, ['src/one.rs']), 'not_found');
    await refused(
      two.client.write(first.id, [
        { kind: 'write', path: 'src/one.rs', bytes: bytes('two was here') },
      ]),
      'not_found'
    );
    expect((await one.client.list()).workspaces.map((w) => w.id)).toEqual([
      first.id,
    ]);
    expect((await two.client.list()).workspaces.map((w) => w.id)).toEqual([
      second.id,
    ]);
  });

  test('a shared workspace takes both agents’ writes and refuses the stale one with what the path holds', async () => {
    const one = await agent(alice);
    const two = await agent(bob);
    const ws = await one.client.create();
    const shared = await one.client.share(
      ws.id,
      [{ did: two.key.did, scopes: ['read', 'edit'], paths: ['src/**'] }],
      0
    );
    expect(shared.version).toBe(1);
    expect((await two.client.list()).workspaces.map((w) => w.id)).toEqual([
      ws.id,
    ]);
    const base = (await two.client.readFile(ws.id, 'src/main.rs'))
      ?.contentId as string;
    await one.client.write(ws.id, [
      {
        kind: 'write',
        path: 'src/main.rs',
        bytes: bytes('fn main() { one(); }\n'),
        expect: base,
      },
    ]);
    const stale = (await refused(
      two.client.write(ws.id, [
        {
          kind: 'write',
          path: 'src/main.rs',
          bytes: bytes('fn main() { two(); }\n'),
          expect: base,
        },
      ]),
      'stale_write'
    )) as WorkspaceRefusal;
    expect(stale.status).toBe(409);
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
    const blind = (await refused(
      two.client.write(ws.id, [
        { kind: 'write', path: 'src/main.rs', bytes: bytes('blind\n') },
      ]),
      'expectation_required'
    )) as WorkspaceRefusal;
    expect(blind.status).toBe(428);
    // The second agent takes what is there and edits on top of it.
    const merged = await two.client.patch(ws.id, [
      {
        path: 'src/main.rs',
        expect: id('fn main() { one(); }\n'),
        edits: [{ find: 'one();', replace: 'one(); two();' }],
      },
    ]);
    expect(merged.seq).toBe(2);
    expect(text((await one.client.readFile(ws.id, 'src/main.rs'))?.bytes)).toBe(
      'fn main() { one(); two(); }\n'
    );
    // Outside the paths it was given, the member is refused.
    const outside = (await refused(
      two.client.read(ws.id, ['docs/guide.md']),
      'scope_denied'
    )) as WorkspaceRefusal;
    expect(outside.status).toBe(403);
    expect(outside.details).toEqual({ path: 'docs/guide.md' });
  });

  test('a patch sends the change, not the file', async () => {
    const one = await agent(alice);
    const ws = await one.client.create();
    const big = `${'// filler line of a large file\n'.repeat(20_000)}const MARK = 1;\n`;
    await one.client.write(ws.id, [
      { kind: 'write', path: 'src/big.rs', bytes: bytes(big) },
    ]);
    const before = seen.length;
    await one.client.patch(ws.id, [
      {
        path: 'src/big.rs',
        edits: [{ find: 'MARK = 1', replace: 'MARK = 2' }],
      },
    ]);
    const sent = seen.slice(before);
    expect(sent).toHaveLength(1);
    expect(big.length).toBeGreaterThan(600_000);
    expect(sent[0]?.bytes).toBeLessThan(1_000);
    const read = await one.client.readFile(ws.id, 'src/big.rs');
    expect(text(read?.bytes).endsWith('const MARK = 2;\n')).toBe(true);
    expect(read?.bytes.length).toBe(big.length);
  });
});

describe('signed requests', () => {
  // One raw signed request, built by hand so a test can break one part.
  async function raw(
    who: Awaited<ReturnType<typeof agent>>,
    path: string,
    input: Record<string, unknown>,
    change: {
      body?: (body: Uint8Array) => Uint8Array;
      signer?: Identity;
      sendPath?: string;
      tenant?: string;
    } = {}
  ): Promise<Response> {
    const full = `/api/trusted/acme/web/workspaces/${path}`;
    const body = encodeRecord(input);
    const op = path.split('/').at(-1) as 'get';
    const action = actionFor(
      op,
      { tenant: change.tenant ?? 'acme', repo: 'web' },
      input,
      await requestDigest('POST', full, body)
    );
    const proof = proveAction(
      change.signer ?? who.key,
      who.session.token,
      action
    );
    return fetch(`http://localhost:${server.port}${change.sendPath ?? full}`, {
      method: 'POST',
      headers: {
        [TOKEN_HEADER]: who.session.token,
        [PROOF_HEADER]: encodeProof(proof),
      },
      body: (change.body?.(body) ?? body).slice(),
    });
  }

  const refusal = async (response: Response) =>
    (await response.json()) as { error: string; message: string };

  test('a request answers a store record, and a refusal a code with a status', async () => {
    const one = await agent(alice);
    const ok = await raw(one, 'create', { retry: 'raw-create' });
    expect(ok.status).toBe(200);
    const made = decodeRecord(new Uint8Array(await ok.arrayBuffer())) as {
      id: string;
    };
    expect(made.id).toMatch(/^[0-9a-f]{32}$/);
    const missing = await raw(one, `${'0'.repeat(32)}/get`, {});
    expect(missing.status).toBe(404);
    expect((await refusal(missing)).error).toBe('not_found');
    const bad = await raw(one, `${made.id}/write`, {
      retry: 'x',
      edits: [{ kind: 'rename', path: 'a.txt' }],
    });
    expect(bad.status).toBe(400);
    expect((await refusal(bad)).error).toBe('malformed');
  });

  test('a body changed after signing, a proof used twice and a proof for another path are refused', async () => {
    const one = await agent(alice);
    const ws = await one.client.create();
    const tampered = await raw(
      one,
      `${ws.id}/files`,
      { limit: 1 },
      { body: () => encodeRecord({ limit: 2 }) }
    );
    expect(tampered.status).toBe(403);
    expect((await refusal(tampered)).error).toBe('bad_proof');

    // The same signed request sent twice: the second spends a used nonce.
    const full = `/api/trusted/acme/web/workspaces/${ws.id}/get`;
    const body = encodeRecord({});
    const action = actionFor(
      'get',
      { tenant: 'acme', repo: 'web' },
      {},
      await requestDigest('POST', full, body)
    );
    const headers = {
      [TOKEN_HEADER]: one.session.token,
      [PROOF_HEADER]: encodeProof(
        proveAction(one.key, one.session.token, action)
      ),
    };
    const send = () =>
      fetch(`http://localhost:${server.port}${full}`, {
        method: 'POST',
        headers,
        body: body.slice(),
      });
    expect((await send()).status).toBe(200);
    const replayed = await send();
    expect(replayed.status).toBe(403);
    expect((await refusal(replayed)).error).toBe('replayed');

    // A proof made for one workspace's path, sent to another's.
    const other = await one.client.create();
    const moved = await raw(
      one,
      `${ws.id}/get`,
      {},
      { sendPath: `/api/trusted/acme/web/workspaces/${other.id}/get` }
    );
    expect((await refusal(moved)).error).toBe('bad_proof');
  });

  test('a credential does nothing without its holder’s key', async () => {
    const one = await agent(alice);
    const ws = await one.client.create();
    const stolen = await raw(one, `${ws.id}/get`, {}, { signer: bob });
    expect(stolen.status).toBe(403);
    expect((await refusal(stolen)).error).toBe('bad_proof');
    const thief = new WorkspaceClient({
      url,
      tenant: 'acme',
      repo: 'web',
      key: Identity.create(),
      token: one.session.token,
    });
    await refused(thief.get(ws.id), 'bad_proof');
    await refused(thief.list(), 'bad_proof');
  });

  test('requests without a signature, to another tenant or of another method are refused', async () => {
    const one = await agent(alice);
    const ws = await one.client.create();
    const path = `/api/trusted/acme/web/workspaces/${ws.id}/get`;
    const unsigned = await fetch(`http://localhost:${server.port}${path}`, {
      method: 'POST',
    });
    expect(unsigned.status).toBe(401);
    expect((await refusal(unsigned)).error).toBe('unsigned');
    const got = await fetch(`http://localhost:${server.port}${path}`);
    expect(got.status).toBe(405);
    const nowhere = await fetch(
      `http://localhost:${server.port}/api/trusted/acme/web/nothing`,
      { method: 'POST' }
    );
    expect(nowhere.status).toBe(404);
    // Signed for acme, sent to another tenant's address.
    const elsewhere = await raw(
      one,
      `${ws.id}/get`,
      {},
      { sendPath: `/api/trusted/other/web/workspaces/${ws.id}/get` }
    );
    expect(elsewhere.status).toBe(403);
    expect(['wrong_tenant', 'bad_proof']).toContain(
      (await refusal(elsewhere)).error
    );
    const huge = await fetch(
      `http://localhost:${server.port}/api/trusted/acme/web/workspaces/${ws.id}/write`,
      {
        method: 'POST',
        headers: {
          [TOKEN_HEADER]: one.session.token,
          [PROOF_HEADER]: 'e30',
        },
        body: new Uint8Array(BODY_LIMIT + 1),
      }
    );
    expect(huge.status).toBe(413);
    expect((await refusal(huge)).error).toBe('too_large');
  });
});

describe('sessions', () => {
  test('a session says what it may do, and ends when it is closed', async () => {
    const one = await agent(alice, { paths: ['src/**'] });
    const now = await one.client.session('edit');
    expect(now).toMatchObject({
      tenant: 'acme',
      repo: 'web',
      principal: alice.did,
      subject: one.key.did,
      kind: 'agent',
      scope: 'edit',
      paths: ['src/**'],
      expiresAt: one.session.expiresAt,
    });
    // The session covers src/ only: a workspace it opens reads only src/.
    const ws = await one.client.create();
    expect(
      (await one.client.files(ws.id)).entries.every((e) =>
        e.path.startsWith('src/')
      )
    ).toBe(true);
    await refused(one.client.read(ws.id, ['docs/guide.md']), 'scope_denied');
    await refused(one.client.session('integrate'), 'scope_denied');

    await closeSession({
      url,
      tenant: 'acme',
      service: s.authority.did,
      actor: one.key,
      target: { credential: one.session.token },
    });
    await refused(one.client.session('edit'), 'revoked');
    await refused(one.client.get(ws.id), 'revoked');
    // A revocation that names nothing to revoke is bad input, not a crash.
    const empty = await fetch(`${url}/revoke`, {
      method: 'POST',
      body: encodeRecord({
        request: {
          service: s.authority.did,
          tenant: 'acme',
          actor: one.key.did,
        },
        proof: { timestamp: 0, nonce: 'n', signature: '' },
      }),
    });
    expect(empty.status).toBe(400);
    expect(((await empty.json()) as { error: string }).error).toBe('malformed');
  });

  test('a session that expires mid-task is refused, and the agent goes on with a new one', async () => {
    const one = await agent(alice, { ttlMs: 60_000 });
    const ws = await one.client.create();
    await one.client.write(ws.id, [
      { kind: 'write', path: 'a.txt', bytes: bytes('before\n') },
    ]);
    s.clock.advance(61_000);
    const expired = (await refused(
      one.client.write(ws.id, [
        { kind: 'write', path: 'a.txt', bytes: bytes('after\n') },
      ]),
      'expired'
    )) as WorkspaceRefusal;
    expect(expired.status).toBe(403);
    const renewed = await openSession({
      url,
      tenant: 'acme',
      service: s.authority.did,
      principal: alice,
      subject: one.key.did,
      grants: editor(),
    });
    one.client.renew(renewed.token);
    await one.client.write(ws.id, [
      {
        kind: 'write',
        path: 'a.txt',
        bytes: bytes('after\n'),
        expect: id('before\n'),
      },
    ]);
    expect(text((await one.client.readFile(ws.id, 'a.txt'))?.bytes)).toBe(
      'after\n'
    );
  });

  test('a session is opened only by a member, for grants the member holds', async () => {
    const stranger = Identity.create();
    const key = Identity.create();
    await refused(
      openSession({
        url,
        tenant: 'acme',
        service: s.authority.did,
        principal: stranger,
        subject: key.did,
        grants: editor(),
      }),
      'not_a_member'
    );
    await refused(
      openSession({
        url,
        tenant: 'acme',
        service: s.authority.did,
        principal: alice,
        subject: key.did,
        grants: [{ repo: 'web', scopes: ['integrate'], paths: ['**'] }],
      }),
      'policy_denied'
    );
    await refused(
      openSession({
        url: url.replace('/acme', '/other'),
        tenant: 'acme',
        service: s.authority.did,
        principal: alice,
        subject: key.did,
        grants: editor(),
      }),
      'malformed'
    );
  });

  test('a call keeps the credential it started with when the client is given a new one meanwhile', async () => {
    const one = await agent(alice);
    const ws = await one.client.create();
    // A second credential for the same key, as a renewed session gives.
    const renewed = await openSession({
      url,
      tenant: 'acme',
      service: s.authority.did,
      principal: alice,
      subject: one.key.did,
      grants: [{ repo: 'web', scopes: ['read', 'edit'], paths: ['**'] }],
    });
    // A patch hashes twice before it signs its request: once for its read
    // proof and once for the request. The new credential arrives between
    // the two, at the third digest.
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    let digests = 0;
    crypto.subtle.digest = ((...args: Parameters<typeof digest>) => {
      digests += 1;
      if (digests === 3) one.client.renew(renewed.token);
      return digest(...args);
    }) as typeof crypto.subtle.digest;
    try {
      const patched = await one.client.patch(ws.id, [
        { path: 'docs/guide.md', edits: [{ find: 'two', replace: 'three' }] },
      ]);
      expect(patched.seq).toBe(1);
    } finally {
      crypto.subtle.digest = digest;
    }
    expect(digests).toBeGreaterThanOrEqual(4);
    // The patch went out under the credential it started with, not the new
    // one.
    const sent = seen.findLast((r) => r.path.endsWith(`${ws.id}/patch`));
    expect(sent?.status).toBe(200);
    expect(sent?.token === one.session.token).toBe(true);
    expect(sent?.token === renewed.token).toBe(false);
    // The next call uses the new credential.
    const credentialOf = async (token: string): Promise<string> =>
      (
        await new WorkspaceClient({
          url,
          tenant: 'acme',
          repo: 'web',
          key: one.key,
          token,
        }).session()
      ).credential;
    const now = (await one.client.session()).credential;
    expect(now).toBe(await credentialOf(renewed.token));
    expect(now).not.toBe(await credentialOf(one.session.token));
  });

  test('the same write sent again after a lost answer commits once', async () => {
    const one = await agent(alice);
    const ws = await one.client.create();
    const edits = [
      { kind: 'write' as const, path: 'a.txt', bytes: bytes('once\n') },
    ];
    const first = await one.client.write(ws.id, edits, { retry: 'again' });
    const second = await one.client.write(ws.id, edits, { retry: 'again' });
    expect(second).toEqual({ ...first, retried: true });
    expect((await one.client.get(ws.id)).seq).toBe(1);
  });
});
