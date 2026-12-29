import type { RunRecord, RunState } from '../src/trusted/run-state';
import { receiveArtifacts } from './output';
import type { RunQueue } from './queue';
import type { remoteRunner } from './remote';
import type { WorkerEnvironment, Workload } from './workload';

type Attempt = NonNullable<Awaited<ReturnType<RunQueue['claim']>>>;

// One pool per Linux supervisor, independent of how many workspaces Hub
// serves. Redelivery after a restart claims only queued or lost attempts.
export class RunnerPool {
  readonly #limit: number;
  readonly #leaseMs: number;
  #active = 0;
  readonly #remote?: ReturnType<typeof remoteRunner>;

  constructor({
    limit,
    leaseMs = 5_000,
    remote,
  }: {
    limit: number;
    leaseMs?: number;
    remote?: ReturnType<typeof remoteRunner>;
  }) {
    this.#remote = remote;
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      !Number.isSafeInteger(leaseMs) ||
      leaseMs < 100 ||
      leaseMs > 60_000
    )
      throw new RangeError('Invalid worker limit or lease');
    this.#limit = limit;
    this.#leaseMs = leaseMs;
  }

  async dispatch(
    queue: RunQueue,
    id: string,
    environment: WorkerEnvironment,
    approve?: (run: Workload) => void
  ): Promise<boolean> {
    if (this.#active >= this.#limit) return false;
    this.#active++;
    try {
      const attempt = await queue.claim(id, environment, this.#leaseMs);
      if (attempt === null) return false;
      await this.#supervise(attempt, environment, approve);
      return true;
    } finally {
      this.#active--;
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
