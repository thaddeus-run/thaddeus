import { Identity, ready } from '@thaddeus.run/identity';
import { MemoryBackend } from '@thaddeus.run/persist';
import {
  AccessDenied,
  encodeRecord,
  encrypt,
  issueCapability,
  MemoryStore,
  newContentKey,
  publicDid,
  publicIdentity,
} from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';

import {
  type Bundle,
  decodeBundle,
  encodeBundle,
  encodeCapability,
} from '../src/dto';
import { createServer, type Server } from '../src/server';
import {
  commitLocal,
  createRepo,
  dec,
  enc,
  expectRejects,
  get,
  grantAgent,
  landBody,
  post,
} from './helpers';

beforeAll(ready);

const before = '2029-12-31T23:59:00.000Z';
const at = '2030-01-01T00:00:00.000Z';

async function seedLanded(
  srv: Server,
  name: string,
  owner: Identity,
  now: string
) {
  const local = await commitLocal(owner, 'src/launch.ts', {
    content: 'export const launch = true;',
  });
  await createRepo(srv, name, owner, now);
  await post(srv, `/repos/${name}/push`, local.bundle, owner, { now });
  await post(
    srv,
    `/repos/${name}/land`,
    await landBody(srv.fetch, name, local.heads, owner),
    owner,
    { now }
  );
  const ref = local.ops[0].payload!;
  return {
    ...local,
    ref,
    objectId: local.store.current(ref.plaintext_id)!.id,
  };
}

