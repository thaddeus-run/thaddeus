import { Identity, ready } from '@thaddeus.run/identity';
import {
  decodeHeadRecord,
  encodeHeadRecord,
  type HeadRecord,
  type HeadRecordWire,
  signHead,
  signOp,
} from '@thaddeus.run/log';
import { MemoryBackend } from '@thaddeus.run/persist';
import { signClaim } from '@thaddeus.run/reputation';
import { encodeRecord } from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';

import { encodeBundle, encodeClaim } from '../src/dto';
import { createServer } from '../src/server';
import {
  commitLocal,
  createRepo,
  createRepoBody,
  enc,
  get,
  grantAgent,
  landBody,
  post,
  signedReq,
} from './helpers';

beforeAll(ready);

class FailFirstReputationWrite extends MemoryBackend {
  #failed = false;
  override put(key: string, bytes: Uint8Array): Promise<void> {
    if (!this.#failed && key.startsWith('rep/')) {
      this.#failed = true;
      return Promise.reject(new Error('simulated reputation write failure'));
    }
    return super.put(key, bytes);
  }
}

describe('writes and signed shared heads', () => {
  test('repository creation requires owner-signed empty main genesis', async () => {
    const owner = Identity.create();
    const stranger = Identity.create();
    const srv = createServer({ backend: new MemoryBackend() });

    expect((await post(srv, '/repos', { name: 'missing' }, owner)).status).toBe(
      400
    );
    const tampered = createRepoBody('tampered', owner);
    tampered.head = { ...tampered.head, repo: 'elsewhere' };
    expect((await post(srv, '/repos', tampered, owner)).status).toBe(400);
    expect(
      (
        await post(
          srv,
          '/repos',
          createRepoBody('wrong-owner', owner),
          stranger
        )
      ).status
    ).toBe(403);

    const created = await createRepo(srv, 'valid', owner);
    expect(created.status).toBe(201);
    const body = (await created.json()) as { head: HeadRecordWire };
    expect(decodeHeadRecord(body.head)).toMatchObject({
      repo: 'valid',
      view: 'main',
      version: 0,
      owner: owner.did,
      heads: [],
    });
  });

  test('push/land enforce auth, idempotency, forged op/cap rejection, unknown heads, and null bodies', async () => {
    const owner = Identity.create();
    const other = Identity.create();
    const srv = createServer({ backend: new MemoryBackend() });
    await createRepo(srv, 'acme/web', owner);

    const { bundle, heads, ops, store } = await commitLocal(
      owner,
      'src/auth.rs',
      { content: 'fn refresh() {}' }
    );

    expect(
      (await post(srv, '/repos/acme%2Fweb/push', bundle, other)).status
    ).toBe(403);

    const first = (await (
      await post(srv, '/repos/acme%2Fweb/push', bundle, owner)
    ).json()) as { accepted: { ops: number }; rejected: unknown[] };
    expect(first.accepted.ops).toBeGreaterThan(0);
    expect(first.rejected).toHaveLength(0);

    const second = (await (
      await post(srv, '/repos/acme%2Fweb/push', bundle, owner)
    ).json()) as { rejected: unknown[] };
    expect(second.rejected).toHaveLength(0);

    const op = ops[0];
    const pid = op.payload!.plaintext_id;
    const validCaps = [...store.caps(pid)];
    const forgedOp = { ...op, sig: new Uint8Array(op.sig.length) };
    const forgedCap = {
      ...validCaps[0],
      sig: new Uint8Array(validCaps[0].sig.length),
    };

    const badOpRes = (await (
      await post(
        srv,
        '/repos/acme%2Fweb/push',
        encodeBundle([forgedOp], [store.current(pid)!], validCaps),
        owner
      )
    ).json()) as { accepted: { ops: number }; rejected: unknown[] };
    expect(badOpRes.accepted.ops).toBe(0);
    expect(badOpRes.rejected.length).toBeGreaterThan(0);

    const badCapRes = (await (
      await post(
        srv,
        '/repos/acme%2Fweb/push',
        encodeBundle([op], [store.current(pid)!], [...validCaps, forgedCap]),
        owner
      )
    ).json()) as {
      accepted: { caps: number };
      rejected: { kind: string; reason: string }[];
    };
    const rejectedCaps = badCapRes.rejected.filter((r) => r.kind === 'cap');
    expect(rejectedCaps).toHaveLength(1);
    expect(rejectedCaps[0].reason).toBe('invalid capability signature');
    expect(badCapRes.accepted.caps).toBe(validCaps.length);

    expect(
      (
        await post(
          srv,
          '/repos/acme%2Fweb/land',
          await landBody(srv.fetch, 'acme/web', ['a'.repeat(64)], owner),
          owner
        )
      ).status
    ).toBe(400);

    for (const path of ['/repos/acme%2Fweb/push', '/repos/acme%2Fweb/land']) {
      expect(
        (
          await srv.fetch(
            signedReq('POST', path, owner, undefined, { raw: enc('null') })
          )
        ).status
      ).toBe(400);
    }

    const landed = (await (
      await post(
        srv,
        '/repos/acme%2Fweb/land',
        await landBody(srv.fetch, 'acme/web', heads, owner),
        owner
      )
    ).json()) as { landed: boolean };
    expect(landed.landed).toBe(true);
  });

  test('land enforces monotonic signed head chain and pull fails closed on missing ops', async () => {
    const owner = Identity.create();
    const stranger = Identity.create();
    const backend = new MemoryBackend();
    const srv = createServer({ backend });
    await createRepo(srv, 'monotonic', owner);
    const { bundle, heads } = await commitLocal(owner, 'src/a.rs');
    await post(srv, '/repos/monotonic/push', bundle, owner);
    const first = await post(
      srv,
      '/repos/monotonic/land',
      await landBody(srv.fetch, 'monotonic', heads, owner),
      owner
    );
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ landed: true });

    const view = (await (
      await get(srv, '/repos/monotonic/views/main')
    ).json()) as { head: HeadRecordWire; chain: HeadRecordWire[] };
    const current = decodeHeadRecord(view.head);
    const genesis = decodeHeadRecord(view.chain[0]);
    const successor = (
      fields: Partial<HeadRecord>,
      signer = owner
    ): HeadRecord =>
      signHead(
        {
          repo: fields.repo ?? 'monotonic',
          view: fields.view ?? 'main',
          version: fields.version ?? current.version + 1,
          previous: fields.previous ?? current.id,
          heads: fields.heads ?? current.heads,
        },
        signer
      );
    const attempt = async (
      record: HeadRecord,
      requestSigner = owner,
      wire: HeadRecordWire = encodeHeadRecord(record)
    ) => {
      const res = await post(
        srv,
        '/repos/monotonic/land',
        { fromHeads: heads, into: 'main', head: wire },
        requestSigner
      );
      return {
        status: res.status,
        body: (await res.json()) as { code?: string },
      };
    };

    expect(await attempt(genesis)).toMatchObject({
      status: 409,
      body: { code: 'rollback' },
    });
    expect(
      await attempt(
        successor({ version: current.version, previous: 'f'.repeat(64) })
      )
    ).toMatchObject({ status: 409, body: { code: 'fork' } });
    expect(
      await attempt(successor({ version: current.version + 2 }))
    ).toMatchObject({ status: 409, body: { code: 'gap' } });
    expect(
      await attempt(successor({ previous: 'e'.repeat(64) }))
    ).toMatchObject({ status: 409, body: { code: 'broken_previous' } });
    expect(await attempt(successor({ heads: [] }))).toMatchObject({
      status: 409,
      body: { code: 'dropped_heads' },
    });
    expect(await attempt(successor({ repo: 'other' }))).toMatchObject({
      status: 400,
      body: { code: 'wrong_repo' },
    });
    expect(await attempt(successor({}, stranger), owner)).toMatchObject({
      status: 403,
    });
    const valid = successor({});
    expect(
      await attempt(valid, owner, {
        ...encodeHeadRecord(valid),
        id: '0'.repeat(64),
      })
    ).toMatchObject({ status: 400 });

    const restarted = createServer({ backend });
    const after = (await (
      await get(restarted, '/repos/monotonic/views/main')
    ).json()) as { head: HeadRecordWire; chain: HeadRecordWire[] };
    expect(after.head.id).toBe(current.id);
    expect(after.chain).toHaveLength(2);

    await backend.delete(`repo/monotonic/op/${heads[0]}`);
    const incomplete = createServer({ backend });
    const pull = await get(incomplete, '/repos/monotonic/pull?view=main');
    expect(pull.status).toBe(400);
    expect(await pull.json()).toMatchObject({ code: 'missing_operation' });
  });

  test('legacy raw views fail closed, do not hide signed views, and bootstrap once durably', async () => {
    const owner = Identity.create();
    const stranger = Identity.create();
    const backend = new MemoryBackend();
    const signedView = signHead(
      { repo: 'legacy', view: 'signed', version: 0, previous: null, heads: [] },
      owner
    );
    await backend.put(
      'repo/legacy/meta/repo',
      encodeRecord({ owner: owner.did })
    );
    await backend.put('repo/legacy/view/main', encodeRecord([]));
    await backend.put('repo/legacy/view/signed', encodeRecord([]));
    await backend.put(
      'repo/legacy/head/signed/0000000000000000',
      encodeRecord(signedView)
    );

    const first = createServer({ backend });
    for (const path of [
      '/repos/legacy/views/main',
      '/repos/legacy/pull?view=main',
    ]) {
      expect((await get(first, path)).status).toBe(428);
    }
    const listed = (await (await get(first, '/repos/legacy/views')).json()) as {
      views: Record<string, HeadRecordWire>;
    };
    expect(Object.keys(listed.views)).toEqual(['signed']);
    expect(decodeHeadRecord(listed.views.signed).id).toBe(signedView.id);

    const mkHead = (signer: Identity, heads: string[] = []) =>
      signHead(
        { repo: 'legacy', view: 'main', version: 0, previous: null, heads },
        signer
      );
    expect(
      (
        await post(
          first,
          '/repos/legacy/heads/bootstrap',
          { head: encodeHeadRecord(mkHead(stranger)) },
          stranger
        )
      ).status
    ).toBe(403);
    expect(
      (
        await post(
          first,
          '/repos/legacy/heads/bootstrap',
          { head: encodeHeadRecord(mkHead(owner, ['a'.repeat(64)])) },
          owner
        )
      ).status
    ).toBe(400);

    const genesis = mkHead(owner);
    expect(
      (
        await post(
          first,
          '/repos/legacy/heads/bootstrap',
          { head: encodeHeadRecord(genesis) },
          owner
        )
      ).status
    ).toBe(200);
    expect(
      (
        await post(
          first,
          '/repos/legacy/heads/bootstrap',
          { head: encodeHeadRecord(genesis) },
          owner
        )
      ).status
    ).toBe(409);

    const restarted = createServer({ backend });
    const pull = await get(restarted, '/repos/legacy/pull?view=main');
    expect(pull.status).toBe(200);
    const pullBody = (await pull.json()) as {
      head: HeadRecordWire;
      chain: HeadRecordWire[];
      heads?: unknown;
    };
    expect(pullBody.head.id).toBe(genesis.id);
    expect(pullBody.chain.map((r) => r.id)).toEqual([genesis.id]);
    expect(pullBody.heads).toBeUndefined();
  });

  test('committed land recovers failed reputation bookkeeping across restart', async () => {
    const owner = Identity.create();
    const author = Identity.create();
    const host = Identity.create();
    const backend = new FailFirstReputationWrite();
    const first = createServer({ backend, host });
    await createRepo(first, 'effects', owner);
    await grantAgent(first, 'effects', author, owner);

    const op = signOp(
      {
        path: 'README.md',
        parents: [],
        lamport: 0,
        at: '2026-07-13T00:00:00.000Z',
        payload: null,
      },
      author
    );
    expect(
      (
        await post(
          first,
          '/repos/effects/push',
          encodeBundle([op], [], []),
          author
        )
      ).status
    ).toBe(200);
    const claim = signClaim(
      { repo: 'effects', ref: op.id, kind: 'merge', at: op.at },
      author
    );
    const landed = await post(
      first,
      '/repos/effects/land',
      await landBody(first.fetch, 'effects', [op.id], owner, 'main', {
        contrib: [encodeClaim(claim)],
      }),
      owner
    );
    expect(landed.status).toBe(200);
    expect(await landed.json()).toMatchObject({ landed: true });

    const restarted = createServer({ backend, host });
    expect((await get(restarted, '/repos/effects/views/main')).status).toBe(
      200
    );
    const profile = (await (
      await get(restarted, `/reputation/${encodeURIComponent(author.did)}`)
    ).json()) as { byKind: Record<string, number> };
    expect(profile.byKind.merge).toBe(1);
  });
});
