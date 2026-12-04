import type { Dev } from './dev';

export type Outcome<T = unknown> =
  | { ok: true; value: T }
  | { ok: false; code: string; message: string };

/**
 * Calls one method of the tenant object named `tenant` through the
 * /__test/trusted hook. An organization's object is named by its tenant ID,
 * never its handle; `tenantIdOf` looks the ID up.
 */
export async function call<T = unknown>(
  dev: Dev,
  tenant: string,
  method: string,
  ...args: unknown[]
): Promise<T> {
  const res = await fetch(`${dev.base}/__test/trusted/${tenant}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(args),
  });
  if (res.status !== 200) {
    throw new Error(`${method} answered ${res.status}: ${await res.text()}`);
  }
  return JSON.parse(await res.text()) as T;
}

/** Asserts an outcome succeeded and returns its value. */
export function value<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) {
    throw new Error(`refused with ${outcome.code}: ${outcome.message}`);
  }
  return outcome.value;
}

/** The refusal code of an outcome, or 'ok' when it succeeded. */
export function codeOf(outcome: Outcome): string {
  return outcome.ok ? 'ok' : outcome.code;
}

/** Throws away the tenant object named `tenant`, as Cloudflare evicts one. */
export async function evict(dev: Dev, tenant: string): Promise<void> {
  const res = await fetch(`${dev.base}/__test/tenant/${tenant}/evict`, {
    method: 'POST',
  });
  if (res.status !== 200) throw new Error(`evict answered ${res.status}`);
}

/**
 * Runs one backend operation inside the tenant object named `tenant`
 * through the /__test/backend hook, in workerd against the object's SQLite
 * storage and the local R2, and returns its result.
 */
export async function probe(
  dev: Dev,
  tenant: string,
  body: Record<string, unknown>
): Promise<unknown> {
  const res = await fetch(`${dev.base}/__test/backend/${tenant}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.status !== 200) {
    throw new Error(`the backend hook answered ${res.status}`);
  }
  const out = JSON.parse(await res.text()) as {
    ok: boolean;
    result?: unknown;
    error?: string;
  };
  if (!out.ok) throw new Error(out.error);
  return out.result;
}

/** Text as base64, as a backend probe carries a value. */
export const b64 = (text: string): string =>
  Buffer.from(text).toString('base64');
