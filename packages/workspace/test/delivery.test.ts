import { proveAction, proveRevoke } from '@thaddeus.run/authority';
import { Identity } from '@thaddeus.run/identity';
import {
  contentKey,
  revisionKey,
  type StoredContent,
} from '@thaddeus.run/migrate';
import { address, decodeRecord, encodeRecord } from '@thaddeus.run/store';
import { expect, test } from 'bun:test';

import {
  CALL_BYTES,
  createWorkspaceHandler,
  encodeProof,
  PROOF_HEADER,
  requestDigest,
  TOKEN_HEADER,
  WorkspaceClient,
} from '../src';
import { journalKey } from '../src/records';
import {
  bytes,
  everything,
  interceptBackend,
  migrated,
  put,
  refused,
  service,
  session,
  text,
} from './helpers';

test('THA-120: live delivery follows readable paths, retained pins survive later writes', async () => {
  const s = await service({ pageInspect: 1 });
  const key = Identity.create();
  await migrated(s, [{ who: key, grants: everything() }]);
  const token = await session(s, key, { grants: everything() });
  const reads = new Set<string>();
  const server = await s.reopen(
    interceptBackend(s.backend, {
      get(key, next) {
        reads.add(key);
        return next();
      },
    })
  );
  const fetch = createWorkspaceHandler({ ...server, prefix: '/api' });
  const client = new WorkspaceClient({
    url: 'https://test/api/acme',
    tenant: 'acme',
    repo: 'web',
    key,
    token,
    fetch,
  });
  const { id } = await client.create();
  const page = await client.files(id, {
    projection: 'delivery-v1',
    at: 'current',
    limit: 2,
  });
  expect(page.next).toBe('src/lib.rs');
  expect(Object.keys(page.at).sort()).toEqual([
    'entry',
    'membersVersion',
    'revision',
    'seq',
  ]);
  const paths = ['absent', 'src/lib.rs'];
  const options = { service: s.identity.did, paths };
  const heads = [...(await s.backend.list('authority/head/acme/'))].sort();
  expect(reads.has(heads[0])).toBe(true);
  reads.clear();
  const first = await client.deliver({
    ...options,
    at: ['latest', 'main', null],
  });
  expect(first.at).toEqual(['latest', 'main', 3]);
  // The projection checked the ancestry. Only the tip needs rereading.
  expect(heads.filter((key) => reads.has(key))).toEqual(heads.slice(-1));
  expect(text(first.read('src/lib.rs'))).toBe('pub fn run() {}\n');
  expect(first.read('absent')).toBeNull();
  const { seq, entry } = await client.write(id, [put('src/lib.rs', 'new')]);
  const point = await client.checkpoint(id, 'saved');
  await client.write(id, [put('src/lib.rs', 'later')]);
  const discovery = { projection: 'delivery-v1', at: 'current' } as const;
  expect(
    (await client.files(id, { ...discovery, acknowledged: { seq, entry } })).at
      .seq
  ).toBe(2);
  await refused(
    client.files(id, {
      ...discovery,
      acknowledged: { seq, entry: '0'.repeat(64) },
    }),
    'missing_state'
  );
  await refused(
    client.deliver({ ...options, at: ['workspace', id, 0, null, 0] }),
    'stale_result'
  );
  const saved = await client.deliver({
    ...options,
    at: ['checkpoint', id, point.seq],
  });
  expect(text(saved.read('src/lib.rs'))).toBe('new');
  reads.clear();
  const { at } = await client.files(id, discovery);
  const live = await client.deliver({
    ...options,
    at: ['workspace', id, at.seq, at.entry, at.membersVersion],
  });
  expect(text(live.read('src/lib.rs'))).toBe('later');
  expect(reads.has(journalKey('acme', 'web', id, 1))).toBe(false);
  await s.backend.delete(journalKey('acme', 'web', id, at.seq));
  await refused(client.files(id, discovery), 'invalid_record');
});

