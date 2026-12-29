import type { RunRecord, RunState } from '../src/trusted/run-state';
import { receiveArtifacts } from './output';
import type { RunQueue } from './queue';
import type { remoteRunner } from './remote';
import { type Capacity, WorkerSlots } from './slots';
import type { WorkerEnvironment, Workload } from './workload';

type Attempt = NonNullable<Awaited<ReturnType<RunQueue['claim']>>>;

// One pool per Linux supervisor, independent of how many workspaces Hub
// serves. Redelivery after a restart claims only queued or lost attempts.
export class RunnerPool {
  readonly #pending = new Set<string>();
  readonly #slots: WorkerSlots;
  readonly #leaseMs: number;
  readonly #remote?: ReturnType<typeof remoteRunner>;

  constructor({
    leaseMs = 5_000,
    remote,
    ...capacity
  }: Capacity & {
    leaseMs?: number;
    remote?: ReturnType<typeof remoteRunner>;
  }) {
    this.#remote = remote;
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 100 || leaseMs > 60_000)
      throw new RangeError('Invalid worker limit or lease');
    this.#slots = new WorkerSlots(capacity);
    this.#leaseMs = leaseMs;
  }

  stats() {
    return this.#slots.stats();
  }

  async dispatch(
    queue: RunQueue,
    id: string,
    environment: WorkerEnvironment,
    approve?: (run: Workload) => void
  ): Promise<boolean> {
    const state = await queue.status(id);
    if (state.status !== 'queued' && state.status !== 'lost') return false;
    // Redelivery must not take another place in line while the same
    // attempt waits. The durable claim still arbitrates across supervisors.
    const key = queue.attemptKey(state);
    if (this.#pending.has(key)) return false;
    const slot = this.#slots.request(
      queue.tenant,
      state.kind === 'development'
    );
    if (slot === null) return false;
    this.#pending.add(key);
    try {
      await slot.ready;
      const attempt = await queue
        .claim(id, environment, this.#leaseMs, state)
        .finally(() => this.#pending.delete(key));
      if (attempt === null) return false;
      await this.#supervise(attempt, environment, approve);
      return true;
    } finally {
      slot.release();
    }
  }

  // Serialize renewals with the pre-exec check and final write. A separate
  // deadline stops the worker even when a storage request stops answering.
  async #supervise(
    attempt: Attempt,
    environment: WorkerEnvironment,
    approve?: (run: Workload) => void
  ) {
    const { grant, definition, update, deadline, onRenew, capture, stage } =
      attempt;
    let running = false;
    let stopped = false;
    let writes = Promise.resolve();
    const stop = () => {
      stopped = true;
      environment.revoke(grant);
    };
    let watchdog = setTimeout(stop, deadline() - Date.now());
    const renew = (start = false) => {
      writes = writes
        .then(async () => {
          if (stopped) return;
          running ||= start;
          if (!(await update(running ? 'running' : 'starting'))) return stop();
          clearTimeout(watchdog);
          watchdog = setTimeout(stop, deadline() - Date.now());
        })
        .catch(stop);
      return writes;
    };
    const heartbeat = () => {
      void renew().then(() => {
        if (!stopped) pulse = setTimeout(heartbeat, this.#leaseMs / 3);
      });
    };
    let pulse = setTimeout(heartbeat, this.#leaseMs / 3);
    const unsubscribe = onRenew(renew);
    let outcome: RunState['status'] | 'busy' = 'lost';
    let output: RunRecord['output'];
    let result: Awaited<ReturnType<typeof receiveArtifacts>> | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      if (environment.definition.approval === 'required') approve?.(grant);
      const start = async () => {
        await renew(true);
        if (stopped) throw new Error('Lease ended');
        if (definition.timeoutMs !== null)
          timeout = setTimeout(() => {
            outcome = 'timed_out';
            stop();
          }, definition.timeoutMs);
        return deadline();
      };
      const received =
        this.#remote !== undefined && capture !== undefined
          ? await this.#remote(attempt, capture, start, () => stopped)
          : await runLocal(attempt, environment, start);
      clearTimeout(timeout);
      if (received === 'busy') outcome = 'busy';
      else if (!stopped && !received.interrupted) {
        result = received;
        const { files, exitCode } = received;
        // Upload under the live lease. Only the final conditional write can
        // make these files visible, even if cancellation wins during staging.
        if (files !== null) output = await stage(files);
        if (stopped) return;
        outcome =
          definition.secrets.length > 0
            ? 'finished'
            : files !== null && exitCode === 0 && received.passed
              ? 'passed'
              : 'failed';
      }
    } finally {
      unsubscribe();
      stop();
      clearTimeout(pulse);
      clearTimeout(timeout);
      await writes;
      clearTimeout(watchdog);
      if (outcome === 'busy') await attempt.release();
      else await update(outcome, output, result);
    }
  }
}

async function runLocal(
  { source, grant, definition, capture }: Attempt,
  environment: WorkerEnvironment,
  start: () => Promise<number>
) {
  const worker = await environment.start(await source(), grant, start);
  const [result] = await Promise.all([
    receiveArtifacts(worker.upload, definition.artifacts ?? []),
    capture?.drain(worker.stdout),
    worker.exited,
  ]);
  return {
    ...result,
    passed: environment.passed(grant) === true,
    interrupted: environment.interrupted(grant),
  };
}
