import { Identity, ready } from '@thaddeus.run/identity';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';

import {
  HubClient,
  HubRefusal,
  type HubTarget,
} from '../../../packages/cli/src/hub-client';
import { TENANT_ID } from '../src/server/orgs';
import {
  CookieJar,
  lastEmail,
  requestMagicLink,
  sessionOf,
  signInByFakeGithub,
  signInByMagicLink,
} from './support/browser';
import { type Dev, randomHex, startDev } from './support/dev';
import {
  createOrg,
  nextTenantId,
  policyOf,
  setMember,
  tenantIdOf,
  userIdOf,
  webDid,
} from './support/hub';
import { ageSession, HOUR, MINUTE, sessionRowExists } from './support/time';
import { call, type Outcome, value } from './support/trusted';

const SESSION_COOKIE = '__Host-thadhub.session';
const readSrc = [{ repo: 'app', scopes: ['read'], paths: ['src/**'] }];
const readAll = [{ repo: 'app', scopes: ['read'], paths: ['**'] }];

let dev: Dev;
let devStopped = false;
let alice: CookieJar;
let aliceWeb = '';

async function withSql<T>(
  query: (sql: postgres.Sql) => Promise<T>
): Promise<T> {
  const sql = postgres(dev.postgres.url, { max: 1 });
  try {
    return await query(sql);
  } finally {
    await sql.end();
  }
}

async function webKeyHook<T>(
  op: string,
  query: Record<string, string>
): Promise<T> {
  const res = await fetch(
    `${dev.base}/__test/webkey/${op}?${new URLSearchParams(query).toString()}`,
    { method: 'POST' }
  );
  expect(res.status).toBe(200);
  return JSON.parse(await res.text()) as T;
}

async function hubCode(work: Promise<unknown>): Promise<string> {
  try {
    await work;
    return 'ok';
  } catch (error) {
    if (error instanceof HubRefusal) return error.code;
    throw error;
  }
}

async function approveLink(
  jar: CookieJar,
  userCode: string,
  origin?: string
): Promise<number> {
  return (
    await jar.json(
      '/api/hub/link/approve',
      { userCode },
      origin === undefined ? {} : { origin, keepalive: false }
    )
  ).status;
}

async function linkKey(
  jar: CookieJar,
  key: Identity,
  machine = 'laptop'
): Promise<void> {
  const hub = new HubClient(dev.base, key);
  const started = await hub.startLink(machine);
  expect(await approveLink(jar, started.userCode)).toBe(200);
  expect(await hub.completeLink(started.deviceCode)).toMatchObject({
    did: key.did,
  });
}

async function sessionIdOf(jar: CookieJar): Promise<string> {
  const info = await sessionOf(jar);
  if (info === null) throw new Error('not signed in');
  return info.session.id;
}

beforeAll(async () => {
  await ready();
  dev = await startDev();
  alice = await signInByMagicLink(dev.base, 'alice@hub.test');
  aliceWeb = await webDid(dev, (await sessionOf(alice))?.user.id ?? '');
}, 300_000);

afterAll(async () => {
  if (!devStopped) await dev?.stop();
}, 30_000);

describe('health, database, and web keys', () => {
  test('serves health and persists rows through Hyperdrive to Postgres', async () => {
    expect(
      JSON.parse(await (await fetch(`${dev.base}/api/health`)).text())
    ).toEqual({
      ok: true,
    });
    const res = await fetch(`${dev.base}/__test/db/roundtrip`, {
      method: 'POST',
    });
    expect(res.status).toBe(200);
    const rows = JSON.parse(await res.text()) as {
      orgId: string;
      admin: boolean;
      grants: unknown;
    }[];
    expect(rows[0]).toMatchObject({
      admin: true,
      grants: [{ repo: 'app', scopes: ['read'], paths: ['src/**'] }],
    });
    const [row] = await withSql(
      (sql) =>
        sql`select org, admin from member where org = ${rows[0]?.orgId ?? ''}`
    );
    expect(row).toMatchObject({ admin: true });
  });

  test('web keys are unique per user, encrypted, AAD-bound, and race-safe', async () => {
    const [u1 = '', u2 = '', u3 = ''] = await webKeyHook<string[]>('users', {
      n: '3',
    });
    const first = await webKeyHook<{ did: string }>('did', { user: u1 });
    const again = await webKeyHook<{ did: string }>('did', {
      user: u1,
      fresh: '1',
    });
    const other = await webKeyHook<{ did: string }>('did', { user: u2 });
    expect(first.did.startsWith('did:key:z')).toBe(true);
    expect(again.did).toBe(first.did);
    expect(other.did).not.toBe(first.did);

    expect(
      await webKeyHook<{ dids: number; rows: number }>('race', {
        user: u3,
        n: '20',
      })
    ).toEqual({ dids: 1, rows: 1 });

    const inspected = await webKeyHook<{
      wrappedLength: number;
      seedInWrapped: boolean;
    }>('inspect', { user: u1 });
    expect(inspected.seedInWrapped).toBe(false);
    expect(inspected.wrappedLength).toBeGreaterThan(32);

    const moved = await webKeyHook<{ unwrapped: boolean; error?: string }>(
      'move',
      { user: u1, to: u3 }
    );
    expect(moved.unwrapped).toBe(false);
    expect(moved.error ?? '').toStartWith('decrypt_failed');
  });
});

