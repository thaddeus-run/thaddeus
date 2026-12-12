import { signDelegation, verifyDelegation } from '@thaddeus.run/agent';
import { Identity, ready } from '@thaddeus.run/identity';
import { OpLog } from '@thaddeus.run/log';
import { MemoryBackend } from '@thaddeus.run/persist';
import { MemoryStore } from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  decodeBundle,
  decodeCapability,
  decodeDelegation,
  encodeBundle,
  encodeCapability,
  encodeDelegation,
} from '../src/dto';
import { createServer } from '../src/server';
import {
  createRepo,
  createRepoBody,
  createViewBody,
  del,
  enc,
  get,
  post,
  signedReq,
} from './helpers';

beforeAll(ready);

describe('repos, reads, views, grants, and wire codecs', () => {
  test('repo CRUD enforces auth, owner-only delete, duplicate 409, and malformed input 400', async () => {
    const owner = Identity.create();
    const other = Identity.create();
    const srv = createServer({ backend: new MemoryBackend() });

    expect(
      (
        await srv.fetch(
          new Request('http://t/repos', {
            method: 'POST',
            body: enc(JSON.stringify({ name: 'x' })),
          })
        )
      ).status
    ).toBe(401);

    const created = await createRepo(srv, 'acme/web', owner);
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({
      name: 'acme/web',
      owner: owner.did,
    });
    expect((await createRepo(srv, 'acme/web', owner)).status).toBe(409);

    expect(await (await get(srv, '/repos')).json()).toEqual({
      repos: ['acme/web'],
      owners: { 'acme/web': owner.did },
      nextCursor: null,
    });

    for (const bad of ['this is not json', 'null']) {
      expect(
        (
          await srv.fetch(
            signedReq('POST', '/repos', owner, undefined, { raw: enc(bad) })
          )
        ).status
      ).toBe(400);
    }
    expect((await get(srv, '/repos/%E0%A4%A/pull')).status).toBe(400);

    expect(
      (
        await srv.fetch(
          new Request('http://t/repos/acme%2Fweb', { method: 'DELETE' })
        )
      ).status
    ).toBe(401);
    expect((await del(srv, '/repos/acme%2Fweb', other)).status).toBe(403);
    expect((await del(srv, '/repos/acme%2Fweb', owner)).status).toBe(200);
    expect(await (await get(srv, '/repos')).json()).toEqual({
      repos: [],
      owners: {},
      nextCursor: null,
    });
    expect((await del(srv, '/repos/acme%2Fweb', owner)).status).toBe(404);
  });

  test('reads and views enforce unknown 404, empty pull head, and create-only view guards', async () => {
    const owner = Identity.create();
    const stranger = Identity.create();
    const srv = createServer({ backend: new MemoryBackend() });

    expect((await get(srv, '/repos/nope/views/main')).status).toBe(404);
    await createRepo(srv, 'acme/web', owner);

    const pull = (await (
      await get(srv, '/repos/acme%2Fweb/pull?view=main')
    ).json()) as {
      view: string;
      head: { heads: string[] };
      ops: unknown[];
      objects: unknown[];
      caps: unknown[];
    };
    expect(pull).toMatchObject({
      view: 'main',
      head: { heads: [] },
      ops: [],
      objects: [],
      caps: [],
    });

    const initial = (await (
      await get(srv, '/repos/acme%2Fweb/views')
    ).json()) as { views: Record<string, unknown> };
    expect(Object.keys(initial.views)).toEqual(['main']);

    const made = await post(
      srv,
      '/repos/acme%2Fweb/views',
      createViewBody('acme/web', 'feature', [], owner),
      owner
    );
    expect(made.status).toBe(201);
    const after = (await (
      await get(srv, '/repos/acme%2Fweb/views')
    ).json()) as { views: Record<string, unknown> };
    expect(Object.keys(after.views).sort()).toEqual(['feature', 'main']);

    expect(
      (
        await post(
          srv,
          '/repos/acme%2Fweb/views',
          createViewBody('acme/web', 'feature', [], owner),
          owner
        )
      ).status
    ).toBe(409);
    expect(
      (
        await post(
          srv,
          '/repos/acme%2Fweb/views',
          createViewBody('acme/web', 'land/x', [], owner),
          owner
        )
      ).status
    ).toBe(400);
    expect(
      (
        await post(
          srv,
          '/repos/acme%2Fweb/views',
          createViewBody('acme/web', 'b', ['d'.repeat(64)], owner),
          owner
        )
      ).status
    ).toBe(400);
    expect(
      (
        await srv.fetch(
          new Request('http://t/repos/acme%2Fweb/views', {
            method: 'POST',
            body: enc(JSON.stringify({ view: 'z', heads: [] })),
          })
        )
      ).status
    ).toBe(401);
    expect(
      (
        await post(
          srv,
          '/repos/acme%2Fweb/views',
          createViewBody('acme/web', 'z', [], stranger),
          stranger
        )
      ).status
    ).toBe(403);
  });

  test('grants enforce owner/operator auth, preserve rate caps, and keep revocations terminal', async () => {
    const owner = Identity.create();
    const agent = Identity.create();
    const stranger = Identity.create();
    const backend = new MemoryBackend();
    const srv = createServer({ backend });
    await post(srv, '/repos', createRepoBody('r', owner), owner);

    const deleg = signDelegation(
      {
        agent: agent.did,
        paths: ['src/**'],
        maxChanges: 100,
        maxSpend: 1000,
        maxChangesPerHour: 2,
      },
      owner
    );
    const foreign = signDelegation(
      { agent: agent.did, paths: ['**'], maxChanges: 1, maxSpend: 1 },
      stranger
    );

    expect(
      (
        await post(
          srv,
          '/repos/r/grants',
          { delegation: encodeDelegation(deleg) },
          stranger
        )
      ).status
    ).toBe(403);
    expect(
      (
        await post(
          srv,
          '/repos/r/grants',
          { delegation: encodeDelegation(foreign) },
          owner
        )
      ).status
    ).toBe(403);
    expect(
      (
        await post(
          srv,
          '/repos/r/grants',
          { delegation: encodeDelegation(deleg) },
          owner
        )
      ).status
    ).toBe(200);

    const list = (await (await get(srv, '/repos/r/grants')).json()) as {
      grants: string[];
    };
    expect(list.grants).toHaveLength(1);
    const roundTripped = decodeDelegation(list.grants[0]);
    expect(roundTripped.agent).toBe(agent.did);
    expect(roundTripped.maxChangesPerHour).toBe(2);
    expect(verifyDelegation(roundTripped)).toBe(true);

    expect(
      (await post(srv, '/repos/r/revoke', { agent: agent.did }, owner)).status
    ).toBe(200);
    expect(
      (
        (await (await get(srv, '/repos/r/grants')).json()) as {
          grants: string[];
        }
      ).grants
    ).toHaveLength(0);
    expect(
      (
        await post(
          srv,
          '/repos/r/grants',
          { delegation: encodeDelegation(deleg) },
          owner
        )
      ).status
    ).toBe(409);

    const srv2 = createServer({ backend });
    expect(
      (
        (await (await get(srv2, '/repos/r/grants')).json()) as {
          grants: string[];
        }
      ).grants
    ).toHaveLength(0);
  });

  test('wire bundle and reveal capability codecs round-trip bytes and default missing arrays', async () => {
    const author = Identity.create();
    const store = new MemoryStore();
    const log = new OpLog(store);
    const op = await log.write('feat', 'a.rs', enc('fn a() {}'), author);
    const object = store.rawObject(op.payload!.id)!;
    const caps = [...store.caps(op.payload!.plaintext_id)];
    const reveal = await store.scheduleReveal(
      op.payload!,
      '2030-01-01T00:00:00.000Z',
      author
    );

    const wire = encodeBundle([op], [object], caps, [], [], [], [reveal]);
    const back = decodeBundle(JSON.parse(JSON.stringify(wire)) as typeof wire);
    expect(back.ops[0]?.id).toBe(op.id);
    expect([...back.ops[0].sig]).toEqual([...op.sig]);
    expect([...back.objects[0].ciphertext]).toEqual([...object.ciphertext]);
    expect(back.caps[0]?.object).toBe(caps[0]?.object);
    expect(back.pending[0]).toEqual(reveal);
    expect(decodeCapability(encodeCapability(reveal))).toEqual(reveal);

    // @ts-expect-error exercise missing-field defaults
    expect(decodeBundle({})).toEqual({
      ops: [],
      objects: [],
      caps: [],
      prov: [],
      veto: [],
      symop: [],
      pending: [],
    });
  });

  test('Fly config stays attached to the live Amsterdam data volume', () => {
    const fly = readFileSync(
      join(import.meta.dir, '../../../fly.toml'),
      'utf8'
    );
    expect(fly).toMatch(/^app = "thaddeus"$/m);
    expect(fly).toMatch(/^primary_region = "ams"$/m);
    expect(fly).not.toMatch(/^\s*THADDEUS_HOST\s*=/m);
    expect(fly).toContain('THADDEUS_ATTESTATION_AWS_KMS_KEY_ARN');
    expect(fly).toMatch(/^\s*source = "data"$/m);
    expect(fly).toMatch(/^\s*destination = "\/data"$/m);
  });
});
