import type { Dev } from './dev';

export type Outcome<T = unknown> =
  | { ok: true; value: T }
  | { ok: false; code: string; message: string };

/** Calls one tenant object method through the /__test/trusted hook. */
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

export async function evict(dev: Dev, tenant: string): Promise<void> {
  const res = await fetch(`${dev.base}/__test/tenant/${tenant}/evict`, {
    method: 'POST',
  });
  if (res.status !== 200) throw new Error(`evict answered ${res.status}`);
}
