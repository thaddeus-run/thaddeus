import { AuthorityError, proveAction } from '@thaddeus.run/authority';
import { Identity } from '@thaddeus.run/identity';
import { address, decodeRecord, encodeRecord } from '@thaddeus.run/store';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import {
  actionFor,
  BODY_LIMIT,
  callWorkspace,
  closeSession,
  createWorkspaceHandler,
  encodeProof,
  openSession,
  parseInput,
  type PatchInput,
  PROOF_HEADER,
  readActionFor,
  requestDigest,
  TOKEN_HEADER,
  type WorkspaceCall,
  WorkspaceClient,
  WorkspaceError,
  type WorkspaceOp,
  type WorkspaceRefusal,
  type WorkspaceStatus,
  type WriteResult,
} from '../src';
import {
  bytes,
  editor,
  HEAD_FILES,
  type Holder,
  holder,
  id,
  migrated,
  refused,
  type Service,
  service,
  text,
} from './helpers';

let s: Service;
let server: ReturnType<typeof Bun.serve>;
let url: string;
let alice: Identity;
let bob: Identity;
let aliceHolder: Holder;
let bobHolder: Holder;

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
  aliceHolder = await holder(s, alice, editor(), { kind: 'human' });
  bobHolder = await holder(s, bob, editor(), { kind: 'human' });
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

async function agent(
  via: Identity,
  options: { paths?: string[]; ttlMs?: number } = {}
) {
  const key = Identity.create();
  const paths = options.paths ?? ['**'];
  const sess = await openSession({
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
    token: sess.token,
    covered: { paths },
  });
  return { key, client, session: sess };
}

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

const refusal = async (res: Response) =>
  (await res.json()) as { error: string; message: string };

const digestOf = (
  op: WorkspaceOp,
  input: Record<string, unknown>,
  workspace?: string
): string => address(encodeRecord({ op, workspace: workspace ?? null, input }));

const readDigestOf = (workspace: string): string =>
  address(encodeRecord({ op: 'patch', workspace, input: null }));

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

