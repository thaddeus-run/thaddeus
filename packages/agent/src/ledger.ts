import {
  type Backend,
  type BudgetAllowance,
  type BudgetAuditEntry,
  type BudgetCheckpoint,
  type BudgetEvent,
  type BudgetExpiryInfo,
  type BudgetLimits,
  type BudgetRejectionCode,
  type BudgetSnapshot,
  BudgetStateError,
  type BudgetUsageSummary,
  type ConditionalBackend,
  ConditionalBudgetStore,
  type ConsumeBudgetInput,
  createBudgetBackend,
  decodeRecord,
  DEFAULT_BUDGET_CLOCK_SKEW_MS,
  DEFAULT_BUDGET_RETRIES,
  type DelegationBudgetBackend,
  encodeRecord,
  hasConditionalWrites,
  hasDelegationBudget,
  type LegacyOperationReceipt,
} from '@thaddeus.run/store';

import {
  DEFAULT_ROLLING_WINDOW_MS,
  type Delegation,
  delegationBudgetLimits,
  delegationId,
  SPEND_UNIT,
  type SpendUnit,
  verifyDelegation,
} from './delegation';
import { matchDelegationGlob, SPEND_PER_LAND } from './policy';

const DELEGATION_LOG_PREFIX = 'delegation/log/';
const APPEND_TRIES = 32;

const ZERO_LIMITS: BudgetLimits = Object.freeze({
  maxChanges: 0,
  maxSpend: 0,
  spendUnit: SPEND_UNIT,
  maxChangesPerHour: null,
  rollingWindowMs: DEFAULT_ROLLING_WINDOW_MS,
  notBeforeMs: null,
  notAfterMs: null,
});

type DelegationLogEntry =
  | {
      readonly v: 1;
      readonly seq: number;
      readonly kind: 'grant';
      readonly delegation: Delegation;
      readonly delegationId: string;
      readonly at: number;
    }
  | {
      readonly v: 1;
      readonly seq: number;
      readonly kind: 'revoke';
      readonly agent: string;
      readonly by: string;
      readonly at: number;
    };

function pad(n: number, width: number): string {
  return String(n).padStart(width, '0');
}

function logKey(seq: number): string {
  return `${DELEGATION_LOG_PREFIX}${pad(seq, 12)}`;
}

function nativeBudgetKey(agent: string): string {
  return `delegation/native/${agent}`;
}

// Native state may live outside the repository. Neither a legacy grant nor an
// empty portable budget can tell us whether the native store revoked it.
async function requireBudgetAdapter(
  backend: Backend,
  agent: string
): Promise<void> {
  if (
    !hasDelegationBudget(backend) &&
    (await backend.get(nativeBudgetKey(agent))) !== undefined
  )
    throw new Error('native delegation budget adapter is unavailable');
}

// Keep pending log positions alongside the previous signed projection. A
// replacement and the removal of its recovery marker are one conditional write.
function grantProjection(bytes: Uint8Array | undefined) {
  if (bytes === undefined) return { grant: undefined, pending: [] as number[] };
  let raw: unknown;
  try {
    raw = decodeRecord(bytes);
  } catch {
    return { grant: undefined, pending: [] as number[] };
  }
  if (raw === null || typeof raw !== 'object')
    return { grant: undefined, pending: [] as number[] };
  const { pendingGrants, ...grant } = raw as Delegation & {
    pendingGrants?: number[];
  };
  if (
    pendingGrants !== undefined &&
    (!Array.isArray(pendingGrants) ||
      pendingGrants.some((seq) => !Number.isSafeInteger(seq) || seq < 0))
  )
    throw new BudgetStateError('corrupt_state', 'invalid pending grants');
  return {
    grant: grant.agent === undefined ? undefined : grant,
    pending: pendingGrants ?? [],
  };
}

function freezeDelegation(d: Delegation): Delegation {
  return Object.freeze({
    ...d,
    paths: Object.freeze([...d.paths]),
    sig: d.sig.slice(),
  });
}

function parseLogEntry(
  bytes: Uint8Array,
  expectedSeq: number
): DelegationLogEntry | null {
  let raw: unknown;
  try {
    raw = decodeRecord(bytes);
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
    return null;
  const e = raw as Record<string, unknown>;
  if (e.v !== 1 || e.seq !== expectedSeq || typeof e.at !== 'number') {
    return null;
  }
  if (e.kind === 'grant') {
    const delegation = e.delegation as Delegation | undefined;
    if (
      delegation === undefined ||
      typeof e.delegationId !== 'string' ||
      !verifyDelegation(delegation) ||
      delegationId(delegation) !== e.delegationId
    ) {
      return null;
    }
    return {
      v: 1,
      seq: expectedSeq,
      kind: 'grant',
      delegation: freezeDelegation(delegation),
      delegationId: e.delegationId,
      at: e.at,
    };
  }
  if (
    e.kind === 'revoke' &&
    typeof e.agent === 'string' &&
    e.agent.length > 0 &&
    typeof e.by === 'string' &&
    e.by.length > 0
  ) {
    return {
      v: 1,
      seq: expectedSeq,
      kind: 'revoke',
      agent: e.agent,
      by: e.by,
      at: e.at,
    };
  }
  return null;
}

/** Match one projection to the activated grant. Only a pending marker permits
 * recovery from the log, so an unmarked rollback cannot restore broader scope. */
async function readSelectedGrant(
  backend: Backend,
  budget: DelegationBudgetBackend | undefined,
  agent: string,
  mode: 'legacy' | 'lookup' | 'list'
): Promise<{ grant: Delegation; pendingSeq?: number } | undefined> {
  let mismatchedSeq: number | null | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const { grant, pending } = grantProjection(
      await backend.get(`grant/${agent}`)
    );
    if (
      grant !== undefined &&
      (grant.agent !== agent || !verifyDelegation(grant))
    )
      return undefined;
    const stored =
      grant === undefined ? undefined : { grant: freezeDelegation(grant) };
    if ((mode === 'legacy' || budget === undefined) && pending.length === 0)
      return stored;
    if (budget === undefined)
      throw new Error('pending grants require budget authority');
    const { grantSeq, activeDelegationId, revoked } =
      await budget.readBudgetAuthority(agent);
    if (mode === 'list' && revoked) return undefined;
    if (grantSeq !== null && pending.includes(grantSeq)) {
      const logged = await backend.get(logKey(grantSeq));
      const entry =
        logged === undefined ? null : parseLogEntry(logged, grantSeq);
      if (
        entry?.kind !== 'grant' ||
        entry.delegation.agent !== agent ||
        entry.delegationId !== activeDelegationId
      )
        throw new BudgetStateError(
          'corrupt_state',
          'active delegation log entry is invalid'
        );
      return { grant: entry.delegation, pendingSeq: grantSeq };
    }
    if (
      activeDelegationId === null ||
      (grant !== undefined && delegationId(grant) === activeDelegationId)
    )
      return stored;

    // A replacement may have activated between the two reads. Retry once
    // and fail a moving page instead of silently omitting a recipient.
    if (mismatchedSeq === grantSeq) return undefined;
    mismatchedSeq = grantSeq;
  }
  throw new Error('grant changed repeatedly while reading its projection');
}

