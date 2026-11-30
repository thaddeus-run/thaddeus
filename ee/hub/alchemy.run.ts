import * as Cloudflare from '@alchemy.run/cloudflare';
import * as Alchemy from 'alchemy';
import { localState } from 'alchemy/State';
import * as Effect from 'effect/Effect';
import * as Redacted from 'effect/Redacted';

import type { TenantObject } from './src/trusted/tenant-object';

// The ThadHub stack: one Worker that serves the TanStack Start app and hosts
// one TenantObject Durable Object per organization, an R2 bucket for sealed
// file contents, and a Hyperdrive binding to the product database.
//
// THA-54 runs it under `alchemy dev` only. State then lives in .alchemy/ and
// no Cloudflare account is needed. Deploys (THA-47) set HUB_STATE=cloudflare
// to keep state in a Worker on the account, like the landing does.
const env = process.env;
// The product database. The defaults match `moonx hub:db-up`.
const db = {
  scheme: 'postgres' as const,
  host: env.HUB_DB_HOST ?? 'localhost',
  port: Number(env.HUB_DB_PORT ?? '54329'),
  database: env.HUB_DB_NAME ?? 'hub',
  user: env.HUB_DB_USER ?? 'postgres',
  password: Redacted.make(env.HUB_DB_PASSWORD ?? 'postgres'),
};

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
    const content = yield* Cloudflare.R2.Bucket('Content');
    // Under `alchemy dev` the binding points at the `dev` origin, a local
    // Postgres. The deployed origin is PlanetScale, configured in THA-47.
    const database = yield* Cloudflare.Hyperdrive.Connection('Db', {
      origin: db,
      dev: { ...db, sslmode: 'disable' },
    });
    const website = yield* Cloudflare.Website.Vite('Website', {
      main: 'src/worker.ts',
      compatibility: { flags: ['nodejs_compat'] },
      env: {
        TENANT: Cloudflare.DurableObject<TenantObject>('TenantObject'),
        CONTENT: content,
        DB: database,
        // Test hook routes exist only on stages whose name starts with test.
        HUB_TEST_HOOKS: stage.startsWith('test') ? '1' : '0',
        // The service signing seed and the root key, 32 bytes as hex each.
        // The Worker refuses to start without them (src/trusted/keys.ts).
        ...secret('HUB_SERVICE_SEED'),
        ...secret('HUB_ROOT_KEY'),
        ...secret('HUB_AUTH_SECRET'),
        ...secret('HUB_GITHUB_CLIENT_SECRET'),
        ...secret('HUB_RESEND_API_KEY'),
        ...plain('HUB_ORIGIN'),
        ...plain('HUB_ALLOWED_EMAILS'),
        ...plain('HUB_GITHUB_CLIENT_ID'),
        ...plain('HUB_EMAIL_FROM'),
        ...plain('HUB_LINK_START_LIMIT'),
      },
      dev: {
        port: Number(env.HUB_DEV_PORT ?? '1337'),
        strictPort: env.HUB_DEV_PORT !== undefined,
      },
    });
    return { url: website.url.as<string>() };
  })
);
