import {
  checkTarget,
  type Grant,
  verifyCheckEvidence,
} from '@thaddeus.run/authority';
import { Identity } from '@thaddeus.run/identity';
import { FileBackend, MemoryBackend } from '@thaddeus.run/persist';
import { address } from '@thaddeus.run/store';
import { expect, test } from 'bun:test';

import { guardNode } from '../../../packages/server/src/node-guard';
import {
  authorize,
  bytes,
  holder,
  interceptBackend,
  migrated,
  put,
  service,
  session,
  tempDir,
  WallClock,
} from '../../../packages/workspace/test/helpers';
import { RunnerPool } from '../runner/dispatch';
import { RunQueue } from '../runner/queue';
import { WorkerSlots } from '../runner/slots';
import { DependencyCache, WorkerEnvironment } from '../runner/workload';
import { runOutput } from '../src/trusted/run-output';
import { inspectWorkspace } from '../src/trusted/workspace-inspection';

const grants: Grant[] = [
  { repo: 'web', scopes: ['read', 'edit', 'execute'], paths: ['**'] },
];

test('THA-137: duplicate and recovered jobs use only their own checkpoint, environment and attempt', async () => {
  const { dir, cleanup } = tempDir();
  const backend = new FileBackend(dir);
  const guard = await guardNode(backend);
  try {
    const hub = await service({ backend, clock: new WallClock() });
    const owner = Identity.create();
    const guest = Identity.create();
    await migrated(
      hub,
      [owner, guest].map((who) => ({ who, grants })),
      [{ 'src/value': 'base', 'src/main.ts': 'process.exit(2)' }]
    );
    const key = await holder(hub, owner, grants);
    const read = await key.can('read');
    const edit = await key.can('edit');
    const execute = await key.can('execute');
    const { id } = await hub.workspaces.create(edit, { retry: 'create' });
    await hub.workspaces.write(edit, id, {
      retry: 'write',
      edits: [
        put(
          'src/main.ts',
          `
        import value from 'fixture';
        if (value !== 'cached' || process.env.THAD_INPUT_MODE !== 'recorded' ||
            await Bun.file('src/value').text() !== 'base') process.exit(1);
        await Bun.write('node_modules/fixture/index.js', 'throw 1');
      `
        ),
      ],
    });
    const checkpoint = await hub.workspaces.checkpoint(edit, id, {
      name: 'first',
      retry: 'save',
    });
    expect(() => new RunQueue(hub, id, read, edit, execute)).toThrow();
    const queue = new RunQueue(hub, id, read, edit, execute, guard);
    const settings = {
      tenant: 'acme',
      repo: 'web',
      name: 'ci',
      approval: 'automatic' as const,
      secrets: new Map(),
    };
    const modules = new Map([
      ['fixture/index.js', bytes("export default 'cached'")],
    ]);
    const dependencies = new DependencyCache(settings, modules);
    const env = new WorkerEnvironment({ ...settings, dependencies });
    for (const change of [
      { tenant: 'other' },
      { repo: 'other' },
      { approval: 'required' },
    ] as const)
      expect(
        () => new WorkerEnvironment({ ...settings, ...change, dependencies })
      ).toThrow();
    const job = {
      retry: 'import',
      checkpoint,
      kind: 'test' as const,
      paths: ['src/main.ts', 'src/value'],
      args: ['src/main.ts'],
      inputs: { MODE: 'recorded' },
    };
    // An owner cannot run code with edit alone or borrow another session's grant.
    for (const denied of [
      edit,
      await key.can('execute', ['src/**']),
      await (await holder(hub, owner, grants)).can('execute'),
    ])
      expect(
        new RunQueue(hub, id, read, edit, denied, guard).schedule(job, env)
      ).rejects.toMatchObject({ code: 'scope_denied' });
    const [queued, duplicate] = await Promise.all([
      queue.schedule(job, env),
      queue.schedule(job, env),
    ]);
    expect(queued).toEqual(duplicate);
    expect(
      queue.schedule({ ...job, args: ['-e', '1'] }, env)
    ).rejects.toMatchObject({ code: 'retry_reused' });
    expect(
      queue.schedule(
        { ...job, checkpoint: { ...checkpoint, id: 'wrong' } },
        env
      )
    ).rejects.toMatchObject({ code: 'unknown_checkpoint' });
    await hub.workspaces.write(edit, id, {
      retry: 'later',
      edits: [
        put('src/main.ts', 'process.exit(3)'),
        put('src/value', 'changed'),
      ],
    });
    job.inputs.MODE = 'later';
    const pool = new RunnerPool({ limit: 2 });
    expect(
      pool.dispatch(queue, queued.id, new WorkerEnvironment(settings))
    ).rejects.toMatchObject({ code: 'conflict' });
    await hub.workspaces.share(edit, id, {
      members: [{ did: guest.did, scopes: ['read'], paths: ['src/**'] }],
      expectedVersion: 0,
    });
    const other = await holder(hub, guest, grants);
    const guestRead = await other.can('read');
    expect(
      new RunQueue(
        hub,
        id,
        guestRead,
        await other.can('edit'),
        await other.can('execute'),
        guard
      ).cancel(queued.id)
    ).rejects.toMatchObject({ code: 'scope_denied' });
    const inspect = async (auth: typeof read) =>
      (
        await inspectWorkspace(
          hub,
          auth,
          { id, run: queued.id, path: null, from: 'base' },
          () => false
        )
      ).run;
    expect(await inspect(guestRead)).toBeNull();
    expect(await inspect(read)).toEqual(queued);
    await hub.workspaces.share(edit, id, {
      members: [{ did: guest.did, scopes: ['read'], paths: ['**'] }],
      expectedVersion: 1,
    });
    expect(await inspect(guestRead)).toEqual(queued);
    expect(
      queue.schedule({ ...job, paths: ['missing'], retry: 'missing' }, env)
    ).rejects.toMatchObject({ code: 'not_found' });

    const orphan = await queue.claim(queued.id, env, 100);
    if (orphan === null) throw new Error('No first attempt');
    await Bun.sleep(110);
    const fresh = await hub.reopen(new FileBackend(dir));
    const again = await holder(fresh, owner, grants);
    const restart = new RunQueue(
      fresh,
      id,
      await again.can('read'),
      await again.can('edit'),
      await again.can('execute'),
      guard
    );
    expect(await Array.fromAsync(restart.pending())).toMatchObject([
      { id: queued.id, status: 'lost' },
    ]);
    if (
      process.platform !== 'linux' ||
      process.arch !== 'x64' ||
      process.getuid?.() === 0
    )
      return;
    expect(
      (
        await Promise.all([
          pool.dispatch(restart, queued.id, env),
          pool.dispatch(queue, queued.id, env),
        ])
      ).sort((a, b) => Number(a) - Number(b))
    ).toEqual([false, true]);
    expect(await orphan.update('failed')).toBe(false);
    expect(await inspect(read)).toMatchObject({
      status: 'passed',
      checkpoint: checkpoint.id,
      attempt: 2,
      losses: 1,
      queueMs: expect.any(Number),
    });
    const repeat = await restart.schedule(
      { ...job, retry: 'again', inputs: { MODE: 'recorded' } },
      env
    );
    const pinned = new WorkerEnvironment({
      ...settings,
      dependencies: modules,
    });
    const original = modules.get('fixture/index.js');
    modules.set('fixture/index.js', bytes('throw 1'));
    expect(pool.dispatch(restart, repeat.id, env)).rejects.toThrow(
      'Worker credentials unavailable'
    );
    expect((await restart.status(repeat.id)).status).toBe('lost');
    await pool.dispatch(restart, repeat.id, pinned);
    expect((await restart.status(repeat.id)).status).toBe('passed');
    if (original === undefined) throw new Error('Missing fixture');
    modules.set('fixture/index.js', original);

    for (const [command, status] of [
      ['process.exit(137)', 'failed'],
      ['process.kill(process.pid, "SIGKILL")', 'lost'],
    ] as const) {
      const probe = await queue.schedule(
        { ...job, retry: status, args: ['-e', command] },
        env
      );
      await pool.dispatch(queue, probe.id, env);
      const result = await queue.status(probe.id);
      expect(result.status).toBe(status);
      if (status === 'failed') {
        expect(result.exitCode).toBe(137);
        expect(result.evidence?.status).toBe('fail');
        await queue.retry(probe.id, 1);
        await pool.dispatch(queue, probe.id, env);
        expect(await queue.status(probe.id)).toMatchObject({
          attempt: 2,
          exitCode: 137,
          evidence: { attempt: 2, status: 'fail' },
        });
        expect(queue.retry(probe.id, 1)).rejects.toMatchObject({
          code: 'conflict',
        });
      }
    }

    const dev = await queue.schedule(
      {
        ...job,
        retry: 'serve',
        kind: 'development',
        args: ['-e', 'setInterval(() => {}, 1000)'],
      },
      env
    );
    const short = await queue.schedule(
      {
        ...job,
        retry: 'bounded',
        args: ['-e', 'setInterval(() => {}, 1000)'],
        timeoutMs: 200,
      },
      env
    );
    // The original session ends before the first periodic heartbeat.
    const host = new RunnerPool({ limit: 1, leaseMs: 9_000 });
    const brief = await holder(hub, owner, grants, { ttlMs: 1800 });
    const initial = await brief.can('read');
    await queue.renew(
      initial,
      await brief.can('edit'),
      await brief.can('execute')
    );
    const live = host.dispatch(queue, dev.id, env);
    try {
      const deadline = Date.now() + 5000;
      while (
        (await restart.status(dev.id)).status !== 'running' &&
        Date.now() < deadline
      )
        await Bun.sleep(20);
      const before = await restart.status(dev.id);
      expect(before.status).toBe('running');
      await queue.renew(read, edit, execute);
      await Bun.sleep(initial.expiresAt - Date.now() + 100);
      expect(await restart.status(dev.id)).toEqual(before);
      expect(await pool.dispatch(restart, dev.id, env)).toBe(false);
      expect(await host.dispatch(queue, short.id, env)).toBe(false);
      await pool.dispatch(restart, short.id, env);
      expect((await queue.status(short.id)).status).toBe('timed_out');
    } finally {
      await restart.cancel(dev.id);
      await live;
    }
    expect((await queue.status(dev.id)).status).toBe('cancelled');
    expect(await pool.dispatch(queue, dev.id, env)).toBe(false);
    expect((await queue.status(short.id)).evidence?.status).toBe('expired');
  } finally {
    await guard.release();
    cleanup();
  }
}, 30_000);

