import {
  type Backend,
  BackendError,
  type ConditionalBackend,
  type ConditionalWriteDomain,
  decodeRecord,
  encodeRecord,
  type ExpectedValue,
  hasConditionalWrites,
  type VersionedValue,
} from './backend';
import { address } from './object';

/** Canonical spend unit enforced by open-source Thaddeus core. */
export const BUDGET_SPEND_UNIT = 'land' as const;
export type BudgetSpendUnit = typeof BUDGET_SPEND_UNIT;

/** Default rolling change window span: one hour. */
export const DEFAULT_BUDGET_WINDOW_MS: number = 3_600_000;

/** Default clock skew tolerance behind the authoritative high-water mark. */
export const DEFAULT_BUDGET_CLOCK_SKEW_MS: number = 5_000;

/** Default maximum CAS attempts for one atomic budget update. */
export const DEFAULT_BUDGET_RETRIES: number = 32;

/** Maximum unarchived/recent operations retained inline in the state record. */
export const MAX_BUDGET_RECENT_OPS: number = 128;

/** Maximum active rolling-window entries before 1-second conservative compaction. */
export const MAX_BUDGET_WINDOW_ENTRIES: number = 512;

/** Hard upper bound on events/audit entries returned by a single read call. */
export const MAX_BUDGET_AUDIT_LIMIT: number = 1_000;

/** Storage key prefix for durable delegation budget records. */
export const BUDGET_KEY_PREFIX: string = 'budget/v1/';

export type BudgetRejectionCode =
  | 'not_yet_valid'
  | 'expired'
  | 'revoked'
  | 'change_budget_exceeded'
  | 'spend_budget_exceeded'
  | 'rate_window_exceeded'
  | 'operation_conflict'
  | 'clock_skew'
  | 'stale_counter'
  | 'corrupt_state'
  | 'conflict'
  | 'storage_unavailable';

export interface BudgetLimits {
  readonly maxChanges: number;
  readonly maxSpend: number;
  readonly spendUnit: BudgetSpendUnit;
  readonly maxChangesPerHour: number | null;
  readonly rollingWindowMs: number;
  readonly notBeforeMs: number | null;
  readonly notAfterMs: number | null;
}

export interface BudgetCheckpoint {
  readonly seq: number;
  readonly hash: string;
  readonly highWaterTimeMs: number;
  readonly storageVersion: string | null;
}

export interface BudgetEvent {
  readonly seq: number;
  readonly kind: 'consume' | 'release' | 'revoke';
  readonly operationId: string;
  readonly delegationId: string | null;
  readonly at: number;
  readonly changes: number;
  readonly spend: number;
  readonly spendUnit: BudgetSpendUnit;
  readonly actor?: string;
  readonly releasedSeq?: number;
  readonly reservationId?: string;
  readonly recovery?: boolean;
  readonly checkpointHash: string;
}

export interface BudgetAuditEntry {
  readonly id: string;
  readonly at: number;
  readonly kind: 'consume' | 'release' | 'revoke' | 'grant' | 'check';
  readonly outcome: 'allow' | 'deny';
  readonly code?: BudgetRejectionCode;
  readonly reason?: string;
  readonly operationId?: string;
  readonly delegationId?: string | null;
  readonly changes?: number;
  readonly spend?: number;
  readonly checkpointSeq: number;
}

export interface BudgetExpiryInfo {
  readonly notBefore: string | null;
  readonly notAfter: string | null;
  readonly status: 'active' | 'not_yet_valid' | 'expired' | 'unbounded';
  readonly expiresInMs: number | null;
}

export interface BudgetUsageSummary {
  readonly lifetimeChanges: number;
  readonly lifetimeSpend: number;
  readonly windowChanges: number;
}

export interface BudgetAllowance {
  readonly lifetimeChanges: number;
  readonly lifetimeSpend: number;
  readonly windowChanges: number | null;
}

export interface BudgetSnapshot {
  readonly delegationKey: string;
  readonly activeDelegationId: string | null;
  readonly revoked: boolean;
  readonly revokedAt: number | null;
  readonly revokedBy: string | null;
  readonly limits: BudgetLimits;
  readonly expiry: BudgetExpiryInfo;
  readonly used: BudgetUsageSummary;
  readonly remaining: BudgetAllowance;
  readonly eligible: boolean;
  readonly rejectionCode: BudgetRejectionCode | null;
  readonly rejectionReason: string | null;
  readonly checkpoint: BudgetCheckpoint;
}

export interface BudgetAuditReport {
  readonly snapshot: BudgetSnapshot;
  readonly events: readonly BudgetEvent[];
  readonly audit: readonly BudgetAuditEntry[];
  readonly lastRejection: BudgetAuditEntry | null;
  readonly existingOperation?: BudgetEvent | null;
}

export interface ConsumeBudgetInput {
  readonly delegationKey: string;
  readonly delegationId: string;
  readonly operationId: string;
  readonly changes: number;
  readonly spend: number;
  readonly spendUnit: BudgetSpendUnit;
  readonly limits: BudgetLimits;
  /** Resample after storage reads on each conditional write attempt. */
  readonly clock?: () => number;
  readonly now: number;
  readonly maxClockSkewMs?: number;
  readonly maxRetries?: number;
  readonly recordAudit?: boolean;
  /** A cancelled land must not charge an agent after recovery has refunded it. */
  readonly reservation?: {
    readonly id: string;
    readonly isPending: () => Promise<boolean>;
  };
  /**
   * True only when replaying an already-committed pre-THA-116 land outbox:
   * applies lifetime totals idempotently without stamping historical counts
   * into the current rolling window or rejecting on post-commit expiry/caps.
   */
  readonly recovery?: boolean;
}

export type ConsumeBudgetResult =
  | {
      readonly status: 'consumed' | 'duplicate';
      readonly event: BudgetEvent;
      readonly snapshot: BudgetSnapshot;
      readonly retries: number;
    }
  | {
      readonly status: 'rejected';
      readonly code: BudgetRejectionCode;
      readonly reason: string;
      readonly snapshot: BudgetSnapshot | null;
      readonly retries: number;
    };

export type ReleaseBudgetInput = {
  readonly delegationKey: string;
  readonly operationId: string;
  readonly limits: BudgetLimits;
  readonly now: number;
  readonly reason?: string;
  readonly maxClockSkewMs?: number;
  readonly maxRetries?: number;
  readonly recordAudit?: boolean;
} & ({ readonly consumeSeq: number } | { readonly reservationId: string });

export type ReleaseBudgetResult =
  | {
      readonly status: 'released' | 'already_released';
      readonly event: BudgetEvent | null;
      readonly snapshot: BudgetSnapshot;
      readonly retries: number;
    }
  | {
      readonly status: 'not_found';
      readonly snapshot: BudgetSnapshot;
      readonly retries: number;
    }
  | {
      readonly status: 'rejected';
      readonly code: BudgetRejectionCode;
      readonly reason: string;
      readonly retries: number;
    };

export interface RevokeBudgetInput {
  readonly delegationKey: string;
  readonly delegationId: string | null;
  readonly actor: string;
  readonly limits: BudgetLimits;
  readonly now: number;
  readonly maxRetries?: number;
  readonly recordAudit?: boolean;
}

export type RevokeBudgetResult =
  | {
      readonly status: 'revoked' | 'already_revoked';
      readonly event: BudgetEvent | null;
      readonly snapshot: BudgetSnapshot;
      readonly retries: number;
    }
  | {
      readonly status: 'rejected';
      readonly code: BudgetRejectionCode;
      readonly reason: string;
      readonly retries: number;
    };

export interface ReadBudgetInput {
  readonly delegationKey: string;
  readonly delegationId: string | null;
  readonly limits: BudgetLimits;
  readonly now: number;
  readonly maxClockSkewMs?: number;
  /** `0` skips event and audit output. Wider windows may still need archived events. */
  readonly eventsLimit?: number;
  /** When set, also checks for an existing idempotent receipt for this operation ID. */
  readonly operationId?: string;
}

export interface LegacyOperationReceipt {
  readonly operationId: string;
  readonly delegationId: string | null;
  readonly changes: number;
  readonly spend: number;
  readonly at: number;
}

export interface SeedLegacyBudgetInput {
  readonly delegationKey: string;
  readonly delegationId: string | null;
  readonly lifetimeChanges: number;
  readonly lifetimeSpend: number;
  readonly revoked: boolean;
  readonly revokedAt?: number | null;
  readonly revokedBy?: string | null;
  readonly operations?: readonly LegacyOperationReceipt[];
}

export interface RecordBudgetAuditInput {
  readonly delegationKey: string;
  readonly entry: Omit<BudgetAuditEntry, 'id'>;
}

interface BudgetAuthority {
  readonly activeDelegationId: string | null;
  readonly grantSeq: number | null;
  readonly revoked: boolean;
}

/**
 * Portable, backend-neutral contract for atomic, idempotent delegation budget
 * consumption, terminal revocation, and privacy-preserving audit reads.
 */
export interface DelegationBudgetBackend {
  readonly budgetCoordination: ConditionalWriteDomain;
  activateGrant(
    delegationKey: string,
    delegationId: string,
    grantSeq: number
  ): Promise<BudgetCheckpoint | 'conflict' | 'revoked'>;
  readBudgetAuthority(delegationKey: string): Promise<BudgetAuthority>;
  consumeBudget(input: ConsumeBudgetInput): Promise<ConsumeBudgetResult>;
  releaseBudget(input: ReleaseBudgetInput): Promise<ReleaseBudgetResult>;
  revokeBudget(input: RevokeBudgetInput): Promise<RevokeBudgetResult>;
  readBudget(input: ReadBudgetInput): Promise<BudgetAuditReport>;
  seedLegacyBudget(input: SeedLegacyBudgetInput): Promise<void>;
  recordBudgetAudit?(input: RecordBudgetAuditInput): Promise<void>;
}

/** Whether a backend natively exposes the delegation budget contract. */
export function hasDelegationBudget<B extends Backend>(
  backend: B
): backend is B & DelegationBudgetBackend {
  const candidate = backend as Partial<DelegationBudgetBackend>;
  return (
    (candidate.budgetCoordination === 'process' ||
      candidate.budgetCoordination === 'shared') &&
    typeof candidate.activateGrant === 'function' &&
    typeof candidate.readBudgetAuthority === 'function' &&
    typeof candidate.consumeBudget === 'function' &&
    typeof candidate.releaseBudget === 'function' &&
    typeof candidate.revokeBudget === 'function' &&
    typeof candidate.readBudget === 'function' &&
    typeof candidate.seedLegacyBudget === 'function'
  );
}

interface WindowEntry {
  readonly at: number;
  readonly changes: number;
  readonly seq?: number;
}

