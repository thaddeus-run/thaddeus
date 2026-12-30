import {
  DEFAULT_ROLLING_WINDOW_MS,
  type Delegation,
  verifyDelegation,
} from './delegation';

// An agent's running totals against its delegation caps.
export interface Usage {
  readonly changes: number;
  readonly spend: number;
}

// Lightweight in-memory enforcement helper for local/single-process use (e.g.
// examples and unit tests). Production and multi-node deployments use
// `DelegationLedger` over a `ConditionalBackend` so expiry, revocation, rolling
// windows, and budget counters are durable and atomic across replicas.
export class AgentRegistry {
  readonly #grants: Map<string, Delegation> = new Map();
  readonly #quarantine: Set<string> = new Set();
  readonly #meter: Map<string, { changes: number; spend: number }> = new Map();
  readonly #window: Map<string, { at: number; changes: number }[]> = new Map();
  readonly #now: () => number;

  // The clock is injectable so window and grant expiry are testable without sleeping.
  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** Current wall-clock time in ms from this registry's clock. */
  now(): number {
    return this.#now();
  }

  // Verify and store a delegation (one active per agent; re-register replaces).
  // Throws TypeError on an invalid delegation. Re-registering replaces the
  // grant but does NOT reset the meter — the budget is a lifetime cap.
  //
  // Revocation is TERMINAL: register does NOT clear quarantine, so a revoked
  // agent stays blocked even if re-registered. Replace a compromised agent
  // with a new identity rather than un-revoking (there is no unrevoke).
  register(d: Delegation): void {
    if (!verifyDelegation(d)) {
      throw new TypeError(
        `refusing to register an invalid delegation for ${d.agent}`
      );
    }
    const copy: Delegation = Object.freeze({
      ...d,
      paths: Object.freeze([...d.paths]),
      sig: d.sig.slice(),
    });
    this.#grants.set(d.agent, copy);
  }

  // Quarantine an agent: delegationPolicy then rejects all its ops at land.
  // Revocation is terminal — there is no unrevoke.
  revoke(agent: string): void {
    this.#quarantine.add(agent);
  }

  isRevoked(agent: string): boolean {
    return this.#quarantine.has(agent);
  }

  // The active (verified) delegation for an agent, or undefined.
  delegationFor(agent: string): Delegation | undefined {
    return this.#grants.get(agent);
  }

  // Attribution: the operator did the agent acts for, or undefined.
  operatorOf(agent: string): string | undefined {
    return this.#grants.get(agent)?.operator;
  }

  // Metered totals (default { changes: 0, spend: 0 }).
  usage(agent: string): Usage {
    const u = this.#meter.get(agent);
    return u === undefined
      ? { changes: 0, spend: 0 }
      : { changes: u.changes, spend: u.spend };
  }

  #accumulate(agent: string, changes: number, spend: number): void {
    if (!this.#grants.has(agent)) {
      throw new TypeError(
        `cannot record usage for unregistered agent ${agent}`
      );
    }
    if (!Number.isInteger(changes) || changes < 0) {
      throw new TypeError('changes must be a non-negative integer');
    }
    if (!Number.isFinite(spend) || spend < 0) {
      throw new TypeError('spend must be a finite number >= 0');
    }
    const u = this.#meter.get(agent) ?? { changes: 0, spend: 0 };
    this.#meter.set(agent, {
      changes: u.changes + changes,
      spend: u.spend + spend,
    });
  }

  // After a successful land: += `changes` and += `spend` for the agent.
  record(agent: string, changes: number, spend = 0): void {
    this.#accumulate(agent, changes, spend);
    if (changes > 0) {
      const windowMs =
        this.#grants.get(agent)?.rollingWindowMs ?? DEFAULT_ROLLING_WINDOW_MS;
      const entries = this.#window.get(agent) ?? [];
      entries.push({ at: this.#now(), changes });
      this.#window.set(agent, this.#prune(entries, windowMs));
    }
  }

  // Restore persisted lifetime totals without stamping historical counts into
  // the active rolling window.
  replayMeter(agent: string, changes: number, spend = 0): void {
    this.#accumulate(agent, changes, spend);
  }

  // Changes landed within the trailing rolling window.
  recentChanges(agent: string): number {
    const entries = this.#window.get(agent);
    if (entries === undefined) {
      return 0;
    }
    const windowMs =
      this.#grants.get(agent)?.rollingWindowMs ?? DEFAULT_ROLLING_WINDOW_MS;
    const pruned = this.#prune(entries, windowMs);
    this.#window.set(agent, pruned);
    return pruned.reduce((sum, e) => sum + e.changes, 0);
  }

  #prune(
    entries: readonly { at: number; changes: number }[],
    windowMs: number
  ): { at: number; changes: number }[] {
    const cutoff = this.#now() - windowMs;
    return entries.filter((e) => e.at > cutoff);
  }
}