export interface DelegationLedgerOptions {
  readonly now?: () => number;
  readonly maxClockSkewMs?: number;
  readonly maxRetries?: number;
}

export interface LandOperationRef {
  readonly id?: string;
  readonly author: string;
  readonly path: string;
}

export type DelegationDenyCode =
  | BudgetRejectionCode
  | 'no_delegation'
  | 'out_of_scope';

export type GrantLedgerResult =
  | {
      readonly ok: true;
      readonly delegation: Delegation;
      readonly delegationId: string;
      readonly checkpoint: BudgetCheckpoint;
    }
  | {
      readonly ok: false;
      readonly code:
        | 'revoked'
        | 'conflict'
        | 'storage_unavailable'
        | 'corrupt_state'
        | 'stale_counter';
      readonly reason: string;
    };

export type RevokeLedgerResult =
  | {
      readonly ok: true;
      readonly alreadyRevoked: boolean;
      readonly checkpoint: BudgetCheckpoint;
    }
  | {
      readonly ok: false;
      readonly code: BudgetRejectionCode;
      readonly reason: string;
    };

export type DelegateCheckResult =
  | {
      readonly allow: true;
      readonly delegation: Delegation;
      readonly delegationId: string;
      readonly snapshot: BudgetSnapshot;
    }
  | {
      readonly allow: false;
      readonly code: DelegationDenyCode;
      readonly reason: string;
    };

export type LandGateResult =
  | {
      readonly allow: true;
      readonly counts: readonly {
        readonly agent: string;
        readonly changes: number;
      }[];
    }
  | {
      readonly allow: false;
      readonly code: DelegationDenyCode;
      readonly reason: string;
      readonly checkpoint: BudgetCheckpoint | null;
    };

interface LandConsumeInput {
  readonly headId: string;
  readonly ops: readonly LandOperationRef[];
  readonly exempt?: (author: string) => boolean;
  readonly now?: number;
  readonly reservation?: ConsumeBudgetInput['reservation'];
}

export type LandConsumeResult =
  | {
      readonly allow: true;
      readonly events: readonly BudgetEvent[];
      readonly snapshots: readonly BudgetSnapshot[];
    }
  | {
      readonly allow: false;
      readonly code: DelegationDenyCode;
      readonly reason: string;
      readonly checkpoint: BudgetCheckpoint | null;
    };

/**
 * Privacy-preserving read/audit view of one delegate's authorization, expiry,
 * remaining allowance, consumed events, rejection status, and authoritative
 * checkpoint. Contains no file contents, file paths, or commit messages.
 */
export interface DelegationBudgetReport {
  readonly agent: string;
  readonly operator: string | null;
  readonly delegationId: string | null;
  readonly revoked: boolean;
  readonly revokedAt: string | null;
  readonly revokedBy: string | null;
  readonly limits: {
    readonly maxChanges: number;
    readonly maxSpend: number;
    readonly spendUnit: SpendUnit;
    readonly maxChangesPerHour: number | null;
    readonly rollingWindowMs: number;
    readonly notBefore: string | null;
    readonly notAfter: string | null;
  };
  readonly expiry: BudgetExpiryInfo;
  readonly used: BudgetUsageSummary;
  readonly remaining: BudgetAllowance;
  readonly eligible: boolean;
  readonly rejectionCode: BudgetRejectionCode | null;
  readonly rejectionReason: string | null;
  readonly lastRejection: BudgetAuditEntry | null;
  readonly checkpoint: BudgetCheckpoint;
  readonly events: readonly BudgetEvent[];
  readonly audit: readonly BudgetAuditEntry[];
}

/**
 * Durable, multi-node-safe delegation and budget ledger built on the THA-68
 * sequential log (`putIfAbsent`) and conditional-write (`putIf`) contract.
 *
 * Process-local maps only cache grants/log positions to save reads; every
 * decision reads the delegation log forward and enforces budgets, revocations,
 * and rolling windows against the authoritative backend state record.
 */
export class DelegationLedger {
  readonly #backend: Backend & ConditionalBackend;
  readonly #budget: DelegationBudgetBackend;
  readonly #now: () => number;
  readonly #maxClockSkewMs: number;
  readonly #maxRetries: number;
  readonly #grants: Map<string, Delegation> = new Map();
  readonly #revoked: Set<string> = new Set();
  readonly #migrated: Set<string> = new Set();
  #logQueue: Promise<unknown> = Promise.resolve();
  #nextLogSeq = 0;

