import type { Dev } from './dev';
import { call } from './trusted';

// Helpers for the usage tests: what a tenant object counts, and the test
// hooks that put it in a state to count from.

/** One tenant object's storage count, as `TenantObject.storageUsage` gives it. */
export interface Usage {
  readonly sized: boolean;
  readonly bytes: number;
  readonly records: number;
  readonly scopes: { scope: string; bytes: number; records: number }[];
  readonly databaseSize: number;
}

/** The storage count of the tenant object named `tenant`. */
export function usage(dev: Dev, tenant: string): Promise<Usage> {
  return call<Usage>(dev, tenant, 'storageUsage');
}

/** Posts to the test hook at /__test/<path> and expects 200. */
export async function hook(dev: Dev, path: string): Promise<void> {
  const res = await fetch(`${dev.base}/__test/${path}`, { method: 'POST' });
  if (res.status !== 200) {
    throw new Error(
      `/__test/${path} answered ${res.status}: ${await res.text()}`
    );
  }
}

/**
 * Runs `check` until it stops throwing, for state that an object's alarm
 * reaches on its own, and throws its last error after `timeout` ms.
 */
export async function eventually(
  check: () => Promise<void>,
  timeout = 60_000
): Promise<void> {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      await check();
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await Bun.sleep(250);
    }
  }
}