test('THA-120: signed wire requests bind the whole selection and each fresh nonce', async () => {
  const s = await service({
    identity: Identity.fromSeed(new Uint8Array(32).fill(1)),
  });
  const key = Identity.fromSeed(new Uint8Array(32).fill(2));
  const grants = everything();
  const migration = await migrated(
    s,
    [{ who: key, grants }],
    [{ a: 'v1' }, { a: 'abc', b: '' }],
    undefined,
    'demo'
  );
  const token = await session(s, key, { grants, tenant: 'demo' });
  const handler = createWorkspaceHandler(s);
  const selection = {
    tenant: 'demo',
    repo: 'web',
    at: ['view', 'main', 2],
    paths: ['a', 'b', 'c'],
  };
  async function send(
    input: typeof selection & { id?: string; want?: number[][] },
    raw = JSON.stringify(input),
    nonce?: string
  ) {
    const path = '/delivery/v1/' + (input.id ? 'objects' : 'manifest');
    const digest = await requestDigest('POST', path, bytes(raw));
    const { tenant, repo, paths } = input;
    const proof = proveAction(
      key,
      token,
      { scope: 'read', tenant, repo, paths, digest },
      { nonce }
    );
    const response = await handler(
      new Request('https://test' + path, {
        method: 'POST',
        body: raw,
        headers: {
          'content-type': 'application/json',
          [PROOF_HEADER]: encodeProof(proof),
          [TOKEN_HEADER]: token,
        },
      })
    );
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    return { status: response.status, body: await response.json() };
  }
  const nonce = '0123456789abcdef0123456789abcdef';
  const reply = await send(selection, undefined, nonce);
  expect(reply.status).toBe(200);
  const { id, manifest } = reply.body as { manifest: unknown[]; id: string };
  expect(manifest.slice(9)).toEqual([
    '6a5e886f0c0d18b6f4ff22504228461d426d330a4431cefafccd241e6a795e1d',
    [
      [
        'a',
        '6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85',
        3,
      ],
      [
        'b',
        'af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262',
        0,
      ],
      ['c', null, null],
    ],
  ]);
  expect((await send(selection, undefined, nonce)).body).toMatchObject({
    error: 'bad_proof',
  });
  const object = { ...selection, id, want: [[0, 1, 2]] };
  expect((await send(object)).body).toEqual({ id, parts: [[0, 1, 'YmM']] });
  for (const want of [
    [],
    [[0, 3, 1]],
    [[0, 1, 3]],
    [[1, 0, 1]],
    [[2, 0, 1]],
    [
      [0, 1, 1],
      [0, 2, 1],
    ],
  ])
    expect((await send({ ...object, want })).body).toMatchObject({
      error: 'malformed',
    });
  expect(
    (await send({ ...object, want: [[0, 0, CALL_BYTES + 1]] })).status
  ).toBe(413);
  expect((await send({ ...object, id: '0'.repeat(64) })).body).toMatchObject({
    error: 'stale_result',
  });
  const foreign = await send({ ...selection, tenant: 'other' });
  expect(foreign).toEqual({
    status: 404,
    body: { error: 'not_found', message: 'not found' },
  });
  expect(await send({ ...selection, at: ['view', 'absent', 0] })).toEqual(
    foreign
  );
  for (const raw of [
    '{"repo":"other",' + JSON.stringify(selection).slice(1),
    JSON.stringify({ ...selection, extra: 1 }),
    JSON.stringify({ ...selection, paths: ['b', 'a'] }),
    JSON.stringify({ ...selection, repo: '\ud800' }),
  ])
    expect((await send(selection, raw)).status).toBe(400);
  const client = new WorkspaceClient({
    url: 'https://test/demo',
    ...selection,
    key,
    token,
    fetch: handler,
  });
  const options = {
    service: s.identity.did,
    at: ['view', 'main', 2],
    paths: selection.paths,
  } as const;
  expect(await client.deliver(options)).toMatchObject({
    downloaded: 1,
    bytes: 3,
    hits: 0,
  });
  expect(await client.deliver(options)).toMatchObject({
    downloaded: 0,
    bytes: 0,
    hits: 2,
  });
  await migration.rollback();
  await refused(client.deliver(options), 'wrong_state');
  await migration.again();
  expect(await client.deliver(options)).toMatchObject({
    downloaded: 1,
    hits: 0,
  });
});