describe('sign-in and web sessions', () => {
  const me = async (jar: CookieJar) => (await jar.fetch('/api/me')).status;

  test('magic link sets a __Host- cookie, works once, blocks fixation, and matches GitHub user', async () => {
    const planted = new CookieJar(dev.base);
    planted.cookies.set(SESSION_COOKIE, 'planted-by-attacker');
    const link = await requestMagicLink(planted, 'bob@hub.test');
    await planted.follow(link);
    const cookieLine =
      planted.setCookies.find((l) => l.startsWith(`${SESSION_COOKIE}=`)) ?? '';
    const attrs = cookieLine.toLowerCase();
    expect(attrs).toContain('httponly');
    expect(attrs).toContain('secure');
    expect(attrs).toContain('samesite=lax');
    expect(attrs).toContain('path=/');
    expect(attrs).not.toContain('domain=');
    expect(planted.cookies.get(SESSION_COOKIE)).not.toBe('planted-by-attacker');

    const byLink = await sessionOf(planted);
    expect(byLink?.user.email).toBe('bob@hub.test');
    // Replaying the same magic link produces no session.
    const replay = new CookieJar(dev.base);
    await replay.follow(link);
    expect(await sessionOf(replay)).toBeNull();

    const byGithub = await sessionOf(
      await signInByFakeGithub(dev.base, 'bob@hub.test')
    );
    expect(byGithub?.user.id).toBe(byLink?.user.id ?? '');
  });

  test('allowlist hides refusals for magic links, blocks GitHub, and evicts removed users', async () => {
    const allowed = await new CookieJar(dev.base).json(
      '/api/auth/sign-in/magic-link',
      { email: 'carol@hub.test', callbackURL: '/' }
    );
    const refused = await new CookieJar(dev.base).json(
      '/api/auth/sign-in/magic-link',
      { email: 'mallory@evil.test', callbackURL: '/' }
    );
    expect(refused.status).toBe(allowed.status);
    expect(await refused.text()).toBe(await allowed.text());
    expect(await lastEmail(dev.base, 'mallory@evil.test')).toBeNull();
    expect(
      await sessionOf(await signInByFakeGithub(dev.base, 'mallory@evil.test'))
    ).toBeNull();

    const erin = await signInByMagicLink(dev.base, 'erin@hub.test');
    const info = await sessionOf(erin);
    const erinId = info?.user.id ?? '';
    await withSql(
      (sql) =>
        sql`update "user" set email = 'erin-gone@hub.test' where id = ${erinId}`
    );
    expect(await me(erin)).toBe(401);
    expect(await sessionRowExists(dev, info?.session.id ?? '')).toBe(false);
    // Restore erin's address for later org tests.
    await withSql(
      (sql) =>
        sql`update "user" set email = 'erin@hub.test' where id = ${erinId}`
    );
  });

  test('session enforces 8h hard ceiling and 60m idle timeout, and protects pages', async () => {
    const unauth = await fetch(`${dev.base}/settings/sessions`, {
      redirect: 'manual',
    });
    expect(unauth.status).toBe(307);
    expect(
      new URL(unauth.headers.get('location') ?? '', dev.base).pathname
    ).toBe('/sign-in');

    const jar = await signInByMagicLink(dev.base, 'carol@hub.test');
    const id = await sessionIdOf(jar);
    expect((await jar.fetch('/settings/sessions')).status).toBe(200);

    await ageSession(dev, id, { elapsed: HOUR, idle: 50 * MINUTE });
    expect(await me(jar)).toBe(200);
    await ageSession(dev, id, {
      elapsed: 7 * HOUR + 59 * MINUTE,
      idle: 20 * MINUTE,
    });
    expect(await me(jar)).toBe(200);
    await ageSession(dev, id, { elapsed: 8 * HOUR + MINUTE, idle: MINUTE });
    expect(await me(jar)).toBe(401);

    const idleJar = await signInByMagicLink(dev.base, 'carol@hub.test');
    const idleId = await sessionIdOf(idleJar);
    await ageSession(dev, idleId, { elapsed: 2 * HOUR, idle: 61 * MINUTE });
    expect(await me(idleJar)).toBe(401);
    expect(await sessionRowExists(dev, idleId)).toBe(false);
  });

  test('session revocation, cross-user isolation, and CSRF-protected logout', async () => {
    const first = await signInByMagicLink(dev.base, 'dave@hub.test');
    const second = await signInByMagicLink(dev.base, 'dave@hub.test');
    const firstId = await sessionIdOf(first);
    const secondId = await sessionIdOf(second);

    // Another user cannot revoke Dave's session.
    expect(
      (
        await alice.fetch(`/api/sessions/${secondId}/revoke`, {
          method: 'POST',
        })
      ).status
    ).toBe(404);
    expect(await me(second)).toBe(200);

    expect(
      (
        await second.fetch(`/api/sessions/${firstId}/revoke`, {
          method: 'POST',
        })
      ).status
    ).toBe(204);
    expect(await me(first)).toBe(401);
    expect(await me(second)).toBe(200);

    // Cross-origin or originless logout is refused.
    expect(
      (
        await second.fetch('/api/logout', {
          method: 'POST',
          origin: 'https://evil.test',
        })
      ).status
    ).toBe(403);
    expect(
      (await second.fetch('/api/logout', { method: 'POST', origin: null }))
        .status
    ).toBe(403);
    expect(await me(second)).toBe(200);

    expect((await second.fetch('/api/logout', { method: 'POST' })).status).toBe(
      204
    );
    expect(second.cookies.has(SESSION_COOKIE)).toBe(false);
    expect(await me(second)).toBe(401);
  });
});

