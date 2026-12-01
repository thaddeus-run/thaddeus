import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';

import {
  type CookieJar,
  sessionOf,
  signInByMagicLink,
} from './support/browser';
import { type Dev, startDev } from './support/dev';
import { createOrg, setMember, tenantIdOf, userIdOf } from './support/hub';

let dev: Dev;
let alice: CookieJar;
const org = `acme-${crypto.randomUUID().slice(0, 6)}`;
let orgId = '';
const readSrc = [{ repo: 'app', scopes: ['read'], paths: ['src/**'] }];
const readAll = [{ repo: 'app', scopes: ['read'], paths: ['**'] }];

interface Authorized {
  token?: string;
  outcome?: { ok: boolean; code?: string };
  refused?: number;
}

async function authorize(jar: CookieJar, path: string): Promise<Authorized> {
  const res = await jar.json(`/__test/authorize/${org}`, {
    scope: 'read',
    repo: 'app',
    paths: [path],
  });
  return JSON.parse(await res.text()) as Authorized;
}

async function replay(userId: string, token: string, path: string) {
  const res = await fetch(`${dev.base}/__test/replay/${orgId}`, {
    method: 'POST',
    body: JSON.stringify({
      userId,
      token,
      action: { scope: 'read', repo: 'app', paths: [path] },
    }),
  });
  return JSON.parse(await res.text()) as { ok: boolean; code?: string };
}

async function rows<T>(query: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(dev.postgres.url, { max: 1 });
  try {
    return await query(sql);
  } finally {
    await sql.end();
  }
}

beforeAll(async () => {
  dev = await startDev();
  alice = await signInByMagicLink(dev.base, 'alice@hub.test');
  expect((await createOrg(alice, org)).status).toBe(201);
  orgId = await tenantIdOf(dev, org);
  expect(
    (await setMember(alice, org, 'alice@hub.test', readAll, true)).status
  ).toBe(204);
  expect((await setMember(alice, org, 'bob@hub.test', readSrc)).status).toBe(
    204
  );
}, 300_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

describe('session credentials', () => {
  let bob: CookieJar;
  let bobToken = '';

  test("a member's first request issues one credential for the rest of the web session", async () => {
    bob = await signInByMagicLink(dev.base, 'bob@hub.test');
    const sessionId = (await sessionOf(bob))?.session.id ?? '';
    const first = await authorize(bob, 'src/a.ts');
    expect(first.outcome).toEqual(expect.objectContaining({ ok: true }));
    bobToken = first.token ?? '';
    const held = await rows(
      (sql) => sql<{ token: string; credential: Date; session: Date }[]>`
        select c.token, c.expires_at as credential, s.expires_at as session
        from session_credential c join session s on s.id = c.session_id
        where c.session_id = ${sessionId} and c.org = ${orgId}`
    );
    expect(held).toHaveLength(1);
    expect(
      Math.abs(
        (held[0]?.credential.getTime() ?? 0) -
          (held[0]?.session.getTime() ?? Infinity)
      )
    ).toBeLessThan(2_000);
    const second = await authorize(bob, 'src/b.ts');
    expect(second.token).toBe(bobToken);
    expect(second.outcome?.ok).toBe(true);
  });

  test('a path outside the grant is refused', async () => {
    const outside = await authorize(bob, 'secret/key.txt');
    expect(outside.outcome?.ok).toBe(false);
  });

  test('someone outside the organization gets a 404 and no credential', async () => {
    const carol = await signInByMagicLink(dev.base, 'carol@hub.test');
    const sessionId = (await sessionOf(carol))?.session.id ?? '';
    expect((await authorize(carol, 'src/a.ts')).refused).toBe(404);
    const held = await rows(
      (sql) =>
        sql`select 1 from session_credential where session_id = ${sessionId}`
    );
    expect(held).toHaveLength(0);
  });

  test('a narrowed grant binds the credential already issued, without revoking it', async () => {
    const bobId = await userIdOf(dev, 'bob@hub.test');
    expect(
      (
        await setMember(alice, org, 'bob@hub.test', [
          { repo: 'app', scopes: ['read'], paths: ['src/a.ts'] },
        ])
      ).status
    ).toBe(204);
    // The old token still exists; the current policy refuses the dropped path.
    expect(await replay(bobId, bobToken, 'src/a.ts')).toEqual(
      expect.objectContaining({ ok: true })
    );
    expect(await replay(bobId, bobToken, 'src/b.ts')).toEqual(
      expect.objectContaining({ ok: false })
    );
    expect((await authorize(bob, 'src/b.ts')).outcome?.ok).toBe(false);
    expect((await authorize(bob, 'src/a.ts')).outcome?.ok).toBe(true);
  });

  test('after logout the stored credential is revoked', async () => {
    const bobId = await userIdOf(dev, 'bob@hub.test');
    const latest = (await authorize(bob, 'src/a.ts')).token ?? '';
    expect((await bob.fetch('/api/logout', { method: 'POST' })).status).toBe(
      204
    );
    expect(await replay(bobId, latest, 'src/a.ts')).toEqual(
      expect.objectContaining({ ok: false, code: 'revoked' })
    );
  });

  test("after removal a member's next request is a 404", async () => {
    const again = await signInByMagicLink(dev.base, 'bob@hub.test');
    expect((await authorize(again, 'src/a.ts')).outcome?.ok).toBe(true);
    const bobId = await userIdOf(dev, 'bob@hub.test');
    expect(
      (
        await alice.fetch(`/api/orgs/${org}/members/${bobId}/remove`, {
          method: 'POST',
        })
      ).status
    ).toBe(204);
    expect((await authorize(again, 'src/a.ts')).refused).toBe(404);
  });

  test("ending one of a user's sessions leaves the other's credential working", async () => {
    const second = await signInByMagicLink(dev.base, 'alice@hub.test');
    const aliceId = await userIdOf(dev, 'alice@hub.test');
    const firstToken = (await authorize(alice, 'README.md')).token ?? '';
    const secondToken = (await authorize(second, 'README.md')).token ?? '';
    expect(firstToken).not.toBe(secondToken);
    const secondId = (await sessionOf(second))?.session.id ?? '';
    expect(
      (
        await alice.fetch(`/api/sessions/${secondId}/revoke`, {
          method: 'POST',
        })
      ).status
    ).toBe(204);
    expect(await replay(aliceId, secondToken, 'README.md')).toEqual(
      expect.objectContaining({ ok: false, code: 'revoked' })
    );
    expect((await authorize(alice, 'README.md')).outcome?.ok).toBe(true);
    expect(await replay(aliceId, firstToken, 'README.md')).toEqual(
      expect.objectContaining({ ok: true })
    );
  });
});
