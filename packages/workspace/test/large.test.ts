import { Identity } from '@thaddeus.run/identity';
import { address } from '@thaddeus.run/store';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import {
  CALL_BYTES,
  createWorkspaceHandler,
  FILE_BYTES,
  openSession,
  WorkspaceClient,
} from '../src';
import {
  bytes,
  editor,
  holder,
  migrated,
  refused,
  type Service,
  service,
  text,
} from './helpers';

// A repository whose base holds a file larger than a workspace call
// carries: 9 MiB, which a migration takes and a workspace write does not.
const BIG = `${'0123456789abcde\n'.repeat((9 * 1024 * 1024) / 16)}`;
let s: Service;
let alice: Identity;
let server: ReturnType<typeof Bun.serve>;
let requests = 0;

beforeAll(async () => {
  s = await service();
  alice = Identity.create();
  await migrated(
    s,
    [{ who: alice, kind: 'human', grants: editor() }],
    [{ 'data/big.txt': BIG, 'small.txt': 'small\n' }],
    64 * 1024 * 1024
  );
  const handler = createWorkspaceHandler({
    authority: s.authority,
    workspaces: s.workspaces,
  });
  server = Bun.serve({
    port: 0,
    fetch: (request) => {
      requests += 1;
      return handler(request);
    },
  });
}, 120_000);

afterAll(async () => {
  await server?.stop(true);
});

describe('a base file larger than one call carries', () => {
  test('the client reads it in slices, each within the byte budget', async () => {
    const url = `http://localhost:${server.port}/acme`;
    const key = Identity.create();
    const session = await openSession({
      url,
      tenant: 'acme',
      service: s.authority.did,
      principal: alice,
      subject: key.did,
      grants: editor(),
    });
    const client = new WorkspaceClient({
      url,
      tenant: 'acme',
      repo: 'web',
      key,
      token: session.token,
    });
    const ws = await client.create();
    const first = await client.read(ws.id, ['data/big.txt', 'small.txt']);
    expect(first.files[0]?.bytes?.length).toBe(CALL_BYTES);
    expect(first.files[0]?.size).toBe(BIG.length);
    expect(first.files[1]).toMatchObject({ bytes: null, deferred: true });
    const before = requests;
    const whole = await client.readFile(ws.id, 'data/big.txt');
    expect(requests - before).toBe(2);
    expect(whole?.contentId).toBe(address(bytes(BIG)));
    expect(address(whole?.bytes as Uint8Array)).toBe(address(bytes(BIG)));
  });

  test('it cannot be patched, and is refused before it is opened', async () => {
    const a = await holder(s, alice, editor(), { kind: 'human' });
    const edit = await a.can('edit');
    const read = await a.can('read');
    const ws = await s.workspaces.create(edit, { retry: 'big' });
    const opened = async () =>
      (await s.authority.audit('acme')).filter(
        (r) => r.event === 'plaintext.read'
      ).length;
    const before = await opened();
    const err = await refused(
      s.workspaces.patch(edit, read, ws.id, {
        retry: 'p',
        files: [
          {
            path: 'data/big.txt',
            edits: [{ find: '0123456789abcde\n0', replace: 'x' }],
          },
        ],
        read: { proof: { timestamp: 0, nonce: 'unused', signature: '' } },
      }),
      'too_large'
    );
    expect(err.details).toEqual({ path: 'data/big.txt', limit: FILE_BYTES });
    expect(await opened()).toBe(before);
    // A file sealed before facts were recorded has no facts record. Its
    // content record states its size, and it is refused before it is
    // decrypted.
    const facts = (await s.backend.list('trusted/')).find(
      (key) =>
        key.includes('/content-facts/') && key.endsWith(address(bytes(BIG)))
    );
    await s.backend.delete(facts as string);
    const again = await refused(
      s.workspaces.patch(edit, read, ws.id, {
        retry: 'p2',
        files: [
          {
            path: 'data/big.txt',
            edits: [{ find: '0123456789abcde\n0', replace: 'x' }],
          },
        ],
        read: { proof: { timestamp: 0, nonce: 'unused', signature: '' } },
      }),
      'too_large'
    );
    expect(again.details).toEqual({ path: 'data/big.txt', limit: FILE_BYTES });
    expect(await opened()).toBe(before);
    // The small file beside it is patched as usual.
    await s.workspaces.patch(edit, read, ws.id, {
      retry: 'q',
      files: [
        { path: 'small.txt', edits: [{ find: 'small', replace: 'tiny' }] },
      ],
      read: { proof: { timestamp: 0, nonce: 'unused', signature: '' } },
    });
    const { files } = await s.workspaces.read(read, ws.id, {
      files: [{ path: 'small.txt' }],
    });
    expect(text(files[0]?.bytes)).toBe('tiny\n');
  });
});
