import { type Identity, PublicIdentity } from '@thaddeus.run/identity';
import {
  address,
  BUDGET_SPEND_UNIT,
  type BudgetLimits,
  type BudgetSpendUnit,
  DEFAULT_BUDGET_WINDOW_MS,
} from '@thaddeus.run/store';

/** Canonical spend unit signed into v2 delegations and assumed for v1 grants. */
export const SPEND_UNIT: BudgetSpendUnit = BUDGET_SPEND_UNIT;
export type SpendUnit = BudgetSpendUnit;

/** Default rolling-window duration in milliseconds (one hour). */
export const DEFAULT_ROLLING_WINDOW_MS: number = DEFAULT_BUDGET_WINDOW_MS;

/** Bounds for custom rolling-window durations (1 second to 30 days). */
export const MIN_ROLLING_WINDOW_MS: number = 1_000;
export const MAX_ROLLING_WINDOW_MS: number = 30 * 24 * 60 * 60 * 1_000;

// The signable grant: who is authorized, scoped to which paths, with what caps
// and validity window.
export interface DelegationFields {
  readonly agent: string; // did:key of the agent being authorized
  readonly paths: readonly string[]; // globs the agent may touch, e.g. ['src/**']
  readonly maxChanges: number; // lifetime cap on # of ops the agent may land
  readonly maxSpend: number; // lifetime cap in `spendUnit` ('land': 1 per land with new ops)
  // Rolling-window change limit: max ops the agent may land within any trailing
  // `rollingWindowMs` (default 1 hour). `null`/absent = no rate limit.
  readonly maxChangesPerHour?: number | null;
  // Unambiguous validity window in strict UTC RFC 3339 format (`...Z`).
  // `not_before` is inclusive (valid when now >= not_before); `not_after` is
  // exclusive (expired when now >= not_after). Null/absent on legacy grants.
  readonly not_before?: string | null;
  readonly not_after?: string | null;
  // Explicit rolling-window duration in ms (default 3_600_000 = 1 hour).
  readonly rollingWindowMs?: number | null;
  // Defined spend unit ('land'). Legacy v1 grants without this field default
  // to 'land' per THA-25.
  readonly spendUnit?: SpendUnit | null;
}

// A signed delegation: the operator authorizes the agent to act for them. The
// operator did is derived from the signer, so it cannot be claimed unsigned.
export interface Delegation extends DelegationFields {
  readonly operator: string; // = operator.did
  readonly sig: Uint8Array; // operator's signature over the canonical core
}

// Domain tags prefixed into signed tuples so a delegation signature can never
// be confused with another record type or downgraded from v2 to v1.
const DELEGATION_DOMAIN_V1 = 'thaddeus.delegation.v1';
const DELEGATION_DOMAIN_V2 = 'thaddeus.delegation.v2';
const UTC_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

type DelegationCore = DelegationFields & { readonly operator: string };

/**
 * Parses a strict, unambiguous UTC ISO-8601 / RFC 3339 timestamp (`...Z`) and
 * rejects non-UTC offsets, loose formats, and non-existent calendar dates.
 */
export function parseUtcTimestamp(value: unknown, field = 'timestamp'): number {
  if (typeof value !== 'string' || !UTC_ISO_RE.test(value)) {
    throw new TypeError(
      `${field} must be a strict UTC ISO-8601 timestamp ending in Z`
    );
  }
  const ms = Date.parse(value);
  if (!Number.isSafeInteger(ms) || ms < 0) {
    throw new TypeError(`${field} is not a valid UTC timestamp`);
  }
  const canonical = new Date(ms).toISOString();
  const normalized = value.includes('.') ? value : `${value.slice(0, -1)}.000Z`;
  if (canonical !== normalized) {
    throw new TypeError(`${field} is not a valid calendar timestamp`);
  }
  return ms;
}

function hasV2Fields(core: DelegationCore): boolean {
  return (
    core.not_before != null ||
    core.not_after != null ||
    core.spendUnit != null ||
    core.rollingWindowMs != null
  );
}

// Reject non-canonical field values before they are signed. Mirrors op.ts /
// provenance.ts: bad input throws, so signDelegation fails fast and
// verifyDelegation (try/catch) renders such records false.
function assertCanonical(core: DelegationCore): void {
  for (const [name, value] of [
    ['operator', core.operator],
    ['agent', core.agent],
  ] as const) {
    if (typeof value !== 'string' || value.length === 0) {
      throw new TypeError(`delegation.${name} must be a non-empty string`);
    }
  }
  if (
    !Array.isArray(core.paths) ||
    core.paths.length === 0 ||
    core.paths.some((p) => typeof p !== 'string' || p.length === 0)
  ) {
    throw new TypeError(
      'delegation.paths must be a non-empty array of non-empty strings'
    );
  }
  if (
    typeof core.maxChanges !== 'number' ||
    !Number.isSafeInteger(core.maxChanges) ||
    core.maxChanges < 0
  ) {
    throw new TypeError('delegation.maxChanges must be a non-negative integer');
  }
  if (
    typeof core.maxSpend !== 'number' ||
    !Number.isFinite(core.maxSpend) ||
    core.maxSpend < 0
  ) {
    throw new TypeError('delegation.maxSpend must be a finite number >= 0');
  }
  const rate = core.maxChangesPerHour;
  if (
    rate !== undefined &&
    rate !== null &&
    (!Number.isSafeInteger(rate) || rate < 0)
  ) {
    throw new TypeError(
      'delegation.maxChangesPerHour must be a non-negative integer or null'
    );
  }
  const notBeforeMs =
    core.not_before === undefined || core.not_before === null
      ? null
      : parseUtcTimestamp(core.not_before, 'delegation.not_before');
  const notAfterMs =
    core.not_after === undefined || core.not_after === null
      ? null
      : parseUtcTimestamp(core.not_after, 'delegation.not_after');
  if (
    notBeforeMs !== null &&
    notAfterMs !== null &&
    notBeforeMs >= notAfterMs
  ) {
    throw new TypeError(
      'delegation.not_before must be strictly before delegation.not_after'
    );
  }
  const windowMs = core.rollingWindowMs;
  if (
    windowMs !== undefined &&
    windowMs !== null &&
    (!Number.isSafeInteger(windowMs) ||
      windowMs < MIN_ROLLING_WINDOW_MS ||
      windowMs > MAX_ROLLING_WINDOW_MS)
  ) {
    throw new TypeError(
      `delegation.rollingWindowMs must be an integer between ${MIN_ROLLING_WINDOW_MS} and ${MAX_ROLLING_WINDOW_MS}`
    );
  }
  const unit = core.spendUnit;
  if (unit !== undefined && unit !== null && unit !== SPEND_UNIT) {
    throw new TypeError("delegation.spendUnit must be 'land' or null");
  }
}

