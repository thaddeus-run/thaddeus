import { Identity, ready } from '@thaddeus.run/identity';
import { MemoryBackend } from '@thaddeus.run/persist';
import { createServer } from '@thaddeus.run/server';
import { beforeAll, describe, expect, test } from 'bun:test';

import {
  Client,
  ClientError,
  ClientResponseError,
  probeServerVersion,
  ServerRefusal,
} from '../src/index';

beforeAll(async () => {
  await ready();
});

// A server whose fetch goes straight to the Client, with no port.
function server(): (req: Request) => Promise<Response> {
  const srv = createServer({ backend: new MemoryBackend() });
  return srv.fetch.bind(srv);
}

// The error a promise rejects with, or a failure when it resolves.
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

describe('ServerRefusal', () => {
  test('carries the status, the server code and the unchanged message', async () => {
    const owner = Identity.create();
    const fetchImpl = server();
    const client = new Client('http://t', owner, fetchImpl);
    await client.createRepo('dup');
    const error = await rejection(client.createRepo('dup'));
    expect(error).toBeInstanceOf(ServerRefusal);
    // The earlier export name is the same class.
    expect(error).toBeInstanceOf(ClientResponseError);
    const refusal = error as ServerRefusal;
    expect(refusal.status).toBe(409);
    expect(refusal.code).toBe('exists');
    expect(refusal.message).toBe('repo dup already exists');
    expect(refusal.details).toMatchObject({ code: 'exists' });

    const stranger = new Client('http://t', Identity.create(), fetchImpl);
    const notOwner = (await rejection(
      stranger.deleteRepo('dup')
    )) as ServerRefusal;
    expect(notOwner.status).toBe(403);
    expect(notOwner.code).toBe('not_owner');
    expect(notOwner.message).toBe('not the repo owner');
  });

  test('an older server body with no code falls back to the status default', async () => {
    const answers: Record<number, string> = {
      400: 'malformed',
      403: 'forbidden',
      404: 'not_found',
      409: 'conflict',
      413: 'too_large',
      429: 'rate_limited',
      500: 'internal',
      503: 'unavailable',
    };
    for (const [status, code] of Object.entries(answers)) {
      const old = (): Promise<Response> =>
        Promise.resolve(
          new Response(JSON.stringify({ error: 'an older server said no' }), {
            status: Number(status),
            headers: { 'content-type': 'application/json' },
          })
        );
      const client = new Client('http://t', Identity.create(), old);
      const refusal = (await rejection(
        client.createRepo('x')
      )) as ServerRefusal;
      expect(refusal).toBeInstanceOf(ServerRefusal);
      expect(refusal.status).toBe(Number(status));
      expect(refusal.code).toBe(code);
      expect(refusal.message).toBe('an older server said no');
    }

    // An older server's error text that is itself a server code, as its
    // review refusals were, is the code; any other text is the default.
    for (const [error, status, code] of [
      ['out_of_scope', 403, 'out_of_scope'],
      ['repository_not_found', 404, 'repository_not_found'],
      ['boom', 403, 'forbidden'],
      ['repo x already exists', 409, 'conflict'],
    ] as const) {
      const old = (): Promise<Response> =>
        Promise.resolve(
          new Response(JSON.stringify({ error }), {
            status,
            headers: { 'content-type': 'application/json' },
          })
        );
      const refusal = (await rejection(
        new Client('http://t', Identity.create(), old).createRepo('x')
      )) as ServerRefusal;
      expect([error, refusal.code]).toEqual([error, code]);
    }

    // A plain-text error page still gets a code from its status.
    const proxy = (): Promise<Response> =>
      Promise.resolve(new Response('Bad Gateway', { status: 502 }));
    const fromProxy = (await rejection(
      new Client('http://t', Identity.create(), proxy).createRepo('x')
    )) as ServerRefusal;
    expect(fromProxy.code).toBe('internal');
    expect(fromProxy.message).toBe('Bad Gateway');
  });
});

describe('ClientError', () => {
  test('a land by someone other than the owner fails with a code', async () => {
    const owner = Identity.create();
    const other = Identity.create();
    const fetchImpl = server();
    await new Client('http://t', owner, fetchImpl).createRepo('shared');
    const client = new Client('http://t', other, fetchImpl);
    const { repo } = await client.clone('shared', new MemoryBackend());
    const error = await rejection(
      client.land('shared', repo, ['a'.repeat(64)])
    );
    expect(error).toBeInstanceOf(ClientError);
    expect((error as ClientError).code).toBe('owner_signature_required');
    // The message is unchanged: the CLI matches on it.
    expect((error as ClientError).message).toContain(
      'owner signature required'
    );
    expect((error as ClientError).details).toEqual({
      heads: ['a'.repeat(64)],
    });
  });

  test('a clone pinned to another owner fails with wrong_owner', async () => {
    const owner = Identity.create();
    const fetchImpl = server();
    await new Client('http://t', owner, fetchImpl).createRepo('pinned');
    const error = await rejection(
      new Client('http://t', owner, fetchImpl).clone(
        'pinned',
        new MemoryBackend(),
        'main',
        { expectedOwner: Identity.create().did }
      )
    );
    expect(error).toBeInstanceOf(ClientError);
    expect((error as ClientError).code).toBe('wrong_owner');
    expect((error as ClientError).message.startsWith('wrong_owner:')).toBe(
      true
    );
  });
});

describe('probeServerVersion', () => {
  test('reads GET /version without a protocol header', async () => {
    const srv = createServer({ backend: new MemoryBackend() });
    const seen: Request[] = [];
    const probe = await probeServerVersion('http://t/', (url, init) => {
      const request = new Request(url, init);
      seen.push(request);
      return srv.fetch(request);
    });
    expect(seen[0]?.url).toBe('http://t/version');
    expect(seen[0]?.headers.get('x-thaddeus-protocol')).toBeNull();
    expect(probe.status).toBe(200);
    expect(typeof probe.version).toBe('string');
    expect(typeof probe.protocol).toBe('number');
    expect(probe.headers.version).toBe(probe.version);
  });
});