  private constructor(
    backend: Backend,
    budget: DelegationBudgetBackend,
    options: DelegationLedgerOptions
  ) {
    // Native budget methods coordinate the counters. Publishing the selected
    // grant still needs a version check so a delayed writer cannot replace it.
    if (!hasConditionalWrites(backend)) {
      throw new TypeError('delegation grants require conditional writes');
    }
    this.#backend = backend;
    this.#budget = budget;
    this.#now = options.now ?? Date.now;
    this.#maxClockSkewMs =
      options.maxClockSkewMs ?? DEFAULT_BUDGET_CLOCK_SKEW_MS;
    this.#maxRetries = options.maxRetries ?? DEFAULT_BUDGET_RETRIES;
  }

  /**
   * Opens a delegation ledger over `backend`, loading legacy `grant/` and
   * `revoked/` records and syncing the shared `delegation/log/` forward.
   */
  static async open(
    backend: Backend,
    options: DelegationLedgerOptions = {}
  ): Promise<DelegationLedger> {
    const budget = createBudgetBackend(backend, {
      defaultClockSkewMs: options.maxClockSkewMs,
      defaultMaxRetries: options.maxRetries,
    });
    const ledger = new DelegationLedger(backend, budget, options);
    await ledger.#initialLoad();
    return ledger;
  }

  /** Pre-upgrade stores use signed grants and terminal revocation markers for
   * key sharing. Losing a backend capability must never bypass newer authority.
   */
  static async usesLegacyMembership(
    backend: Backend,
    agent: string
  ): Promise<boolean> {
    await requireBudgetAdapter(backend, agent);
    return (
      !hasConditionalWrites(backend) &&
      !hasDelegationBudget(backend) &&
      (await backend.get(logKey(0))) === undefined &&
      !(await ConditionalBudgetStore.hasState(backend, agent))
    );
  }

  /** Resolve one scanned grant at a time without loading the other delegates
   * or replaying the shared log. A listing never writes a pending projection.
   */
  static activeGrantReader(
    backend: Backend
  ): (agent: string) => Promise<Delegation | undefined> {
    // Owner-only pushes list members too. An empty scan needs no budget store.
    let budget: DelegationBudgetBackend | undefined;
    return async (agent) => {
      if ((await backend.get(`revoked/${agent}`)) !== undefined)
        return undefined;
      if (!(await DelegationLedger.usesLegacyMembership(backend, agent)))
        budget ??= createBudgetBackend(backend);
      return (await readSelectedGrant(backend, budget, agent, 'list'))?.grant;
    };
  }

  /** Reads shared delegation log entries written by peer replicas. */
  sync(): Promise<void> {
    return this.#withLogLock(() => this.#syncLocked());
  }

  #withLogLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#logQueue.then(fn, fn);
    this.#logQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  async #syncLocked(): Promise<void> {
    for (;;) {
      const bytes = await this.#backend.get(logKey(this.#nextLogSeq));
      if (bytes === undefined) return;
      const entry = parseLogEntry(bytes, this.#nextLogSeq);
      if (entry === null) {
        throw new BudgetStateError(
          'corrupt_state',
          `delegation log entry ${this.#nextLogSeq} is corrupt`
        );
      }
      this.#applyLogEntry(entry);
      this.#nextLogSeq += 1;
    }
  }