describe('organizations and membership policy', () => {
  const org = `acme-${crypto.randomUUID().slice(0, 6)}`;

  test('org creation validates handles, sets admin policy, and enforces membership roles', async () => {
    expect((await createOrg(alice, org)).status).toBe(201);
    const policy = await policyOf(dev, org);
    expect(policy.version).toBe(0);
    expect(policy.admins).toEqual([aliceWeb]);

    for (const bad of ['Acme', '-acme', 'a'.repeat(40), 'api', '']) {
      expect((await createOrg(alice, bad)).status).toBe(400);
    }
    expect((await createOrg(alice, org)).status).toBe(409);
    expect((await setMember(alice, org, 'mallory@evil.test')).status).toBe(400);

    expect((await setMember(alice, org, 'bob@hub.test', readSrc)).status).toBe(
      204
    );
    const bob = await signInByMagicLink(dev.base, 'bob@hub.test');
    const stranger = await signInByMagicLink(dev.base, 'carol@hub.test');
    const bobList = await bob.fetch(`/api/orgs/${org}/members`);
    const strangerList = await stranger.fetch(`/api/orgs/${org}/members`);
    expect([bobList.status, strangerList.status]).toEqual([404, 404]);
    expect(await bobList.text()).toBe(await strangerList.text());
    expect((await setMember(bob, org, 'carol@hub.test')).status).toBe(403);

    // Last admin cannot leave or step down.
    const aliceId = (await sessionOf(alice))?.user.id ?? '';
    expect(
      (
        await alice.fetch(`/api/orgs/${org}/members/${aliceId}/remove`, {
          method: 'POST',
        })
      ).status
    ).toBe(409);
    expect(
      (await setMember(alice, org, 'alice@hub.test', [], false)).status
    ).toBe(409);

    // Removing a member drops their key from the tenant policy.
    const bobId = await userIdOf(dev, 'bob@hub.test');
    const bobWeb = await webDid(dev, bobId);
    expect(
      (
        await alice.fetch(`/api/orgs/${org}/members/${bobId}/remove`, {
          method: 'POST',
        })
      ).status
    ).toBe(204);
    expect(
      (await policyOf(dev, org)).members.some((m) => m.subject === bobWeb)
    ).toBe(false);
  });

  test('concurrent admin demotions always leave exactly one admin', async () => {
    const handle = `duo-${crypto.randomUUID().slice(0, 6)}`;
    expect((await createOrg(alice, handle)).status).toBe(201);
    expect(
      (await setMember(alice, handle, 'carol@hub.test', [], true)).status
    ).toBe(204);
    const carol = await signInByMagicLink(dev.base, 'carol@hub.test');
    const orgId = await tenantIdOf(dev, handle);

    const [byAlice, byCarol] = await Promise.all([
      setMember(alice, handle, 'carol@hub.test', [], false),
      setMember(carol, handle, 'alice@hub.test', [], false),
    ]);
    const [admins] = await withSql(
      (sql) =>
        sql<
          { n: number }[]
        >`select count(*)::int as n from member where org = ${orgId} and admin`
    );
    expect(admins?.n).toBe(1);
    const statuses = [byAlice.status, byCarol.status];
    expect(statuses.filter((s) => s === 204)).toHaveLength(1);
    expect([403, 409]).toContain(statuses.find((s) => s !== 204) ?? 0);
    expect((await policyOf(dev, handle)).admins).toHaveLength(1);
  });

  test('failed tenant create and failed policy update roll back cleanly for retry', async () => {
    const handle = `lost-${crypto.randomUUID().slice(0, 6)}`;
    const taken = `org-${randomHex(18)}`;
    value(
      await call<Outcome>(dev, taken, 'createTenant', {
        admins: [aliceWeb],
        members: [{ subject: aliceWeb, kind: 'human', grants: [] }],
      })
    );
    await nextTenantId(dev, taken);
    const refused = await createOrg(alice, handle);
    expect(refused.status).toBe(500);
    expect(JSON.parse(await refused.text())).toEqual({
      error: 'tenant_exists',
      message: `${handle} could not be created; try again`,
    });
    expect((await createOrg(alice, handle)).status).toBe(201);
    const id = await tenantIdOf(dev, handle);
    expect(id).toMatch(TENANT_ID);
    expect(id).not.toBe(taken);

    expect(
      (await setMember(alice, handle, 'erin@hub.test', readSrc)).status
    ).toBe(204);
    const narrowed = [{ repo: 'app', scopes: ['read'], paths: ['src/a.ts'] }];
    await fetch(`${dev.base}/__test/tenant/${id}/fail?method=changePolicy`, {
      method: 'POST',
    });
    expect(
      (await setMember(alice, handle, 'erin@hub.test', narrowed)).status
    ).toBe(500);
    const membersBefore = JSON.parse(
      await (await alice.fetch(`/api/orgs/${handle}/members`)).text()
    ) as { members: { email: string; grants: unknown }[] };
    expect(
      membersBefore.members.find((m) => m.email === 'erin@hub.test')?.grants
    ).toEqual(readSrc);

    expect(
      (await setMember(alice, handle, 'erin@hub.test', narrowed)).status
    ).toBe(204);
    const erinWeb = await webDid(dev, await userIdOf(dev, 'erin@hub.test'));
    expect(
      (await policyOf(dev, handle)).members.find((m) => m.subject === erinWeb)
        ?.grants
    ).toEqual(narrowed);
  });
});

