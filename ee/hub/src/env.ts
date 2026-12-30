import type { KeyEnv } from './trusted/keys';
import type { RateLimiter } from './trusted/rate-limiter';
import type { TenantObject } from './trusted/tenant-object';
import type { UsageMeter } from './trusted/usage-meter';

// The bindings alchemy.run.ts gives the Worker. Server code reads them through
// `env` from `cloudflare:workers`.
export interface HubEnv extends KeyEnv {
  TENANT: DurableObjectNamespace<TenantObject>;
  CONTENT: R2Bucket;
  DB: Hyperdrive;
  // '1' only on stages whose name starts with `test`.
  HUB_TEST_HOOKS: string;
  HUB_POST_LAND?: string;
  HUB_CHECK_PORT?: string;
  HUB_CHECK_KEY?: string;
  HUB_CHECK_RUNTIME?: string;
  // '1' turns on Better Auth's sign-in limit, counted in RateLimiter objects.
  // On for every stage except test stages, which turn it on per test.
  HUB_RATE_LIMIT?: string;
  RATE_LIMITER: DurableObjectNamespace<RateLimiter>;
  // Transfer counts: one object per organization and one per user.
  USAGE: DurableObjectNamespace<UsageMeter>;
  // The site's own origin, such as http://localhost:1337 under alchemy dev.
  HUB_ORIGIN?: string;
  // Comma-separated emails that may sign in.
  HUB_ALLOWED_EMAILS?: string;
  // Keyless origins an operator allows the Worker to read releases from.
  HUB_RELEASE_ORIGINS?: string;
  // Better Auth's secret for signing cookies and tokens.
  HUB_AUTH_SECRET?: string;
  HUB_GITHUB_CLIENT_ID?: string;
  HUB_GITHUB_CLIENT_SECRET?: string;
  HUB_RESEND_API_KEY?: string;
  HUB_EMAIL_FROM?: string;
  // Link starts allowed per address per minute; 10 unless set.
  HUB_LINK_START_LIMIT?: string;
  // Cloudflare rate limits shared by every isolate, bound on the prod stage
  // only: link starts per address, and approvals per user.
  LINK_START_LIMITER?: RateLimit;
  LINK_APPROVE_LIMITER?: RateLimit;
}