test('THA-139: resume one execution and publish only complete, authorized output', async () => {
  if (
    process.platform !== 'linux' ||
    process.arch !== 'x64' ||
    process.getuid?.() === 0
  )
    return;
  const { dir, cleanup } = tempDir();
  const backend = new FileBackend(dir);
  const guard = await guardNode(backend);
  try {
    const hub = await service({ backend, clock: new WallClock() });
    const owner = Identity.create();
    const guest = Identity.create();
    await migrated(
      hub,
      [owner, guest].map((who) => ({ who, grants })),
      [{ 'src/value': 'checkpoint' }]
    );
    const key = await holder(hub, owner, grants);
    const read = await key.can('read');
    const edit = await key.can('edit');
    const execute = await key.can('execute');
    const workspace = (await hub.workspaces.create(edit, { retry: 'create' }))
      .id;
    const checkpoint = await hub.workspaces.checkpoint(edit, workspace, {
      name: 'output',
      retry: 'save',
    });
    const queue = new RunQueue(hub, workspace, read, edit, execute, guard);
    const env = new WorkerEnvironment({
      tenant: 'acme',
      repo: 'web',
      name: 'ci',
      approval: 'automatic',
      secrets: new Map([['TOKEN', () => Promise.resolve('synthetic-only')]]),
    });
    const pool = new RunnerPool({ limit: 1, leaseMs: 900 });
    const job = {
      retry: 'publish',
      checkpoint,
      kind: 'build' as const,
      paths: ['src/value'],
      artifacts: ['result.bin'],
      args: [
        '-e',
        `
        console.log('first');
        await Bun.sleep(1250);
        console.error('last\\x1b[2J\\r<script>\\u202e');
        await Bun.write('result.bin', Bun.file('src/value'));
        console.log('x'.repeat(1_000_000));
      `,
      ],
    };
    for (const change of [{ secrets: ['TOKEN'] }, { artifacts: ['../file'] }])
      expect(queue.schedule({ ...job, ...change }, env)).rejects.toMatchObject({
        code: 'malformed',
      });
    const scheduled = await queue.schedule(job, env);
    const { id } = scheduled;
    const running = pool.dispatch(queue, id, env);
    try {
      const deadline = Date.now() + 5000;
      while (
        (await queue.status(id)).status !== 'running' &&
        Date.now() < deadline
      )
        await Bun.sleep(10);
      const { execution } = await queue.status(id);
      if (execution === null) throw new Error('No live execution');
      const target = { workspace, id, execution };
      const first = runOutput(hub, read, { ...target, after: 0 });
      let line;
      for await (const chunk of first) {
        line = JSON.parse(new TextDecoder().decode(chunk));
        if (line.log !== '') break;
      }
      expect(line).toMatchObject({
        status: 'running',
        log: 'first\n',
        next: 6,
        artifacts: [],
      });
      await running;
      const fresh = await hub.reopen(new FileBackend(dir));
      const auth = await (await holder(fresh, owner, grants)).can('read');
      const result = await queue.status(id);
      const targetCheck = checkTarget({
        checkpoint,
        command: { cwd: '.', argv: ['bun', ...job.args] },
        runner: hub.identity.did,
        environment: scheduled.environment,
        attempt: 1,
      });
      expect(
        verifyCheckEvidence(result.evidence, {
          ...targetCheck,
          kind: 'service',
          service: hub.identity.did,
          now: Date.now(),
        })
      ).toEqual({ kind: 'service', status: 'pass' });
      expect(result.exitCode).toBe(0);
      expect(result.evidence?.artifacts).toEqual([
        address(bytes('checkpoint')),
      ]);
      const page = await runOutput(fresh, auth, { ...target, after: 6 }).next();
      const last = JSON.parse(new TextDecoder().decode(page.value));
      expect(last).toMatchObject({
        revision: checkpoint.revision,
        status: 'passed',
        truncated: true,
        artifacts: [{ name: 'result.bin', size: 10 }],
      });
      expect(last.log).toStartWith('last');
      for (const control of ['\x1b', '\r', '<', '>', '\u202e'])
        expect(last.log).not.toContain(control);
      expect(last.log.length).toBeLessThan(20_000);
      const artifact = { ...target, artifact: 'result.bin' };
      await queue.retry(id, 1);
      const old = await runOutput(fresh, auth, { ...target, after: 0 }).next();
      expect(JSON.parse(new TextDecoder().decode(old.value))).toMatchObject({
        exitCode: 0,
        evidence: result.evidence,
      });
      // A restart can leave an attempt without even its first log frame.
      await queue.claim(id, env, 100);
      await Bun.sleep(110);
      expect((await queue.status(id)).status).toBe('lost');
      const cancelled = await queue.cancel(id, 2);
      if (cancelled.execution === null) throw new Error('Missing execution');
      await queue.retry(id, 2);
      const archived = await runOutput(fresh, auth, {
        workspace,
        id,
        execution: cancelled.execution,
        after: 0,
      }).next();
      expect(
        JSON.parse(new TextDecoder().decode(archived.value))
      ).toMatchObject({
        log: '',
        evidence: { status: 'cancelled', attempt: 2 },
      });
      const other = await (await holder(hub, guest, grants)).can('read');
      for (const [version, paths] of [
        ['src/**'],
        ['**'],
        ['src/**'],
      ].entries()) {
        await hub.workspaces.share(edit, workspace, {
          members: [{ did: guest.did, scopes: ['read'], paths }],
          expectedVersion: version,
        });
        const data = runOutput(hub, other, artifact).next();
        if (version === 1)
          expect((await data).value).toEqual(bytes('checkpoint'));
        else expect(data).rejects.toMatchObject({ code: 'not_found' });
      }
      for (const change of [
        { execution: 'another' },
        { artifact: 'other' },
        { id: 'a'.repeat(64) },
      ])
        expect(
          runOutput(hub, read, { ...artifact, ...change }).next()
        ).rejects.toMatchObject({ code: 'not_found' });
    } finally {
      await running;
    }
    for (const request of [
      {
        ...job,
        retry: 'partial',
        artifacts: ['result.bin', 'missing'],
        args: ['-e', "await Bun.write('result.bin','partial')"],
      },
      {
        ...job,
        retry: 'secret',
        artifacts: [],
        secrets: ['TOKEN'],
        args: ['-e', 'console.log(process.env.THAD_SECRET_TOKEN)'],
      },
    ]) {
      const scheduled = await queue.schedule(request, env);
      await pool.dispatch(queue, scheduled.id, env);
      const { execution, status } = await queue.status(scheduled.id);
      if (execution === null) throw new Error('Missing execution');
      expect(status).toBe(request.retry === 'secret' ? 'finished' : 'failed');
      const target = { workspace, id: scheduled.id, execution };
      expect(
        runOutput(hub, read, { ...target, artifact: 'result.bin' }).next()
      ).rejects.toMatchObject({ code: 'not_found' });
      const state = await queue.status(scheduled.id);
      if (status === 'finished') {
        expect(state.evidence).toBeUndefined();
        expect(state.exitCode).toBeUndefined();
      } else {
        expect(state.evidence?.status).toBe('partial');
        expect(state.exitCode).toBe(0);
      }
      if (status === 'finished')
        expect(
          runOutput(hub, read, { ...target, after: 0 }).next()
        ).rejects.toMatchObject({ code: 'not_found' });
    }
    const brief = new RunQueue(
      { ...hub, retentionMs: 350 },
      workspace,
      read,
      edit,
      execute,
      guard
    );
    const short = await brief.schedule(
      {
        ...job,
        retry: 'expire',
        args: ['-e', "await Bun.write('result.bin','temporary')"],
      },
      env
    );
    await pool.dispatch(brief, short.id, env);
    const { execution } = await brief.status(short.id);
    if (execution === null) throw new Error('Missing execution');
    const target = {
      workspace,
      id: short.id,
      execution,
      artifact: 'result.bin',
    };
    expect((await runOutput(hub, read, target).next()).value).toEqual(
      bytes('temporary')
    );
    await brief.retry(short.id, 1);
    await Bun.sleep(710);
    expect(runOutput(hub, read, target).next()).rejects.toMatchObject({
      code: 'not_found',
    });
    expect((await queue.status(short.id)).status).toBe('queued');
  } finally {
    await guard.release();
    cleanup();
  }
}, 30_000);