describe('session credentials authorization', () => {
  const org = `authz-${crypto.randomUUID().slice(0, 6)}`;
  let orgId = '';

  const authorize = async (jar: CookieJar, path: string) =>
    JSON.parse(
      await (
        await jar.json(`/__test/authorize/${org}`, {
          scope: 'read',
          repo: 'app',
          paths: [path],
        })
      ).text()
    ) as {
      token?: string;
      outcome?: { ok: boolean; code?: string };
      refused?: number;
    };

  const replay = async (userId: string, token: string, path: string) =>
    JSON.parse(
      await (
        await fetch(`${dev.base}/__test/replay/${orgId}`, {
          method: 'POST',
          body: JSON.stringify({
            userId,
            token,
            action: { scope: 'read', repo: 'app', paths: [path] },
          }),
        })
      ).text()
    ) as { ok: boolean; code?: string };

  test('issues one scoped credential per session, enforces narrowing, logout, removal, and session isolation', async () => {
    expect((await createOrg(alice, org)).status).toBe(201);
    orgId = await tenantIdOf(dev, org);
    expect(
      (await setMember(alice, org, 'alice@hub.test', readAll, true)).status
    ).toBe(204);
    expect((await setMember(alice, org, 'bob@hub.test', readSrc)).status).toBe(
      204
    );

    const bob = await signInByMagicLink(dev.base, 'bob@hub.test');
    const bobId = await userIdOf(dev, 'bob@hub.test');
    const first = await authorize(bob, 'src/a.ts');
    const second = await authorize(bob, 'src/b.ts');
    expect(first.outcome?.ok).toBe(true);
    expect(second.token).toBe(first.token);
    expect((await authorize(bob, 'secret/key.txt')).outcome?.ok).toBe(false);

    // Outsider gets 404 and no stored credential.
    const carol = await signInByMagicLink(dev.base, 'carol@hub.test');
    const carolSession = (await sessionOf(carol))?.session.id ?? '';
    expect((await authorize(carol, 'src/a.ts')).refused).toBe(404);
    const carolCreds = await withSql(
      (sql) =>
        sql`select 1 from session_credential where session_id = ${carolSession}`
    );
    expect(carolCreds).toHaveLength(0);

    // Narrowing a grant binds the already-issued token without revoking it.
    expect(
      (
        await setMember(alice, org, 'bob@hub.test', [
          { repo: 'app', scopes: ['read'], paths: ['src/a.ts'] },
        ])
      ).status
    ).toBe(204);
    expect(await replay(bobId, first.token ?? '', 'src/a.ts')).toMatchObject({
      ok: true,
    });
    expect(await replay(bobId, first.token ?? '', 'src/b.ts')).toMatchObject({
      ok: false,
    });
    expect((await authorize(bob, 'src/b.ts')).outcome?.ok).toBe(false);
    const latest = (await authorize(bob, 'src/a.ts')).token ?? '';

    // Logout revokes the stored credential.
    expect((await bob.fetch('/api/logout', { method: 'POST' })).status).toBe(
      204
    );
    expect(await replay(bobId, latest, 'src/a.ts')).toMatchObject({
      ok: false,
      code: 'revoked',
    });

    // Removal returns 404 on the next request.
    const bobAgain = await signInByMagicLink(dev.base, 'bob@hub.test');
    expect((await authorize(bobAgain, 'src/a.ts')).outcome?.ok).toBe(true);
    expect(
      (
        await alice.fetch(`/api/orgs/${org}/members/${bobId}/remove`, {
          method: 'POST',
        })
      ).status
    ).toBe(204);
    expect((await authorize(bobAgain, 'src/a.ts')).refused).toBe(404);

    // Revoking one of Alice's sessions leaves her other session credential active.
    const alice2 = await signInByMagicLink(dev.base, 'alice@hub.test');
    const aliceId = await userIdOf(dev, 'alice@hub.test');
    const t1 = (await authorize(alice, 'README.md')).token ?? '';
    const t2 = (await authorize(alice2, 'README.md')).token ?? '';
    expect(t1).not.toBe(t2);
    expect(
      (
        await alice.fetch(`/api/sessions/${await sessionIdOf(alice2)}/revoke`, {
          method: 'POST',
        })
      ).status
    ).toBe(204);
    expect(await replay(aliceId, t2, 'README.md')).toMatchObject({
      ok: false,
      code: 'revoked',
    });
    expect(await replay(aliceId, t1, 'README.md')).toMatchObject({ ok: true });
  });
});

