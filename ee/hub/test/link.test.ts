import { Identity, ready } from '@thaddeus.run/identity';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';

import {
  HubClient,
  HubRefusal,
  type HubTarget,
} from '../../../packages/cli/src/hub-client';
import { type CookieJar, signInByMagicLink } from './support/browser';
import { type Dev, startDev } from './support/dev';
import { createOrg, policyOf, tenantIdOf } from './support/hub';
import { call } from './support/trusted';

let dev: Dev;
let alice: CookieJar;
const org = `acme-${crypto.randomUUID().slice(0, 6)}`;
const orgB = `beta-${crypto.randomUUID().slice(0, 6)}`;

async function code(work: Promise<unknown>): Promise<string> {
  try {
    await work;
    return 'ok';
  } catch (error) {
    if (error instanceof HubRefusal) return error.code;
    throw error;
  }
}

async function approve(
  jar: CookieJar,
  userCode: string,
  origin?: string
): Promise<number> {
  return (
    await jar.json(
      '/api/hub/link/approve',
      { userCode },
      // A request from another origin is refused before its body is read,
      // and the dev proxy then drops the connection; keeping it out of the
      // pool stops the next test from reusing a closed one.
      origin === undefined ? {} : { origin, keepalive: false }
    )
  ).status;
}

async function expire(deviceUserCode: string): Promise<void> {
  const sql = postgres(dev.postgres.url, { max: 1 });
  try {
    await sql`update link_request set expires_at = expires_at - interval '601 seconds' where user_code = ${deviceUserCode}`;
  } finally {
    await sql.end();
  }
}

// Links `key` to the user behind `jar` through the whole device flow.
async function linkKey(
  jar: CookieJar,
  key: Identity,
  machine = 'laptop'
): Promise<void> {
  const hub = new HubClient(dev.base, key);
  const started = await hub.startLink(machine);
  expect(await approve(jar, started.userCode)).toBe(200);
  expect(await hub.completeLink(started.deviceCode)).toMatchObject({
    did: key.did,
  });
}