describe('timed reveal', () => {
  test('owner schedules reveal, hides it until due, and releases it durably across restart, opening only the repository that holds it', async () => {
    let clock = before;
    const owner = Identity.create();
    const backend = new MemoryBackend();
    const srv = createServer({ backend, now: () => clock });
    const local = await seedLanded(srv, 'r', owner, clock);
    await seedLanded(srv, 'idle', Identity.create(), clock);

    await expectRejects(
      local.store.get(local.ref, Identity.create(), clock),
      AccessDenied
    );

    const cap = await local.store.scheduleReveal(local.ref, at, owner);
    const scheduled = await post(
      srv,
      '/repos/r/reveals',
      { capability: encodeCapability(cap), object: local.objectId },
      owner,
      { now: clock }
    );
    expect(scheduled.status).toBe(201);
    expect(await scheduled.json()).toMatchObject({
      object: local.ref.plaintext_id,
      at,
      scheduled: true,
      released: false,
      public: false,
    });

    const pending = (await (
      await post(
        srv,
        '/repos/r/reveals/pending',
        { objects: [local.ref.plaintext_id], limit: 1 },
        owner,
        { now: clock }
      )
    ).json()) as { capabilities: string[]; nextCursor: string };
    expect(pending.capabilities).toHaveLength(1);
    expect(typeof pending.nextCursor).toBe('string');
    expect(
      (
        await post(
          srv,
          '/repos/r/reveals/pending',
          { cursor: pending.nextCursor, limit: 1 },
          Identity.create(),
          { now: clock }
        )
      ).status
    ).toBe(410);
    expect(
      (
        await post(
          srv,
          '/repos/r/reveals/pending',
          { objects: [local.ref.plaintext_id] },
          Identity.create(),
          { now: clock }
        )
      ).status
    ).toBe(403);

    const beforeWire = (await (
      await get(srv, '/repos/r/pull?view=main')
    ).json()) as Bundle;
    expect(beforeWire).not.toHaveProperty('pending');
    expect(
      decodeBundle(beforeWire).caps.some((c) => c.grantee === publicDid())
    ).toBe(false);
    expect(await srv.revealDue()).toBe(0);

    // A restarted server opens no repository until a reveal is due, and then
    // only the repository that holds it: the scan never loads 'idle'.
    const opened: string[] = [];
    const restarted = createServer({
      backend,
      now: () => clock,
      onRepoCache: (event) => {
        if (event.action === 'open') opened.push(event.repo);
      },
    });
    expect(await restarted.revealDue()).toBe(0);
    expect(opened).toEqual([]);
    clock = at;
    expect(await restarted.revealDue()).toBe(1);
    expect(await restarted.revealDue()).toBe(0);
    expect(opened).toEqual(['r']);

    const afterPull = decodeBundle(
      (await (await get(restarted, '/repos/r/pull?view=main')).json()) as Bundle
    );
    expect(afterPull.pending).toHaveLength(0);
    expect(afterPull.caps.some((c) => c.grantee === publicDid())).toBe(true);
    const clone = new MemoryStore();
    await clone.ingest(
      afterPull.objects[0],
      afterPull.caps.filter(
        (c) => c.object === afterPull.objects[0].plaintext_id
      )
    );
    expect(dec(await clone.get(local.ref, Identity.create(), clock))).toBe(
      'export const launch = true;'
    );
  });

  test('manual reveal respects the trusted server clock', async () => {
    let clock = before;
    const owner = Identity.create();
    const srv = createServer({
      backend: new MemoryBackend(),
      now: () => clock,
    });
    const local = await seedLanded(srv, 'r', owner, clock);
    const cap = await local.store.scheduleReveal(local.ref, at, owner);
    await post(
      srv,
      '/repos/r/reveals',
      { capability: encodeCapability(cap), object: local.objectId },
      owner,
      { now: clock }
    );

    const path = `/repos/r/reveals/${encodeURIComponent(local.ref.plaintext_id)}`;
    expect(
      await (
        await post(srv, path, { object: local.objectId }, owner, { now: clock })
      ).json()
    ).toMatchObject({ released: false, public: false });

    clock = at;
    expect(
      await (
        await post(srv, path, { object: local.objectId }, owner, { now: clock })
      ).json()
    ).toMatchObject({ released: true, public: true });
    expect(
      await (
        await post(srv, path, { object: local.objectId }, owner, { now: clock })
      ).json()
    ).toMatchObject({ released: false, public: true });
  });

  test('enforces owner-only scheduling, stale ciphertext 409, cursor preservation, and foreign recall rejection', async () => {
    const owner = Identity.create();
    const attacker = Identity.create();
    const srv = createServer({
      backend: new MemoryBackend(),
      defaultPageSize: 1,
      maxPageSize: 1,
      now: () => before,
    });
    const local = await seedLanded(srv, 'r', owner, before);
    const cap = await local.store.scheduleReveal(local.ref, at, owner);
    const body = { capability: encodeCapability(cap), object: local.objectId };

    expect(
      (await post(srv, '/repos/r/reveals', body, attacker, { now: before }))
        .status
    ).toBe(403);
    expect(
      (
        await post(
          srv,
          '/repos/r/reveals',
          { ...body, object: 'stale-ciphertext' },
          owner,
          { now: before }
        )
      ).status
    ).toBe(409);

    const viewPage = (await (await get(srv, '/repos/r/views/main')).json()) as {
      nextCursor: string;
    };
    expect(
      (
        await post(
          srv,
          '/repos/r/reveals',
          {
            capability: encodeCapability({
              ...cap,
              sig: new Uint8Array(cap.sig.length),
            }),
            object: local.objectId,
          },
          owner,
          { now: before }
        )
      ).status
    ).toBe(400);
    expect(
      (await get(srv, `/repos/r/views/main?cursor=${viewPage.nextCursor}`))
        .status
    ).toBe(200);

    const forged = issueCapability({
      object: local.ref.plaintext_id,
      contentKey: newContentKey(),
      grantee: publicIdentity().toPublic(),
      grantedBy: attacker,
      notBefore: at,
    });
    const recallRes = (await (
      await post(
        srv,
        '/repos/r/revoke',
        {
          agent: attacker.did,
          recall: encodeBundle([], [], [], [], [], [], [forged]),
        },
        owner,
        { now: before }
      )
    ).json()) as {
      recalled: {
        accepted: { pending: number };
        rejected: { kind: string; id: string; reason: string }[];
      };
    };
    expect(recallRes.recalled.accepted.pending).toBe(0);
    expect(recallRes.recalled.rejected).toContainEqual({
      kind: 'reveal',
      id: local.ref.plaintext_id,
      reason: 'reveal was not granted by the repo owner',
    });
    await srv.close();
  });

  test('ordinary push rejects future public capabilities and invalid timestamps', async () => {
    const owner = Identity.create();
    const srv = createServer({
      backend: new MemoryBackend(),
      now: () => before,
    });
    const local = await seedLanded(srv, 'r', owner, before);
    const obj = local.store.current(local.ref.plaintext_id)!;

    const futureCap = await local.store.scheduleReveal(local.ref, at, owner);
    const futureRes = (await (
      await post(
        srv,
        '/repos/r/push',
        encodeBundle([], [obj], [futureCap]),
        owner,
        { now: before }
      )
    ).json()) as { rejected: { kind: string; id: string; reason: string }[] };
    expect(futureRes.rejected).toContainEqual({
      kind: 'cap',
      id: local.ref.plaintext_id,
      reason: 'future public capabilities require the reveal route',
    });

    const badTs = issueCapability({
      object: local.ref.plaintext_id,
      contentKey: newContentKey(),
      grantee: publicIdentity().toPublic(),
      grantedBy: owner,
      notBefore: 'not-a-timestamp',
    });
    const badRes = (await (
      await post(
        srv,
        '/repos/r/push',
        encodeBundle([], [obj], [badTs]),
        owner,
        {
          now: before,
        }
      )
    ).json()) as { rejected: { kind: string; id: string; reason: string }[] };
    expect(badRes.rejected).toContainEqual({
      kind: 'cap',
      id: local.ref.plaintext_id,
      reason: 'invalid public capability timestamp',
    });

    const pull = decodeBundle(
      (await (await get(srv, '/repos/r/pull?view=main')).json()) as Bundle
    );
    expect(pull.caps.some((c) => c.grantee === publicDid())).toBe(false);
  });

  test('delegate cannot cancel pending reveal via ciphertext replacement; same-ciphertext re-push preserves re-wrapped cap', async () => {
    const owner = Identity.create();
    const delegate = Identity.create();
    const revoked = Identity.create();
    const srv = createServer({
      backend: new MemoryBackend(),
      now: () => before,
    });
    const local = await seedLanded(srv, 'r', owner, before);
    await grantAgent(srv, 'r', delegate, owner, { now: before });

    const scheduled = await local.store.scheduleReveal(local.ref, at, owner);
    await post(
      srv,
      '/repos/r/reveals',
      { capability: encodeCapability(scheduled), object: local.objectId },
      owner,
      { now: before }
    );

    const key = newContentKey();
    const replacement = encrypt(enc('export const launch = true;'), key);
    const replCap = issueCapability({
      object: local.ref.plaintext_id,
      contentKey: key,
      grantee: delegate.toPublic(),
      grantedBy: delegate,
    });
    const pushed = (await (
      await post(
        srv,
        '/repos/r/push',
        encodeBundle([], [replacement], [replCap]),
        delegate,
        { now: before }
      )
    ).json()) as { accepted: { objects: number }; rejected: unknown[] };
    expect(pushed.accepted.objects).toBe(0);
    expect(pushed.rejected[0]).toMatchObject({
      kind: 'object',
      reason:
        'TypeError: ciphertext replacement with a pending reveal requires owner-authorized recall',
    });
    expect(
      (
        (await (
          await post(
            srv,
            '/repos/r/reveals/pending',
            { objects: [local.ref.plaintext_id] },
            owner,
            { now: before }
          )
        ).json()) as { capabilities: string[] }
      ).capabilities
    ).toHaveLength(1);

    const srv2 = createServer({
      backend: new MemoryBackend(),
      now: () => before,
    });
    const local2 = await seedLanded(srv2, 'r', owner, before);
    const oldCap = local2.store
      .caps(local2.ref.plaintext_id)
      .find((c) => c.grantee === owner.did)!;
    await local2.store.grant(local2.ref, revoked.toPublic(), owner);
    await local2.store.revoke(local2.ref, revoked.toPublic(), owner);
    const rotated = local2.store.current(local2.ref.plaintext_id)!;
    const newCap = local2.store
      .caps(local2.ref.plaintext_id)
      .find((c) => c.grantee === owner.did)!;
    await post(
      srv2,
      '/repos/r/push',
      encodeBundle([], [rotated], [oldCap]),
      owner,
      {
        now: before,
      }
    );
    await post(
      srv2,
      '/repos/r/push',
      encodeBundle([], [rotated], [newCap]),
      owner,
      {
        now: before,
      }
    );

    const pull = decodeBundle(
      (await (await get(srv2, '/repos/r/pull?view=main')).json()) as Bundle
    );
    const ownerCaps = pull.caps.filter((c) => c.grantee === owner.did);
    expect(ownerCaps).toHaveLength(1);
    expect(ownerCaps[0]?.wrapped_key).toEqual(newCap.wrapped_key);
    const clone = new MemoryStore();
    await clone.ingest(
      pull.objects.find((o) => o.plaintext_id === local2.ref.plaintext_id)!,
      ownerCaps
    );
    expect(dec(await clone.get(local2.ref, owner))).toBe(
      'export const launch = true;'
    );
  });

  test('a reveal that was stored but never acknowledged still fires', async () => {
    // An interrupted quota commit: the server stopped after writing its quota
    // journal and before applying it, so the reveal exists only there.
    let clock = before;
    const owner = Identity.create();
    const backend = new MemoryBackend();
    const srv = createServer({ backend, now: () => clock });
    const local = await seedLanded(srv, 'r', owner, clock);
    const cap = await local.store.scheduleReveal(local.ref, at, owner);
    await backend.put(
      'quota/v1/journal',
      encodeRecord({
        changes: [
          [`repo/r/pending/${local.ref.plaintext_id}`, encodeRecord([cap])],
        ],
      })
    );
    clock = at;
    expect(await createServer({ backend, now: () => clock }).revealDue()).toBe(
      1
    );

    // A write that stored the reveal and then reported a failure.
    class StoredThenFailed extends MemoryBackend {
      armed = false;
      override async put(key: string, bytes: Uint8Array): Promise<void> {
        await super.put(key, bytes);
        if (this.armed && key.startsWith('repo/s/pending/')) {
          this.armed = false;
          throw new Error('injected ambiguous write');
        }
      }
    }
    clock = before;
    const flaky = new StoredThenFailed();
    const server = createServer({ backend: flaky, now: () => clock });
    const second = await seedLanded(server, 's', owner, clock);
    const secondCap = await second.store.scheduleReveal(second.ref, at, owner);
    flaky.armed = true;
    const failed = await post(
      server,
      '/repos/s/reveals',
      { capability: encodeCapability(secondCap), object: second.objectId },
      owner,
      { now: clock }
    );
    expect(failed.status).toBe(400);
    clock = at;
    expect(await server.revealDue()).toBe(1);
  });

  test('one failing repo does not starve later scheduled reveals', async () => {
    class FailRepoA extends MemoryBackend {
      armed = false;
      failed = false;
      override async put(key: string, bytes: Uint8Array): Promise<void> {
        if (this.armed && !this.failed && key.startsWith('repo/a/cap/')) {
          this.failed = true;
          throw new Error('injected repo a failure');
        }
        await super.put(key, bytes);
      }
    }
    const backend = new FailRepoA();
    let clock = before;
    const errors: { operation: string; repo?: string }[] = [];
    const srv = createServer({
      backend,
      now: () => clock,
      onError: (_e, ctx) => errors.push(ctx),
    });

    for (const name of ['a', 'b']) {
      const owner = Identity.create();
      const local = await seedLanded(srv, name, owner, clock);
      const cap = await local.store.scheduleReveal(local.ref, at, owner);
      await post(
        srv,
        `/repos/${name}/reveals`,
        { capability: encodeCapability(cap), object: local.objectId },
        owner,
        { now: clock }
      );
    }

    clock = at;
    backend.armed = true;
    expect(await srv.revealDue()).toBe(1);
    expect(errors).toContainEqual({ operation: 'reveal', repo: 'a' });
    const pull = decodeBundle(
      (await (await get(srv, '/repos/b/pull?view=main')).json()) as Bundle
    );
    expect(pull.caps.some((c) => c.grantee === publicDid())).toBe(true);
  });
});