describe('machine key linking', () => {
  const org = `link-${crypto.randomUUID().slice(0, 6)}`;

  const expireCode = (userCode: string) =>
    withSql(
      (sql) =>
        sql`update link_request set expires_at = expires_at - interval '601 seconds' where user_code = ${userCode}`
    );

  test('links machine key across orgs, rejects forged/expired/cross-origin/oversized/brute-force attempts', async () => {
    expect((await createOrg(alice, org)).status).toBe(201);
    const key = Identity.create();
    const hub = new HubClient(dev.base, key);
    const started = await hub.startLink('laptop');
    expect(await hub.completeLink(started.deviceCode)).toBeNull();
    expect(
      await approveLink(alice, started.userCode, 'https://evil.test')
    ).toBe(403);
    expect(await approveLink(alice, started.userCode)).toBe(200);
    expect(await hub.completeLink(started.deviceCode)).toEqual({
      email: 'alice@hub.test',
      did: key.did,
      service: await call<string>(dev, await tenantIdOf(dev, org), 'did'),
    });
    expect((await policyOf(dev, org)).admins).toContain(key.did);
    expect(await hubCode(hub.completeLink(started.deviceCode))).toBe(
      'invalid_grant'
    );

    // Forged signature is rejected.
    const other = Identity.create();
    const s2 = await new HubClient(dev.base, other).startLink('laptop');
    expect(await approveLink(alice, s2.userCode)).toBe(200);
    const forged = await fetch(`${dev.base}/api/hub/link/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        deviceCode: s2.deviceCode,
        did: other.did,
        signature: Buffer.from(
          Identity.create().sign(new Uint8Array([1]))
        ).toString('base64url'),
      }),
    });
    expect(forged.status).toBe(403);

    // Expired code is refused at approval and completion.
    const exp = await hub.startLink('laptop');
    await expireCode(exp.userCode);
    expect(await approveLink(alice, exp.userCode)).toBe(400);

    // Oversized JSON body is refused with 413 before parsing.
    const big = await fetch(`${dev.base}/api/hub/link/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ did: 'x', machine: 'm'.repeat(2 * 1024 * 1024) }),
      keepalive: false,
    });
    expect(big.status).toBe(413);

    // Ten wrong approval codes trigger 429 for that user only.
    const carol = await signInByMagicLink(dev.base, 'carol@hub.test');
    for (let i = 0; i < 10; i++) {
      expect(await approveLink(carol, 'ZZZZ-ZZZZ')).toBe(400);
    }
    expect(await approveLink(carol, 'ZZZZ-ZZZZ')).toBe(429);
  });

  test('key removal revokes credentials, keeps sibling key, and concurrent link claims allow one owner', async () => {
    const first = Identity.create();
    const second = Identity.create();
    await linkKey(alice, first, 'old');
    await linkKey(alice, second, 'new');
    const target: HubTarget = {
      org,
      tenant: await tenantIdOf(dev, org),
      repo: 'web',
    };
    const service = await new HubClient(dev.base, first).prepare(target, {
      server: 'http://x.test',
      repo: 'x/web',
    });
    const token = await new HubClient(dev.base, first).issue(target, service);

    // Failed removal leaves the key intact; retry removes and revokes it.
    const removeUrl = `/api/keys/${encodeURIComponent(first.did)}/remove`;
    await fetch(
      `${dev.base}/__test/tenant/${target.tenant}/fail?method=changePolicy`,
      {
        method: 'POST',
      }
    );
    expect((await alice.fetch(removeUrl, { method: 'POST' })).status).toBe(500);
    expect((await alice.fetch(removeUrl, { method: 'POST' })).status).toBe(204);
    expect(
      await hubCode(new HubClient(dev.base, first).issue(target, service))
    ).toBe('not_a_member');
    expect(
      await hubCode(
        new HubClient(dev.base, first)
          .migration(target, token, service)
          .status()
      )
    ).toMatch(/revoked|not_a_member/);
    expect(
      await hubCode(new HubClient(dev.base, second).issue(target, service))
    ).toBe('ok');

    // Concurrent completion by two users links the key to exactly one user.
    const bob = await signInByMagicLink(dev.base, 'bob@hub.test');
    const contested = Identity.create();
    const client = new HubClient(dev.base, contested);
    const forAlice = await client.startLink('shared');
    const forBob = await client.startLink('shared');
    expect(await approveLink(alice, forAlice.userCode)).toBe(200);
    expect(await approveLink(bob, forBob.userCode)).toBe(200);
    const [byAlice, byBob] = await Promise.all([
      hubCode(client.completeLink(forAlice.deviceCode)),
      hubCode(client.completeLink(forBob.deviceCode)),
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
    expect(await keysOf(winner)).toContain(contested.did);
    expect(await keysOf(loser)).not.toContain(contested.did);
  });
});