describe('HTTP transport and sessions', () => {
  test('agents operate over HTTP in isolation, retry writes idempotently and send compact patches', async () => {
    const one = await agent(alice);
    const two = await agent(bob);
    const first = await one.client.create({ name: 'agent one' });
    const second = await two.client.create({ name: 'agent two' });
    expect(first.owner).toEqual({
      principal: alice.did,
      subject: one.key.did,
      kind: 'agent',
    });

    const edits = [
      {
        kind: 'write' as const,
        path: 'src/one.rs',
        bytes: bytes('fn one() {}\n'),
      },
      {
        kind: 'write' as const,
        path: 'src/lib.rs',
        bytes: bytes('pub fn run() { one() }\n'),
        expect: id(HEAD_FILES['src/lib.rs']),
      },
    ];
    const w1 = await one.client.write(first.id, edits, { retry: 'once' });
    expect(await one.client.write(first.id, edits, { retry: 'once' })).toEqual({
      ...w1,
      retried: true,
    });
    await two.client.patch(second.id, [
      { path: 'src/lib.rs', edits: [{ find: 'run', replace: 'run_two' }] },
    ]);

    const lifetime = new AbortController();
    const beforeRead = seen.length;
    const pending = one.client.read(
      first.id,
      ['src/lib.rs'],
      undefined,
      lifetime.signal
    );
    lifetime.abort();
    expect(await pending.catch((error: unknown) => error)).toBe(
      lifetime.signal.reason
    );
    expect(seen).toHaveLength(beforeRead);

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
      { path: 'src/lib.rs', line: 1, column: 8, text: 'pub fn run_two() {}' },
    ]);

    expect(
      (
        (await refused(
          two.client.get(first.id),
          'not_found'
        )) as WorkspaceRefusal
      ).status
    ).toBe(404);
    await refused(two.client.read(first.id, ['src/one.rs']), 'not_found');
    expect((await one.client.list()).workspaces.map((w) => w.id)).toEqual([
      first.id,
    ]);
    expect((await two.client.list()).workspaces.map((w) => w.id)).toEqual([
      second.id,
    ]);

    // Patching a >600 KB file sends only the diff (<1 KB).
    const big = `${'// filler line of a large file\n'.repeat(20_000)}const MARK = 1;\n`;
    await one.client.write(first.id, [
      { kind: 'write', path: 'src/big.rs', bytes: bytes(big) },
    ]);
    const before = seen.length;
    await one.client.patch(first.id, [
      {
        path: 'src/big.rs',
        edits: [{ find: 'MARK = 1', replace: 'MARK = 2' }],
      },
    ]);
    expect(seen.slice(before)[0]?.bytes).toBeLessThan(1_000);
    expect(
      text((await one.client.readFile(first.id, 'src/big.rs'))?.bytes).endsWith(
        'const MARK = 2;\n'
      )
    ).toBe(true);
  });

  test('shared workspace over HTTP enforces stale 409, blind 428 and scoped 403', async () => {
    const one = await agent(alice);
    const two = await agent(bob);
    const ws = await one.client.create();
    expect(
      (
        await one.client.share(
          ws.id,
          [{ did: two.key.did, scopes: ['read', 'edit'], paths: ['src/**'] }],
          0
        )
      ).version
    ).toBe(1);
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
    expect(stale).toMatchObject({
      status: 409,
      details: {
        seq: 1,
        conflicts: [
          {
            path: 'src/main.rs',
            expected: base,
            actual: id('fn main() { one(); }\n'),
          },
        ],
      },
    });
    expect(
      (
        (await refused(
          two.client.write(ws.id, [
            { kind: 'write', path: 'src/main.rs', bytes: bytes('x') },
          ]),
          'expectation_required'
        )) as WorkspaceRefusal
      ).status
    ).toBe(428);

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
    expect(
      (
        (await refused(
          two.client.read(ws.id, ['docs/guide.md']),
          'scope_denied'
        )) as WorkspaceRefusal
      ).status
    ).toBe(403);
  });

  test('signed HTTP requests reject tampered bodies, replays, stolen tokens, wrong tenants and oversized payloads', async () => {
    const one = await agent(alice);
    const ok = await raw(one, 'create', { retry: 'raw-create' });
    expect(ok.status).toBe(200);
    const made = decodeRecord(new Uint8Array(await ok.arrayBuffer())) as {
      id: string;
    };
    expect((await raw(one, `${'0'.repeat(32)}/get`, {})).status).toBe(404);
    expect(
      (
        await raw(one, `${made.id}/write`, {
          retry: 'x',
          edits: [{ kind: 'rename', path: 'a' }],
        })
      ).status
    ).toBe(400);

    const tampered = await raw(
      one,
      `${made.id}/files`,
      { limit: 1 },
      { body: () => encodeRecord({ limit: 2 }) }
    );
    expect(tampered.status).toBe(403);
    expect((await refusal(tampered)).error).toBe('bad_proof');

    // Replay same signed proof -> 403 replayed.
    const full = `/api/trusted/acme/web/workspaces/${made.id}/get`;
    const body = encodeRecord({});
    const act = actionFor(
      'get',
      { tenant: 'acme', repo: 'web' },
      {},
      await requestDigest('POST', full, body)
    );
    const headers = {
      [TOKEN_HEADER]: one.session.token,
      [PROOF_HEADER]: encodeProof(proveAction(one.key, one.session.token, act)),
    };
    const send = () =>
      fetch(`http://localhost:${server.port}${full}`, {
        method: 'POST',
        headers,
        body: body.slice(),
      });
    expect((await send()).status).toBe(200);
    expect((await refusal(await send())).error).toBe('replayed');

    // Proof moved to another workspace, stolen token without holder key, wrong tenant, unsigned, method, route, body limit.
    const other = await one.client.create();
    expect(
      (
        await refusal(
          await raw(
            one,
            `${made.id}/get`,
            {},
            { sendPath: `/api/trusted/acme/web/workspaces/${other.id}/get` }
          )
        )
      ).error
    ).toBe('bad_proof');
    expect(
      (await refusal(await raw(one, `${made.id}/get`, {}, { signer: bob })))
        .error
    ).toBe('bad_proof');
    const thief = new WorkspaceClient({
      url,
      tenant: 'acme',
      repo: 'web',
      key: Identity.create(),
      token: one.session.token,
    });
    await refused(thief.get(made.id), 'bad_proof');

    expect(
      (
        await fetch(`http://localhost:${server.port}${full}`, {
          method: 'POST',
        })
      ).status
    ).toBe(401);
    expect((await fetch(`http://localhost:${server.port}${full}`)).status).toBe(
      405
    );
    expect(
      (
        await fetch(
          `http://localhost:${server.port}/api/trusted/acme/web/nothing`,
          { method: 'POST' }
        )
      ).status
    ).toBe(404);
    const elsewhere = await raw(
      one,
      `${made.id}/get`,
      {},
      { sendPath: `/api/trusted/other/web/workspaces/${made.id}/get` }
    );
    expect(elsewhere.status).toBe(403);
    const huge = await fetch(
      `http://localhost:${server.port}/api/trusted/acme/web/workspaces/${made.id}/write`,
      {
        method: 'POST',
        headers: { [TOKEN_HEADER]: one.session.token, [PROOF_HEADER]: 'e30' },
        body: new Uint8Array(BODY_LIMIT + 1),
      }
    );
    expect(huge.status).toBe(413);
    expect((await refusal(huge)).error).toBe('too_large');
  });

  test('HTTP sessions enforce scope, expiry, mid-sign renewal, revocation and member issuance checks', async () => {
    const scoped = await agent(alice, { paths: ['src/**'] });
    expect(await scoped.client.session('edit')).toMatchObject({
      tenant: 'acme',
      repo: 'web',
      principal: alice.did,
      subject: scoped.key.did,
      paths: ['src/**'],
    });
    const ws = await scoped.client.create();
    expect(
      (await scoped.client.files(ws.id)).entries.every((e) =>
        e.path.startsWith('src/')
      )
    ).toBe(true);
    await refused(scoped.client.read(ws.id, ['docs/guide.md']), 'scope_denied');
    await refused(scoped.client.session('integrate'), 'scope_denied');

    await closeSession({
      url,
      tenant: 'acme',
      service: s.authority.did,
      actor: scoped.key,
      target: { credential: scoped.session.token },
    });
    await refused(scoped.client.get(ws.id), 'revoked');
    const badRevoke = await fetch(`${url}/revoke`, {
      method: 'POST',
      body: encodeRecord({
        request: {
          service: s.authority.did,
          tenant: 'acme',
          actor: scoped.key.did,
        },
        proof: { timestamp: 0, nonce: 'n', signature: '' },
      }),
    });
    expect(badRevoke.status).toBe(400);

    // Expiry + renewal + keeping the original credential across an in-flight patch.
    const exp = await agent(alice, { ttlMs: 60_000 });
    const ws2 = await exp.client.create();
    const renewed1 = await openSession({
      url,
      tenant: 'acme',
      service: s.authority.did,
      principal: alice,
      subject: exp.key.did,
      grants: editor(),
    });
    const origDigest = crypto.subtle.digest.bind(crypto.subtle);
    let digests = 0;
    crypto.subtle.digest = ((...args: Parameters<typeof origDigest>) => {
      digests += 1;
      if (digests === 3) exp.client.renew(renewed1.token);
      return origDigest(...args);
    }) as typeof crypto.subtle.digest;
    try {
      expect(
        (
          await exp.client.patch(ws2.id, [
            {
              path: 'docs/guide.md',
              edits: [{ find: 'two', replace: 'three' }],
            },
          ])
        ).seq
      ).toBe(1);
    } finally {
      crypto.subtle.digest = origDigest;
    }
    expect(
      seen.findLast((r) => r.path.endsWith(`${ws2.id}/patch`))?.token
    ).toBe(exp.session.token);

    const short = await agent(alice, { ttlMs: 60_000 });
    const ws3 = await short.client.create();
    s.clock.advance(61_000);
    expect(
      ((await refused(short.client.get(ws3.id), 'expired')) as WorkspaceRefusal)
        .status
    ).toBe(403);
    const renewed2 = await openSession({
      url,
      tenant: 'acme',
      service: s.authority.did,
      principal: alice,
      subject: short.key.did,
      grants: editor(),
    });
    short.client.renew(renewed2.token);
    expect((await short.client.get(ws3.id)).id).toBe(ws3.id);

    // Issuance checks: non-member, excess grant, tenant mismatch.
    await refused(
      openSession({
        url,
        tenant: 'acme',
        service: s.authority.did,
        principal: Identity.create(),
        subject: Identity.create().did,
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
        subject: Identity.create().did,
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
        subject: Identity.create().did,
        grants: editor(),
      }),
      'malformed'
    );
  });
});