beforeAll(async () => {
  await ready();
  dev = await startDev();
  alice = await signInByMagicLink(dev.base, 'alice@hub.test');
  expect(
    (await alice.json('/api/orgs', { handle: org, name: org })).status
  ).toBe(201);
  expect((await createOrg(alice, orgB)).status).toBe(201);
}, 300_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

describe('linking a machine key', () => {
  test('a machine links its key after the user approves its code', async () => {
    const key = Identity.create();
    const hub = new HubClient(dev.base, key);
    const started = await hub.startLink('laptop');
    expect(started.deviceCode).toMatch(/^[0-9a-f]{40}$/);
    expect(started.userCode).toMatch(
      /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/
    );
    expect(started.verifyUrl).toBe(`${dev.base}/link?code=${started.userCode}`);
    expect(started.expiresIn).toBe(600);
    expect(await hub.completeLink(started.deviceCode)).toBeNull();
    const page = await alice.fetch(`/link?code=${started.userCode}`);
    expect(await page.text()).toContain('laptop');
    expect(await approve(alice, started.userCode)).toBe(200);
    expect(await hub.completeLink(started.deviceCode)).toEqual({
      email: 'alice@hub.test',
      did: key.did,
      service: await call<string>(dev, await tenantIdOf(dev, org), 'did'),
    });
    // The key acts for Alice in every organization she belongs to.
    for (const handle of [org, orgB]) {
      expect((await policyOf(dev, handle)).admins).toContain(key.did);
    }
    // The code worked once.
    expect(await code(hub.completeLink(started.deviceCode))).toBe(
      'invalid_grant'
    );
  });

  test('a signature by another key is refused', async () => {
    const key = Identity.create();
    const started = await new HubClient(dev.base, key).startLink('laptop');
    expect(await approve(alice, started.userCode)).toBe(200);
    const impostor = new HubClient(dev.base, Identity.create());
    expect(await code(impostor.completeLink(started.deviceCode))).toBe(
      'invalid_grant'
    );
    // Same claimed DID, wrong key: craft the body by hand.
    const res = await fetch(`${dev.base}/api/hub/link/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        deviceCode: started.deviceCode,
        did: key.did,
        signature: Buffer.from(
          Identity.create().sign(new Uint8Array([1]))
        ).toString('base64url'),
      }),
    });
    expect(res.status).toBe(403);
  });

  test('a code is refused after ten minutes, for approval and for completion', async () => {
    const key = Identity.create();
    const hub = new HubClient(dev.base, key);
    const first = await hub.startLink('laptop');
    await expire(first.userCode);
    expect(await approve(alice, first.userCode)).toBe(400);
    const second = await hub.startLink('laptop');
    expect(await approve(alice, second.userCode)).toBe(200);
    await expire(second.userCode);
    expect(await code(hub.completeLink(second.deviceCode))).toBe(
      'expired_token'
    );
  });

  test('approving from another origin is refused', async () => {
    const started = await new HubClient(dev.base, Identity.create()).startLink(
      'laptop'
    );
    expect(await approve(alice, started.userCode, 'https://evil.test')).toBe(
      403
    );
  });

  test('a key linked to another user is refused', async () => {
    const key = Identity.create();
    await linkKey(alice, key);
    const bob = await signInByMagicLink(dev.base, 'bob@hub.test');
    const hub = new HubClient(dev.base, key);
    const started = await hub.startLink('laptop');
    expect(await approve(bob, started.userCode)).toBe(200);
    expect(await code(hub.completeLink(started.deviceCode))).toBe(
      'already_linked'
    );
  });

  test('removing one key revokes it and leaves the other working', async () => {
    const first = Identity.create();
    const second = Identity.create();
    await linkKey(alice, first, 'old laptop');
    await linkKey(alice, second, 'new laptop');
    const web: HubTarget = {
      org,
      tenant: await tenantIdOf(dev, org),
      repo: 'web',
    };
    const service = await new HubClient(dev.base, first).prepare(web, {
      server: 'http://x.test',
      repo: 'x/web',
    });
    const token = await new HubClient(dev.base, first).issue(web, service);
    const keys = JSON.parse(await (await alice.fetch('/api/keys')).text()) as {
      did: string;
      machine: string;
    }[];
    expect(keys.map((k) => k.machine)).toContain('old laptop');
    expect(
      (
        await alice.fetch(`/api/keys/${encodeURIComponent(first.did)}/remove`, {
          method: 'POST',
        })
      ).status
    ).toBe(204);
    expect(await code(new HubClient(dev.base, first).issue(web, service))).toBe(
      'not_a_member'
    );
    // The credential it already held is revoked too.
    expect(
      await code(
        new HubClient(dev.base, first).migration(web, token, service).status()
      )
    ).toMatch(/revoked|not_a_member/);
    expect(
      await code(new HubClient(dev.base, second).issue(web, service))
    ).toBe('ok');
  });

  test('a key removal that fails partway keeps the key listed, and a retry finishes it', async () => {
    const key = Identity.create();
    await linkKey(alice, key, 'flaky laptop');
    const listed = async () =>
      (
        JSON.parse(await (await alice.fetch('/api/keys')).text()) as {
          did: string;
        }[]
      ).map((k) => k.did);
    const remove = `/api/keys/${encodeURIComponent(key.did)}/remove`;
    await fetch(
      `${dev.base}/__test/tenant/${await tenantIdOf(dev, org)}/fail?method=changePolicy`,
      { method: 'POST' }
    );
    expect((await alice.fetch(remove, { method: 'POST' })).status).toBe(500);
    expect(await listed()).toContain(key.did);
    expect((await alice.fetch(remove, { method: 'POST' })).status).toBe(204);
    expect(await listed()).not.toContain(key.did);
    for (const handle of [org, orgB]) {
      expect(JSON.stringify(await policyOf(dev, handle))).not.toContain(
        key.did
      );
    }
  });

  test('codes that expired over a day ago are deleted when a link starts', async () => {
    const sql = postgres(dev.postgres.url, { max: 1 });
    try {
      await sql`insert into link_request (device_code_hash, user_code, did, machine, expires_at)
        values ('stale-hash', 'BCDF-GHJK', 'did:key:zStale', 'old', now() - interval '25 hours'),
               ('recent-hash', 'BCDF-GHJL', 'did:key:zRecent', 'old', now() - interval '23 hours')`;
      await new HubClient(dev.base, Identity.create()).startLink('laptop');
      const left = await sql<{ device_code_hash: string }[]>`
        select device_code_hash from link_request
        where device_code_hash in ('stale-hash', 'recent-hash')`;
      expect(left.map((r) => r.device_code_hash)).toEqual(['recent-hash']);
    } finally {
      await sql.end();
    }
  });

  test('a JSON body over 1 MiB is refused with 413 before it is parsed', async () => {
    const res = await fetch(`${dev.base}/api/hub/link/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ did: 'x', machine: 'm'.repeat(2 * 1024 * 1024) }),
      keepalive: false,
    });
    expect(res.status).toBe(413);
  });

  test('after ten wrong codes in a minute a user must wait, even with a right one', async () => {
    const carol = await signInByMagicLink(dev.base, 'carol@hub.test');
    for (let i = 0; i < 10; i++) {
      expect(await approve(carol, 'ZZZZ-ZZZZ')).toBe(400);
    }
    expect(await approve(carol, 'ZZZZ-ZZZZ')).toBe(429);
    const started = await new HubClient(dev.base, Identity.create()).startLink(
      'laptop'
    );
    expect(await approve(carol, started.userCode)).toBe(429);
    // Someone else is not held up by Carol's mistakes.
    expect(await approve(alice, started.userCode)).toBe(200);
  });

  test('of two users completing a link for one key at once, one is refused', async () => {
    const bob = await signInByMagicLink(dev.base, 'bob@hub.test');
    for (let round = 0; round < 3; round++) {
      const key = Identity.create();
      const hub = new HubClient(dev.base, key);
      const forAlice = await hub.startLink('shared');
      const forBob = await hub.startLink('shared');
      expect(await approve(alice, forAlice.userCode)).toBe(200);
      expect(await approve(bob, forBob.userCode)).toBe(200);
      const [byAlice, byBob] = await Promise.all([
        code(hub.completeLink(forAlice.deviceCode)),
        code(hub.completeLink(forBob.deviceCode)),
      ]);
      expect([byAlice, byBob].sort()).toEqual(['already_linked', 'ok']);
      const keysOf = async (jar: CookieJar) =>
        (
          JSON.parse(await (await jar.fetch('/api/keys')).text()) as {
            did: string;
          }[]
        ).map((k) => k.did);
      const winner = byAlice === 'ok' ? alice : bob;
      const loser = byAlice === 'ok' ? bob : alice;
      expect(await keysOf(winner)).toContain(key.did);
      expect(await keysOf(loser)).not.toContain(key.did);
    }
  });

  test('used and expired codes stay refused after a dev restart', async () => {
    const key = Identity.create();
    const hub = new HubClient(dev.base, key);
    const used = await hub.startLink('laptop');
    expect(await approve(alice, used.userCode)).toBe(200);
    await hub.completeLink(used.deviceCode);
    const stale = await hub.startLink('laptop');
    await expire(stale.userCode);
    await dev.restart();
    expect(await code(hub.completeLink(used.deviceCode))).toBe('invalid_grant');
    expect(await approve(alice, stale.userCode)).toBe(400);
  }, 300_000);
});

test('link starts are limited to ten a minute per address', async () => {
  const { rateLimited } = await import('../src/server/link');
  const seen = new Map<string, number[]>();
  const results = Array.from({ length: 11 }, (_, i) =>
    rateLimited(seen, '1.2.3.4', 10, 1_000 + i)
  );
  expect(results.slice(0, 10).every((r) => !r)).toBe(true);
  expect(results[10]).toBe(true);
  expect(rateLimited(seen, '5.6.7.8', 10, 1_020)).toBe(false);
  expect(rateLimited(seen, '1.2.3.4', 10, 62_000)).toBe(false);
});
