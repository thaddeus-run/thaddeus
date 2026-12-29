import { OUTSTANDING } from './admission';
import { WORKER_MIB } from './start';

export interface Capacity {
  readonly limit: number;
  readonly perTenant?: number;
  readonly tenantMemoryMiB?: number;
  readonly maxWaiting?: number;
}

interface Ticket {
  tenant: string;
  persistent: boolean;
  grant: () => void;
}

// Each slot reserves the launcher's one CPU and hard memory limit. A ticket
// waits without a sandbox or any source bytes. Only the supervisor owns slots.
export class WorkerSlots {
  readonly #limit: number;
  readonly #perTenant: number;
  readonly #maxWaiting: number;
  readonly #active = new Map<Ticket, number>();
  #waiting: Ticket[] = [];
  #last?: string;
  #peakActive = 0;
  #peakWaiting = 0;
  #refused = 0;
  #workerMs = 0;

  constructor({
    limit,
    perTenant = 1,
    tenantMemoryMiB = perTenant * WORKER_MIB,
    maxWaiting = 32,
  }: Capacity) {
    if (
      ![limit, perTenant, tenantMemoryMiB, maxWaiting].every(
        (n) => Number.isSafeInteger(n) && n > 0
      ) ||
      tenantMemoryMiB < WORKER_MIB
    )
      throw new RangeError('Invalid worker capacity');
    this.#limit = limit;
    this.#perTenant = Math.min(
      perTenant,
      Math.floor(tenantMemoryMiB / WORKER_MIB)
    );
    this.#maxWaiting = maxWaiting;
  }

  stats() {
    const now = performance.now();
    let workerMs = this.#workerMs;
    for (const start of this.#active.values()) workerMs += now - start;
    return {
      active: this.#active.size,
      waiting: this.#waiting.length,
      peakActive: this.#peakActive,
      peakWaiting: this.#peakWaiting,
      refused: this.#refused,
      workerMs: Math.floor(workerMs),
    };
  }

  // Indefinite sessions cannot wait for each other. Leave one slot for
  // finite work on shared hosts, and refuse a wait that needs a session to end.
  request(tenant: string, persistent = false) {
    const active = [...this.#active.keys()];
    const sessions = active.filter((job) => job.persistent);
    const fits = (jobs: Ticket[]) =>
      jobs.length < this.#limit &&
      jobs.filter((job) => job.tenant === tenant).length < this.#perTenant;
    const available = fits(active);
    if (
      (persistent &&
        (!available || sessions.length >= Math.max(1, this.#limit - 1))) ||
      (!available &&
        (!fits(sessions) ||
          this.#waiting.length >= this.#maxWaiting ||
          this.#waiting.filter((job) => job.tenant === tenant).length >=
            OUTSTANDING))
    ) {
      this.#refused++;
      return null;
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    const ticket = { tenant, persistent, grant: resolve };
    if (available) this.#grant(ticket);
    else {
      this.#waiting.push(ticket);
      this.#peakWaiting = Math.max(this.#peakWaiting, this.#waiting.length);
    }
    return {
      ready: promise,
      granted: () => this.#active.has(ticket),
      release: () => this.#release(ticket),
    };
  }

  #grant(ticket: Ticket) {
    this.#last = ticket.tenant;
    this.#active.set(ticket, performance.now());
    this.#peakActive = Math.max(this.#peakActive, this.#active.size);
    ticket.grant();
  }

  // A release frees at most one slot. Rotate that tenant's remaining jobs
  // to the tail, preserving FIFO within each tenant and skipping capped ones.
  #release(ticket: Ticket) {
    const start = this.#active.get(ticket);
    if (start === undefined) {
      this.#waiting = this.#waiting.filter((job) => job !== ticket);
      return;
    }
    this.#workerMs += performance.now() - start;
    this.#active.delete(ticket);
    const active = [...this.#active.keys()];
    const eligible = this.#waiting.filter(
      ({ tenant }) =>
        active.filter((job) => job.tenant === tenant).length < this.#perTenant
    );
    const next =
      eligible.find((job) => job.tenant !== this.#last) ?? eligible[0];
    if (next === undefined) return;
    this.#waiting = [
      ...this.#waiting.filter((job) => job.tenant !== next.tenant),
      ...this.#waiting.filter(
        (job) => job.tenant === next.tenant && job !== next
      ),
    ];
    this.#grant(next);
  }
}