  /** Registers or replaces a verified delegation, failing closed if revoked. */
  async grant(
    delegation: Delegation,
    options?: { readonly now?: number }
  ): Promise<GrantLedgerResult> {
    if (!verifyDelegation(delegation)) {
      throw new TypeError(
        `refusing to register an invalid delegation for ${delegation.agent}`
      );
    }
    const now = options?.now ?? this.#now();
    const frozen = freezeDelegation(delegation);
    const id = delegationId(frozen);

    try {
      await this.sync();
      await this.#ensureMigrated(frozen.agent);
      const authority = await this.#budget.readBudgetAuthority(frozen.agent);
      if (
        this.#revoked.has(frozen.agent) ||
        authority.revoked ||
        (await this.#backend.get(`revoked/${frozen.agent}`)) !== undefined
      ) {
        this.#revoked.add(frozen.agent);
        return {
          ok: false,
          code: 'revoked',
          reason:
            'agent is revoked; revocation is terminal — grant a fresh identity',
        };
      }

      // The log holds an intent. Only the budget CAS selects the active one.
      const appended = await this.#appendLog((seq) => ({
        v: 1,
        seq,
        kind: 'grant',
        delegation: frozen,
        delegationId: id,
        at: now,
      }));
      if (appended === undefined) {
        return {
          ok: false,
          code: 'conflict',
          reason: 'delegation log kept moving; retry',
        };
      }
      // If a concurrent revocation landed in the log ahead of our append, stay revoked.
      if (this.#revoked.has(frozen.agent)) {
        return {
          ok: false,
          code: 'revoked',
          reason:
            'agent is revoked; revocation is terminal — grant a fresh identity',
        };
      }
      await this.#writeGrantRecord(frozen, appended, 'prepare');
      const checkpoint = await this.#budget.activateGrant(
        frozen.agent,
        id,
        appended
      );
      if (typeof checkpoint === 'string') {
        return {
          ok: false,
          code: checkpoint,
          reason:
            checkpoint === 'revoked'
              ? 'agent is revoked'
              : 'delegation changed during publication; retry',
        };
      }
      await this.#writeGrantRecord(frozen, appended, 'publish');
      await this.#budget.recordBudgetAudit?.({
        delegationKey: frozen.agent,
        entry: {
          at: now,
          kind: 'grant',
          outcome: 'allow',
          delegationId: id,
          checkpointSeq: checkpoint.seq,
        },
      });
      return {
        ok: true,
        delegation: frozen,
        delegationId: id,
        checkpoint,
      };
    } catch (error) {
      if (error instanceof BudgetStateError) {
        return { ok: false, code: error.code, reason: error.message };
      }
      return {
        ok: false,
        code: 'storage_unavailable',
        reason: `delegation storage is unavailable for agent ${frozen.agent}`,
      };
    }
  }

  /**
   * Terminally revokes an agent by atomically updating its budget state record
   * (`putIf`), appending to the shared delegation log (`putIfAbsent`), and
   * writing the legacy `revoked/<agent>` tombstone for rollback compatibility.
   */
  async revoke(
    agent: string,
    by: string,
    options?: { readonly now?: number }
  ): Promise<RevokeLedgerResult> {
    const now = options?.now ?? this.#now();
    try {
      await this.sync();
      // A damaged legacy meter must not prevent an emergency revocation.
      // Keep migration pending so repaired totals can still seed an absent state.
      let damaged = false;
      try {
        await this.#ensureMigrated(agent);
      } catch (error) {
        if (
          !(error instanceof BudgetStateError) ||
          error.code !== 'corrupt_state'
        )
          throw error;
        damaged = true;
      }
      const current = this.#grants.get(agent);
      const limits =
        current === undefined ? ZERO_LIMITS : delegationBudgetLimits(current);
      const currentId = current === undefined ? null : delegationId(current);
      const prior = damaged
        ? (
            await this.#budget.readBudget({
              delegationKey: agent,
              delegationId: currentId,
              limits,
              now,
              eventsLimit: 0,
            })
          ).snapshot
        : undefined;
      const res =
        prior?.checkpoint.storageVersion === null
          ? ({
              status: this.#revoked.has(agent) ? 'already_revoked' : 'revoked',
              snapshot: prior,
            } as const)
          : await this.#budget.revokeBudget({
              delegationKey: agent,
              delegationId: currentId,
              actor: by,
              limits,
              now,
              maxRetries: this.#maxRetries,
            });
      if (res.status === 'rejected') {
        return { ok: false, code: res.code, reason: res.reason };
      }
      this.#revoked.add(agent);
      await this.#appendLog((seq) => ({
        v: 1,
        seq,
        kind: 'revoke',
        agent,
        by,
        at: now,
      }));
      const tombstone = encodeRecord(true);
      if (this.#backend.putIfAbsent !== undefined) {
        await this.#backend.putIfAbsent(`revoked/${agent}`, tombstone);
      } else {
        await this.#backend.put(`revoked/${agent}`, tombstone);
      }
      return {
        ok: true,
        alreadyRevoked: res.status === 'already_revoked',
        checkpoint: res.snapshot.checkpoint,
      };
    } catch (error) {
      if (error instanceof BudgetStateError) {
        return { ok: false, code: error.code, reason: error.message };
      }
      return {
        ok: false,
        code: 'storage_unavailable',
        reason: `delegation revocation storage is unavailable for agent ${agent}`,
      };
    }
  }

  /** Checks whether `agent` currently holds a live, non-revoked, unexpired grant. */
  async checkDelegate(
    agent: string,
    options?: { readonly now?: number }
  ): Promise<DelegateCheckResult> {
    const now = options?.now ?? this.#now();
    try {
      await this.sync();
      const d = await this.#resolveDelegation(agent);
      if (this.#revoked.has(agent)) {
        return {
          allow: false,
          code: 'revoked',
          reason: `agent ${agent} is revoked`,
        };
      }
      if (d === undefined) {
        return {
          allow: false,
          code: 'no_delegation',
          reason: `no delegation for agent ${agent}`,
        };
      }
      await this.#ensureMigrated(agent);
      const id = delegationId(d);
      const limits = delegationBudgetLimits(d);
      const report = await this.#budget.readBudget({
        delegationKey: agent,
        delegationId: id,
        limits,
        now,
        maxClockSkewMs: this.#maxClockSkewMs,
        eventsLimit: 0,
      });
      const { snapshot } = report;
      if (snapshot.revoked) {
        this.#revoked.add(agent);
        return {
          allow: false,
          code: 'revoked',
          reason: `agent ${agent} is revoked`,
        };
      }
      if (snapshot.activeDelegationId !== id) {
        return {
          allow: false,
          code: 'conflict',
          reason: 'delegation changed during authorization',
        };
      }
      if (snapshot.rejectionCode === 'clock_skew') {
        return {
          allow: false,
          code: 'clock_skew',
          reason:
            snapshot.rejectionReason ??
            `server clock regressed past authoritative budget checkpoint for agent ${agent}`,
        };
      }
      if (snapshot.expiry.status === 'not_yet_valid') {
        return {
          allow: false,
          code: 'not_yet_valid',
          reason: `delegation for agent ${agent} is not valid until ${snapshot.expiry.notBefore}`,
        };
      }
      if (snapshot.expiry.status === 'expired') {
        return {
          allow: false,
          code: 'expired',
          reason: `delegation for agent ${agent} expired at ${snapshot.expiry.notAfter}`,
        };
      }
      return { allow: true, delegation: d, delegationId: id, snapshot };
    } catch (error) {
      if (error instanceof BudgetStateError) {
        return { allow: false, code: error.code, reason: error.message };
      }
      return {
        allow: false,
        code: 'storage_unavailable',
        reason: `delegation storage is unavailable for agent ${agent}`,
      };
    }
  }

  /**
   * Read-only preflight over all incoming operations before landing: checks
   * revocation, delegation existence, path scope, validity window, and
   * projected lifetime/rolling/spend budgets across all contributing agents.
   */
  async preflightLand(input: {
    readonly headId?: string;
    readonly ops: readonly LandOperationRef[];
    readonly exempt?: (author: string) => boolean;
    readonly now?: number;
  }): Promise<LandGateResult> {
    const now = input.now ?? this.#now();
    try {
      await this.sync();
      const countByAgent = new Map<string, number>();
      const delegations = new Map<string, Delegation>();
      for (const op of input.ops) {
        const agent = op.author;
        if (input.exempt?.(agent) === true) continue;
        if (this.#revoked.has(agent)) {
          return {
            allow: false,
            code: 'revoked',
            reason: `agent ${agent} is revoked`,
            checkpoint: null,
          };
        }
        let d = delegations.get(agent);
        if (d === undefined) {
          d = await this.#resolveDelegation(agent);
          if (d === undefined) {
            return {
              allow: false,
              code: 'no_delegation',
              reason: `no delegation for agent ${agent}`,
              checkpoint: null,
            };
          }
          delegations.set(agent, d);
        }
        if (!d.paths.some((glob) => matchDelegationGlob(glob, op.path))) {
          return {
            allow: false,
            code: 'out_of_scope',
            reason: `${op.path} is outside ${agent}'s delegated scope`,
            checkpoint: null,
          };
        }
        countByAgent.set(agent, (countByAgent.get(agent) ?? 0) + 1);
      }

      const sortedAgents = [...countByAgent.keys()].sort();
      for (const agent of sortedAgents) {
        const count = countByAgent.get(agent) ?? 0;
        const d = delegations.get(agent);
        if (d === undefined) continue;
        await this.#ensureMigrated(agent);
        const limits = delegationBudgetLimits(d);
        const report = await this.#budget.readBudget({
          delegationKey: agent,
          delegationId: delegationId(d),
          limits,
          now,
          maxClockSkewMs: this.#maxClockSkewMs,
          eventsLimit: 0,
          operationId: input.headId,
        });
        const { snapshot, existingOperation } = report;
        const rejectPreflight = async (
          code: BudgetRejectionCode,
          reason: string
        ): Promise<LandGateResult> => {
          await this.#budget.recordBudgetAudit?.({
            delegationKey: agent,
            entry: {
              at: now,
              kind: 'check',
              outcome: 'deny',
              code,
              reason,
              ...(input.headId === undefined
                ? {}
                : { operationId: input.headId }),
              delegationId: delegationId(d),
              changes: count,
              spend: SPEND_PER_LAND,
              checkpointSeq: snapshot.checkpoint.seq,
            },
          });
          return {
            allow: false,
            code,
            reason,
            checkpoint: snapshot.checkpoint,
          };
        };
        if (snapshot.revoked) {
          this.#revoked.add(agent);
          return rejectPreflight('revoked', `agent ${agent} is revoked`);
        }
        if (snapshot.activeDelegationId !== delegationId(d))
          return rejectPreflight(
            'conflict',
            'delegation changed during authorization'
          );
        if (snapshot.rejectionCode === 'clock_skew') {
          return rejectPreflight(
            'clock_skew',
            snapshot.rejectionReason ??
              `server clock regressed past authoritative budget checkpoint for agent ${agent}`
          );
        }
        if (snapshot.expiry.status === 'not_yet_valid') {
          return rejectPreflight(
            'not_yet_valid',
            `delegation for agent ${agent} is not valid until ${snapshot.expiry.notBefore}`
          );
        }
        if (snapshot.expiry.status === 'expired') {
          return rejectPreflight(
            'expired',
            `delegation for agent ${agent} expired at ${snapshot.expiry.notAfter}`
          );
        }
        // When retrying a land whose budget charge already committed under
        // `headId` before head persistence failed, skip projecting a second
        // charge while still rejecting mismatched payloads.
        if (existingOperation != null) {
          const matches =
            existingOperation.kind === 'consume' &&
            (existingOperation.delegationId === null ||
              existingOperation.delegationId === delegationId(d)) &&
            existingOperation.changes === count &&
            existingOperation.spend === SPEND_PER_LAND &&
            existingOperation.spendUnit === SPEND_UNIT;
          if (!matches) {
            return rejectPreflight(
              'operation_conflict',
              `operation ${input.headId} was already charged with different budget values`
            );
          }
          continue;
        }
        if (snapshot.used.lifetimeChanges + count > limits.maxChanges) {
          return rejectPreflight(
            'change_budget_exceeded',
            `agent ${agent} is over its change budget`
          );
        }
        if (
          limits.maxChangesPerHour !== null &&
          snapshot.used.windowChanges + count > limits.maxChangesPerHour
        ) {
          return rejectPreflight(
            'rate_window_exceeded',
            `agent ${agent} is over its hourly rate window`
          );
        }
        if (snapshot.used.lifetimeSpend + SPEND_PER_LAND > limits.maxSpend) {
          return rejectPreflight(
            'spend_budget_exceeded',
            `agent ${agent} is over its spend budget`
          );
        }
      }

      return {
        allow: true,
        counts: sortedAgents.map((agent) => ({
          agent,
          changes: countByAgent.get(agent) ?? 0,
        })),
      };
    } catch (error) {
      if (error instanceof BudgetStateError) {
        return {
          allow: false,
          code: error.code,
          reason: error.message,
          checkpoint: null,
        };
      }
      return {
        allow: false,
        code: 'storage_unavailable',
        reason: 'delegation budget storage is unavailable',
        checkpoint: null,
      };
    }
  }

  /**
   * Charge each contributing delegate once per head. A batch spans several
   * conditional records, so the caller must journal its attempt for recovery.
   */
  async consumeForLand(input: LandConsumeInput): Promise<LandConsumeResult> {
    const now = input.now ?? this.#now();
    const opsByAgent = new Map<string, LandOperationRef[]>();
    for (const op of input.ops) {
      if (input.exempt?.(op.author) === true) continue;
      const list = opsByAgent.get(op.author) ?? [];
      list.push(op);
      opsByAgent.set(op.author, list);
    }
    const sortedAgents = [...opsByAgent.keys()].sort();
    if (sortedAgents.length > 1 && input.reservation === undefined) {
      return {
        allow: false,
        code: 'conflict',
        reason: 'multi-author consumption requires a durable land reservation',
        checkpoint: null,
      };
    }
    if (sortedAgents.length === 0) {
      return { allow: true, events: [], snapshots: [] };
    }
    try {
      await this.sync();
      const delegations = new Map<string, Delegation>();
      // Re-verify path scope against the freshly synced delegation before any
      // consumption, closing both direct-caller gaps and peer narrowing races.
      for (const agent of sortedAgents) {
        if (this.#revoked.has(agent)) {
          return {
            allow: false,
            code: 'revoked',
            reason: `agent ${agent} is revoked`,
            checkpoint: null,
          };
        }
        const d = await this.#resolveDelegation(agent);
        if (d === undefined) {
          return {
            allow: false,
            code: 'no_delegation',
            reason: `no delegation for agent ${agent}`,
            checkpoint: null,
          };
        }
        for (const op of opsByAgent.get(agent) ?? []) {
          if (!d.paths.some((glob) => matchDelegationGlob(glob, op.path))) {
            return {
              allow: false,
              code: 'out_of_scope',
              reason: `${op.path} is outside ${agent}'s delegated scope`,
              checkpoint: null,
            };
          }
        }
        delegations.set(agent, d);
      }
      const events: BudgetEvent[] = [];
      const snapshots: BudgetSnapshot[] = [];
      for (const agent of sortedAgents) {
        const changes = opsByAgent.get(agent)?.length ?? 0;
        const d = delegations.get(agent);
        if (d === undefined) continue;
        await this.#ensureMigrated(agent);
        const res = await this.#budget.consumeBudget({
          delegationKey: agent,
          delegationId: delegationId(d),
          operationId: input.headId,
          reservation: input.reservation,
          clock: input.now === undefined ? this.#now : undefined,
          changes,
          spend: SPEND_PER_LAND,
          spendUnit: SPEND_UNIT,
          limits: delegationBudgetLimits(d),
          now,
          maxClockSkewMs: this.#maxClockSkewMs,
          maxRetries: this.#maxRetries,
        });
        if (res.status === 'rejected') {
          if (res.code === 'revoked') this.#revoked.add(agent);
          return {
            allow: false,
            code: res.code,
            reason: res.reason,
            checkpoint: res.snapshot?.checkpoint ?? null,
          };
        }
        if (
          input.reservation !== undefined &&
          res.event.reservationId !== input.reservation.id
        ) {
          return {
            allow: false,
            code: 'conflict',
            reason: 'another attempt reserved this signed head',
            checkpoint: res.snapshot.checkpoint,
          };
        }
        events.push(res.event);
        snapshots.push(res.snapshot);
      }
      return { allow: true, events, snapshots };
    } catch (error) {
      if (error instanceof BudgetStateError) {
        return {
          allow: false,
          code: error.code,
          reason: error.message,
          checkpoint: null,
        };
      }
      return {
        allow: false,
        code: 'storage_unavailable',
        reason: 'delegation budget storage is unavailable',
        checkpoint: null,
      };
    }
  }

  /** Replayable compensation for an aborted land, scoped to this attempt. */
  async releaseLand(
    headId: string,
    reservationId: string,
    agents: readonly string[]
  ): Promise<void> {
    for (const agent of agents) {
      await requireBudgetAdapter(this.#backend, agent);
      const current = this.#grants.get(agent);
      const result = await this.#budget.releaseBudget({
        delegationKey: agent,
        operationId: headId,
        reservationId,
        limits:
          current === undefined ? ZERO_LIMITS : delegationBudgetLimits(current),
        now: this.#now(),
      });
      if (result.status === 'rejected') throw new Error(result.reason);
    }
  }

  /**
   * Idempotently applies a legacy recovery meter entry (from pre-THA-116
   * `meta/land-effects/` outboxes) through the atomic budget contract without
   * stamping historical totals into the active rolling window. Throws on
   * storage, conflict, or integrity rejection so callers retain the outbox.
   */
  async recoverLegacyMeter(input: {
    readonly headId: string;
    readonly agent: string;
    readonly changes: number;
    readonly now?: number;
  }): Promise<void> {
    const now = input.now ?? this.#now();
    await this.sync();
    // Recovery records a historical fact. A later scope change cannot
    // invalidate a committed outbox or change the amount it charged.
    const d =
      this.#grants.get(input.agent) ??
      (await this.#resolveDelegation(input.agent));
    if (d === undefined) return;
    await this.#ensureMigrated(input.agent);
    const res = await this.#budget.consumeBudget({
      delegationKey: input.agent,
      delegationId: delegationId(d),
      operationId: input.headId,
      changes: input.changes,
      spend: SPEND_PER_LAND,
      spendUnit: SPEND_UNIT,
      limits: delegationBudgetLimits(d),
      now,
      maxClockSkewMs: this.#maxClockSkewMs,
      maxRetries: this.#maxRetries,
      recovery: true,
    });
    if (res.status === 'rejected') {
      throw new Error(
        `failed to recover legacy land meter (${res.code}): ${res.reason}`
      );
    }
  }

  /** Returns all active (non-revoked) delegations after syncing peer writes. */
  async activeGrants(): Promise<Delegation[]> {
    await this.sync();
    const active: Delegation[] = [];
    for (const agent of this.#grants.keys()) {
      const d = await this.#resolveDelegation(agent);
      if (d === undefined) continue;
      if (this.#revoked.has(agent)) continue;
      if (await this.#isRevokedAfterSync(agent)) continue;
      active.push(d);
    }
    return active.sort((a, b) => a.agent.localeCompare(b.agent));
  }

  /** Returns true if `agent` is revoked in the log, legacy keys, or budget state. */
  async isRevoked(agent: string): Promise<boolean> {
    await this.sync();
    return this.#isRevokedAfterSync(agent);
  }

  async #isRevokedAfterSync(agent: string): Promise<boolean> {
    if (this.#revoked.has(agent)) return true;
    const legacyRevoked = await this.#backend.get(`revoked/${agent}`);
    if (legacyRevoked !== undefined) {
      this.#revoked.add(agent);
      return true;
    }
    await requireBudgetAdapter(this.#backend, agent);
    if ((await this.#budget.readBudgetAuthority(agent)).revoked) {
      this.#revoked.add(agent);
      return true;
    }
    return false;
  }

  /**
   * Read/audit view of one delegate's remaining allowance, consumed events,
   * expiry, rejection reason, and authoritative checkpoint without exposing
   * private content. Returns `undefined` when the agent has never been granted
   * or revoked in this scope.
   */
  async inspectBudget(
    agent: string,
    options?: { readonly now?: number; readonly eventsLimit?: number }
  ): Promise<DelegationBudgetReport | undefined> {
    const now = options?.now ?? this.#now();
    return this.#inspectBudget(agent, now, options?.eventsLimit, true);
  }

  async #inspectBudget(
    agent: string,
    now: number,
    eventsLimit: number | undefined,
    retry: boolean
  ): Promise<DelegationBudgetReport | undefined> {
    await this.sync();
    const d = await this.#resolveDelegation(agent);
    const hasLegacyRevoked =
      this.#revoked.has(agent) ||
      (await this.#backend.get(`revoked/${agent}`)) !== undefined;
    if (hasLegacyRevoked) this.#revoked.add(agent);
    if (d === undefined && !hasLegacyRevoked) {
      // Check whether any budget state was written directly for this agent.
      const probe = await this.#budget.readBudget({
        delegationKey: agent,
        delegationId: null,
        limits: ZERO_LIMITS,
        now,
        maxClockSkewMs: this.#maxClockSkewMs,
        eventsLimit: 0,
      });
      if (
        probe.snapshot.checkpoint.storageVersion === null &&
        probe.snapshot.checkpoint.seq === 0 &&
        !probe.snapshot.revoked
      ) {
        return undefined;
      }
    }
    await this.#ensureMigrated(agent);
    const limits = d === undefined ? ZERO_LIMITS : delegationBudgetLimits(d);
    const id = d === undefined ? null : delegationId(d);
    const report = await this.#budget.readBudget({
      delegationKey: agent,
      delegationId: id,
      limits,
      now,
      maxClockSkewMs: this.#maxClockSkewMs,
      eventsLimit,
    });
    const { snapshot } = report;
    // A replacement may have activated since the limits were read. Recompute
    // the whole window once, then refuse to report a moving target.
    if (id !== null && snapshot.activeDelegationId !== id) {
      if (retry) return this.#inspectBudget(agent, now, eventsLimit, false);
      throw new Error('grant changed repeatedly during budget inspection');
    }
    if (snapshot.revoked) this.#revoked.add(agent);
    return {
      agent,
      operator: d?.operator ?? null,
      delegationId: id ?? snapshot.activeDelegationId,
      revoked: snapshot.revoked,
      revokedAt:
        snapshot.revokedAt === null
          ? null
          : new Date(snapshot.revokedAt).toISOString(),
      revokedBy: snapshot.revokedBy,
      limits: {
        maxChanges: limits.maxChanges,
        maxSpend: limits.maxSpend,
        spendUnit: limits.spendUnit,
        maxChangesPerHour: limits.maxChangesPerHour,
        rollingWindowMs: limits.rollingWindowMs,
        notBefore: snapshot.expiry.notBefore,
        notAfter: snapshot.expiry.notAfter,
      },
      expiry: snapshot.expiry,
      used: snapshot.used,
      remaining: snapshot.remaining,
      eligible: snapshot.eligible,
      rejectionCode: snapshot.rejectionCode,
      rejectionReason: snapshot.rejectionReason,
      lastRejection: report.lastRejection,
      checkpoint: snapshot.checkpoint,
      events: report.events,
      audit: report.audit,
    };
  }

  async #initialLoad(): Promise<void> {
    for (const key of await this.#backend.list('grant/')) {
      const agent = key.slice('grant/'.length);
      if (agent.includes('/')) continue;
      const grant = await this.#resolveDelegation(agent);
      if (grant !== undefined) this.#grants.set(agent, grant);
    }
    for (const key of await this.#backend.list('revoked/')) {
      this.#revoked.add(key.slice('revoked/'.length));
    }
    await this.sync();
  }

  /** Only a writable ledger repairs interrupted projections. */
  async #resolveDelegation(agent: string): Promise<Delegation | undefined> {
    const selected = await readSelectedGrant(
      this.#backend,
      this.#budget,
      agent,
      this.#grants.has(agent) ? 'lookup' : 'legacy'
    );
    if (selected?.pendingSeq !== undefined)
      await this.#writeGrantRecord(
        selected.grant,
        selected.pendingSeq,
        'publish'
      );
    return selected?.grant;
  }

  #applyLogEntry(entry: DelegationLogEntry): void {
    if (entry.kind === 'grant') {
      this.#grants.set(entry.delegation.agent, entry.delegation);
    } else {
      this.#revoked.add(entry.agent);
    }
  }

  #appendLog(
    build: (seq: number) => DelegationLogEntry
  ): Promise<number | undefined> {
    return this.#withLogLock(async () => {
      await this.#syncLocked();
      for (let tries = 0; tries < APPEND_TRIES; tries++) {
        const seq = this.#nextLogSeq;
        const entry = build(seq);
        const bytes = encodeRecord(entry);
        const key = logKey(seq);
        const won =
          this.#backend.putIfAbsent !== undefined
            ? await this.#backend.putIfAbsent(key, bytes)
            : (await this.#backend.putIf(key, bytes, { absent: true }))
                .status === 'written';
        if (won) {
          this.#applyLogEntry(entry);
          this.#nextLogSeq = seq + 1;
          return seq;
        }
        const existingBytes = await this.#backend.get(key);
        if (existingBytes === undefined) continue;
        const parsed = parseLogEntry(existingBytes, seq);
        if (parsed === null) {
          throw new BudgetStateError(
            'corrupt_state',
            `delegation log entry ${seq} is corrupt`
          );
        }
        this.#applyLogEntry(parsed);
        this.#nextLogSeq = seq + 1;
      }
      return undefined;
    });
  }

  /** Preserve newer in-flight grants when finishing an earlier projection. */
  async #writeGrantRecord(
    delegation: Delegation,
    seq: number,
    phase: 'prepare' | 'publish'
  ): Promise<void> {
    const key = `grant/${delegation.agent}`;
    for (let i = 0; i < this.#maxRetries; i++) {
      const current = await this.#backend.getVersioned(key);
      const { grant, pending } = grantProjection(current?.bytes);
      const { grantSeq, revoked } = await this.#budget.readBudgetAuthority(
        delegation.agent
      );
      if (revoked || (grantSeq !== null && grantSeq > seq)) return;
      if (phase === 'publish' && (grantSeq !== seq || !pending.includes(seq))) {
        if (
          grant !== undefined &&
          verifyDelegation(grant) &&
          delegationId(grant) === delegationId(delegation)
        )
          return;
        throw new Error('grant changed during publication');
      }
      const remaining =
        phase === 'prepare'
          ? [...pending.filter((n) => grantSeq === null || n >= grantSeq), seq]
          : pending.filter((n) => n > seq);
      const written = await this.#backend.putIf(
        key,
        encodeRecord({
          ...(phase === 'prepare' ? grant : delegation),
          ...(remaining.length === 0 ? {} : { pendingGrants: remaining }),
        }),
        current === undefined ? { absent: true } : { version: current.version }
      );
      if (written.status === 'written') return;
    }
    throw new Error(
      `grant record for ${delegation.agent} kept contending during publish`
    );
  }

  /**
   * Migrates pre-THA-116 `meter/<agent>`, `meter-land/<head>/<agent>`, and
   * `revoked/<agent>` records once into `budget/v1/` via conditional create.
   * Untimestamped historical totals become lifetime totals only (never stamped
   * into the active rolling window).
   */
  async #ensureMigrated(agent: string): Promise<void> {
    await requireBudgetAdapter(this.#backend, agent);
    if (this.#migrated.has(agent)) return;
    if (hasDelegationBudget(this.#backend)) {
      // Record the authority before even the first native write. A revocation
      // can commit there and stop before its log entry or tombstone is durable.
      await this.#backend.putIf(nativeBudgetKey(agent), encodeRecord(true), {
        absent: true,
      });
    }
    let lifetimeChanges = 0;
    let lifetimeSpend = 0;
    let hasLegacy = false;
    const legacyOps: LegacyOperationReceipt[] = [];

    const meterBytes = await this.#backend.get(`meter/${agent}`);
    if (meterBytes !== undefined) {
      try {
        const m = decodeRecord(meterBytes) as {
          changes?: unknown;
          spend?: unknown;
        };
        if (
          typeof m.changes === 'number' &&
          Number.isSafeInteger(m.changes) &&
          m.changes >= 0 &&
          typeof m.spend === 'number' &&
          Number.isFinite(m.spend) &&
          m.spend >= 0
        ) {
          lifetimeChanges += m.changes;
          lifetimeSpend += m.spend;
          hasLegacy = true;
        } else {
          throw new TypeError('invalid totals');
        }
      } catch {
        throw new BudgetStateError(
          'corrupt_state',
          `invalid legacy meter for agent ${agent}`
        );
      }
    }

    const encodedAgent = encodeURIComponent(agent);
    for (const key of await this.#backend.list('meter-land/')) {
      if (!key.endsWith(`/${encodedAgent}`)) continue;
      const bytes = await this.#backend.get(key);
      if (bytes === undefined) continue;
      try {
        const m = decodeRecord(bytes) as {
          head?: unknown;
          agent?: unknown;
          changes?: unknown;
          spend?: unknown;
        };
        if (
          m.agent === agent &&
          typeof m.head === 'string' &&
          m.head.length > 0 &&
          typeof m.changes === 'number' &&
          Number.isSafeInteger(m.changes) &&
          m.changes >= 0 &&
          typeof m.spend === 'number' &&
          Number.isFinite(m.spend) &&
          m.spend >= 0
        ) {
          lifetimeChanges += m.changes;
          lifetimeSpend += m.spend;
          hasLegacy = true;
          legacyOps.push({
            operationId: m.head,
            delegationId: null,
            changes: m.changes,
            spend: m.spend,
            at: 0,
          });
        } else {
          throw new TypeError('invalid delta');
        }
      } catch {
        throw new BudgetStateError(
          'corrupt_state',
          `invalid legacy meter delta for agent ${agent}`
        );
      }
    }

    const legacyRevoked =
      this.#revoked.has(agent) ||
      (await this.#backend.get(`revoked/${agent}`)) !== undefined;
    if (legacyRevoked) {
      this.#revoked.add(agent);
      hasLegacy = true;
    }

    if (hasLegacy) {
      const current = this.#grants.get(agent);
      await this.#budget.seedLegacyBudget({
        delegationKey: agent,
        delegationId: current === undefined ? null : delegationId(current),
        lifetimeChanges,
        lifetimeSpend,
        revoked: legacyRevoked,
        operations: legacyOps,
      });
    }
    this.#migrated.add(agent);
  }
}
