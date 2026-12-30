import * as Cloudflare from '@alchemy.run/cloudflare';
import * as Alchemy from 'alchemy';
import { localState } from 'alchemy/State';
import * as Effect from 'effect/Effect';
import * as Redacted from 'effect/Redacted';

import { ciBinding } from './runner/ci-policy';
import { workerRuntime } from './runner/profile';
import type { RateLimiter } from './src/trusted/rate-limiter';
import type { TenantObject } from './src/trusted/tenant-object';
import type { UsageMeter } from './src/trusted/usage-meter';

// The ThadHub stack: one Worker that serves the TanStack Start app and hosts
// one TenantObject Durable Object per organization, an R2 bucket for sealed
// file contents, and a Hyperdrive binding to the product database.
//
// `alchemy dev` keeps state in .alchemy/ and needs no Cloudflare account. The
// `prod` stage is hub.thaddeus.run: `moonx hub:deploy` sets HUB_STATE=cloudflare
// so state lives in a Worker on the account, like the landing's, and every
// value in PROD_REQUIRED must be set (docs in README.md).
const env = process.env;
const PROD_DOMAIN = 'hub.thaddeus.run';
// The product database. The defaults match `moonx hub:db-up`; prod points at
// the thadhub database on PlanetScale.
const db = {
  scheme: 'postgres' as const,
  host: env.HUB_DB_HOST ?? 'localhost',
  port: Number(env.HUB_DB_PORT ?? '54329'),
  database: env.HUB_DB_NAME ?? 'hub',
  user: env.HUB_DB_USER ?? 'postgres',
  password: Redacted.make(env.HUB_DB_PASSWORD ?? 'postgres'),
};
// A prod deploy stops before it starts unless all of these are set, so a
// missing secret never ships a Worker that refuses every request.
const PROD_REQUIRED = [
  'HUB_DB_HOST',
  'HUB_DB_PORT',
  'HUB_DB_NAME',
  'HUB_DB_USER',
  'HUB_DB_PASSWORD',
  'HUB_AUTH_SECRET',
  'HUB_ALLOWED_EMAILS',
  'HUB_SERVICE_KMS_KEY_ARN',
  'HUB_ROOT_KMS_KEY_ARN',
  'HUB_AWS_ACCESS_KEY_ID',
  'HUB_AWS_SECRET_ACCESS_KEY',
  'HUB_RESEND_API_KEY',
  'HUB_GITHUB_CLIENT_ID',
  'HUB_GITHUB_CLIENT_SECRET',
];

// Binds a secret from the environment only when it is set, so a missing one
// surfaces as the Worker's own startup error that names it.
function secret(name: string): Record<string, Redacted.Redacted<string>> {
  const value = env[name];
  return value === undefined || value === ''
    ? {}
    : { [name]: Redacted.make(value) };
}

function plain(name: string): Record<string, string> {
  const value = env[name];
  return value === undefined || value === '' ? {} : { [name]: value };
}

