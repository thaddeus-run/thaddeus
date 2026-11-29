import type { KeyEnv } from './trusted/keys';
import type { TenantObject } from './trusted/tenant-object';

// The bindings alchemy.run.ts gives the Worker. Server code reads them through
// `env` from `cloudflare:workers`.
export interface HubEnv extends KeyEnv {
  TENANT: DurableObjectNamespace<TenantObject>;
  CONTENT: R2Bucket;
  DB: Hyperdrive;
  // '1' only on stages whose name starts with `test`.
  HUB_TEST_HOOKS: string;
}
