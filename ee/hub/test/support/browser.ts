import { expect } from 'bun:test';

// A minimal browser for HTTP-level tests: it keeps cookies the way a browser
// would for one site and sends the site's Origin on writes, so cookie and
// CSRF rules apply as they would in a real browser.
export class CookieJar {
  readonly base: string;
  readonly cookies: Map<string, string> = new Map();
  // The raw Set-Cookie lines seen, for attribute checks.
  readonly setCookies: string[] = [];

  constructor(base: string) {
    this.base = base;
  }

  header(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  absorb(res: Response): void {
    for (const line of res.headers.getSetCookie()) {
      this.setCookies.push(line);
      const [pair = '', ...attributes] = line.split(';');
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const expired = attributes.some((a) => {
        const [k = '', v = ''] = a
          .split('=')
          .map((x) => x.trim().toLowerCase());
        return (
          (k === 'max-age' && Number(v) <= 0) ||
          (k === 'expires' && Date.parse(v) < Date.now())
        );
      });
      if (expired || value === '') this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  // One request with this jar's cookies, without following redirects.
  async fetch(
    path: string,
    init: RequestInit & { origin?: string | null } = {}
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookies.size > 0) headers.set('cookie', this.header());
    const method = (init.method ?? 'GET').toUpperCase();
    if (
      method !== 'GET' &&
      method !== 'HEAD' &&
      init.origin !== null &&
      !headers.has('origin')
    ) {
      headers.set('origin', init.origin ?? this.base);
    }
    const url = path.startsWith('http') ? path : `${this.base}${path}`;
    const res = await fetch(url, { ...init, headers, redirect: 'manual' });
    this.absorb(res);
    return res;
  }

  async json(
    path: string,
    body: unknown,
    init: RequestInit & { origin?: string | null } = {}
  ): Promise<Response> {
    return this.fetch(path, {
      ...init,
      method: init.method ?? 'POST',
      headers: {
        'content-type': 'application/json',
        ...(init.headers as Record<string, string>),
      },
      body: JSON.stringify(body),
    });
  }

  // Follows redirects within the site, keeping cookies, up to a limit.
  async follow(path: string, init: RequestInit = {}): Promise<Response> {
    let res = await this.fetch(path, init);
    for (
      let hops = 0;
      hops < 10 && res.status >= 300 && res.status < 400;
      hops++
    ) {
      const location = res.headers.get('location');
      if (location === null) break;
      res = await this.fetch(new URL(location, this.base).toString());
    }
    return res;
  }
}

export interface SentEmail {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
}

/** The last email a test stage sent to `to`, or null. */
export async function lastEmail(
  base: string,
  to: string
): Promise<SentEmail | null> {
  const res = await fetch(`${base}/__test/email?to=${encodeURIComponent(to)}`);
  if (res.status === 404) return null;
  return JSON.parse(await res.text()) as SentEmail;
}

/** Asks for a magic link for `email` and returns the link from the email. */
export async function requestMagicLink(
  jar: CookieJar,
  email: string
): Promise<string> {
  const res = await jar.json('/api/auth/sign-in/magic-link', {
    email,
    callbackURL: '/',
  });
  expect(res.status).toBe(200);
  const sent = await lastEmail(jar.base, email);
  const link = sent?.text.match(/https?:\/\/\S+/)?.[0];
  if (link === undefined) throw new Error(`no magic link was sent to ${email}`);
  return link;
}

/** Signs in by magic link and returns the signed-in jar. */
export async function signInByMagicLink(
  base: string,
  email: string,
  jar = new CookieJar(base)
): Promise<CookieJar> {
  const link = await requestMagicLink(jar, email);
  await jar.follow(link);
  return jar;
}

/** Signs in through the test stage's fake GitHub and returns the jar. */
export async function signInByFakeGithub(
  base: string,
  email: string,
  jar = new CookieJar(base)
): Promise<CookieJar> {
  const res = await jar.json('/api/auth/sign-in/social', {
    provider: 'github-fake',
    callbackURL: '/',
  });
  expect(res.status).toBe(200);
  const { url } = JSON.parse(await res.text()) as { url: string };
  const authorize = new URL(url);
  authorize.searchParams.set('fake_email', email);
  await jar.follow(authorize.toString());
  return jar;
}

export interface SessionInfo {
  readonly user: { readonly id: string; readonly email: string };
  readonly session: {
    readonly id: string;
    readonly token: string;
    readonly expiresAt: string;
    readonly createdAt: string;
  };
}

/** Better Auth's view of the jar's session, or null when signed out. */
export async function sessionOf(jar: CookieJar): Promise<SessionInfo | null> {
  const res = await jar.fetch('/api/auth/get-session');
  const text = await res.text();
  return text === '' || text === 'null'
    ? null
    : (JSON.parse(text) as SessionInfo);
}
