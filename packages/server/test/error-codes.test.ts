import { Workspace } from '@thaddeus.run/fs';
import { Identity, ready } from '@thaddeus.run/identity';
import { OpLog } from '@thaddeus.run/log';
import { MemoryBackend } from '@thaddeus.run/persist';
import { MemoryStore } from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';

import { encodeBundle } from '../src/dto';
import {
  defaultErrorCode,
  SERVER_ERROR_CODES,
  withErrorCode,
} from '../src/errors';
import { createServer } from '../src/server';
import { signRequest } from '../src/sign';
import { createRepoBody, landBody } from './helpers';

beforeAll(async () => {
  await ready();
});

const jbody = (o: unknown): Uint8Array =>
  new TextEncoder().encode(JSON.stringify(o));

// A request signed by `signer`, as the client sends it.
function signed(
  method: string,
  path: string,
  body: Uint8Array,
  signer: Identity
): Request {
  const h = signRequest(method, path, body, signer, new Date().toISOString());
  return new Request(`http://t${path}`, {
    method,
    body,
    headers: {
      'x-thaddeus-did': h.did,
      'x-thaddeus-timestamp': h.timestamp,
      'x-thaddeus-nonce': h.nonce,
      'x-thaddeus-signature': h.signature,
    },
  });
}

// One committed file, ready to push: the bundle and its heads.
async function localCommit(
  author: Identity
): Promise<{ bundle: ReturnType<typeof encodeBundle>; heads: string[] }> {
  const store = new MemoryStore();
  const log = new OpLog(store);
  const ws = Workspace.open(log, store, {
    source: 'main',
    reader: author,
    name: 'feat',
  });
  ws.write('a.txt', new TextEncoder().encode('one'));
  await ws.commit(author);
  const objects = [];
  const caps = [];
  for (const op of log.ops()) {
    const pid = op.payload?.plaintext_id;
    const current = pid === undefined ? undefined : store.current(pid);
    if (pid !== undefined && current !== undefined) {
      objects.push(current);
      caps.push(...store.caps(pid));
    }
  }
  return {
    bundle: encodeBundle(log.ops(), objects, caps),
    heads: [...log.heads('feat')],
  };
}

describe('error codes', () => {
  test('the default code follows the HTTP status', () => {
    expect(defaultErrorCode(400)).toBe('malformed');
    expect(defaultErrorCode(401)).toBe('unsigned');
    expect(defaultErrorCode(403)).toBe('forbidden');
    expect(defaultErrorCode(404)).toBe('not_found');
    expect(defaultErrorCode(409)).toBe('conflict');
    expect(defaultErrorCode(413)).toBe('too_large');
    expect(defaultErrorCode(429)).toBe('rate_limited');
    expect(defaultErrorCode(500)).toBe('internal');
    expect(defaultErrorCode(503)).toBe('unavailable');
    expect(defaultErrorCode(418)).toBe('refused');
    expect(defaultErrorCode(502)).toBe('internal');
    for (const status of [400, 401, 403, 404, 409, 413, 429, 500, 503]) {
      expect(SERVER_ERROR_CODES[defaultErrorCode(status)]).toBeDefined();
    }
  });

  test('a body that names its own code keeps it; success bodies pass through', () => {
    expect(withErrorCode(409, { error: 'x', code: 'stale' })).toEqual({
      error: 'x',
      code: 'stale',
    });
    expect(withErrorCode(404, { error: 'gone' })).toEqual({
      error: 'gone',
      code: 'not_found',
    });
    expect(withErrorCode(200, { error: 'not an error' })).toEqual({
      error: 'not an error',
    });
    expect(withErrorCode(400, [1, 2])).toEqual([1, 2]);
  });

  test('refusals carry their specific code next to the unchanged message', async () => {
    const owner = Identity.create();
    const stranger = Identity.create();
    const server = createServer({ backend: new MemoryBackend() });
    const created = await server.fetch(
      signed('POST', '/repos', jbody(createRepoBody('coded', owner)), owner)
    );
    expect(created.status).toBe(201);

    const again = await server.fetch(
      signed('POST', '/repos', jbody(createRepoBody('coded', owner)), owner)
    );
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({
      error: 'repo coded already exists',
      code: 'exists',
    });

    const notOwner = await server.fetch(
      signed('DELETE', '/repos/coded', new Uint8Array(), stranger)
    );
    expect(notOwner.status).toBe(403);
    expect(await notOwner.json()).toEqual({
      error: 'not the repo owner',
      code: 'not_owner',
    });

    const missing = await server.fetch(
      signed('DELETE', '/repos/nowhere', new Uint8Array(), owner)
    );
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { code: string }).code).toBe('not_found');

    const unsigned = await server.fetch(
      new Request('http://t/repos', {
        method: 'POST',
        body: jbody(createRepoBody('anon', owner)),
      })
    );
    expect(unsigned.status).toBe(401);
    expect(await unsigned.json()).toEqual({
      error: 'unsigned or invalid request',
      code: 'unsigned',
    });

    const noRoute = await server.fetch(new Request('http://t/nothing-here'));
    expect(noRoute.status).toBe(404);
    expect(await noRoute.json()).toEqual({
      error: 'not found',
      code: 'not_found',
    });
  });

  test('a blocked land says why in `code`', async () => {
    const owner = Identity.create();
    const server = createServer({ backend: new MemoryBackend() });
    await server.fetch(
      signed('POST', '/repos', jbody(createRepoBody('gated', owner)), owner)
    );
    const { bundle, heads } = await localCommit(owner);
    const pushed = await server.fetch(
      signed('POST', '/repos/gated/push', jbody(bundle), owner)
    );
    expect(pushed.status).toBe(200);

    // A repo policy that wants a verified why blocks an op without one.
    const policy = await server.fetch(
      signed(
        'POST',
        '/repos/gated/policy',
        jbody({
          policy: {
            version: 1,
            restrictPaths: [],
            standingQueries: [],
            requireVerifiedProvenance: true,
            requirePassingChecks: null,
            release: { creators: 'owner', allow: [] },
          },
        }),
        owner
      )
    );
    expect(policy.status).toBe(200);
    const blocked = await server.fetch(
      signed(
        'POST',
        '/repos/gated/land',
        jbody(await landBody(server.fetch, 'gated', heads, owner)),
        owner
      )
    );
    expect(blocked.status).toBe(200);
    expect(await blocked.json()).toMatchObject({
      landed: false,
      code: 'policy_denied',
      reason: '1 op(s) lack a verified provenance record',
    });

    // With the policy cleared the same heads land, and landing them a second
    // time has nothing new to land.
    await server.fetch(
      signed(
        'POST',
        '/repos/gated/policy',
        jbody({
          policy: {
            version: 1,
            restrictPaths: [],
            standingQueries: [],
            requireVerifiedProvenance: false,
            requirePassingChecks: null,
            release: { creators: 'owner', allow: [] },
          },
        }),
        owner
      )
    );
    const landed = await server.fetch(
      signed(
        'POST',
        '/repos/gated/land',
        jbody(await landBody(server.fetch, 'gated', heads, owner)),
        owner
      )
    );
    const landedBody = (await landed.json()) as Record<string, unknown>;
    expect(landedBody.landed).toBe(true);
    expect(landedBody.code).toBeUndefined();
    const twice = await server.fetch(
      signed(
        'POST',
        '/repos/gated/land',
        jbody(await landBody(server.fetch, 'gated', heads, owner)),
        owner
      )
    );
    expect(await twice.json()).toMatchObject({
      landed: false,
      code: 'nothing_to_land',
    });
  });
});
