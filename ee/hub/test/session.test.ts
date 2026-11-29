import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import {
  type CookieJar,
  sessionOf,
  signInByMagicLink,
} from './support/browser';
import { type Dev, startDev } from './support/dev';
import { ageSession, HOUR, MINUTE, sessionRowExists } from './support/time';

const SESSION_COOKIE = '__Host-thadhub.session';
let dev: Dev;

beforeAll(async () => {
  dev = await startDev();
}, 200_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

async function sessionId(jar: CookieJar): Promise<string> {
  const info = await sessionOf(jar);
  if (info === null) throw new Error('not signed in');
  return info.session.id;
}

const me = async (jar: CookieJar): Promise<number> =>
  (await jar.fetch('/api/me')).status;

describe('the web session gate', () => {
  test('a session used within the hour still works at 7 h 59 m', async () => {
    const jar = await signInByMagicLink(dev.base, 'alice@hub.test');
    await ageSession(dev, await sessionId(jar), {
      elapsed: 7 * HOUR + 59 * MINUTE,
      idle: 30 * MINUTE,
    });
    expect(await me(jar)).toBe(200);
  });

  test('a session past 8 hours is refused', async () => {
    const jar = await signInByMagicLink(dev.base, 'alice@hub.test');
    await ageSession(dev, await sessionId(jar), {
      elapsed: 8 * HOUR + MINUTE,
      idle: MINUTE,
    });
    expect(await me(jar)).toBe(401);
  });

  test('a session idle for 61 minutes is refused and its row deleted', async () => {
    const jar = await signInByMagicLink(dev.base, 'alice@hub.test');
    const id = await sessionId(jar);
    await ageSession(dev, id, { elapsed: 2 * HOUR, idle: 61 * MINUTE });
    expect(await me(jar)).toBe(401);
    expect(await sessionRowExists(dev, id)).toBe(false);
  });

  test('a request records the last use', async () => {
    const jar = await signInByMagicLink(dev.base, 'alice@hub.test');
    const id = await sessionId(jar);
    await ageSession(dev, id, { elapsed: HOUR, idle: 50 * MINUTE });
    expect(await me(jar)).toBe(200);
    // Had the request not counted, 20 more idle minutes would end it.
    await ageSession(dev, id, { elapsed: HOUR, idle: 20 * MINUTE });
    expect(await me(jar)).toBe(200);
  });
});

describe('pages', () => {
  test('a page sends a signed-out visitor to sign-in', async () => {
    const res = await fetch(`${dev.base}/settings/sessions`, {
      redirect: 'manual',
    });
    expect(res.status).toBe(307);
    expect(new URL(res.headers.get('location') ?? '', dev.base).pathname).toBe(
      '/sign-in'
    );
  });

  test("the sessions page lists a signed-in user's sessions", async () => {
    const jar = await signInByMagicLink(dev.base, 'alice@hub.test');
    const res = await jar.fetch('/settings/sessions');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Web sessions');
    expect(html).toContain('this browser');
  });
});

describe('logout and revocation', () => {
  let first: CookieJar;
  let second: CookieJar;
  let loggedOut: CookieJar;

  test('one browser signs another out', async () => {
    first = await signInByMagicLink(dev.base, 'bob@hub.test');
    second = await signInByMagicLink(dev.base, 'bob@hub.test');
    const firstId = await sessionId(first);
    const list = JSON.parse(
      await (await second.fetch('/api/sessions')).text()
    ) as {
      id: string;
      current: boolean;
    }[];
    expect(list).toHaveLength(2);
    expect(list.find((s) => s.current)?.id).toBe(await sessionId(second));
    const revoked = await second.fetch(`/api/sessions/${firstId}/revoke`, {
      method: 'POST',
    });
    expect(revoked.status).toBe(204);
    expect(await me(first)).toBe(401);
    expect(await me(second)).toBe(200);
  });

  test('a user cannot revoke a session that is not theirs', async () => {
    const alice = await signInByMagicLink(dev.base, 'alice@hub.test');
    const res = await alice.fetch(
      `/api/sessions/${await sessionId(second)}/revoke`,
      {
        method: 'POST',
      }
    );
    expect(res.status).toBe(404);
    expect(await me(second)).toBe(200);
  });

  test('logout ends the session and clears the cookie', async () => {
    loggedOut = await signInByMagicLink(dev.base, 'carol@hub.test');
    const res = await loggedOut.fetch('/api/logout', { method: 'POST' });
    expect(res.status).toBe(204);
    expect(loggedOut.cookies.has(SESSION_COOKIE)).toBe(false);
    expect(await me(loggedOut)).toBe(401);
  });

  test('a cross-origin logout is refused and the session keeps working', async () => {
    const res = await second.fetch('/api/logout', {
      method: 'POST',
      origin: 'https://evil.test',
    });
    expect(res.status).toBe(403);
    const noOrigin = await second.fetch('/api/logout', {
      method: 'POST',
      origin: null,
    });
    expect(noOrigin.status).toBe(403);
    expect(await me(second)).toBe(200);
  });

  test('all of it holds after a dev restart', async () => {
    const replayed = loggedOut.setCookies
      .find(
        (l) => l.startsWith(`${SESSION_COOKIE}=`) && !l.includes('Max-Age=0')
      )
      ?.split(';')[0]
      ?.split('=')
      .slice(1)
      .join('=');
    await dev.restart();
    expect(await me(first)).toBe(401);
    expect(await me(second)).toBe(200);
    // The logged-out cookie value, sent again, is still refused.
    if (replayed !== undefined) loggedOut.cookies.set(SESSION_COOKIE, replayed);
    expect(await me(loggedOut)).toBe(401);
  }, 200_000);
});
