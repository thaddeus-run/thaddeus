import { Identity } from '@thaddeus.run/identity';
import { FileBackend } from '@thaddeus.run/persist';
import { expect, test } from 'bun:test';

import { guardNode } from '../../../packages/server/src/node-guard';
import {
  bytes,
  editor,
  holder,
  migrated,
  put,
  service,
  tempDir,
  WallClock,
} from '../../../packages/workspace/test/helpers';
import { RunnerPool } from '../runner/dispatch';
import { RunQueue } from '../runner/queue';
import { WorkerEnvironment } from '../runner/workload';
import { inspectWorkspace } from '../src/trusted/workspace-inspection';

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
      [owner, guest].map((who) => ({ who, grants: editor() })),
      [{ 'src/value': 'base', 'src/main.ts': 'process.exit(2)' }]
    );
    const key = await holder(hub, owner);
    const read = await key.can('read');
    const edit = await key.can('edit');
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
    expect(() => new RunQueue(hub, id, read, edit)).toThrow();
    const queue = new RunQueue(hub, id, read, edit, guard);
    const settings = {
      tenant: 'acme',
      repo: 'web',
      name: 'ci',
      approval: 'automatic' as const,
      secrets: new Map(),
    };
    const env = new WorkerEnvironment({
      ...settings,
      dependencies: new Map([
        ['fixture/index.js', bytes("export default 'cached'")],
      ]),
    });
    const job = {
      retry: 'import',
      checkpoint,
      kind: 'test' as const,
      paths: ['src/main.ts', 'src/value'],
      args: ['src/main.ts'],
      inputs: { MODE: 'recorded' },
    };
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
    const other = await holder(hub, guest);
    const guestRead = await other.can('read');
    expect(
      new RunQueue(hub, id, guestRead, await other.can('edit'), guard).cancel(
        queued.id
      )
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
    const again = await holder(fresh, owner);
    const restart = new RunQueue(
      fresh,
      id,
      await again.can('read'),
      await again.can('edit'),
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
    });
    const repeat = await restart.schedule(
      { ...job, retry: 'again', inputs: { MODE: 'recorded' } },
      env
    );
    await pool.dispatch(restart, repeat.id, env);
    expect((await restart.status(repeat.id)).status).toBe('passed');

    for (const [command, status] of [
      ['process.exit(137)', 'failed'],
      ['process.kill(process.pid, "SIGKILL")', 'lost'],
    ] as const) {
      const probe = await queue.schedule(
        { ...job, retry: status, args: ['-e', command] },
        env
      );
      await pool.dispatch(queue, probe.id, env);
      expect((await queue.status(probe.id)).status).toBe(status);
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
    const brief = await holder(hub, owner, editor(), { ttlMs: 1800 });
    const initial = await brief.can('read');
    await queue.renew(initial, await brief.can('edit'));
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
      await queue.renew(read, edit);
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
  } finally {
    await guard.release();
    cleanup();
  }
}, 30_000);
