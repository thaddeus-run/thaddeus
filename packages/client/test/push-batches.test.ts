import { Workspace } from '@thaddeus.run/fs';
import { Identity, ready } from '@thaddeus.run/identity';
import { MemoryBackend } from '@thaddeus.run/persist';
import { createServer } from '@thaddeus.run/server';
import { beforeAll, describe, expect, test } from 'bun:test';

import { Client } from '../src/client';

beforeAll(async () => {
  await ready();
});

const LIMIT = 64 * 1024;

// A server whose request-body cap is small enough that a few files exceed it.
function smallServer(maxRequestBodyBytes: number) {
  return createServer({
    backend: new MemoryBackend(),
    maxRequestBodyBytes,
    maxReputationArchiveBytes: maxRequestBodyBytes,
    maxFieldBytes: maxRequestBodyBytes,
  });
}

// Random bytes, so each file is a distinct object of a known size.
function randomBytes(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let offset = 0; offset < size; offset += 65_536) {
    crypto.getRandomValues(bytes.subarray(offset, offset + 65_536));
  }
  return bytes;
}

// Wraps a server and records the size and status of every push request.
// With `bareLimit`, bodies over that size get Bun's empty 413 before the
// server sees them, which is what a deployed `thaddeus serve` answers.
function recording(
  fetchImpl: (req: Request) => Promise<Response>,
  bareLimit?: number
) {
  const pushes: { size: number; status: number }[] = [];
  const wrapped = async (req: Request): Promise<Response> => {
    if (req.method !== 'POST' || !new URL(req.url).pathname.endsWith('/push')) {
      return fetchImpl(req);
    }
    const size = (await req.clone().arrayBuffer()).byteLength;
    const res =
      bareLimit !== undefined && size > bareLimit
        ? new Response(null, { status: 413 })
        : await fetchImpl(req);
    pushes.push({ size, status: res.status });
    return res;
  };
  return {
    pushes,
    accepted: () => pushes.filter((p) => p.status === 200),
    refused: () => pushes.filter((p) => p.status === 413),
    fetchImpl: wrapped,
  };
}

// Clones `name`, writes `files` into one commit, and returns the repo + heads.
async function commitFiles(
  client: Client,
  author: Identity,
  name: string,
  files: ReadonlyMap<string, Uint8Array>
) {
  const { repo } = await client.clone(name, new MemoryBackend());
  const ws = Workspace.open(repo.log, repo.store, {
    source: 'main',
    reader: author,
    name: 'work',
  });
  for (const [path, bytes] of files) ws.write(path, bytes);
  await ws.commit(author);
  return { repo, heads: [...repo.log.heads('work')] };
}

describe('Client.push — batches under the server body limit', () => {
  test('splits a push larger than the server limit and every file lands', async () => {
    const author = Identity.create();
    const srv = smallServer(LIMIT);
    const wire = recording(srv.fetch.bind(srv));
    const fetchImpl = wire.fetchImpl;
    const client = new Client('http://t', author, fetchImpl);
    await client.createRepo('r');
    const files = new Map<string, Uint8Array>();
    for (let i = 0; i < 20; i++) files.set(`src/f${i}.bin`, randomBytes(8192));
    const { repo, heads } = await commitFiles(client, author, 'r', files);

    const pushed = await client.push('r', repo, heads);

    expect(pushed.rejected).toEqual([]);
    expect(pushed.accepted.ops).toBe(20);
    expect(pushed.accepted.objects).toBe(20);
    // One refusal teaches the client the server's cap; every batch after fits.
    expect(wire.refused()).toHaveLength(1);
    expect(wire.accepted().length).toBeGreaterThan(1);
    for (const p of wire.accepted()) expect(p.size).toBeLessThanOrEqual(LIMIT);
    const landed = await client.land('r', repo, heads, 'main');
    expect(landed.landed).toBe(true);
    const { repo: fresh } = await client.clone('r', new MemoryBackend());
    const view = fresh.log.materialize('main', author);
    for (const [path, bytes] of files) {
      const ref = view.get(path)?.ref;
      expect(ref).toBeDefined();
      if (ref != null)
        expect(await fresh.store.get(ref, author)).toEqual(bytes);
    }
  });

  test('shrinks its batches when the server answers 413 with no body', async () => {
    const author = Identity.create();
    const srv = createServer({ backend: new MemoryBackend() });
    const wire = recording(srv.fetch.bind(srv), LIMIT);
    const fetchImpl = wire.fetchImpl;
    const client = new Client('http://t', author, fetchImpl);
    await client.createRepo('r');
    const files = new Map<string, Uint8Array>();
    for (let i = 0; i < 20; i++) files.set(`src/f${i}.bin`, randomBytes(8192));
    const { repo, heads } = await commitFiles(client, author, 'r', files);

    const pushed = await client.push('r', repo, heads);

    expect(pushed.rejected).toEqual([]);
    expect(pushed.accepted.ops).toBe(20);
    expect(wire.refused().length).toBeGreaterThan(0);
    expect(wire.accepted().length).toBeGreaterThan(1);
    for (const p of wire.accepted()) expect(p.size).toBeLessThanOrEqual(LIMIT);
  });

  test('names the file when one file alone is over the server limit', async () => {
    const author = Identity.create();
    const srv = smallServer(LIMIT);
    const client = new Client('http://t', author, srv.fetch.bind(srv));
    await client.createRepo('r');
    const files = new Map<string, Uint8Array>([
      ['small.txt', new TextEncoder().encode('hi')],
      ['assets/big.bin', randomBytes(LIMIT * 2)],
    ]);
    const { repo, heads } = await commitFiles(client, author, 'r', files);

    const failure = await client.push('r', repo, heads).then(
      () => undefined,
      (error: unknown) => error
    );

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('assets/big.bin');
    expect((failure as Error).message).toContain(String(LIMIT));
  });
});