test('THA-142: a burst and a persistent session leave capacity for another tenant', async () => {
  if (
    process.platform !== 'linux' ||
    process.arch !== 'x64' ||
    process.getuid?.() === 0
  )
    return;
  // Hold the first admission while the rest of the burst and the replay arrive.
  const backend = interceptBackend(new MemoryBackend(), {
    async get(key, read) {
      if (key.endsWith('/outstanding')) await Bun.sleep(50);
      return read();
    },
  });
  const hub = await service({ backend, clock: new WallClock() });
  const guard = await guardNode(hub.backend);
  try {
    async function tenantQueue(tenant: string) {
      const who = Identity.create();
      await migrated(
        hub,
        [{ who, grants }],
        [{ 'job.ts': 'await Bun.sleep(200)' }],
        undefined,
        tenant
      );
      const token = await session(hub, who, { tenant, grants });
      const can = (scope: 'read' | 'edit' | 'execute') =>
        authorize(hub, who, scope, { tenant, token });
      const edit = await can('edit');
      const { id } = await hub.workspaces.create(edit, { retry: 'create' });
      const checkpoint = await hub.workspaces.checkpoint(edit, id, {
        name: 'hot',
        retry: 'save',
      });
      const queue = new RunQueue(
        hub,
        id,
        await can('read'),
        edit,
        await can('execute'),
        guard
      );
      const env = new WorkerEnvironment({
        tenant,
        repo: 'web',
        name: 'ci',
        approval: 'automatic',
        secrets: new Map(),
      });
      return {
        queue,
        schedule: (retry: string, development = false) =>
          queue.schedule(
            {
              kind: development ? 'development' : 'test',
              retry,
              checkpoint,
              paths: ['job.ts'],
              args: development
                ? ['-e', 'setInterval(() => {}, 1000)']
                : ['job.ts'],
            },
            env
          ),
        dispatch: (id: string) => pool.dispatch(queue, id, env),
      };
    }
    const pool = new RunnerPool({
      limit: 2,
      perTenant: 2,
      tenantMemoryMiB: 384,
      leaseMs: 900,
    });
    const hot = await tenantQueue('hot');
    const quiet = await tenantQueue('quiet');
    const dev = await hot.schedule('session', true);
    const burst = await Promise.allSettled([
      ...Array.from({ length: 8 }, (_, i) => hot.schedule(String(i))),
      hot.schedule('session', true),
    ]);
    expect(burst.filter((r) => r.status === 'rejected')).toMatchObject([
      { reason: { code: 'queue_full' } },
    ]);
    expect(burst.pop()).toEqual({ status: 'fulfilled', value: dev });
    const waiting = burst.flatMap((r) =>
      r.status === 'fulfilled' ? [r.value] : []
    );
    const other = await quiet.schedule('first');
    const live = hot.dispatch(dev.id);
    try {
      const until = Date.now() + 5000;
      while (
        (await hot.queue.status(dev.id)).status !== 'running' &&
        Date.now() < until
      )
        await Bun.sleep(10);
      expect(await hot.dispatch(waiting[0].id)).toBe(false);
      expect(await quiet.dispatch(other.id)).toBe(true);
      expect((await quiet.queue.status(other.id)).status).toBe('passed');
      expect(pool.stats()).toMatchObject({
        active: 1,
        peakActive: 2,
        refused: 1,
      });
    } finally {
      await hot.queue.cancel(dev.id);
      await live;
    }
    await hot.schedule('after-cancel');
    expect(hot.queue.retry(dev.id, 1)).rejects.toMatchObject({
      code: 'queue_full',
    });
    expect(
      await Promise.all(
        [waiting[0], waiting[1], waiting[1], waiting[2]].map((run) =>
          hot.dispatch(run.id)
        )
      )
    ).toEqual([true, true, false, true]);
    expect(pool.stats().peakWaiting).toBe(2);
    expect(pool.stats().workerMs).toBeGreaterThan(600);
  } finally {
    await guard.release();
  }
}, 20_000);

test('THA-142: the next free slot rotates between tenants before draining a burst', () => {
  const slots = new WorkerSlots({ limit: 2, maxWaiting: 3 });
  const session = slots.request('session', true);
  expect(slots.request('another', true)).toBeNull();
  const first = slots.request('hot');
  const second = slots.request('hot');
  const third = slots.request('hot');
  const neighbor = slots.request('quiet');
  expect(slots.request('overflow')).toBeNull();
  first?.release();
  expect(neighbor?.granted()).toBe(true);
  expect(second?.granted()).toBe(false);
  neighbor?.release();
  expect(second?.granted()).toBe(true);
  expect(third?.granted()).toBe(false);
  third?.release();
  second?.release();
  session?.release();
  expect(slots.stats()).toMatchObject({ active: 0, waiting: 0, refused: 2 });
});
