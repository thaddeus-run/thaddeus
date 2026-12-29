// The development runner is the only process that launches Linux workers.
// No user credential, service signing key or storage binding reaches it.
import { ready } from '@thaddeus.run/identity';

import { channel, type Job, type Result } from './channel';
import { Capture, receiveArtifacts } from './output';
import { workerRuntime } from './profile';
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

export async function serveChecks(port: number, secret: string) {
  await ready();
  const wire = channel(secret);
  const jobs = new Map<string, ReturnType<typeof run>>();
  const seen = new Map<string, number>();
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [id, job] of jobs)
      if (job.state.until <= now) {
        job.lifetime.abort();
        void job.done.then(() => jobs.delete(id));
      }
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
      const { id, until, job } = delivery;
      let active = jobs.get(id);
      if (until === 0) {
        active?.lifetime.abort();
        await active?.done;
        jobs.delete(id);
        return new Response(null, { status: 204 });
      }
      const now = Date.now();
      if (until <= now || until > now + 60_000)
        return new Response(null, { status: 409 });
      if (job !== undefined) {
        if (job.identity.id !== id || seen.has(id))
          return new Response(null, { status: 409 });
        if (jobs.size >= 2) return new Response(wire.seal({ id, busy: true }));
        seen.set(id, until);
        active = run(job, until);
        jobs.set(id, active);
      }
      if (
        active === undefined ||
        active.state.failed === true ||
        active.state.until <= now
      )
        return new Response(null, { status: 409 });
      active.state.until = Math.max(active.state.until, until);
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
    async stop() {
      clearInterval(sweep);
      for (const job of jobs.values()) job.lifetime.abort();
      await server.stop(true);
      await Promise.all(Array.from(jobs.values(), (job) => job.done));
    },
  };
}

if (import.meta.main) {
  const server = await serveChecks(
    Number(process.env.HUB_CHECK_PORT),
    process.env.HUB_CHECK_KEY ?? ''
  );
  process.stdout.write('Development checks on ' + server.url + '\n');
}