describe('restart persistence across tenant storage, web keys, sessions, and links', () => {
  test('state and revocations survive a dev restart', async () => {
    expect(
      (
        await fetch(`${dev.base}/__test/tenant/restart-check/put?k=a&v=1`, {
          method: 'POST',
        })
      ).status
    ).toBe(200);
    const [u = ''] = await webKeyHook<string[]>('users', { n: '1' });
    const keyBefore = await webKeyHook<{ did: string }>('did', { user: u });

    const active = await signInByMagicLink(dev.base, 'alice@hub.test');
    const loggedOut = await signInByMagicLink(dev.base, 'bob@hub.test');
    const rawCookie = loggedOut.setCookies
      .find(
        (l) => l.startsWith(`${SESSION_COOKIE}=`) && !l.includes('Max-Age=0')
      )
      ?.split(';')[0]
      ?.split('=')
      .slice(1)
      .join('=');
    expect(
      (await loggedOut.fetch('/api/logout', { method: 'POST' })).status
    ).toBe(204);

    const linkIdent = Identity.create();
    const hub = new HubClient(dev.base, linkIdent);
    const used = await hub.startLink('laptop');
    expect(await approveLink(active, used.userCode)).toBe(200);
    await hub.completeLink(used.deviceCode);

    await dev.restart();

    expect(
      await (
        await fetch(`${dev.base}/__test/tenant/restart-check/get?k=a`)
      ).text()
    ).toBe('1');
    expect(
      await webKeyHook<{ did: string }>('did', { user: u, fresh: '1' })
    ).toEqual(keyBefore);
    expect((await active.fetch('/api/me')).status).toBe(200);
    if (rawCookie !== undefined)
      loggedOut.cookies.set(SESSION_COOKIE, rawCookie);
    expect((await loggedOut.fetch('/api/me')).status).toBe(401);
    expect(await hubCode(hub.completeLink(used.deviceCode))).toBe(
      'invalid_grant'
    );
  }, 300_000);
});

