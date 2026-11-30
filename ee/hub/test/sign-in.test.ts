import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';

import {
  CookieJar,
  lastEmail,
  requestMagicLink,
  sessionOf,
  signInByFakeGithub,
  signInByMagicLink,
} from './support/browser';
import { type Dev, startDev } from './support/dev';

const SESSION_COOKIE = '__Host-thadhub.session';
let dev: Dev;

beforeAll(async () => {
  dev = await startDev();
}, 300_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

describe('sign-in', () => {
  test('a magic link signs an allowed email in with a __Host- cookie', async () => {
    const jar = await signInByMagicLink(dev.base, 'alice@hub.test');
    const line = jar.setCookies.find((l) => l.startsWith(`${SESSION_COOKIE}=`));
    expect(line).toBeDefined();
    const attributes = (line ?? '').toLowerCase();
    expect(attributes).toContain('httponly');
    expect(attributes).toContain('secure');
    expect(attributes).toContain('samesite=lax');
    expect(attributes).toContain('path=/');
    expect(attributes).not.toContain('domain=');
    expect((await sessionOf(jar))?.user.email).toBe('alice@hub.test');
  });

  test('an email outside the allowlist gets no email and the same answer', async () => {
    const allowed = await new CookieJar(dev.base).json(
      '/api/auth/sign-in/magic-link',
      {
        email: 'carol@hub.test',
        callbackURL: '/',
      }
    );
    const refused = await new CookieJar(dev.base).json(
      '/api/auth/sign-in/magic-link',
      {
        email: 'mallory@evil.test',
        callbackURL: '/',
      }
    );
    expect(refused.status).toBe(allowed.status);
    expect(await refused.text()).toBe(await allowed.text());
    expect(await lastEmail(dev.base, 'mallory@evil.test')).toBeNull();
    expect(await lastEmail(dev.base, 'carol@hub.test')).not.toBeNull();
  });

  test('GitHub and a magic link with the same email reach the same user', async () => {
    const byLink = await sessionOf(
      await signInByMagicLink(dev.base, 'bob@hub.test')
    );
    const byGithub = await sessionOf(
      await signInByFakeGithub(dev.base, 'bob@hub.test')
    );
    expect(byGithub?.user.id).toBeDefined();
    expect(byGithub?.user.id).toBe(byLink?.user.id ?? '');
  });

  test('a GitHub account outside the allowlist gets no session', async () => {
    const jar = await signInByFakeGithub(dev.base, 'mallory@evil.test');
    expect(await sessionOf(jar)).toBeNull();
  });

  test('a magic link works once', async () => {
    const jar = new CookieJar(dev.base);
    const link = await requestMagicLink(jar, 'carol@hub.test');
    await jar.follow(link);
    expect((await sessionOf(jar))?.user.email).toBe('carol@hub.test');
    const again = new CookieJar(dev.base);
    await again.follow(link);
    expect(await sessionOf(again)).toBeNull();
  });

  test('a session cookie planted before sign-in is not the one after it', async () => {
    const planted = new CookieJar(dev.base);
    planted.cookies.set(SESSION_COOKIE, 'planted-by-attacker');
    await signInByMagicLink(dev.base, 'alice@hub.test', planted);
    const after = planted.cookies.get(SESSION_COOKIE);
    expect(after).toBeDefined();
    expect(after).not.toBe('planted-by-attacker');
    expect((await sessionOf(planted))?.user.email).toBe('alice@hub.test');
  });

  test('a session ends 8 hours after sign-in and a request does not move that', async () => {
    const jar = await signInByMagicLink(dev.base, 'alice@hub.test');
    const before = await sessionOf(jar);
    if (before === null) throw new Error('not signed in');
    const created = Date.parse(before.session.createdAt);
    const expires = Date.parse(before.session.expiresAt);
    // Better Auth reads the clock once for each field, so CI has seen them a
    // millisecond apart. The request below must not move expiresAt at all.
    expect(Math.abs(expires - created - 8 * 60 * 60 * 1000)).toBeLessThan(1000);
    // Seven hours pass: move the row's times back instead of the clock.
    const sql = postgres(dev.postgres.url, { max: 1 });
    try {
      await sql`update session set created_at = created_at - interval '7 hours',
        expires_at = expires_at - interval '7 hours', updated_at = updated_at - interval '7 hours'
        where id = ${before.session.id}`;
      const after = await sessionOf(jar);
      expect(after?.session.id).toBe(before.session.id);
      expect(Date.parse(after?.session.expiresAt ?? '')).toBe(
        expires - 7 * 60 * 60 * 1000
      );
    } finally {
      await sql.end();
    }
  });
  test('a signed-in user whose address leaves the allowlist is signed out', async () => {
    const jar = await signInByMagicLink(dev.base, 'erin@hub.test');
    const before = await sessionOf(jar);
    expect(before?.user.email).toBe('erin@hub.test');
    // The allowlist is fixed for this dev server, so the user's address
    // moves off it instead.
    const sql = postgres(dev.postgres.url, { max: 1 });
    try {
      await sql`update "user" set email = 'erin-gone@hub.test' where id = ${before?.user.id ?? ''}`;
      expect((await jar.fetch('/api/me')).status).toBe(401);
      const [left] = await sql<{ n: number }[]>`
        select count(*)::int as n from session where id = ${before?.session.id ?? ''}`;
      expect(left?.n).toBe(0);
    } finally {
      await sql.end();
    }
  });

  test('an existing user taken off the allowlist cannot sign in', async () => {
    const sql = postgres(dev.postgres.url, { max: 1 });
    try {
      await sql`insert into "user" (id, name, email, email_verified)
        values (${crypto.randomUUID()}, 'zed', 'zed@hub.test', true)`;
    } finally {
      await sql.end();
    }
    expect(
      await sessionOf(await signInByFakeGithub(dev.base, 'zed@hub.test'))
    ).toBeNull();
  });
});