export default Alchemy.Stack(
  'ThadHub',
  {
    providers: Cloudflare.providers(),
    state:
      env.HUB_STATE === 'cloudflare'
        ? Cloudflare.state({ workerName: 'thadhub-alchemy-state' })
        : localState(),
  },
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage;
    const prod = stage === 'prod';
    if (prod) {
      const missing = PROD_REQUIRED.filter(
        (name) => env[name] === undefined || env[name] === ''
      );
      if (missing.length > 0) {
        return yield* Effect.die(
          new Error(`the prod stage needs ${missing.join(', ')}`)
        );
      }
    }
    const content = yield* Cloudflare.R2.Bucket('Content');
    // Under `alchemy dev` the binding points at the `dev` origin, a local
    // Postgres. Caching stays off: sessions, revocations and grants are read
    // through this binding and must never be served stale.
    const database = yield* Cloudflare.Hyperdrive.Connection('Db', {
      origin: db,
      caching: { disabled: true },
      // The PlanetScale cluster allows 25 connections, three of them for
      // superusers, and other apps share it. Hyperdrive's default pool held
      // seven idle ones and filled the cluster; 5 is Cloudflare's minimum.
      originConnectionLimit: 5,
      dev: { ...db, sslmode: 'disable' },
    });
    const bindings = {
      TENANT: Cloudflare.DurableObject<TenantObject>('TenantObject'),
      RATE_LIMITER: Cloudflare.DurableObject<RateLimiter>('RateLimiter'),
      // Transfer counts, one object per organization and one per user.
      USAGE: Cloudflare.DurableObject<UsageMeter>('UsageMeter'),
      CONTENT: content,
      DB: database,
      // Test hook routes exist only on stages whose name starts with test.
      HUB_TEST_HOOKS: stage.startsWith('test') ? '1' : '0',
      // The sign-in limit is on everywhere but test stages, whose tests
      // sign in many times from one address and opt in with HUB_RATE_LIMIT.
      HUB_RATE_LIMIT: stage.startsWith('test')
        ? (env.HUB_RATE_LIMIT ?? '0')
        : '1',
      ...(prod
        ? { HUB_ORIGIN: `https://${PROD_DOMAIN}` }
        : plain('HUB_ORIGIN')),
      // Development keys as hex: the service signing seed and the root key.
      ...secret('HUB_SERVICE_SEED'),
      ...(!prod &&
      env.HUB_STATE !== 'cloudflare' &&
      process.platform === 'linux' &&
      process.arch === 'x64' &&
      env.HUB_CHECK_PORT
        ? {
            ...plain('HUB_CHECK_PORT'),
            ...secret('HUB_CHECK_KEY'),
            HUB_CHECK_RUNTIME: workerRuntime(),
          }
        : {}),
      ...secret('HUB_ROOT_KEY'),
      // Deployed keys in AWS KMS, used with the restricted runtime user.
      ...plain('HUB_SERVICE_KMS_KEY_ARN'),
      ...plain('HUB_ROOT_KMS_KEY_ARN'),
      ...secret('HUB_AWS_ACCESS_KEY_ID'),
      ...secret('HUB_AWS_SECRET_ACCESS_KEY'),
      ...secret('HUB_AUTH_SECRET'),
      ...secret('HUB_GITHUB_CLIENT_SECRET'),
      ...secret('HUB_RESEND_API_KEY'),
      ...plain('HUB_ALLOWED_EMAILS'),
      ...plain('HUB_RELEASE_ORIGINS'),
      ...(yield* Effect.promise(() => ciBinding(env.HUB_POST_LAND))),
      ...plain('HUB_GITHUB_CLIENT_ID'),
      ...plain('HUB_EMAIL_FROM'),
      ...plain('HUB_LINK_START_LIMIT'),
      // Limits shared by every isolate of the deployed Worker, on top of
      // the in-memory counters that cover one isolate (src/server/link.ts).
      ...(prod
        ? {
            LINK_START_LIMITER: Cloudflare.RateLimit('LINK_START_LIMITER', {
              namespaceId: 4701,
              simple: { limit: 10, period: 60 },
            }),
            LINK_APPROVE_LIMITER: Cloudflare.RateLimit('LINK_APPROVE_LIMITER', {
              namespaceId: 4702,
              simple: { limit: 20, period: 60 },
            }),
          }
        : {}),
    };
    const dev = {
      port: Number(env.HUB_DEV_PORT ?? '1337'),
      strictPort: env.HUB_DEV_PORT !== undefined,
    };
    // HUB_SERVE_BUILD=1 serves the production build in dist/, which
    // test/support/prod.ts writes first, instead of building from src/:
    // workerd runs dist/server unchanged and serves dist/client as the
    // assets. Under `alchemy dev` that replaces Vite's development build, so
    // performance runs measure what a deploy ships. Never used for prod.
    const website =
      env.HUB_SERVE_BUILD === '1' && !prod
        ? yield* Cloudflare.Worker('Website', {
            main: 'dist/server/index.js',
            bundle: false,
            assets: 'dist/client',
            compatibility: { flags: ['nodejs_compat'] },
            env: bindings,
            dev,
          })
        : yield* Cloudflare.Website.Vite('Website', {
            main: 'src/worker.ts',
            compatibility: { flags: ['nodejs_compat'] },
            // A hostname belongs to one Worker, so only prod takes the domain.
            domain: prod ? { name: PROD_DOMAIN } : undefined,
            env: bindings,
            dev,
          });
    return { url: website.url.as<string>() };
  })
);