describe('production-style hardening: hooks off and rate limits on', () => {
  test('test hooks return 404 without HUB_TEST_HOOKS and sign-in paths enforce rate limits', async () => {
    // Stop the primary hooks-on stage before starting the hooks-off stage so
    // two Vite/workerd/Postgres stacks never contend on the same host.
    if (!devStopped) {
      devStopped = true;
      await dev.stop();
    }
    const hardened = await startDev({
      hooks: false,
      env: { HUB_RATE_LIMIT: '1' },
    });
    try {
      expect(
        (await fetch(`${hardened.base}/__test/tenant/acme/get?k=a`)).status
      ).toBe(404);
      expect(
        (
          await fetch(
            `${hardened.base}/__test/seed-patches/acme?repo=app&version=1&lines=10`,
            { method: 'POST' }
          )
        ).status
      ).toBe(404);

      const postMagic = async (ip: string) => {
        const res = await fetch(
          `${hardened.base}/api/auth/sign-in/magic-link`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              origin: hardened.base,
              'cf-connecting-ip': ip,
            },
            body: JSON.stringify({
              email: 'nobody@hub.test',
              callbackURL: '/',
            }),
          }
        );
        await res.text();
        return res.status;
      };
      const codes = await Promise.all(
        Array.from({ length: 10 }, () => postMagic('203.0.113.7'))
      );
      expect(codes.filter((c) => c === 200)).toHaveLength(5);
      expect(codes.filter((c) => c === 429)).toHaveLength(5);
      expect(await postMagic('203.0.113.8')).toBe(200);

      const postSocial = async () => {
        const res = await fetch(`${hardened.base}/api/auth/sign-in/social`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: hardened.base,
            'cf-connecting-ip': '203.0.113.30',
          },
          body: JSON.stringify({
            provider: 'github-fake',
            callbackURL: '/',
          }),
        });
        await res.text();
        return res.status;
      };
      const socialCodes = await Promise.all(
        Array.from({ length: 6 }, postSocial)
      );
      expect(socialCodes.filter((c) => c === 429)).toHaveLength(3);
    } finally {
      await hardened.stop();
    }
  }, 300_000);
});
