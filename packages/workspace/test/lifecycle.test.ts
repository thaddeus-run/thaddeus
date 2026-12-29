import { Identity } from '@thaddeus.run/identity';
import { MemoryBackend } from '@thaddeus.run/persist';
import { decodeRecord } from '@thaddeus.run/store';
import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import {
  createWorkspaceHandler,
  journalKey,
  WorkspaceClient,
  WorkspaceWorkers,
} from '../src';
import {
  bytes,
  editor,
  id as hash,
  interceptBackend,
  migrated,
  put,
  refused,
  service,
  session,
  tempDir,
  text,
} from './helpers';

const grants = [
  { repo: 'web', paths: ['**'], scopes: ['read', 'edit', 'execute'] as const },
];

async function fixture(workers?: WorkspaceWorkers) {
  const s = await service({ workers });
  const owner = Identity.create();
  const guest = Identity.create();
  await migrated(
    s,
    [owner, guest].map((who) => ({ who, grants }))
  );
  const connect = async (key = owner, on = s, ttlMs?: number) =>
    new WorkspaceClient({
      url: 'http://localhost/acme',
      tenant: 'acme',
      repo: 'web',
      key,
      token: await session(on, key, { grants, ttlMs }),
      fetch: createWorkspaceHandler(on),
    });
  const client = await connect();
  const { id } = await client.create();
  return { s, owner, guest, connect, client, id };
}

test('THA-156: closing during a save drains the draft, pins setup and fences other writers across restart', async () => {
  const { s, owner, guest, connect, client, id } = await fixture();
  const saving = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const writer = new WorkspaceClient({
    url: client.url,
    tenant: client.tenant,
    repo: client.repo,
    key: owner,
    token: await session(s, owner, { grants }),
    fetch: createWorkspaceHandler({
      ...s,
      storing: async ({ op }) => {
        if (op === 'write') {
          saving.resolve();
          await proceed.promise;
        }
      },
    }),
  });
  const save = await writer.autosave(id, {
    store: new MemoryBackend(),
    delayMs: 60000,
  });
  await save.edit('setup', bytes('first'));
  const flush = save.flush();
  await saving.promise;
  await save.edit('setup', bytes('last'));
  const closing = save.close({ environment: 'setup' });
  await refused(save.edit('late', bytes('no')), 'wrong_state');
  expect((await client.get(id)).seq).toBe(0);
  proceed.resolve();
  await flush;
  const paused = await closing;
  expect(paused).toMatchObject({
    state: 'suspended',
    seq: 3,
    checkpoint: {
      journal: { seq: 2, entry: save.saved.entry },
      environment: { path: 'setup', contentId: hash('last') },
    },
  });
  const other = await connect(owner, await s.reopen());
  await refused(other.write(id, [put('setup', 'race')]), 'wrong_state');
  await refused(
    other.updateBase(id, { retry: 'move', expect: paused }),
    'wrong_state'
  );
  await refused((await connect(guest)).resume(id, paused), 'not_found');
  const short = await connect(owner, s, 1000);
  s.clock.advance(1001);
  await refused(short.resume(id, paused), 'expired');
  const [a, b] = await Promise.all([
    client.resume(id, paused),
    other.resume(id, paused),
  ]);
  expect(a).toEqual(b);
  expect(a).toMatchObject({
    state: 'active',
    seq: 4,
    checkpoint: paused.checkpoint,
  });
  expect(await other.resume(id, a)).toEqual(a);
  expect(text((await other.readFile(id, 'setup'))?.bytes)).toBe('last');
  const named = await other.checkpoint(id, 'keep', { retry: 'pin' });
  expect(named.revision).toBe(paused.checkpoint.revision);
  const later = await client.write(id, [put('temporary', 'throw away')]);
  expect(await other.resume(id, paused)).toEqual(a);
  await refused(other.discard(id, a), 'stale_write');
  const discarded = await other.discard(id, later);
  const cold = await connect(owner, await s.reopen());
  expect(await cold.discard(id, later)).toEqual(discarded);
  expect((await cold.list()).workspaces).toEqual([]);
  await refused(cold.readFile(id, 'temporary'), 'not_found');
  await refused(cold.resume(id, discarded), 'wrong_state');
  expect((await cold.checkpoints(id)).checkpoints[0]?.id).toBe(named.id);
  expect(await cold.checkpoint(id, 'keep', { retry: 'pin' })).toMatchObject({
    id: named.id,
    retried: true,
  });
  await refused(
    cold.checkpoint(id, 'new', { expect: { seq: a.seq, entry: later.entry } }),
    'not_found'
  );
  const kept = await cold.deliver({
    service: s.identity.did,
    at: ['checkpoint', id, named.seq],
    paths: ['setup', 'temporary'],
  });
  expect(text(kept.read('setup'))).toBe('last');
  expect(kept.read('temporary')).toBeNull();
  const record = await s.backend.get(
    journalKey('acme', 'web', id, discarded.seq)
  );
  if (record === undefined) throw new Error('missing discard record');
  expect(decodeRecord(record)).toMatchObject({
    actor: { subject: owner.did },
    previous: later.entry,
    lifecycle: { state: 'discarded' },
  });
});

