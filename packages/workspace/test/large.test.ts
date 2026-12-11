import { Identity } from '@thaddeus.run/identity';
import { address } from '@thaddeus.run/store';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import {
  CALL_BYTES,
  createWorkspaceHandler,
  FILE_BYTES,
  openSession,
  WorkspaceClient,
  type WorkspaceRefusal,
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

// How many times the service has decrypted a file for a caller so far.
const opened = async (): Promise<number> =>
  (await s.authority.audit('acme')).filter((r) => r.event === 'plaintext.read')
    .length;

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

  test('a read in slices is refused when the file goes away between two of them', async () => {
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
    // Runs once, after the answer to the next read has arrived.
    let afterRead: (() => Promise<unknown>) | null = null;
    const client = new WorkspaceClient({
      url,
      tenant: 'acme',
      repo: 'web',
      key,
      token: session.token,
      fetch: async (request) => {
        const response = await fetch(request);
        if (afterRead !== null && request.url.endsWith('/read')) {
          const run = afterRead;
          afterRead = null;
          await run();
        }
        return response;
      },
    });
    const ws = await client.create();
    afterRead = () =>
      client.write(ws.id, [{ kind: 'delete', path: 'data/big.txt' }]);
    const gone = await client.readFile(ws.id, 'data/big.txt').then(
      () => null,
      (error: unknown) => error as WorkspaceRefusal
    );
    expect(gone).toMatchObject({
      status: 409,
      code: 'stale_write',
      details: { path: 'data/big.txt' },
    });
    // A file that is not there at the first read is an answer, not a fault.
    expect(await client.readFile(ws.id, 'data/big.txt')).toBeNull();
  });

  test('a search leaves it out, names it and does not open it', async () => {
    const a = await holder(s, alice, editor(), { kind: 'human' });
    const ws = await s.workspaces.create(await a.can('edit'), {
      retry: 'search',
    });
    const before = await opened();
    const found = await s.workspaces.query(await a.can('read'), ws.id, {
      text: 'small',
    });
    expect(found.matches.map((m) => m.path)).toEqual(['small.txt']);
    expect(found.skipped).toEqual(['data/big.txt']);
    expect(found.scanned).toEqual({ files: 1, bytes: 6 });
    expect(found.next).toBeNull();
    // One file was decrypted: the small one.
    expect(await opened()).toBe(before + 1);
  });

  test('a search page ends before a file that does not fit what is left of it', async () => {
    const a = await holder(s, alice, editor(), { kind: 'human' });
    const edit = await a.can('edit');
    const read = await a.can('read');
    const ws = await s.workspaces.create(edit, { retry: 'pages' });
    // Two files of 5 MiB: each fits a page of 8 MiB, both together do not.
    const filler = `${'x'.repeat(63)}\n`.repeat((5 * 1024 * 1024) / 64 - 1);
    for (const name of ['one', 'two']) {
      await s.workspaces.write(edit, ws.id, {
        retry: name,
        edits: [
          {
            kind: 'write',
            path: `pages/${name}.txt`,
            bytes: bytes(`${`needle ${name}`.padEnd(63)}\n${filler}`),
          },
        ],
      });
    }
    const first = await s.workspaces.query(read, ws.id, {
      text: 'needle',
      prefix: 'pages/',
    });
    expect(first.matches.map((m) => m.path)).toEqual(['pages/one.txt']);
    expect(first.scanned).toEqual({ files: 1, bytes: 5 * 1024 * 1024 });
    expect(first.scanned.bytes).toBeLessThanOrEqual(CALL_BYTES);
    expect(first.next).toEqual({ path: 'pages/one.txt' });
    expect(first.skipped).toBeUndefined();
    const second = await s.workspaces.query(read, ws.id, {
      text: 'needle',
      prefix: 'pages/',
      after: first.next as { path: string },
    });
    expect(second.matches.map((m) => m.path)).toEqual(['pages/two.txt']);
    expect(second.next).toBeNull();
  });

  test('it cannot be patched, and is refused before it is opened', async () => {
    const a = await holder(s, alice, editor(), { kind: 'human' });
    const edit = await a.can('edit');
    const read = await a.can('read');
    const ws = await s.workspaces.create(edit, { retry: 'big' });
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
    expect(facts).toBeDefined();
    await s.backend.delete(facts as string);
    expect(await s.backend.get(facts as string)).toBeUndefined();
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