interface StoredOpReceipt {
  readonly v: 1;
  readonly delegationKey: string;
  readonly event: BudgetEvent;
}

interface StoredBudgetState {
  readonly v: 1;
  readonly delegationKey: string;
  readonly activeDelegationId: string | null;
  /** Position in the delegation log, independent of the usage sequence. */
  readonly grantSeq: number | null;
  readonly seq: number;
  readonly checkpointHash: string;
  readonly baseSeq: number;
  readonly baseHash: string;
  readonly baseChanges: number;
  readonly baseSpend: number;
  readonly baseRevoked: boolean;
  readonly highWaterTimeMs: number;
  readonly revoked: boolean;
  readonly revokedAt: number | null;
  readonly revokedBy: string | null;
  readonly lifetimeChanges: number;
  readonly lifetimeSpend: number;
  readonly windowEntries: readonly WindowEntry[];
  /** Last discarded timestamp, or -1 while the window has all history. */
  readonly windowFloorMs: number;
  readonly recentOps: readonly BudgetEvent[];
  readonly archivedThroughSeq: number;
  readonly hasLegacyOps: boolean;
}

const enc = new TextEncoder();
const HEX_64 = /^[0-9a-f]{64}$/;

function hashHex(domain: string, payload: unknown): string {
  return address(enc.encode(`${domain}\n${JSON.stringify(payload)}`));
}

/** Cover derived window and clock fields as well as immutable archived events. */
function encodeChecked(record: object): Uint8Array {
  return encodeRecord({
    ...record,
    checksum: hashHex('thaddeus.budget.record.v1', record),
  });
}

function decodeChecked(bytes: Uint8Array): unknown {
  const raw = decodeRecord(bytes);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
    return null;
  const { checksum, ...record } = raw as Record<string, unknown>;
  return checksum === hashHex('thaddeus.budget.record.v1', record)
    ? record
    : null;
}

function pad(n: number, width: number): string {
  return String(n).padStart(width, '0');
}

function keyDir(delegationKey: string): string {
  return `${BUDGET_KEY_PREFIX}${hashHex('thaddeus.budget.key.v1', delegationKey).slice(0, 32)}/`;
}

function stateKey(delegationKey: string): string {
  return `${keyDir(delegationKey)}state`;
}

function opKey(delegationKey: string, operationId: string): string {
  return `${keyDir(delegationKey)}op/${hashHex('thaddeus.budget.op.v1', operationId).slice(0, 32)}`;
}

function logKey(delegationKey: string, seq: number): string {
  return `${keyDir(delegationKey)}log/${pad(seq, 12)}`;
}

function auditPrefix(delegationKey: string): string {
  return `${keyDir(delegationKey)}audit/`;
}

function genesisHash(
  delegationKey: string,
  changes: number,
  spend: number,
  revoked: boolean
): string {
  return hashHex('thaddeus.budget.genesis.v1', [
    delegationKey,
    changes,
    spend,
    revoked,
  ]);
}

function nextCheckpointHash(
  prevHash: string,
  seq: number,
  kind: 'consume' | 'release' | 'revoke',
  operationId: string,
  delegationId: string | null,
  at: number,
  changes: number,
  spend: number,
  lifetimeChanges: number,
  lifetimeSpend: number,
  revoked: boolean,
  releasedSeq?: number,
  reservationId?: string,
  recovery?: boolean
): string {
  const payload: unknown[] = [
    prevHash,
    seq,
    kind,
    operationId,
    delegationId,
    at,
    changes,
    spend,
    lifetimeChanges,
    lifetimeSpend,
    revoked,
  ];
  if (kind === 'release') {
    payload.push(releasedSeq ?? null);
  }
  if (reservationId !== undefined || recovery === true) {
    payload.push(reservationId ?? null, recovery === true);
  }
  return hashHex('thaddeus.budget.checkpoint.v1', payload);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function assertNonEmpty(name: string, value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
}

function assertLimits(limits: BudgetLimits): void {
  if (limits === null || typeof limits !== 'object') {
    throw new TypeError('limits must be an object');
  }
  if (!isNonNegativeInt(limits.maxChanges)) {
    throw new TypeError('limits.maxChanges must be a non-negative integer');
  }
  if (!isNonNegativeFinite(limits.maxSpend)) {
    throw new TypeError('limits.maxSpend must be a non-negative finite number');
  }
  if (limits.spendUnit !== BUDGET_SPEND_UNIT) {
    throw new TypeError("limits.spendUnit must be 'land'");
  }
  if (
    limits.maxChangesPerHour !== null &&
    !isNonNegativeInt(limits.maxChangesPerHour)
  ) {
    throw new TypeError(
      'limits.maxChangesPerHour must be a non-negative integer or null'
    );
  }
  if (
    !Number.isSafeInteger(limits.rollingWindowMs) ||
    limits.rollingWindowMs <= 0
  ) {
    throw new TypeError('limits.rollingWindowMs must be a positive integer');
  }
  if (limits.notBeforeMs !== null && !isNonNegativeInt(limits.notBeforeMs)) {
    throw new TypeError(
      'limits.notBeforeMs must be a non-negative integer or null'
    );
  }
  if (limits.notAfterMs !== null && !isNonNegativeInt(limits.notAfterMs)) {
    throw new TypeError(
      'limits.notAfterMs must be a non-negative integer or null'
    );
  }
  if (
    limits.notBeforeMs !== null &&
    limits.notAfterMs !== null &&
    limits.notBeforeMs >= limits.notAfterMs
  ) {
    throw new TypeError('limits.notBeforeMs must be before limits.notAfterMs');
  }
}

function assertClock(now: number): void {
  if (!isNonNegativeInt(now)) {
    throw new TypeError('now must be a non-negative integer in ms');
  }
}

function assertClockSkew(value: number): void {
  if (!isNonNegativeInt(value)) {
    throw new RangeError('maxClockSkewMs must be a non-negative integer');
  }
}

function assertRetries(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > 256) {
    throw new RangeError('maxRetries must be an integer between 1 and 256');
  }
}

function emptyState(
  delegationKey: string,
  delegationId: string | null,
  seededChanges = 0,
  seededSpend = 0,
  seededRevoked = false,
  revokedAt: number | null = null,
  revokedBy: string | null = null,
  hasLegacyOps = false
): StoredBudgetState {
  const hash = genesisHash(
    delegationKey,
    seededChanges,
    seededSpend,
    seededRevoked
  );
  return {
    v: 1,
    delegationKey,
    activeDelegationId: delegationId,
    grantSeq: null,
    seq: 0,
    checkpointHash: hash,
    baseSeq: 0,
    baseHash: hash,
    baseChanges: seededChanges,
    baseSpend: seededSpend,
    baseRevoked: seededRevoked,
    highWaterTimeMs: revokedAt ?? 0,
    revoked: seededRevoked,
    revokedAt,
    revokedBy,
    lifetimeChanges: seededChanges,
    lifetimeSpend: seededSpend,
    windowEntries: [],
    windowFloorMs: -1,
    recentOps: [],
    archivedThroughSeq: 0,
    hasLegacyOps,
  };
}

function validateBudgetEvent(raw: unknown): BudgetEvent | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
    return null;
  const e = raw as Record<string, unknown>;
  if (
    !isNonNegativeInt(e.seq) ||
    (e.kind !== 'consume' && e.kind !== 'release' && e.kind !== 'revoke') ||
    typeof e.operationId !== 'string' ||
    e.operationId.length === 0 ||
    (e.delegationId !== null && typeof e.delegationId !== 'string') ||
    !isNonNegativeInt(e.at) ||
    !isNonNegativeInt(e.changes) ||
    !isNonNegativeFinite(e.spend) ||
    e.spendUnit !== BUDGET_SPEND_UNIT ||
    (e.actor !== undefined && typeof e.actor !== 'string') ||
    (e.reservationId !== undefined && typeof e.reservationId !== 'string') ||
    (e.recovery !== undefined && typeof e.recovery !== 'boolean') ||
    typeof e.checkpointHash !== 'string' ||
    !HEX_64.test(e.checkpointHash)
  ) {
    return null;
  }
  if (e.kind === 'release') {
    if (
      !isNonNegativeInt(e.releasedSeq) ||
      e.releasedSeq < 1 ||
      e.releasedSeq >= e.seq
    ) {
      return null;
    }
  } else if (e.releasedSeq !== undefined) {
    return null;
  }
  return {
    seq: e.seq,
    kind: e.kind,
    operationId: e.operationId,
    delegationId: e.delegationId,
    at: e.at,
    changes: e.changes,
    spend: e.spend,
    spendUnit: e.spendUnit,
    ...(e.actor === undefined ? {} : { actor: e.actor }),
    ...(e.releasedSeq === undefined ? {} : { releasedSeq: e.releasedSeq }),
    ...(e.reservationId === undefined
      ? {}
      : { reservationId: e.reservationId }),
    ...(e.recovery === undefined ? {} : { recovery: e.recovery }),
    checkpointHash: e.checkpointHash,
  };
}

/**
 * Decodes and cryptographically verifies a stored budget state record,
 * replaying its checkpoint hash chain from `baseHash` through `recentOps`.
 * Returns `null` on any corruption or counter tampering so callers fail closed.
 */