test('THA-120: projection pagination and warm reads respect current membership and revocation', async () => {
  const s = await service({ pageInspect: 1 });
  const key = Identity.create(),
    guest = Identity.create();
  const grants = everything();
  await migrated(
    s,
    [key, guest].map((who) => ({ who, grants })),
    [{ a: 'same', b: 'secret', c: 'same', d: 'secret' }]
  );
  const other = await s.reopen();
  const target = {
    url: 'https://test/acme',
    repo: 'web',
    tenant: 'acme',
    fetch: createWorkspaceHandler(s),
  };
  const owner = new WorkspaceClient({
    ...target,
    key,
    token: await session(s, key, { grants }),
  });
  const token = await session(s, guest, { grants });
  const reader = new WorkspaceClient({ ...target, key: guest, token });
  const { id, base } = await owner.create();
  const page = { projection: 'delivery-v1', at: 'current', limit: 1 } as const;
  await refused(reader.files(id, page), 'not_found');
  const members = [
    { did: guest.did, paths: ['**'], except: ['b', 'd'], scopes: ['read'] },
  ] as const;
  await owner.share(id, members, 0);
  const first = await reader.files(id, page);
  expect(first.next).toBe('a');
  const next = { ...page, at: first.at };
  // The owner's readable revision includes b and d at the same journal pin.
  await refused(owner.files(id, next), 'stale_result');
  const last = await reader.files(id, { ...next, after: 'a' });
  expect(last.next).toBeNull();
  expect(last.entries.map(([p]) => p)).toEqual(['c']);
  for (const after of ['b', 'd', 'miss'])
    await refused(reader.files(id, { ...next, after }), 'malformed');
  const options = {
    service: s.identity.did,
    at: ['workspace', id, 0, null, 1],
    paths: ['a', 'c'],
  } as const;
  await refused(
    reader.deliver({ ...options, paths: ['a', 'b'] }),
    'scope_denied'
  );
  expect(await reader.deliver(options)).toMatchObject({
    downloaded: 1,
    bytes: 4,
  });
  expect(await reader.deliver(options)).toMatchObject({ hits: 1, bytes: 0 });
  await owner.share(id, [{ ...members[0], except: ['b', 'c', 'd'] }], 1);
  await refused(reader.deliver(options), 'scope_denied');
  await refused(reader.deliver({ ...options, paths: ['a'] }), 'stale_result');
  await s.backend.delete(revisionKey('acme', 'web', base.revision));
  const faults: unknown[] = [];
  const fresh = new WorkspaceClient({
    ...target,
    key: guest,
    token,
    fetch: createWorkspaceHandler({
      ...(await s.reopen()),
      onError: (error) => faults.push(error),
    }),
  });
  const failure = await refused(fresh.files(id, page), 'invalid_record');
  expect(failure.message).not.toContain(base.revision);
  expect(failure.details).toBeUndefined();
  expect(faults).toMatchObject([
    { code: 'invalid_record', message: failure.message },
  ]);
  const revoke = {
    tenant: 'acme',
    service: s.identity.did,
    actor: guest.did,
    target: { credential: token },
  };
  await other.authority.revoke(revoke, proveRevoke(guest, revoke));
  await refused(
    reader.deliver({
      ...options,
      at: ['workspace', id, 0, null, 2],
      paths: ['a'],
    }),
    'revoked'
  );
});