describe('host dispatcher and overview', () => {
  test('storing hook gates new create/write/patch/share calls, runs after auth and is bypassed on retries', async () => {
    const ops: string[] = [];
    let full = false;
    const host = {
      authority: s.authority,
      workspaces: s.workspaces,
      storing: (call: { op: WorkspaceOp }) => {
        ops.push(call.op);
        if (full) throw new WorkspaceError('too_large', 'full');
      },
    };
    const createIn = { retry: 'disp-create', name: 'kept' };
    const ws = (await callWorkspace(
      host,
      signed(aliceHolder, 'create', createIn)
    )) as WorkspaceStatus;
    await callWorkspace(host, signed(aliceHolder, 'get', {}, ws.id));
    const writeIn = {
      retry: 'w',
      edits: [{ kind: 'write', path: 'a.txt', bytes: bytes('a') }],
    };
    const wrote = (await callWorkspace(
      host,
      signed(aliceHolder, 'write', writeIn, ws.id)
    )) as WriteResult;
    const patchFiles = [
      { path: 'docs/guide.md', edits: [{ find: 'two', replace: 'three' }] },
    ];
    const patched = (await callWorkspace(
      host,
      signedPatch(aliceHolder, ws.id, 'p', patchFiles)
    )) as WriteResult;
    const shareIn = {
      expectedVersion: 0,
      members: [{ did: bob.did, scopes: ['read'], paths: ['**'] }],
    };
    const shared = await callWorkspace(
      host,
      signed(aliceHolder, 'share', shareIn, ws.id)
    );
    expect(ops).toEqual(['create', 'write', 'patch', 'share']);

    full = true;
    await refused(
      callWorkspace(host, signed(aliceHolder, 'create', { retry: 'other' })),
      'too_large'
    );
    await refused(
      callWorkspace(
        host,
        signed(
          aliceHolder,
          'write',
          {
            retry: 'w2',
            edits: [
              { kind: 'write', path: 'b.txt', bytes: bytes('b'), expect: null },
            ],
          },
          ws.id
        )
      ),
      'too_large'
    );
    await refused(
      callWorkspace(
        host,
        signedPatch(aliceHolder, ws.id, 'p2', [
          {
            path: 'docs/guide.md',
            expect: address(bytes('guide three\n')),
            edits: [{ find: 'three', replace: 'four' }],
          },
        ])
      ),
      'too_large'
    );
    await refused(
      callWorkspace(
        host,
        signed(aliceHolder, 'share', { expectedVersion: 1, members: [] }, ws.id)
      ),
      'too_large'
    );
    // Stale write still reports stale_write rather than too_large.
    await refused(
      callWorkspace(
        host,
        signed(
          aliceHolder,
          'write',
          {
            retry: 'w3',
            edits: [
              {
                kind: 'write',
                path: 'a.txt',
                bytes: bytes('c'),
                expect: id('other'),
              },
            ],
          },
          ws.id
        )
      ),
      'stale_write'
    );

    // Forged proof fails before storing hook.
    const beforeForged = ops.length;
    const forged = signed(aliceHolder, 'write', writeIn, ws.id);
    await refused(
      callWorkspace(host, {
        ...forged,
        proof: proveAction(Identity.create(), aliceHolder.token, {
          scope: 'edit',
          tenant: 'acme',
          repo: 'web',
          paths: ['a.txt'],
          digest: forged.digest,
        }),
      }),
      'bad_proof'
    );
    expect(ops).toHaveLength(beforeForged);

    // Retries succeed even while full and do not invoke storing again.
    const beforeRetries = ops.length;
    expect(
      await callWorkspace(host, signed(aliceHolder, 'write', writeIn, ws.id))
    ).toEqual({ ...wrote, retried: true });
    expect(
      await callWorkspace(
        host,
        signedPatch(aliceHolder, ws.id, 'p', patchFiles)
      )
    ).toEqual({ ...patched, retried: true });
    expect(
      await callWorkspace(host, signed(aliceHolder, 'share', shareIn, ws.id))
    ).toEqual(shared);
    expect(
      (await callWorkspace(
        host,
        signed(aliceHolder, 'create', createIn)
      )) as WorkspaceStatus
    ).toMatchObject({ id: ws.id });
    await refused(
      callWorkspace(
        host,
        signed(aliceHolder, 'create', { retry: 'disp-create', name: 'diff' })
      ),
      'retry_reused'
    );
    expect(ops).toHaveLength(beforeRetries);
  });

  test('dispatcher enforces proof digests, request binding and input-before-token validation', async () => {
    const host = { authority: s.authority, workspaces: s.workspaces };
    const createCall = signed(aliceHolder, 'create', { retry: 'bound' });
    const { digest: _, ...unbound } = createCall;
    await refused(
      callWorkspace(host, unbound as unknown as WorkspaceCall),
      'malformed'
    );
    await refused(
      callWorkspace(host, { ...createCall, digest: '' }),
      'malformed'
    );
    // Proof was not spent on malformed check.
    const ws1 = (await callWorkspace(host, createCall)) as WorkspaceStatus;
    const ws2 = (await callWorkspace(
      host,
      signed(aliceHolder, 'create', { retry: 'bound-2' })
    )) as WorkspaceStatus;

    const patchCall = signedPatch(aliceHolder, ws1.id, 'p', [
      { path: 'docs/guide.md', edits: [{ find: 'two', replace: 'three' }] },
    ]);
    const { readDigest: __, ...noReadDigest } = patchCall;
    await refused(callWorkspace(host, noReadDigest), 'malformed');
    expect(((await callWorkspace(host, patchCall)) as WriteResult).seq).toBe(1);

    // Proof signed for one workspace/body cannot be moved to another workspace or body.
    const write = (body: string) => ({
      retry: 'w',
      edits: [{ kind: 'write', path: 'a.txt', bytes: bytes(body) }],
    });
    const safe = signed(aliceHolder, 'write', write('safe'), ws1.id);
    await refused(
      callWorkspace(host, {
        ...safe,
        workspace: ws2.id,
        input: write('evil'),
        digest: digestOf('write', write('evil'), ws2.id),
      }),
      'bad_proof'
    );
    await refused(
      callWorkspace(host, {
        ...safe,
        input: write('evil'),
        digest: digestOf('write', write('evil'), ws1.id),
      }),
      'bad_proof'
    );

    // Input shape and workspace presence are validated before checking token.
    const listCall = signed(aliceHolder, 'list', {});
    expect(
      await refused(
        callWorkspace(host, {
          ...listCall,
          op: 'write',
          workspace: '0'.repeat(32),
          input: { edits: 'nope' },
          token: 'bad',
        }),
        'malformed'
      )
    ).toBeInstanceOf(WorkspaceError);
    await refused(
      callWorkspace(host, { ...listCall, workspace: '0'.repeat(32) }),
      'malformed'
    );
    const { workspace: ___, ...missingWs } = signed(
      aliceHolder,
      'get',
      {},
      '0'.repeat(32)
    );
    await refused(callWorkspace(host, missingWs), 'malformed');
    expect(
      await refused(
        callWorkspace(host, { ...listCall, token: 'bad' }),
        'malformed'
      )
    ).toBeInstanceOf(AuthorityError);
  });

  test('host overview lists all workspaces without paths, paginates and stays unreachable via dispatcher', async () => {
    const t = await service();
    const a = Identity.create();
    const b = Identity.create();
    const { owner } = await migrated(t, [
      { who: a, grants: editor() },
      { who: b, grants: editor() },
    ]);
    const hA = await holder(t, a);
    const hB = await holder(t, b);
    const ws1 = await t.workspaces.create(await hA.can('edit'), {
      retry: '1',
      name: 'first',
    });
    const ws2 = await t.workspaces.create(await hB.can('edit'), { retry: '2' });
    await t.workspaces.write(await hB.can('edit'), ws2.id, {
      retry: 'w',
      edits: [
        { kind: 'write', path: 'secret/plan.md', bytes: bytes('plan\n') },
      ],
    });
    await t.workspaces.share(await hB.can('edit'), ws2.id, {
      expectedVersion: 0,
      members: [{ did: a.did, scopes: ['read'], paths: ['docs/**'] }],
    });

    const admin = await holder(t, owner, editor(), { kind: 'human' });
    const seenAll = await t.workspaces.overview(await admin.can('read'));
    expect(seenAll.next).toBeNull();
    const byId = new Map(seenAll.workspaces.map((w) => [w.id, w]));
    expect(byId.get(ws1.id)).toMatchObject({
      name: 'first',
      seq: 0,
      changed: 0,
      shared: false,
    });
    expect(byId.get(ws2.id)).toMatchObject({
      seq: 1,
      changed: 1,
      members: 1,
      shared: true,
    });
    expect(JSON.stringify(seenAll)).not.toContain('plan.md');
    expect(
      (await t.workspaces.list(await admin.can('read'))).workspaces
    ).toEqual([]);
    await refused(
      t.workspaces.get(await admin.can('read'), ws2.id),
      'not_found'
    );
    await refused(
      t.workspaces.overview(await admin.can('edit')),
      'scope_denied'
    );

    const p1 = await t.workspaces.overview(await admin.can('read'), {
      limit: 1,
    });
    const p2 = await t.workspaces.overview(await admin.can('read'), {
      limit: 1,
      after: p1.next as string,
    });
    expect([p1.workspaces[0]?.id, p2.workspaces[0]?.id].sort()).toEqual(
      [ws1.id, ws2.id].sort()
    );
    expect(p2.next).toBeNull();

    const host = { authority: s.authority, workspaces: s.workspaces };
    const priv = (await callWorkspace(
      host,
      signed(aliceHolder, 'create', { retry: 'priv' })
    )) as WorkspaceStatus;
    await refused(
      callWorkspace(host, signed(bobHolder, 'get', {}, priv.id)),
      'not_found'
    );
    await refused(
      callWorkspace(host, {
        ...signed(bobHolder, 'get', {}, priv.id),
        op: 'overview' as never,
      }),
      'malformed'
    );
  });
});