function parseAndVerifyState(
  bytes: Uint8Array,
  expectedDelegationKey: string
): StoredBudgetState | null {
  let raw: unknown;
  try {
    raw = decodeChecked(bytes);
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
    return null;
  const s = raw as Record<string, unknown>;
  if (
    s.v !== 1 ||
    s.delegationKey !== expectedDelegationKey ||
    (s.activeDelegationId !== null &&
      typeof s.activeDelegationId !== 'string') ||
    (s.grantSeq !== null &&
      (!isNonNegativeInt(s.grantSeq) || !s.activeDelegationId)) ||
    !isNonNegativeInt(s.seq) ||
    typeof s.checkpointHash !== 'string' ||
    !HEX_64.test(s.checkpointHash) ||
    !isNonNegativeInt(s.baseSeq) ||
    s.baseSeq > s.seq ||
    typeof s.baseHash !== 'string' ||
    !HEX_64.test(s.baseHash) ||
    !isNonNegativeInt(s.baseChanges) ||
    !isNonNegativeFinite(s.baseSpend) ||
    typeof s.baseRevoked !== 'boolean' ||
    !isNonNegativeInt(s.highWaterTimeMs) ||
    typeof s.revoked !== 'boolean' ||
    (s.revokedAt !== null && !isNonNegativeInt(s.revokedAt)) ||
    (s.revokedBy !== null && typeof s.revokedBy !== 'string') ||
    !isNonNegativeInt(s.lifetimeChanges) ||
    !isNonNegativeFinite(s.lifetimeSpend) ||
    !isNonNegativeInt(s.archivedThroughSeq) ||
    s.archivedThroughSeq > s.seq ||
    typeof s.hasLegacyOps !== 'boolean' ||
    (s.windowFloorMs !== -1 && !isNonNegativeInt(s.windowFloorMs)) ||
    !Array.isArray(s.windowEntries) ||
    !Array.isArray(s.recentOps)
  ) {
    return null;
  }

  const windowEntries: WindowEntry[] = [];
  for (const item of s.windowEntries) {
    if (item === null || typeof item !== 'object' || Array.isArray(item))
      return null;
    const w = item as Record<string, unknown>;
    if (
      !isNonNegativeInt(w.at) ||
      !isNonNegativeInt(w.changes) ||
      (w.seq !== undefined && (!isNonNegativeInt(w.seq) || w.seq < 1))
    ) {
      return null;
    }
    windowEntries.push({
      at: w.at,
      changes: w.changes,
      ...(w.seq === undefined ? {} : { seq: w.seq }),
    });
  }

  const recentOps: BudgetEvent[] = [];
  for (const item of s.recentOps) {
    const event = validateBudgetEvent(item);
    if (event === null) return null;
    recentOps.push(event);
  }

  if (recentOps.length !== s.seq - s.baseSeq) return null;

  if (s.baseSeq === 0) {
    const expectedGenesis = genesisHash(
      expectedDelegationKey,
      s.baseChanges,
      s.baseSpend,
      s.baseRevoked
    );
    if (s.baseHash !== expectedGenesis) return null;
  }

  // Recompute the hash chain across recentOps to catch tampered totals or flags.
  let hash = s.baseHash;
  let changes = s.baseChanges;
  let spend = s.baseSpend;
  let revoked = s.baseRevoked;
  let seq = s.baseSeq;
  for (const event of recentOps) {
    seq += 1;
    if (event.seq !== seq) return null;
    if (event.kind === 'consume') {
      changes += event.changes;
      spend += event.spend;
    } else if (event.kind === 'release') {
      changes -= event.changes;
      spend -= event.spend;
      if (changes < 0 || spend < 0) return null;
    } else {
      revoked = true;
    }
    hash = nextCheckpointHash(
      hash,
      event.seq,
      event.kind,
      event.operationId,
      event.delegationId,
      event.at,
      event.changes,
      event.spend,
      changes,
      spend,
      revoked,
      event.releasedSeq,
      event.reservationId,
      event.recovery
    );
    if (event.checkpointHash !== hash) return null;
  }

  if (
    hash !== s.checkpointHash ||
    changes !== s.lifetimeChanges ||
    spend !== s.lifetimeSpend ||
    revoked !== s.revoked
  ) {
    return null;
  }

  return {
    v: 1,
    delegationKey: expectedDelegationKey,
    activeDelegationId: s.activeDelegationId,
    grantSeq: s.grantSeq,
    seq: s.seq,
    checkpointHash: s.checkpointHash,
    baseSeq: s.baseSeq,
    baseHash: s.baseHash,
    baseChanges: s.baseChanges,
    baseSpend: s.baseSpend,
    baseRevoked: s.baseRevoked,
    highWaterTimeMs: s.highWaterTimeMs,
    revoked: s.revoked,
    revokedAt: s.revokedAt,
    revokedBy: s.revokedBy,
    lifetimeChanges: s.lifetimeChanges,
    lifetimeSpend: s.lifetimeSpend,
    windowEntries,
    windowFloorMs: s.windowFloorMs,
    recentOps,
    archivedThroughSeq: s.archivedThroughSeq,
    hasLegacyOps: s.hasLegacyOps,
  };
}

function compactWindowEntries(entries: readonly WindowEntry[]): WindowEntry[] {
  if (entries.length <= MAX_BUDGET_WINDOW_ENTRIES) return [...entries];
  // Conservative 1-second bucketing: keep the latest timestamp in each second
  // so compacted entries never expire earlier than any individual operation.
  const buckets = new Map<number, { at: number; changes: number }>();
  for (const entry of entries) {
    const sec = Math.floor(entry.at / 1_000);
    const prev = buckets.get(sec);
    if (prev === undefined) {
      buckets.set(sec, { at: entry.at, changes: entry.changes });
    } else {
      prev.at = Math.max(prev.at, entry.at);
      prev.changes += entry.changes;
    }
  }
  return [...buckets.values()].sort((a, b) => a.at - b.at);
}

function pruneWindow(
  entries: readonly WindowEntry[],
  pruneNow: number,
  rollingWindowMs: number
): WindowEntry[] {
  const cutoff = pruneNow - rollingWindowMs;
  const live = entries.filter((entry) => entry.at > cutoff);
  return compactWindowEntries(live);
}

function retainWindow(
  entries: readonly WindowEntry[],
  pruneNow: number,
  retainSpanMs: number
): { entries: WindowEntry[]; prunedCutoff: number } {
  const cutoff = pruneNow - retainSpanMs;
  const kept = entries.filter((entry) => entry.at > cutoff);
  const dropped = kept.length < entries.length;
  return {
    entries: compactWindowEntries(kept),
    prunedCutoff: dropped ? cutoff : -1,
  };
}

/** Removes a released consumption event's contribution from retained window entries. */
function removeFromWindow(
  entries: readonly WindowEntry[],
  target: BudgetEvent
): WindowEntry[] {
  if (target.changes <= 0 || target.recovery === true) return [...entries];
  const bySeq = entries.findIndex((entry) => entry.seq === target.seq);
  if (bySeq !== -1) {
    return [...entries.slice(0, bySeq), ...entries.slice(bySeq + 1)];
  }
  // Fallback for legacy/compacted 1-second buckets without individual `seq`.
  const targetSec = Math.floor(target.at / 1_000);
  let idx = entries.findIndex(
    (entry) => entry.seq === undefined && entry.at === target.at
  );
  if (idx === -1) {
    idx = entries.findIndex(
      (entry) =>
        entry.seq === undefined && Math.floor(entry.at / 1_000) === targetSec
    );
  }
  if (idx === -1) return [...entries];
  const entry = entries[idx];
  if (entry === undefined) return [...entries];
  const remaining = entry.changes - target.changes;
  if (remaining <= 0) {
    return [...entries.slice(0, idx), ...entries.slice(idx + 1)];
  }
  const updated: WindowEntry = { at: entry.at, changes: remaining };
  return [...entries.slice(0, idx), updated, ...entries.slice(idx + 1)];
}

function sumWindow(entries: readonly WindowEntry[]): number {
  let total = 0;
  for (const entry of entries) total += entry.changes;
  return total;
}

function computeExpiry(
  limits: BudgetLimits,
  localNow: number,
  effectiveNow: number
): BudgetExpiryInfo {
  const notBefore =
    limits.notBeforeMs === null
      ? null
      : new Date(limits.notBeforeMs).toISOString();
  const notAfter =
    limits.notAfterMs === null
      ? null
      : new Date(limits.notAfterMs).toISOString();
  if (limits.notBeforeMs !== null && localNow < limits.notBeforeMs) {
    return {
      notBefore,
      notAfter,
      status: 'not_yet_valid',
      expiresInMs:
        limits.notAfterMs === null ? null : limits.notAfterMs - localNow,
    };
  }
  if (limits.notAfterMs !== null && effectiveNow >= limits.notAfterMs) {
    return {
      notBefore,
      notAfter,
      status: 'expired',
      expiresInMs: 0,
    };
  }
  if (limits.notAfterMs !== null) {
    return {
      notBefore,
      notAfter,
      status: 'active',
      expiresInMs: Math.max(0, limits.notAfterMs - effectiveNow),
    };
  }
  if (limits.notBeforeMs !== null) {
    return {
      notBefore,
      notAfter,
      status: 'active',
      expiresInMs: null,
    };
  }
  return {
    notBefore: null,
    notAfter: null,
    status: 'unbounded',
    expiresInMs: null,
  };
}

function buildSnapshot(
  state: StoredBudgetState,
  limits: BudgetLimits,
  localNow: number,
  maxClockSkewMs: number,
  storageVersion: string | null,
  activeDelegationIdOverride?: string | null,
  windowEntriesOverride?: readonly WindowEntry[]
): BudgetSnapshot {
  const skewLag = state.highWaterTimeMs - localNow;
  const clockSkewExceeded = skewLag > maxClockSkewMs;
  const effectiveNow = Math.max(localNow, state.highWaterTimeMs);
  const liveWindow = pruneWindow(
    windowEntriesOverride ?? state.windowEntries,
    localNow,
    limits.rollingWindowMs
  );
  const windowChanges = sumWindow(liveWindow);
  const expiry = computeExpiry(limits, localNow, effectiveNow);
  const remainingLifetimeChanges = Math.max(
    0,
    limits.maxChanges - state.lifetimeChanges
  );
  const remainingLifetimeSpend = Math.max(
    0,
    limits.maxSpend - state.lifetimeSpend
  );
  const remainingWindowChanges =
    limits.maxChangesPerHour === null
      ? null
      : Math.max(0, limits.maxChangesPerHour - windowChanges);

  let rejectionCode: BudgetRejectionCode | null = null;
  let rejectionReason: string | null = null;
  if (state.revoked) {
    rejectionCode = 'revoked';
    rejectionReason = `agent ${state.delegationKey} is revoked`;
  } else if (clockSkewExceeded) {
    rejectionCode = 'clock_skew';
    rejectionReason = `server clock regressed past authoritative budget checkpoint for agent ${state.delegationKey}`;
  } else if (expiry.status === 'not_yet_valid') {
    rejectionCode = 'not_yet_valid';
    rejectionReason = `delegation for agent ${state.delegationKey} is not valid until ${expiry.notBefore}`;
  } else if (expiry.status === 'expired') {
    rejectionCode = 'expired';
    rejectionReason = `delegation for agent ${state.delegationKey} expired at ${expiry.notAfter}`;
  } else if (remainingLifetimeChanges <= 0) {
    rejectionCode = 'change_budget_exceeded';
    rejectionReason = `agent ${state.delegationKey} is over its change budget`;
  } else if (remainingWindowChanges !== null && remainingWindowChanges <= 0) {
    rejectionCode = 'rate_window_exceeded';
    rejectionReason = `agent ${state.delegationKey} is over its hourly rate window`;
  } else if (remainingLifetimeSpend < 1) {
    rejectionCode = 'spend_budget_exceeded';
    rejectionReason = `agent ${state.delegationKey} is over its spend budget`;
  }

  return {
    delegationKey: state.delegationKey,
    activeDelegationId:
      activeDelegationIdOverride !== undefined
        ? activeDelegationIdOverride
        : state.activeDelegationId,
    revoked: state.revoked,
    revokedAt: state.revokedAt,
    revokedBy: state.revokedBy,
    limits,
    expiry,
    used: {
      lifetimeChanges: state.lifetimeChanges,
      lifetimeSpend: state.lifetimeSpend,
      windowChanges,
    },
    remaining: {
      lifetimeChanges: remainingLifetimeChanges,
      lifetimeSpend: remainingLifetimeSpend,
      windowChanges: remainingWindowChanges,
    },
    eligible: rejectionCode === null,
    rejectionCode,
    rejectionReason,
    checkpoint: {
      seq: state.seq,
      hash: state.checkpointHash,
      highWaterTimeMs: state.highWaterTimeMs,
      storageVersion,
    },
  };
}

function sameCharge(
  existing: BudgetEvent,
  delegationId: string,
  changes: number,
  spend: number,
  spendUnit: BudgetSpendUnit,
  recovery = false
): boolean {
  return (
    existing.kind === 'consume' &&
    (recovery ||
      existing.delegationId === null ||
      existing.delegationId === delegationId) &&
    existing.changes === changes &&
    existing.spend === spend &&
    existing.spendUnit === spendUnit
  );
}

function randomTag(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export interface ConditionalBudgetStoreOptions {
  readonly defaultClockSkewMs?: number;
  readonly defaultMaxRetries?: number;
}

/**
 * Portable, multi-node-safe delegation budget store layered on any
 * `ConditionalBackend` using single-key `putIf` state records and immutable
 * `putIfAbsent` receipts, sequential event logs, and audit entries.
 */
export class ConditionalBudgetStore implements DelegationBudgetBackend {
  /** A basic reader must not treat a migrated delegate as a legacy grant. */
  static async hasState(
    backend: Backend,
    delegationKey: string
  ): Promise<boolean> {
    return (await backend.get(stateKey(delegationKey))) !== undefined;
  }

  readonly budgetCoordination: ConditionalWriteDomain;
  readonly #backend: Backend & ConditionalBackend;
  readonly #defaultClockSkewMs: number;
  readonly #defaultMaxRetries: number;
  readonly #instance: string = randomTag();
  readonly #observed: Map<string, { seq: number; hash: string }> = new Map();
  readonly #flushedThroughSeq: Map<string, number> = new Map();
  #auditSeq = 0;

  constructor(
    backend: Backend & ConditionalBackend,
    options: ConditionalBudgetStoreOptions = {}
  ) {
    if (!hasConditionalWrites(backend)) {
      throw new TypeError(
        'delegation budget accounting requires a backend with conditional writes'
      );
    }
    const skew = options.defaultClockSkewMs ?? DEFAULT_BUDGET_CLOCK_SKEW_MS;
    const retries = options.defaultMaxRetries ?? DEFAULT_BUDGET_RETRIES;
    assertClockSkew(skew);
    assertRetries(retries);
    this.#backend = backend;
    this.budgetCoordination = backend.conditionalWrites;
    this.#defaultClockSkewMs = skew;
    this.#defaultMaxRetries = retries;
  }

  async #readState(delegationKey: string) {
    const observed = this.#observed.get(delegationKey);
    const current = await this.#backend.getVersioned(stateKey(delegationKey));
    const loaded = this.#decodeAndCheckMonotonic(
      delegationKey,
      current,
      observed
    );
    if ('error' in loaded)
      throw new BudgetStateError(loaded.error, loaded.reason);
    return loaded;
  }

  /** Listings only need verified authority. A wider grant may need many log reads for usage. */
  async readBudgetAuthority(delegationKey: string): Promise<BudgetAuthority> {
    const { state } = await this.#readState(delegationKey);
    return {
      activeDelegationId: state.activeDelegationId,
      grantSeq: state.grantSeq,
      revoked: state.revoked,
    };
  }

  /** Fence older grants and in-flight charges on the same conditional record. */
  async activateGrant(
    delegationKey: string,
    delegationId: string,
    grantSeq: number
  ): Promise<BudgetCheckpoint | 'conflict' | 'revoked'> {
    assertNonEmpty('delegationKey', delegationKey);
    assertNonEmpty('delegationId', delegationId);
    if (!isNonNegativeInt(grantSeq))
      throw new TypeError('invalid grant sequence');
    for (let attempt = 0; attempt < this.#defaultMaxRetries; attempt++) {
      const { state, expected } = await this.#readState(delegationKey);
      if (state.revoked) return 'revoked';
      if (
        state.grantSeq !== null &&
        (state.grantSeq > grantSeq ||
          (state.grantSeq === grantSeq &&
            state.activeDelegationId !== delegationId))
      )
        return 'conflict';
      const write = await this.#backend.putIf(
        stateKey(delegationKey),
        encodeChecked({ ...state, activeDelegationId: delegationId, grantSeq }),
        expected
      );
      if (write.status === 'conflict') continue;
      this.#noteObserved(delegationKey, state.seq, state.checkpointHash);
      return {
        seq: state.seq,
        hash: state.checkpointHash,
        highWaterTimeMs: state.highWaterTimeMs,
        storageVersion: write.version,
      };
    }
    return 'conflict';
  }

  async consumeBudget(input: ConsumeBudgetInput): Promise<ConsumeBudgetResult> {
    assertNonEmpty('delegationKey', input.delegationKey);
    assertNonEmpty('delegationId', input.delegationId);
    assertNonEmpty('operationId', input.operationId);
    if (!isNonNegativeInt(input.changes)) {
      throw new TypeError('changes must be a non-negative integer');
    }
    if (!isNonNegativeFinite(input.spend)) {
      throw new TypeError('spend must be a non-negative finite number');
    }
    if (input.spendUnit !== BUDGET_SPEND_UNIT) {
      throw new TypeError("spendUnit must be 'land'");
    }
    assertLimits(input.limits);
    assertClock(input.now);
    const maxClockSkewMs = input.maxClockSkewMs ?? this.#defaultClockSkewMs;
    const maxRetries = input.maxRetries ?? this.#defaultMaxRetries;
    assertClockSkew(maxClockSkewMs);
    assertRetries(maxRetries);
    const shouldAudit = input.recordAudit !== false;
    const key = stateKey(input.delegationKey);

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      const observedBeforeRead = this.#observed.get(input.delegationKey);
      let versioned: VersionedValue | undefined;
      try {
        versioned = await this.#backend.getVersioned(key);
      } catch {
        return {
          status: 'rejected',
          code: 'storage_unavailable',
          reason: `budget storage is unavailable for agent ${input.delegationKey}`,
          snapshot: null,
          retries: attempt,
        };
      }

      const loaded = this.#decodeAndCheckMonotonic(
        input.delegationKey,
        versioned,
        observedBeforeRead
      );
      if ('error' in loaded) {
        if (shouldAudit) {
          await this.#writeAudit(input.delegationKey, {
            at: input.now,
            kind: 'consume',
            outcome: 'deny',
            code: loaded.error,
            reason: loaded.reason,
            operationId: input.operationId,
            delegationId: input.delegationId,
            changes: input.changes,
            spend: input.spend,
            checkpointSeq: this.#observed.get(input.delegationKey)?.seq ?? 0,
          });
        }
        return {
          status: 'rejected',
          code: loaded.error,
          reason: loaded.reason,
          snapshot: null,
          retries: attempt,
        };
      }
      const { state, expected, version } = loaded;

      let now = input.clock?.() ?? input.now;
      assertClock(now);
      // If a replacement delegation widened rollingWindowMs past previously
      // pruned entries, reconstruct the missing trailing history from durable logs.
      const resolvedWindow = await this.#resolveWindowEntries(
        state,
        now,
        input.limits.rollingWindowMs
      );
      if ('error' in resolvedWindow) {
        return {
          status: 'rejected',
          code: resolvedWindow.error,
          reason: resolvedWindow.reason,
          snapshot: null,
          retries: attempt,
        };
      }
      const snapshotForDecision = () =>
        buildSnapshot(
          state,
          input.limits,
          now,
          maxClockSkewMs,
          version,
          undefined,
          resolvedWindow.entries
        );

      // Idempotency check runs before limit checks so a retry of the final
      // permitted operation returns its original receipt without double-charging.
      const existing = await this.#findExistingOperation(
        state,
        input.operationId
      );
      if (existing === 'unavailable') {
        return {
          status: 'rejected',
          code: 'storage_unavailable',
          reason: `budget receipt lookup failed for agent ${input.delegationKey}`,
          snapshot: null,
          retries: attempt,
        };
      }
      if (existing === 'corrupt') {
        return {
          status: 'rejected',
          code: 'corrupt_state',
          reason: `stored budget receipt is corrupt for agent ${input.delegationKey}`,
          snapshot: null,
          retries: attempt,
        };
      }
      if (existing !== null) {
        const snapshot = snapshotForDecision();
        if (
          !sameCharge(
            existing,
            input.delegationId,
            input.changes,
            input.spend,
            input.spendUnit,
            input.recovery
          )
        ) {
          const reason = `operation ${input.operationId} was already charged with different budget values`;
          if (shouldAudit) {
            await this.#writeAudit(input.delegationKey, {
              at: now,
              kind: 'consume',
              outcome: 'deny',
              code: 'operation_conflict',
              reason,
              operationId: input.operationId,
              delegationId: input.delegationId,
              changes: input.changes,
              spend: input.spend,
              checkpointSeq: state.seq,
            });
          }
          return {
            status: 'rejected',
            code: 'operation_conflict',
            reason,
            snapshot,
            retries: attempt,
          };
        }
        await this.#flushUnarchived(state);
        return {
          status: 'duplicate',
          event: existing,
          snapshot,
          retries: attempt,
        };
      }

      // Fail closed on revocation, excessive clock rollback, validity window, and caps.
      const deny = async (
        code: BudgetRejectionCode,
        reason: string
      ): Promise<ConsumeBudgetResult> => {
        const snapshot = snapshotForDecision();
        if (shouldAudit) {
          await this.#writeAudit(input.delegationKey, {
            at: now,
            kind: 'consume',
            outcome: 'deny',
            code,
            reason,
            operationId: input.operationId,
            delegationId: input.delegationId,
            changes: input.changes,
            spend: input.spend,
            checkpointSeq: state.seq,
          });
        }
        return {
          status: 'rejected',
          code,
          reason,
          snapshot,
          retries: attempt,
        };
      };

      const archived = await this.#archive(state);
      if (archived === null)
        return deny('storage_unavailable', 'failed to archive budget receipts');

      // Recovery changes the budget version after cancelling the outbox. A
      // racing write must either lose its CAS or observe the cancellation.
      if (
        input.reservation !== undefined &&
        !(await input.reservation.isPending())
      ) {
        return deny('conflict', 'land reservation was cancelled');
      }
      now = input.clock?.() ?? input.now;
      assertClock(now);
      if (
        resolvedWindow.floorMs >= 0 &&
        resolvedWindow.floorMs > now - input.limits.rollingWindowMs
      )
        return deny('clock_skew', 'clock regressed during budget reservation');
      const isRecovery = input.recovery === true;
      if (!isRecovery) {
        if (state.revoked) {
          return deny('revoked', `agent ${input.delegationKey} is revoked`);
        }

        if (
          state.grantSeq !== null &&
          state.activeDelegationId !== input.delegationId
        )
          return deny(
            'conflict',
            'delegation changed during budget reservation'
          );

        const skewLag = state.highWaterTimeMs - now;
        if (skewLag > maxClockSkewMs) {
          return deny(
            'clock_skew',
            `server clock regressed past authoritative budget checkpoint for agent ${input.delegationKey}`
          );
        }
      }

      const effectiveNow = Math.max(now, state.highWaterTimeMs);
      if (!isRecovery) {
        if (
          input.limits.notBeforeMs !== null &&
          now < input.limits.notBeforeMs
        ) {
          return deny(
            'not_yet_valid',
            `delegation for agent ${input.delegationKey} is not valid until ${new Date(input.limits.notBeforeMs).toISOString()}`
          );
        }
        if (
          input.limits.notAfterMs !== null &&
          effectiveNow >= input.limits.notAfterMs
        ) {
          return deny(
            'expired',
            `delegation for agent ${input.delegationKey} expired at ${new Date(input.limits.notAfterMs).toISOString()}`
          );
        }
      }

      const liveWindow = pruneWindow(
        resolvedWindow.entries,
        now,
        input.limits.rollingWindowMs
      );
      const windowChanges = sumWindow(liveWindow);

      if (!isRecovery) {
        if (state.lifetimeChanges + input.changes > input.limits.maxChanges) {
          return deny(
            'change_budget_exceeded',
            `agent ${input.delegationKey} is over its change budget`
          );
        }
        if (
          input.limits.maxChangesPerHour !== null &&
          windowChanges + input.changes > input.limits.maxChangesPerHour
        ) {
          return deny(
            'rate_window_exceeded',
            `agent ${input.delegationKey} is over its hourly rate window`
          );
        }
        if (state.lifetimeSpend + input.spend > input.limits.maxSpend) {
          return deny(
            'spend_budget_exceeded',
            `agent ${input.delegationKey} is over its spend budget`
          );
        }
      }

      const nextSeq = state.seq + 1;
      const nextLifetimeChanges = state.lifetimeChanges + input.changes;
      const nextLifetimeSpend = state.lifetimeSpend + input.spend;
      const checkpointHash = nextCheckpointHash(
        state.checkpointHash,
        nextSeq,
        'consume',
        input.operationId,
        input.delegationId,
        effectiveNow,
        input.changes,
        input.spend,
        nextLifetimeChanges,
        nextLifetimeSpend,
        state.revoked,
        undefined,
        input.reservation?.id,
        isRecovery
      );
      const event: BudgetEvent = {
        seq: nextSeq,
        kind: 'consume',
        operationId: input.operationId,
        delegationId: input.delegationId,
        at: effectiveNow,
        changes: input.changes,
        spend: input.spend,
        spendUnit: input.spendUnit,
        ...(input.reservation === undefined
          ? {}
          : { reservationId: input.reservation.id }),
        ...(isRecovery ? { recovery: true } : {}),
        checkpointHash,
      };
      const retainSpanMs = Math.max(
        input.limits.rollingWindowMs,
        DEFAULT_BUDGET_WINDOW_MS
      );
      const candidateWindow =
        !isRecovery && input.changes > 0
          ? [
              ...resolvedWindow.entries,
              { at: effectiveNow, changes: input.changes, seq: nextSeq },
            ]
          : resolvedWindow.entries;
      const retained = retainWindow(candidateWindow, now, retainSpanMs);
      const nextWindowFloorMs = Math.max(
        resolvedWindow.floorMs,
        retained.prunedCutoff
      );

      const nextState: StoredBudgetState = {
        ...archived,
        activeDelegationId:
          state.grantSeq === null
            ? input.delegationId
            : state.activeDelegationId,
        seq: nextSeq,
        checkpointHash,
        highWaterTimeMs: effectiveNow,
        lifetimeChanges: nextLifetimeChanges,
        lifetimeSpend: nextLifetimeSpend,
        windowEntries: retained.entries,
        windowFloorMs: nextWindowFloorMs,
        recentOps: [...archived.recentOps, event],
      };

      try {
        const write = await this.#backend.putIf(
          key,
          encodeChecked(nextState),
          expected
        );
        if (write.status === 'conflict') continue;
        this.#noteObserved(input.delegationKey, nextSeq, checkpointHash);
        await this.#flushUnarchived(nextState);
        if (shouldAudit) {
          await this.#writeAudit(input.delegationKey, {
            at: effectiveNow,
            kind: 'consume',
            outcome: 'allow',
            operationId: input.operationId,
            delegationId: input.delegationId,
            changes: input.changes,
            spend: input.spend,
            checkpointSeq: nextSeq,
          });
        }
        return {
          status: 'consumed',
          event,
          snapshot: buildSnapshot(
            nextState,
            input.limits,
            now,
            maxClockSkewMs,
            write.version
          ),
          retries: attempt,
        };
      } catch (error) {
        if (error instanceof BackendError && error.code === 'unavailable') {
          return {
            status: 'rejected',
            code: 'storage_unavailable',
            reason: `budget storage is unavailable for agent ${input.delegationKey}`,
            snapshot: null,
            retries: attempt,
          };
        }
        // Unknown write outcome: read state back to see whether our operation
        // actually committed before the reply was lost.
        const recovered = await this.#recoverUnknownConsume(
          { ...input, now },
          maxClockSkewMs,
          attempt
        );
        if (recovered !== null) return recovered;
        return {
          status: 'rejected',
          code: 'storage_unavailable',
          reason: `budget write outcome is unknown for agent ${input.delegationKey}`,
          snapshot: null,
          retries: attempt,
        };
      }
    }

    const reason = `budget state for agent ${input.delegationKey} kept contending; retry`;
    if (shouldAudit) {
      await this.#writeAudit(input.delegationKey, {
        at: input.now,
        kind: 'consume',
        outcome: 'deny',
        code: 'conflict',
        reason,
        operationId: input.operationId,
        delegationId: input.delegationId,
        changes: input.changes,
        spend: input.spend,
        checkpointSeq: this.#observed.get(input.delegationKey)?.seq ?? 0,
      });
    }
    return {
      status: 'rejected',
      code: 'conflict',
      reason,
      snapshot: null,
      retries: maxRetries,
    };
  }

  /** Flush receipts before folding older events into the checkpoint. */
  async #archive(state: StoredBudgetState): Promise<StoredBudgetState | null> {
    if (state.recentOps.length < MAX_BUDGET_RECENT_OPS) return state;
    let baseSeq = state.baseSeq;
    let baseHash = state.baseHash;
    let baseChanges = state.baseChanges;
    let baseSpend = state.baseSpend;
    let baseRevoked = state.baseRevoked;
    const keptRecent = state.recentOps;
    const flushed = await this.#flushEventsStrict(
      state.delegationKey,
      keptRecent
    );
    if (!flushed) {
      return null;
    }
    const archivedThroughSeq = state.seq;
    const evictCount =
      keptRecent.length - Math.floor(MAX_BUDGET_RECENT_OPS / 2);
    for (let i = 0; i < evictCount; i++) {
      const evicted = keptRecent[i];
      if (evicted === undefined) break;
      baseSeq = evicted.seq;
      baseHash = evicted.checkpointHash;
      if (evicted.kind === 'consume') {
        baseChanges += evicted.changes;
        baseSpend += evicted.spend;
      } else if (evicted.kind === 'release') {
        baseChanges -= evicted.changes;
        baseSpend -= evicted.spend;
      } else {
        baseRevoked = true;
      }
    }

    return {
      ...state,
      baseSeq,
      baseHash,
      baseChanges,
      baseSpend,
      baseRevoked,
      archivedThroughSeq,
      recentOps: keptRecent.slice(evictCount),
    };
  }

  /**
   * Atomically and idempotently releases a prior consumption whose land failed
   * before committing its signed head, keyed by `(delegationKey, operationId,
   * consumeSeq)`. Never double-refunds or allows counters to go negative.
   */
  async releaseBudget(input: ReleaseBudgetInput): Promise<ReleaseBudgetResult> {
    assertNonEmpty('delegationKey', input.delegationKey);
    assertNonEmpty('operationId', input.operationId);
    if (
      'consumeSeq' in input &&
      (!isNonNegativeInt(input.consumeSeq) || input.consumeSeq < 1)
    ) {
      throw new RangeError('consumeSeq must be a positive integer');
    }
    assertLimits(input.limits);
    assertClock(input.now);
    const maxClockSkewMs = input.maxClockSkewMs ?? this.#defaultClockSkewMs;
    const maxRetries = input.maxRetries ?? this.#defaultMaxRetries;
    assertClockSkew(maxClockSkewMs);
    assertRetries(maxRetries);
    const shouldAudit = input.recordAudit !== false;
    const key = stateKey(input.delegationKey);

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      const observedBeforeRead = this.#observed.get(input.delegationKey);
      let versioned: VersionedValue | undefined;
      try {
        versioned = await this.#backend.getVersioned(key);
      } catch {
        return {
          status: 'rejected',
          code: 'storage_unavailable',
          reason: `budget storage is unavailable for agent ${input.delegationKey}`,
          retries: attempt,
        };
      }

      const loaded = this.#decodeAndCheckMonotonic(
        input.delegationKey,
        versioned,
        observedBeforeRead
      );
      if ('error' in loaded) {
        return {
          status: 'rejected',
          code: loaded.error,
          reason: loaded.reason,
          retries: attempt,
        };
      }
      const { state, expected, version } = loaded;

      const target = await this.#findExistingOperation(
        state,
        input.operationId
      );
      if (target === 'unavailable' || target === 'corrupt') {
        return {
          status: 'rejected',
          code: target === 'corrupt' ? 'corrupt_state' : 'storage_unavailable',
          reason: 'cannot verify the budget receipt',
          retries: attempt,
        };
      }
      const matches =
        target !== null &&
        ('consumeSeq' in input
          ? target.seq === input.consumeSeq
          : target.reservationId === input.reservationId);
      if (!matches) {
        const released = state.recentOps.find(
          (e) =>
            e.kind === 'release' &&
            e.operationId === input.operationId &&
            ('consumeSeq' in input
              ? e.releasedSeq === input.consumeSeq
              : e.reservationId === input.reservationId)
        );
        let currentVersion = version;
        if (
          'reservationId' in input &&
          released === undefined &&
          target === null
        ) {
          // A crashed writer may still have a CAS in flight. Change the
          // version even for an empty budget before dropping the outbox.
          const fence = await this.#backend.putIf(
            key,
            encodeChecked({ ...state, cancelled: input.reservationId }),
            expected
          );
          if (fence.status === 'conflict') continue;
          currentVersion = fence.version;
        }
        const snapshot = await this.#settlementSnapshot(
          state,
          input,
          currentVersion,
          maxClockSkewMs
        );
        return released !== undefined
          ? {
              status: 'already_released',
              event: released,
              snapshot,
              retries: attempt,
            }
          : { status: 'not_found', snapshot, retries: attempt };
      }

      const nextLifetimeChanges = state.lifetimeChanges - target.changes;
      const nextLifetimeSpend = state.lifetimeSpend - target.spend;
      if (nextLifetimeChanges < 0 || nextLifetimeSpend < 0) {
        return {
          status: 'rejected',
          code: 'corrupt_state',
          reason: `releasing seq ${target.seq} would underflow budget totals for agent ${input.delegationKey}`,
          retries: attempt,
        };
      }

      const archived = await this.#archive(state);
      if (archived === null)
        return {
          status: 'rejected',
          code: 'storage_unavailable',
          reason: 'failed to archive budget receipts',
          retries: attempt,
        };

      // Releases never fail on clock skew, expiry, or revocation: advance monotonically.
      const effectiveNow = Math.max(input.now, state.highWaterTimeMs);
      const nextSeq = state.seq + 1;
      const checkpointHash = nextCheckpointHash(
        state.checkpointHash,
        nextSeq,
        'release',
        input.operationId,
        target.delegationId,
        effectiveNow,
        target.changes,
        target.spend,
        nextLifetimeChanges,
        nextLifetimeSpend,
        state.revoked,
        target.seq,
        target.reservationId
      );
      const event: BudgetEvent = {
        seq: nextSeq,
        kind: 'release',
        operationId: input.operationId,
        delegationId: target.delegationId,
        at: effectiveNow,
        changes: target.changes,
        spend: target.spend,
        spendUnit: target.spendUnit,
        releasedSeq: target.seq,
        ...(target.reservationId === undefined
          ? {}
          : { reservationId: target.reservationId }),
        checkpointHash,
      };
      const nextState: StoredBudgetState = {
        ...archived,
        seq: nextSeq,
        checkpointHash,
        highWaterTimeMs: effectiveNow,
        lifetimeChanges: nextLifetimeChanges,
        lifetimeSpend: nextLifetimeSpend,
        windowEntries:
          target.at <= state.windowFloorMs
            ? state.windowEntries
            : removeFromWindow(state.windowEntries, target),
        recentOps: [...archived.recentOps, event],
      };

      try {
        const write = await this.#backend.putIf(
          key,
          encodeChecked(nextState),
          expected
        );
        if (write.status === 'conflict') continue;
        this.#noteObserved(input.delegationKey, nextSeq, checkpointHash);
        await this.#flushUnarchived(nextState);
        if (shouldAudit) {
          await this.#writeAudit(input.delegationKey, {
            at: effectiveNow,
            kind: 'release',
            outcome: 'allow',
            ...(input.reason === undefined ? {} : { reason: input.reason }),
            operationId: input.operationId,
            delegationId: target.delegationId,
            changes: target.changes,
            spend: target.spend,
            checkpointSeq: nextSeq,
          });
        }
        return {
          status: 'released',
          event,
          snapshot: await this.#settlementSnapshot(
            nextState,
            input,
            write.version,
            maxClockSkewMs
          ),
          retries: attempt,
        };
      } catch (error) {
        if (error instanceof BackendError && error.code === 'unavailable') {
          return {
            status: 'rejected',
            code: 'storage_unavailable',
            reason: `budget storage is unavailable for agent ${input.delegationKey}`,
            retries: attempt,
          };
        }
        // Check whether the release landed before the reply was lost.
        try {
          const observedBeforeRecovery = this.#observed.get(
            input.delegationKey
          );
          const after = await this.#backend.getVersioned(key);
          const check = this.#decodeAndCheckMonotonic(
            input.delegationKey,
            after,
            observedBeforeRecovery
          );
          if ('error' in check) {
            return {
              status: 'rejected',
              code: check.error,
              reason: check.reason,
              retries: attempt,
            };
          }
          const landed = check.state.recentOps.find(
            (e) =>
              e.kind === 'release' &&
              e.releasedSeq === target.seq &&
              e.operationId === input.operationId
          );
          if (landed !== undefined) {
            await this.#flushUnarchived(check.state);
            if (shouldAudit) {
              await this.#writeAudit(input.delegationKey, {
                at: landed.at,
                kind: 'release',
                outcome: 'allow',
                ...(input.reason === undefined ? {} : { reason: input.reason }),
                operationId: input.operationId,
                delegationId: landed.delegationId,
                changes: landed.changes,
                spend: landed.spend,
                checkpointSeq: landed.seq,
              });
            }
            return {
              status: 'released',
              event: landed,
              snapshot: await this.#settlementSnapshot(
                check.state,
                input,
                check.version,
                maxClockSkewMs
              ),
              retries: attempt,
            };
          }
        } catch {
          // fall through to storage_unavailable
        }
        return {
          status: 'rejected',
          code: 'storage_unavailable',
          reason: `budget release write outcome is unknown for agent ${input.delegationKey}`,
          retries: attempt,
        };
      }
    }

    return {
      status: 'rejected',
      code: 'conflict',
      reason: `budget state for agent ${input.delegationKey} kept contending during release; retry`,
      retries: maxRetries,
    };
  }

  async revokeBudget(input: RevokeBudgetInput): Promise<RevokeBudgetResult> {
    assertNonEmpty('delegationKey', input.delegationKey);
    assertNonEmpty('actor', input.actor);
    assertLimits(input.limits);
    assertClock(input.now);
    const maxRetries = input.maxRetries ?? this.#defaultMaxRetries;
    assertRetries(maxRetries);
    const shouldAudit = input.recordAudit !== false;
    const key = stateKey(input.delegationKey);

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      const observedBeforeRead = this.#observed.get(input.delegationKey);
      let versioned: VersionedValue | undefined;
      try {
        versioned = await this.#backend.getVersioned(key);
      } catch {
        return {
          status: 'rejected',
          code: 'storage_unavailable',
          reason: `budget storage is unavailable for agent ${input.delegationKey}`,
          retries: attempt,
        };
      }

      const loaded = this.#decodeAndCheckMonotonic(
        input.delegationKey,
        versioned,
        observedBeforeRead
      );
      if ('error' in loaded) {
        return {
          status: 'rejected',
          code: loaded.error,
          reason: loaded.reason,
          retries: attempt,
        };
      }
      const { state, expected, version } = loaded;
      if (state.revoked) {
        const snapshot = await this.#settlementSnapshot(
          state,
          input,
          version,
          this.#defaultClockSkewMs,
          state.activeDelegationId ?? input.delegationId
        );
        return {
          status: 'already_revoked',
          event:
            [...state.recentOps].reverse().find((e) => e.kind === 'revoke') ??
            null,
          snapshot,
          retries: attempt,
        };
      }

      // Never let clock skew block an emergency revocation: advance monotonically.
      const effectiveNow = Math.max(input.now, state.highWaterTimeMs);
      const nextSeq = state.seq + 1;
      const opId = `revoke:${nextSeq}`;
      const checkpointHash = nextCheckpointHash(
        state.checkpointHash,
        nextSeq,
        'revoke',
        opId,
        input.delegationId ?? state.activeDelegationId,
        effectiveNow,
        0,
        0,
        state.lifetimeChanges,
        state.lifetimeSpend,
        true
      );
      const event: BudgetEvent = {
        seq: nextSeq,
        kind: 'revoke',
        operationId: opId,
        delegationId: input.delegationId ?? state.activeDelegationId,
        at: effectiveNow,
        changes: 0,
        spend: 0,
        spendUnit: BUDGET_SPEND_UNIT,
        actor: input.actor,
        checkpointHash,
      };
      const nextState: StoredBudgetState = {
        ...state,
        activeDelegationId: state.activeDelegationId ?? input.delegationId,
        seq: nextSeq,
        checkpointHash,
        highWaterTimeMs: effectiveNow,
        revoked: true,
        revokedAt: effectiveNow,
        revokedBy: input.actor,
        recentOps: [...state.recentOps, event],
      };

      try {
        const write = await this.#backend.putIf(
          key,
          encodeChecked(nextState),
          expected
        );
        if (write.status === 'conflict') continue;
        this.#noteObserved(input.delegationKey, nextSeq, checkpointHash);
        await this.#flushUnarchived(nextState);
        if (shouldAudit) {
          await this.#writeAudit(input.delegationKey, {
            at: effectiveNow,
            kind: 'revoke',
            outcome: 'allow',
            operationId: opId,
            delegationId: event.delegationId,
            checkpointSeq: nextSeq,
          });
        }
        return {
          status: 'revoked',
          event,
          snapshot: await this.#settlementSnapshot(
            nextState,
            input,
            write.version
          ),
          retries: attempt,
        };
      } catch (error) {
        if (error instanceof BackendError && error.code === 'unavailable') {
          return {
            status: 'rejected',
            code: 'storage_unavailable',
            reason: `budget storage is unavailable for agent ${input.delegationKey}`,
            retries: attempt,
          };
        }
        // Check if revocation landed before the error.
        try {
          const observedBeforeRecovery = this.#observed.get(
            input.delegationKey
          );
          const after = await this.#backend.getVersioned(key);
          const check = this.#decodeAndCheckMonotonic(
            input.delegationKey,
            after,
            observedBeforeRecovery
          );
          if ('error' in check) {
            return {
              status: 'rejected',
              code: check.error,
              reason: check.reason,
              retries: attempt,
            };
          }
          if (check.state.revoked) {
            await this.#flushUnarchived(check.state);
            const revokeEvent =
              [...check.state.recentOps]
                .reverse()
                .find((e) => e.kind === 'revoke') ?? null;
            if (shouldAudit) {
              await this.#writeAudit(input.delegationKey, {
                at: revokeEvent?.at ?? check.state.revokedAt ?? effectiveNow,
                kind: 'revoke',
                outcome: 'allow',
                operationId: revokeEvent?.operationId ?? opId,
                delegationId: revokeEvent?.delegationId ?? event.delegationId,
                checkpointSeq: revokeEvent?.seq ?? check.state.seq,
              });
            }
            return {
              status: 'revoked',
              event: revokeEvent,
              snapshot: await this.#settlementSnapshot(
                check.state,
                input,
                check.version
              ),
              retries: attempt,
            };
          }
        } catch {
          // fall through to storage_unavailable
        }
        return {
          status: 'rejected',
          code: 'storage_unavailable',
          reason: `revocation write outcome is unknown for agent ${input.delegationKey}`,
          retries: attempt,
        };
      }
    }

    return {
      status: 'rejected',
      code: 'conflict',
      reason: `budget state for agent ${input.delegationKey} kept contending during revoke; retry`,
      retries: maxRetries,
    };
  }

  async readBudget(input: ReadBudgetInput): Promise<BudgetAuditReport> {
    assertNonEmpty('delegationKey', input.delegationKey);
    assertLimits(input.limits);
    assertClock(input.now);
    const maxClockSkewMs = input.maxClockSkewMs ?? this.#defaultClockSkewMs;
    assertClockSkew(maxClockSkewMs);
    const rawLimit = input.eventsLimit ?? 100;
    if (
      !Number.isSafeInteger(rawLimit) ||
      rawLimit < 0 ||
      rawLimit > MAX_BUDGET_AUDIT_LIMIT
    ) {
      throw new RangeError(
        `eventsLimit must be an integer between 0 and ${MAX_BUDGET_AUDIT_LIMIT}`
      );
    }
    const { state, version } = await this.#readState(input.delegationKey);
    const resolvedWindow = await this.#resolveWindowEntries(
      state,
      input.now,
      input.limits.rollingWindowMs
    );
    if ('error' in resolvedWindow) {
      if (resolvedWindow.error === 'corrupt_state') {
        throw new BudgetStateError('corrupt_state', resolvedWindow.reason);
      }
      throw new BackendError('unavailable', resolvedWindow.reason);
    }
    const snapshot = buildSnapshot(
      state,
      input.limits,
      input.now,
      maxClockSkewMs,
      version,
      state.activeDelegationId ?? input.delegationId,
      resolvedWindow.entries
    );
    let existingOperation: BudgetEvent | null | undefined;
    if (input.operationId !== undefined) {
      const found = await this.#findExistingOperation(state, input.operationId);
      if (found === 'unavailable') {
        throw new BackendError(
          'unavailable',
          `budget receipt lookup failed for agent ${input.delegationKey}`
        );
      }
      if (found === 'corrupt') {
        throw new BudgetStateError(
          'corrupt_state',
          `stored budget receipt is corrupt for agent ${input.delegationKey}`
        );
      }
      existingOperation = found;
    }
    if (rawLimit === 0) {
      return {
        snapshot,
        events: [],
        audit: [],
        lastRejection: null,
        ...(existingOperation === undefined ? {} : { existingOperation }),
      };
    }
    const events = await this.#readEvents(state, rawLimit);
    const audit = await this.#readAudit(input.delegationKey, rawLimit);
    const lastRejection =
      [...audit].reverse().find((entry) => entry.outcome === 'deny') ?? null;
    return {
      snapshot,
      events,
      audit,
      lastRejection,
      ...(existingOperation === undefined ? {} : { existingOperation }),
    };
  }

  /**
   * Idempotently adopts legacy pre-THA-116 meter totals and per-head receipts
   * once via `{ absent: true }`, without stamping untimestamped historical
   * totals into the current rolling window.
   */
  async seedLegacyBudget(input: SeedLegacyBudgetInput): Promise<void> {
    assertNonEmpty('delegationKey', input.delegationKey);
    if (!isNonNegativeInt(input.lifetimeChanges)) {
      throw new TypeError('lifetimeChanges must be a non-negative integer');
    }
    if (!isNonNegativeFinite(input.lifetimeSpend)) {
      throw new TypeError('lifetimeSpend must be a non-negative finite number');
    }
    const key = stateKey(input.delegationKey);
    if ((await this.#backend.get(key)) !== undefined) return;
    const ops = input.operations ?? [];
    for (const op of ops) {
      const receipt: StoredOpReceipt = {
        v: 1,
        delegationKey: input.delegationKey,
        event: {
          seq: 0,
          kind: 'consume',
          operationId: op.operationId,
          delegationId: op.delegationId,
          at: op.at,
          changes: op.changes,
          spend: op.spend,
          spendUnit: BUDGET_SPEND_UNIT,
          checkpointHash: genesisHash(
            input.delegationKey,
            input.lifetimeChanges,
            input.lifetimeSpend,
            input.revoked
          ),
        },
      };
      await this.#putImmutable(
        opKey(input.delegationKey, op.operationId),
        encodeChecked(receipt)
      );
    }
    const initial = emptyState(
      input.delegationKey,
      input.delegationId,
      input.lifetimeChanges,
      input.lifetimeSpend,
      input.revoked,
      input.revoked ? (input.revokedAt ?? null) : null,
      input.revoked ? (input.revokedBy ?? null) : null,
      ops.length > 0
    );
    const result = await this.#backend.putIf(
      stateKey(input.delegationKey),
      encodeChecked(initial),
      { absent: true }
    );
    if (result.status === 'written') {
      this.#noteObserved(
        input.delegationKey,
        initial.seq,
        initial.checkpointHash
      );
    }
  }

  async recordBudgetAudit(input: RecordBudgetAuditInput): Promise<void> {
    assertNonEmpty('delegationKey', input.delegationKey);
    await this.#writeAudit(input.delegationKey, input.entry);
  }

  #decodeAndCheckMonotonic(
    delegationKey: string,
    versioned: VersionedValue | undefined,
    observedBeforeRead: { seq: number; hash: string } | undefined
  ):
    | {
        readonly state: StoredBudgetState;
        readonly expected: ExpectedValue;
        readonly version: string | null;
      }
    | {
        readonly error: 'corrupt_state' | 'stale_counter';
        readonly reason: string;
      } {
    if (versioned === undefined) {
      // Any previously observed persisted state (including a seq=0 legacy seed)
      // disappearing means storage was rewound or truncated.
      if (observedBeforeRead !== undefined) {
        return {
          error: 'stale_counter',
          reason: `authoritative budget checkpoint regressed for agent ${delegationKey}`,
        };
      }
      return {
        state: emptyState(delegationKey, null),
        expected: { absent: true },
        version: null,
      };
    }
    const parsed = parseAndVerifyState(versioned.bytes, delegationKey);
    if (parsed === null) {
      return {
        error: 'corrupt_state',
        reason: `stored budget state is corrupt for agent ${delegationKey}`,
      };
    }
    const liveObserved = this.#observed.get(delegationKey);
    // Sequence regression is checked against what was already observed BEFORE
    // this read started, so overlapping async reads never trip a false alarm;
    // same-sequence hash forks are checked against both pre-read and live state.
    if (
      (observedBeforeRead !== undefined &&
        (parsed.seq < observedBeforeRead.seq ||
          (parsed.seq === observedBeforeRead.seq &&
            parsed.checkpointHash !== observedBeforeRead.hash))) ||
      (liveObserved !== undefined &&
        parsed.seq === liveObserved.seq &&
        parsed.checkpointHash !== liveObserved.hash)
    ) {
      return {
        error: 'stale_counter',
        reason: `authoritative budget checkpoint regressed for agent ${delegationKey}`,
      };
    }
    this.#noteObserved(delegationKey, parsed.seq, parsed.checkpointHash);
    return {
      state: parsed,
      expected: { version: versioned.version },
      version: versioned.version,
    };
  }

  #noteObserved(delegationKey: string, seq: number, hash: string): void {
    const prev = this.#observed.get(delegationKey);
    if (prev === undefined || seq > prev.seq) {
      this.#observed.set(delegationKey, { seq, hash });
    }
  }

  /** Report the committed version, even if another writer has since advanced
   * it. A missing archive must not undo a refund or emergency revocation. */
  async #settlementSnapshot(
    state: StoredBudgetState,
    input: Pick<ReadBudgetInput, 'limits' | 'now'>,
    version: string | null,
    maxClockSkewMs = this.#defaultClockSkewMs,
    activeDelegationId = state.activeDelegationId
  ): Promise<BudgetSnapshot> {
    const window = await this.#resolveWindowEntries(
      state,
      input.now,
      input.limits.rollingWindowMs
    );
    const snapshot = buildSnapshot(
      state,
      input.limits,
      input.now,
      maxClockSkewMs,
      version,
      activeDelegationId,
      'entries' in window ? window.entries : state.windowEntries
    );
    if ('entries' in window) return snapshot;
    // Retained usage is only a lower bound. Never promise spare capacity.
    return {
      ...snapshot,
      eligible: false,
      rejectionCode: window.error,
      rejectionReason: window.reason,
      remaining: {
        ...snapshot.remaining,
        windowChanges: input.limits.maxChangesPerHour === null ? null : 0,
      },
    };
  }

  /** Replay the missing tail when a wider grant reaches past the retained entries. */
  async #resolveWindowEntries(
    state: StoredBudgetState,
    localNow: number,
    rollingWindowMs: number
  ): Promise<
    | { entries: readonly WindowEntry[]; floorMs: number }
    | { error: 'storage_unavailable' | 'corrupt_state'; reason: string }
  > {
    const requiredCutoff = localNow - rollingWindowMs;
    if (state.windowFloorMs < 0 || state.windowFloorMs <= requiredCutoff) {
      return { entries: state.windowEntries, floorMs: state.windowFloorMs };
    }
    // A widened rollingWindowMs reaches past pruned windowEntries; scan durable
    // events backwards until `event.at <= requiredCutoff` (at is monotonic).
    const releasedSeqs = new Set<number>();
    const recentBySeq = new Map<number, BudgetEvent>();
    for (const e of state.recentOps) recentBySeq.set(e.seq, e);

    const reconstructed: WindowEntry[] = [];
    for (let seq = state.seq; seq >= 1; seq--) {
      let event: BudgetEvent | undefined = recentBySeq.get(seq);
      if (event === undefined) {
        let bytes: Uint8Array | undefined;
        try {
          bytes = await this.#backend.get(logKey(state.delegationKey, seq));
        } catch {
          return {
            error: 'storage_unavailable',
            reason: `failed to read archived budget history for agent ${state.delegationKey}`,
          };
        }
        if (bytes === undefined) {
          return {
            error: 'corrupt_state',
            reason: `archived budget event seq ${seq} is missing for agent ${state.delegationKey}`,
          };
        }
        try {
          const parsed = validateBudgetEvent(decodeChecked(bytes));
          if (parsed === null || parsed.seq !== seq) {
            return {
              error: 'corrupt_state',
              reason: `archived budget event seq ${seq} is corrupt for agent ${state.delegationKey}`,
            };
          }
          event = parsed;
        } catch {
          return {
            error: 'corrupt_state',
            reason: `archived budget event seq ${seq} is corrupt for agent ${state.delegationKey}`,
          };
        }
      }
      if (event.kind === 'release' && event.releasedSeq !== undefined) {
        releasedSeqs.add(event.releasedSeq);
        continue;
      }
      if (event.kind === 'consume') {
        if (event.at <= requiredCutoff) break;
        if (
          event.recovery !== true &&
          !releasedSeqs.has(event.seq) &&
          event.changes > 0
        ) {
          reconstructed.push({
            at: event.at,
            changes: event.changes,
            seq: event.seq,
          });
        }
      }
    }
    reconstructed.reverse();
    return {
      entries: compactWindowEntries(reconstructed),
      floorMs: Math.max(-1, requiredCutoff),
    };
  }

  async #findExistingOperation(
    state: StoredBudgetState,
    operationId: string
  ): Promise<BudgetEvent | null | 'unavailable' | 'corrupt'> {
    for (let i = state.recentOps.length - 1; i >= 0; i--) {
      const event = state.recentOps[i];
      if (event?.operationId !== operationId) continue;
      if (event.kind === 'release') return null;
      if (event.kind === 'consume') return event;
    }
    if (state.archivedThroughSeq === 0 && !state.hasLegacyOps) return null;
    let bytes: Uint8Array | undefined;
    try {
      bytes = await this.#backend.get(opKey(state.delegationKey, operationId));
    } catch {
      return 'unavailable';
    }
    if (bytes === undefined) return null;
    let event: BudgetEvent;
    try {
      const raw = decodeChecked(bytes) as Partial<StoredOpReceipt> | null;
      if (
        raw === null ||
        typeof raw !== 'object' ||
        raw.v !== 1 ||
        raw.delegationKey !== state.delegationKey
      ) {
        return 'corrupt';
      }
      const parsed = validateBudgetEvent(raw.event);
      if (parsed === null || parsed.operationId !== operationId)
        return 'corrupt';
      event = parsed;
    } catch {
      return 'corrupt';
    }
    if (event.kind === 'release') return null;
    return event.kind === 'consume' ? event : 'corrupt';
  }

  async #recoverUnknownConsume(
    input: ConsumeBudgetInput,
    maxClockSkewMs: number,
    attempt: number
  ): Promise<ConsumeBudgetResult | null> {
    const observedBeforeRead = this.#observed.get(input.delegationKey);
    let versioned: VersionedValue | undefined;
    try {
      versioned = await this.#backend.getVersioned(
        stateKey(input.delegationKey)
      );
    } catch {
      return null;
    }
    const loaded = this.#decodeAndCheckMonotonic(
      input.delegationKey,
      versioned,
      observedBeforeRead
    );
    if ('error' in loaded) {
      return {
        status: 'rejected',
        code: loaded.error,
        reason: loaded.reason,
        snapshot: null,
        retries: attempt,
      };
    }
    const existing = await this.#findExistingOperation(
      loaded.state,
      input.operationId
    );
    if (existing === 'corrupt') {
      return {
        status: 'rejected',
        code: 'corrupt_state',
        reason: `stored budget receipt is corrupt for agent ${input.delegationKey}`,
        snapshot: null,
        retries: attempt,
      };
    }
    if (existing === null || existing === 'unavailable') return null;
    const snapshot = await this.#settlementSnapshot(
      loaded.state,
      input,
      loaded.version,
      maxClockSkewMs
    );
    if (
      !sameCharge(
        existing,
        input.delegationId,
        input.changes,
        input.spend,
        input.spendUnit,
        input.recovery
      )
    ) {
      return {
        status: 'rejected',
        code: 'operation_conflict',
        reason: `operation ${input.operationId} was already charged with different budget values`,
        snapshot,
        retries: attempt,
      };
    }
    await this.#flushUnarchived(loaded.state);
    if (input.recordAudit !== false) {
      await this.#writeAudit(input.delegationKey, {
        at: existing.at,
        kind: 'consume',
        outcome: 'allow',
        operationId: input.operationId,
        delegationId: input.delegationId,
        changes: input.changes,
        spend: input.spend,
        checkpointSeq: existing.seq,
      });
    }
    return {
      status: 'consumed',
      event: existing,
      snapshot,
      retries: attempt,
    };
  }

  async #putImmutable(key: string, bytes: Uint8Array): Promise<void> {
    if (this.#backend.putIfAbsent !== undefined) {
      await this.#backend.putIfAbsent(key, bytes);
    } else {
      await this.#backend.putIf(key, bytes, { absent: true });
    }
  }

  /** A delayed archive flush must not overwrite a newer retry receipt. */
  async #putOpReceiptMonotonic(
    key: string,
    delegationKey: string,
    event: BudgetEvent
  ): Promise<void> {
    const receipt: StoredOpReceipt = { v: 1, delegationKey, event };
    const bytes = encodeChecked(receipt);
    const created = await this.#backend.putIf(key, bytes, { absent: true });
    if (created.status === 'written') return;
    // Only advance an existing op receipt if this event has a strictly newer
    // seq (re-consume of the same operationId after a previous release).
    for (let attempt = 0; attempt < 8; attempt++) {
      const current = await this.#backend.getVersioned(key);
      if (current === undefined) {
        const retryCreate = await this.#backend.putIf(key, bytes, {
          absent: true,
        });
        if (retryCreate.status === 'written') return;
        continue;
      }
      const raw = decodeChecked(
        current.bytes
      ) as Partial<StoredOpReceipt> | null;
      const previous = validateBudgetEvent(raw?.event);
      if (
        previous === null ||
        raw?.delegationKey !== delegationKey ||
        previous.operationId !== event.operationId
      ) {
        throw new BudgetStateError(
          'corrupt_state',
          'invalid archived budget receipt'
        );
      }
      if (previous.seq >= event.seq) {
        return;
      }
      const updated = await this.#backend.putIf(key, bytes, {
        version: current.version,
      });
      if (updated.status === 'written') return;
    }
    throw new BackendError('unavailable', 'could not save budget receipt');
  }

  async #flushEventsStrict(
    delegationKey: string,
    events: readonly BudgetEvent[]
  ): Promise<boolean> {
    try {
      for (const event of events) {
        await this.#putImmutable(
          logKey(delegationKey, event.seq),
          encodeChecked(event)
        );
        if (event.kind !== 'revoke') {
          await this.#putOpReceiptMonotonic(
            opKey(delegationKey, event.operationId),
            delegationKey,
            event
          );
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  async #flushUnarchived(state: StoredBudgetState): Promise<void> {
    const flushedThrough = Math.max(
      state.archivedThroughSeq,
      this.#flushedThroughSeq.get(state.delegationKey) ?? 0
    );
    const pending = state.recentOps.filter(
      (event) => event.seq > flushedThrough
    );
    if (pending.length === 0) return;
    if (await this.#flushEventsStrict(state.delegationKey, pending)) {
      const highest = pending[pending.length - 1]?.seq ?? flushedThrough;
      this.#flushedThroughSeq.set(
        state.delegationKey,
        Math.max(this.#flushedThroughSeq.get(state.delegationKey) ?? 0, highest)
      );
    }
  }

  async #writeAudit(
    delegationKey: string,
    entry: Omit<BudgetAuditEntry, 'id'>
  ): Promise<void> {
    this.#auditSeq += 1;
    const id = `${pad(entry.at, 13)}-${this.#instance}-${pad(this.#auditSeq, 8)}`;
    const record: BudgetAuditEntry = { id, ...entry };
    try {
      await this.#putImmutable(
        `${auditPrefix(delegationKey)}${id}`,
        encodeRecord(record)
      );
    } catch {
      // Audit logging must not mask an already-linearized budget decision.
    }
  }

  async #readEvents(
    state: StoredBudgetState,
    limit: number
  ): Promise<BudgetEvent[]> {
    const bySeq = new Map<number, BudgetEvent>();
    const startSeq = Math.max(1, state.seq - limit + 1);
    const archiveEnd = Math.min(state.baseSeq, state.archivedThroughSeq);
    for (let seq = startSeq; seq <= archiveEnd; seq++) {
      const bytes = await this.#backend.get(logKey(state.delegationKey, seq));
      if (bytes === undefined) continue;
      try {
        const parsed = validateBudgetEvent(decodeChecked(bytes));
        if (parsed !== null) bySeq.set(parsed.seq, parsed);
      } catch {
        // Ignore unreadable archived log entries if state still has newer ones.
      }
    }
    for (const event of state.recentOps) {
      if (event.seq >= startSeq) bySeq.set(event.seq, event);
    }
    return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  }

  async #readAudit(
    delegationKey: string,
    limit: number
  ): Promise<BudgetAuditEntry[]> {
    const prefix = auditPrefix(delegationKey);
    const keys = [...(await this.#backend.list(prefix))].sort();
    const recent = keys.slice(-limit);
    const out: BudgetAuditEntry[] = [];
    for (const key of recent) {
      const bytes = await this.#backend.get(key);
      if (bytes === undefined) continue;
      try {
        const raw = decodeRecord(bytes) as Partial<BudgetAuditEntry> | null;
        if (
          raw !== null &&
          typeof raw === 'object' &&
          typeof raw.id === 'string' &&
          isNonNegativeInt(raw.at) &&
          (raw.kind === 'consume' ||
            raw.kind === 'release' ||
            raw.kind === 'revoke' ||
            raw.kind === 'grant' ||
            raw.kind === 'check') &&
          (raw.outcome === 'allow' || raw.outcome === 'deny') &&
          isNonNegativeInt(raw.checkpointSeq)
        ) {
          out.push(raw as BudgetAuditEntry);
        }
      } catch {
        // Skip corrupt audit records rather than blocking inspection.
      }
    }
    return out;
  }
}

/** Raised by readBudget when persisted budget state is corrupt or regressed. */
export class BudgetStateError extends Error {
  readonly code: 'corrupt_state' | 'stale_counter';

  constructor(code: 'corrupt_state' | 'stale_counter', message: string) {
    super(message);
    this.name = 'BudgetStateError';
    this.code = code;
  }
}

/**
 * Returns the backend's native delegation budget implementation if present, or
 * constructs the portable ConditionalBackend-backed implementation.
 */
export function createBudgetBackend(
  backend: Backend,
  options?: ConditionalBudgetStoreOptions
): DelegationBudgetBackend {
  if (hasDelegationBudget(backend)) return backend;
  if (!hasConditionalWrites(backend)) {
    throw new TypeError(
      'delegation budget accounting requires a backend with conditional writes'
    );
  }
  return new ConditionalBudgetStore(backend, options);
}