test('THA-120: a damaged seal is refused and a repair is visible without restarting', async () => {
  const s = await service(),
    key = Identity.create(),
    grants = everything();
  await migrated(s, [{ who: key, grants }], [{ a: 'one' }]);
  const client = new WorkspaceClient({
    url: 'https://test/acme',
    tenant: 'acme',
    repo: 'web',
    key,
    token: await session(s, key, { grants }),
    fetch: createWorkspaceHandler(s),
  });
  const options = {
    service: s.identity.did,
    at: ['view', 'main', 1],
    paths: ['a'],
  } as const;
  const path = contentKey('acme', 'web', {
    path: 'a',
    contentId: address(bytes('one')),
  });
  const original = await s.backend.get(path);
  if (original === undefined) throw new Error('missing migrated object');
  const damaged = decodeRecord(original) as StoredContent;
  await s.backend.put(path, encodeRecord({ ...damaged, size: 0 }));
  await refused(client.deliver(options), 'invalid_record');
  damaged.sealed.ciphertext[0] ^= 1;
  await s.backend.put(path, encodeRecord(damaged));
  await refused(client.deliver(options), 'invalid_record');
  await s.backend.put(path, original);
  expect(text((await client.deliver(options)).read('a'))).toBe('one');
});

test('THA-120: a torn or substituted reply cannot install data or reuse a receipt', async () => {
  const s = await service();
  const key = Identity.create(),
    grants = everything();
  await migrated(s, [{ who: key, grants }], [{ a: 'one', b: 'two' }]);
  const token = await session(s, key, { grants });
  const serve = createWorkspaceHandler(s);
  const options = {
    service: s.identity.did,
    at: ['view', 'main', 1],
    paths: ['a', 'b'],
  } as const;
  for (const fault of ['signature', 'row', 'offset', 'hash', 'replay']) {
    let first: Response | undefined;
    const client = new WorkspaceClient({
      url: 'https://test/acme',
      tenant: 'acme',
      repo: 'web',
      key,
      token,
      fetch: async (req) => {
        const response = await serve(req);
        const body = (await response.json()) as {
          manifest: string[][][];
          signature: string;
          parts: unknown[][];
        };
        if (req.url.endsWith('/manifest')) {
          if (fault === 'signature') body.signature = 'a'.repeat(86);
          if (fault === 'row') body.manifest[10][0][0] = 'b';
          if (fault === 'replay' && first !== undefined) return first;
          first = Response.json(body);
        } else if (fault === 'offset') body.parts[1][1] = 1;
        else if (fault === 'hash') body.parts[1][2] = 'YWJj';
        return Response.json(body);
      },
    });
    await refused(client.deliver(options), 'invalid_record');
  }
});

test('THA-120: a landing between batches stops latest, a retained view and an updated workspace stay readable', async () => {
  const s = await service(),
    key = Identity.create(),
    grants = everything();
  await migrated(s, [{ who: key, grants }], [{ a: 'old' }]);
  const token = await session(s, key, { grants });
  const serve = createWorkspaceHandler(s);
  const target = {
    url: 'https://test/acme',
    tenant: 'acme',
    repo: 'web',
    key,
    token,
  };
  const writer = new WorkspaceClient({ ...target, fetch: serve });
  const { id } = await writer.create();
  const second = await writer.create();
  await writer.write(id, [put('a', 'new')]);
  const cp = await writer.checkpoint(id, 'next');
  await writer.propose(id, cp.seq);
  let manifests = 0;
  const reader = new WorkspaceClient({
    ...target,
    fetch: async (req) => {
      if (req.url.endsWith('/manifest') && ++manifests === 2)
        await writer.land(id, cp.seq);
      return serve(req);
    },
  });
  const serviceDid = s.identity.did;
  const paths = ['a', ...Array.from({ length: 200 }, (_, i) => 'z' + i)];
  await refused(
    reader.deliver({
      at: ['latest', 'main', null],
      paths,
      service: serviceDid,
    }),
    'stale_result'
  );
  const selection = { paths: ['a'], service: serviceDid };
  expect(
    text(
      (await reader.deliver({ ...selection, at: ['view', 'main', 1] })).read(
        'a'
      )
    )
  ).toBe('old');
  const moved = await writer.updateBase(second.id, {
    expect: { seq: 0, entry: null },
    retry: 'new-base',
  });
  const current = await reader.deliver({
    ...selection,
    at: ['workspace', second.id, moved.seq, moved.entry, 0],
  });
  expect(text(current.read('a'))).toBe('new');
});