test('a concurrent discard preserves a checkpoint retry across two services', async () => {
  const { s, owner, connect, client, id } = await fixture();
  const pin = (on: WorkspaceClient) =>
    on.checkpoint(id, 'keep', { retry: 'pin' });
  let racing = true;
  const other = await s.reopen(
    interceptBackend(s.backend, {
      async get(key, next) {
        // Let the first service commit both records while the second is
        // still reading the journal for the same checkpoint request.
        if (racing && key === journalKey('acme', 'web', id, 1)) {
          racing = false;
          await pin(client);
          await client.discard(id, { seq: 0, entry: null });
        }
        return next();
      },
    })
  );
  const retry = await pin(await connect(owner, other));
  expect(retry.retried).toBe(true);
  expect(retry.id).toBe((await client.checkpoints(id)).checkpoints[0]?.id);
});

test('THA-156: worker demand restores the tree once, replaces a lost process and releases disposable state', async () => {
  const directories: string[] = [];
  const running: Bun.Subprocess[] = [];
  const workers = new WorkspaceWorkers(() => {
    const { dir, cleanup } = tempDir();
    directories.push(dir);
    let child: Bun.Subprocess | undefined;
    return Promise.resolve({
      async write(path, content) {
        await Bun.write(join(dir, path), content);
      },
      async start(definition) {
        if (definition === null) throw new Error('missing environment');
        const process = Bun.spawn(['sh', definition.path], {
          cwd: dir,
          stdin: 'pipe',
          stdout: 'pipe',
        });
        child = process;
        running.push(child);
        await process.stdout.getReader().read();
      },
      alive: () =>
        child !== undefined &&
        child.exitCode === null &&
        child.signalCode === null,
      async release() {
        child?.kill();
        await child?.exited;
        cleanup();
      },
    });
  });
  const { s, owner, client, id } = await fixture(workers);
  const edit = await client.write(id, [
    put('setup', 'cat greeting docs/guide.md > result\necho ready\nexec cat'),
    put('greeting', 'hello '),
  ]);
  const suspended = await client.suspend(id, edit, 'setup');
  let current = await client.resume(id, suspended);
  expect(directories).toEqual([]);
  const run = () => client.resume(id, current, { worker: true });
  client.renew(await session(s, owner, { grants: editor() }));
  await refused(run(), 'scope_denied');
  expect(directories).toEqual([]);
  client.renew(await session(s, owner, { grants }));
  try {
    await Promise.all([run(), run()]);
    expect(running).toHaveLength(1);
    running[0].kill('SIGKILL');
    await running[0].exited;
    await run();
    expect(existsSync(directories[0])).toBe(false);
    expect(await Bun.file(join(directories[1], 'result')).text()).toBe(
      'hello guide two\n'
    );
    const again = await client.suspend(id, current);
    expect(again.checkpoint.environment).toEqual(
      suspended.checkpoint.environment
    );
    expect(running[1].signalCode).toBe('SIGTERM');
    expect(existsSync(directories[1])).toBe(false);
    current = await client.resume(id, again, { worker: true });
    const save = await client.autosave(id, {
      store: new MemoryBackend(),
      delayMs: 60000,
    });
    await save.edit('private', bytes('unsent'));
    await save.discard();
    expect(save.pending).toEqual([]);
    expect(running[2].signalCode).toBe('SIGTERM');
    expect(existsSync(directories[2])).toBe(false);
  } finally {
    await client.discard(id, current);
  }
});
