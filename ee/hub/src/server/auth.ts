import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { genericOAuth, magicLink } from 'better-auth/plugins';
import { tanstackStartCookies } from 'better-auth/tanstack-start';
import { eq } from 'drizzle-orm';

import type { HubEnv } from '../env';
import { db, hubEnv } from './context';
import { account, session, user, verification } from './db/schema';
import { sendEmail } from './email';
import { sharedRateLimitStorage } from './rate-limit-storage';

// A web session lasts eight hours from sign-in and is never extended.
export const SESSION_SECONDS = 8 * 60 * 60;
// The session cookie. The __Host- prefix makes the browser refuse it unless it
// is Secure, has Path=/ and names no Domain, so no subdomain can set it.
export const SESSION_COOKIE = '__Host-thadhub.session';

/** Whether an email may sign in at all. HUB_ALLOWED_EMAILS is comma-separated. */
export function emailAllowed(env: HubEnv, email: string): boolean {
  const allowed = (env.HUB_ALLOWED_EMAILS ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e !== '');
  return allowed.includes(email.trim().toLowerCase());
}

/**
 * The Better Auth instance for the current request. It is built per request
 * because its database adapter holds that request's connection.
 */
export function auth() {
  const env = hubEnv();
  const origin = env.HUB_ORIGIN ?? 'http://localhost:1337';
  const github =
    env.HUB_GITHUB_CLIENT_ID !== undefined && env.HUB_GITHUB_CLIENT_ID !== ''
      ? {
          github: {
            clientId: env.HUB_GITHUB_CLIENT_ID,
            clientSecret: env.HUB_GITHUB_CLIENT_SECRET ?? '',
          },
        }
      : {};
  return betterAuth({
    baseURL: origin,
    basePath: '/api/auth',
    secret: env.HUB_AUTH_SECRET,
    trustedOrigins: [origin],
    database: drizzleAdapter(db(), {
      provider: 'pg',
      schema: { user, session, account, verification },
    }),
    socialProviders: github,
    // Better Auth limits its own routes per address, sign-in links among
    // them. It turns that on only when NODE_ENV is production, which a Worker
    // never sets, so HUB_RATE_LIMIT switches it on: every stage except test
    // stages, whose tests sign in many times a minute from one address. The
    // counts live in one RateLimiter object per key, so every isolate shares
    // them.
    rateLimit: {
      enabled: env.HUB_RATE_LIMIT === '1',
      customStorage: sharedRateLimitStorage(env),
      // The magic-link plugin brings its own rule for this path, 5 per
      // minute, which beats the 3 per 10 s that every other sign-in path
      // gets. Asking for a link follows the sign-in rule too.
      customRules: { '/sign-in/magic-link': { window: 10, max: 3 } },
    },
    session: {
      expiresIn: SESSION_SECONDS,
      // The expiry never moves, so every web session ends eight hours after
      // sign-in, and the cookie cache stays off so each request reads the
      // row and sees a logout or revocation at once.
      disableSessionRefresh: true,
      cookieCache: { enabled: false },
      additionalFields: {
        lastSeenAt: { type: 'date', required: false, input: false },
      },
    },
    account: {
      // A GitHub sign-in and a magic link with the same verified email are
      // the same user.
      accountLinking: {
        enabled: true,
        trustedProviders: ['github', 'github-fake'],
      },
    },
    advanced: {
      // The __Host- name already demands Secure, so Better Auth's own
      // __Secure- prefix is off and the attributes are set explicitly.
      useSecureCookies: false,
      defaultCookieAttributes: {
        secure: true,
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
      },
      cookies: { session_token: { name: SESSION_COOKIE } },
      // Cloudflare sets this header to the caller's address. The default,
      // X-Forwarded-For, can carry addresses the caller chose, and without
      // an address every caller shares one rate-limit bucket.
      ipAddress: { ipAddressHeaders: ['cf-connecting-ip'] },
    },
    databaseHooks: {
      user: {
        create: {
          // Nobody outside the allowlist gets a user, whichever way they
          // try to sign in.
          before: async (candidate) =>
            emailAllowed(env, candidate.email) ? { data: candidate } : false,
        },
      },
      session: {
        create: {
          // And nobody outside it gets a session, so taking an address off
          // the list also stops a user who already exists.
          before: async (candidate) => {
            const [owner] = await db()
              .select({ email: user.email })
              .from(user)
              .where(eq(user.id, candidate.userId));
            return owner !== undefined && emailAllowed(env, owner.email)
              ? { data: candidate }
              : false;
          },
        },
      },
    },
    plugins: [
      magicLink({
        expiresIn: 10 * 60,
        // An address outside the allowlist gets no email, and the response
        // is the same either way, so the form does not reveal who may sign in.
        sendMagicLink: async ({ email, url }) => {
          if (!emailAllowed(env, email)) return;
          await sendEmail(env, {
            to: email,
            subject: 'Sign in to ThadHub',
            text: `Open this link within 10 minutes to sign in:\n\n${url}\n\nIf you did not ask for it, ignore this email.`,
          });
        },
      }),
      ...(env.HUB_TEST_HOOKS === '1' ? [fakeGithub(origin)] : []),
      // Must stay last so it sees the cookies every other plugin sets.
      tanstackStartCookies(),
    ],
  });
}

// A stand-in for GitHub on test stages. Its authorize page is a test hook
// that signs in as the email the test names, and the token and profile come
// straight from the code, so a test exercises account linking without
// GitHub.
function fakeGithub(origin: string) {
  return genericOAuth({
    config: [
      {
        providerId: 'github-fake',
        clientId: 'fake',
        clientSecret: 'fake',
        authorizationUrl: `${origin}/__test/oauth/authorize`,
        pkce: false,
        getToken: async ({ code }) => ({
          accessToken: code,
          tokenType: 'bearer',
        }),
        getUserInfo: async (tokens) => {
          const email = atob(tokens.accessToken ?? '');
          return {
            id: `fake-${email}`,
            email,
            emailVerified: true,
            name: email.split('@')[0] ?? email,
          };
        },
      },
    ],
  });
}