// Deterministic bytes the operator's signature covers: the domain tag followed
// by the core fields in a fixed order. Throws on non-canonical input.
export function canonicalDelegation(core: DelegationCore): Uint8Array {
  assertCanonical(core);
  if (hasV2Fields(core)) {
    return new TextEncoder().encode(
      JSON.stringify([
        DELEGATION_DOMAIN_V2,
        core.operator,
        core.agent,
        [...core.paths],
        core.maxChanges,
        core.maxSpend,
        core.maxChangesPerHour ?? null,
        core.not_before ?? null,
        core.not_after ?? null,
        core.spendUnit ?? null,
        core.rollingWindowMs ?? null,
      ])
    );
  }
  const v1 = [
    DELEGATION_DOMAIN_V1,
    core.operator,
    core.agent,
    [...core.paths],
    core.maxChanges,
    core.maxSpend,
  ];
  // Presence-keyed compatibility: a record without v2 fields or a rate cap
  // signs the exact legacy v1 tuple, so pre-THA-116 grants keep verifying.
  return new TextEncoder().encode(
    JSON.stringify(
      core.maxChangesPerHour == null ? v1 : [...v1, core.maxChangesPerHour]
    )
  );
}

// Build a signed delegation; the operator did is derived from the signer.
export function signDelegation(
  fields: DelegationFields,
  operator: Identity
): Delegation {
  const core: DelegationCore = { ...fields, operator: operator.did };
  return {
    ...fields,
    operator: operator.did,
    sig: operator.sign(canonicalDelegation(core)),
  };
}

// Verify the operator's signature over the canonical core. Fail-soft: a
// malformed did, wrong-length sig, or non-canonical field yields false.
export function verifyDelegation(d: Delegation): boolean {
  try {
    return PublicIdentity.fromDid(d.operator).verify(
      canonicalDelegation(d),
      d.sig
    );
  } catch {
    return false;
  }
}

/**
 * Deterministic 64-hex BLAKE3 identifier for a signed delegation. Covers both
 * the canonical signed fields and the operator signature bytes.
 */
export function delegationId(d: Delegation): string {
  const coreBytes = canonicalDelegation(d);
  const sigHex = Array.from(d.sig, (b) => b.toString(16).padStart(2, '0')).join(
    ''
  );
  const coreHex = Array.from(coreBytes, (b) =>
    b.toString(16).padStart(2, '0')
  ).join('');
  return address(
    new TextEncoder().encode(
      JSON.stringify(['thaddeus.delegation.id.v1', coreHex, sigHex])
    )
  );
}

/** Extracts validated, normalized budget limits from a signed delegation. */
export function delegationBudgetLimits(d: Delegation): BudgetLimits {
  assertCanonical(d);
  return {
    maxChanges: d.maxChanges,
    maxSpend: d.maxSpend,
    spendUnit: d.spendUnit ?? SPEND_UNIT,
    maxChangesPerHour: d.maxChangesPerHour ?? null,
    rollingWindowMs: d.rollingWindowMs ?? DEFAULT_ROLLING_WINDOW_MS,
    notBeforeMs:
      d.not_before == null
        ? null
        : parseUtcTimestamp(d.not_before, 'delegation.not_before'),
    notAfterMs:
      d.not_after == null
        ? null
        : parseUtcTimestamp(d.not_after, 'delegation.not_after'),
  };
}

export type DelegationTimeCheck =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: 'not_yet_valid' | 'expired';
      readonly reason: string;
    };

/**
 * Checks whether a delegation is valid at `nowMs` (`not_before` inclusive,
 * `not_after` exclusive). Throws on non-canonical delegation timestamps.
 */
export function evaluateDelegationTime(
  d: Delegation,
  nowMs: number
): DelegationTimeCheck {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    throw new TypeError('nowMs must be a non-negative integer in ms');
  }
  const limits = delegationBudgetLimits(d);
  if (limits.notBeforeMs !== null && nowMs < limits.notBeforeMs) {
    return {
      ok: false,
      code: 'not_yet_valid',
      reason: `delegation for agent ${d.agent} is not valid until ${new Date(limits.notBeforeMs).toISOString()}`,
    };
  }
  if (limits.notAfterMs !== null && nowMs >= limits.notAfterMs) {
    return {
      ok: false,
      code: 'expired',
      reason: `delegation for agent ${d.agent} expired at ${new Date(limits.notAfterMs).toISOString()}`,
    };
  }
  return { ok: true };
}
