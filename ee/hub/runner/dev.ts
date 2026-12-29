// The development runner is the only process that launches Linux workers.
// No user credential, service signing key or storage binding reaches it.
import { ready } from '@thaddeus.run/identity';

import { channel, type Job, type Result } from './channel';
import { Capture, receiveArtifacts } from './output';
import { workerRuntime } from './profile';
import { type Capacity, WorkerSlots } from './slots';
import { startWorker } from './start';

async function launch(
  job: Job,
  lifetime: AbortController,
  capture: Capture,
  deadline: () => number
): Promise<Result> {
  const { identity, files, paths } = job;
  const check = () => {
    lifetime.signal.throwIfAborted();
    if (Date.now() >= deadline()) throw new Error('Lease expired');
  };
  if (identity.checkpoint === undefined || job.runtime !== workerRuntime())
    throw new Error('Wrong worker');
  const worker = await startWorker(
    {
      tenant: identity.tenant,
      repo: identity.repo,
      checkpointId: identity.checkpoint,
      file(path) {
        check();
        const bytes = files[paths.indexOf(path)];
        if (bytes === undefined) throw new Error('Missing source');
        return Promise.resolve(bytes);
      },
    },
    job,
    {},
    {
      capture: true,
      identity,
      signal: lifetime.signal,
      dependencies: [],
      check,
      resolve: () => Promise.resolve({}),
      execDeadline: deadline,
      finish: () => lifetime.abort(),
    }
  );
  const [result, code] = await Promise.all([
    receiveArtifacts(worker.upload, job.artifacts ?? []),
    worker.exited,
    capture.drain(worker.stdout),
  ]);
  return { ...result, passed: code === 0, interrupted: worker.interrupted() };
}

// A runner stops a job if its tenant stops renewing, even when the Hub
// process is killed. Keep the final reply only until the last lease ends.
function run(job: Job, until: number) {
  const lifetime = new AbortController();
  const capture = new Capture();
  const state: { until: number; result?: Result; failed?: boolean } = { until };
  const done = launch(job, lifetime, capture, () => state.until).then(
    (result) => {
      state.result = result;
    },
    () => {
      state.failed = true;
    }
  );
  return { state, done, lifetime, capture };
}

interface Reservation {
  readonly tenant: string;
  readonly slot: NonNullable<ReturnType<WorkerSlots['request']>>;
  until: number;
  active?: ReturnType<typeof run>;
}

export async function serveChecks(
  port: number,
  secret: string,
  capacity: Capacity = { limit: 2 }
) {
  await ready();
  const wire = channel(secret);
  const slots = new WorkerSlots(capacity);
  const jobs = new Map<string, Reservation>();
  const seen = new Map<string, number>();
  // Keep the reservation through teardown, even if an expiry and a
  // cancellation arrive together.
  const retire = async (id: string) => {
    const entry = jobs.get(id);
    if (entry === undefined) return;
    jobs.delete(id);
    entry.active?.lifetime.abort();
    await entry.active?.done;
    entry.slot.release();
  };
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [id, job] of jobs) if (job.until <= now) void retire(id);
    for (const [id, expires] of seen) if (expires <= now) seen.delete(id);
  }, 100);
  sweep.unref();
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port,
    maxRequestBodySize: 16 * 1024 * 1024,
    async fetch(request) {
      const delivery = await wire.open(request).catch(() => null);
      if (delivery === null || !('until' in delivery))
        return new Response(null, { status: 403 });
      const { id, until, job, reserve } = delivery;
      if (until === 0) {
        await retire(id);
        return new Response(null, { status: 204 });
      }
      const now = Date.now();
      if (until <= now || until > now + 60_000)
        return new Response(null, { status: 409 });

      // Only a small authenticated ticket waits. The tenant object sends
      // source once this supervisor has reserved the corresponding budget.
      if (reserve !== undefined) {
        if (seen.has(id) || jobs.has(id))
          return new Response(null, { status: 409 });
        const slot = slots.request(reserve);
        if (slot === null) return new Response(wire.seal({ id, busy: true }));
        seen.set(id, until);
        jobs.set(id, { slot, tenant: reserve, until });
      }
      const entry = jobs.get(id);
      if (entry === undefined || entry.until <= now)
        return new Response(null, { status: 409 });
      entry.until = Math.max(entry.until, until);
      if (job !== undefined) {
        if (
          !entry.slot.granted() ||
          entry.active !== undefined ||
          job.identity.id !== id ||
          job.identity.tenant !== entry.tenant ||
          job.kind === 'development'
        )
          return new Response(null, { status: 409 });
        entry.active = run(job, entry.until);
      }
      const { active } = entry;
      if (active === undefined)
        return new Response(wire.seal({ id, granted: entry.slot.granted() }));
      if (active.state.failed === true)
        return new Response(null, { status: 409 });
      active.state.until = entry.until;
      return new Response(
        wire.seal({
          id,
          ...active.capture.snapshot(),
          result: active.state.result,
        })
      );
    },
  });
  return {
    url: server.url,
    stats: () => slots.stats(),
    async stop() {
      clearInterval(sweep);
      await server.stop(true);
      await Promise.all(Array.from(jobs.keys(), retire));
    },
  };
}

if (import.meta.main) {
  const server = await serveChecks(
    Number(process.env.HUB_CHECK_PORT),
    process.env.HUB_CHECK_KEY ?? '',
    {
      limit: Number(process.env.HUB_CHECK_WORKERS ?? 2),
      perTenant: Number(process.env.HUB_CHECK_PER_TENANT ?? 1),
      tenantMemoryMiB: Number(process.env.HUB_CHECK_MEMORY_MIB ?? 384),
    }
  );
  process.stdout.write('Development checks on ' + server.url + '\n');
  setInterval(() => {
    process.stdout.write(JSON.stringify({ runner: server.stats() }) + '\n');
  }, 10_000).unref();
}
