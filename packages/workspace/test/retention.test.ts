import type { Analyzer } from '@thaddeus.run/graph';
import { TypeScriptAnalyzer } from '@thaddeus.run/graph/typescript';
import { Identity } from '@thaddeus.run/identity';
import { contentKey, factsKey } from '@thaddeus.run/migrate';
import { copyBackend, MemoryBackend } from '@thaddeus.run/persist';
import { expect, test } from 'bun:test';

import {
  checkpointKey,
  createWorkspaceHandler,
  journalKey,
  servedBy,
  whileServedBy,
  WorkspaceClient,
  Workspaces,
} from '../src';
import {
  everything,
  id as hash,
  interceptBackend,
  migrated,
  put,
  refused,
  type Service,
  service,
  session,
  text,
} from './helpers';

const target = { tenant: 'acme', repo: 'web', keepAutosaves: 1 };
const file = (value: string) => ({ path: 'draft', contentId: hash(value) });
const key = (value: string) => contentKey('acme', 'web', file(value));

function host(s: Service, analyzer?: Analyzer) {
  return Workspaces.managed({
    ...s,
    ...(analyzer === undefined ? {} : { analyzer }),
    served: servedBy(s.migrator),
    whileServed: whileServedBy(s.migrator),
  });
}

async function setup() {
  const s = await service();
  const who = Identity.create();
  const grants = everything();
  await migrated(s, [{ who, grants }]);
  const connect = async (on: Service, tenant = 'acme') => {
    const managed = host(on);
    return new WorkspaceClient({
      url: 'http://localhost/' + tenant,
      tenant,
      repo: 'web',
      key: who,
      token: await session(on, who, { tenant, grants }),
      fetch: (request) =>
        managed.run((workspaces) =>
          createWorkspaceHandler({ ...on, workspaces })(request)
        ),
    });
  };
  const client = await connect(s);
  const { id } = await client.create();
  const save = (seq: number, value: string) =>
    client.write(id, [put('draft', value)], {
      retry: 'save-' + seq,
      expect: { seq: seq - 1 },
      batch: { client: 'editor', seq },
    });
  return { s, who, grants, connect, client, id, save };
}

test('THA-157: only unpinned autosaves expire across discard, backup and restart', async () => {
  const { s, who, grants, connect, client, id, save } = await setup();
  await migrated(s, [{ who, grants }], undefined, undefined, 'other');
  const foreign = await connect(s, 'other');
  const other = await foreign.create();
  await foreign.write(other.id, [put('draft', 'expired')]);
  const sibling = await client.create();
  await client.write(sibling.id, [put('draft', 'shared')], {
    retry: 'sibling',
    batch: { client: 'editor', seq: 1 },
    expect: { seq: 0 },
  });
  await save(1, 'named');
  const point = await client.checkpoint(id, 'keep');
  await save(2, 'shared');
  const old = await save(3, 'expired');
  await save(4, 'recent');
  const last = await save(5, 'latest');
  const managed = host(s);
  expect(await managed.compact({ ...target, keepAutosaves: 2 })).toMatchObject({
    removed: 1,
  });
  expect(await s.backend.get(key('recent'))).toBeDefined();
  expect(await s.backend.get(key('expired'))).toBeUndefined();
  expect(
    await s.backend.get(factsKey('acme', 'web', file('expired')))
  ).toBeUndefined();
  expect(text((await foreign.readFile(other.id, 'draft'))?.bytes)).toBe(
    'expired'
  );
  expect(text((await client.readFile(sibling.id, 'draft'))?.bytes)).toBe(
    'shared'
  );
  expect(await save(3, 'expired')).toMatchObject({ ...old, retried: true });
  await client.discard(id, last);
  expect(await managed.compact(target)).toMatchObject({ removed: 2 });
  const copy = new MemoryBackend();
  await managed.exclusive(() => copyBackend(s.backend, copy));
  const cold = await connect(await s.reopen(copy));
  const tree = await cold.deliver({
    service: s.identity.did,
    at: ['checkpoint', id, point.seq],
    paths: ['draft'],
  });
  expect(text(tree.read('draft'))).toBe('named');
  await refused(cold.readFile(id, 'draft'), 'not_found');
});

test('THA-157: retry an interrupted sweep with a concurrent save reusing an old object', async () => {
  const { s, connect, id, save } = await setup();
  await save(1, 'a');
  await save(2, 'b');
  await save(3, 'c');
  const interruption = new Error('interrupted');
  const on = await s.reopen(
    interceptBackend(s.backend, {
      async delete(name, next) {
        await next();
        if (name.includes('/content/')) throw interruption;
      },
    })
  );
  expect(
    await host(on)
      .compact(target)
      .catch((error: unknown) => error)
  ).toBe(interruption);
  const staged = Promise.withResolvers<void>();
  const publish = Promise.withResolvers<void>();
  const cold = await s.reopen(
    interceptBackend(s.backend, {
      async putIfAbsent(name, _bytes, next) {
        if (name === journalKey('acme', 'web', id, 4)) {
          staged.resolve();
          await publish.promise;
        }
        return next();
      },
    })
  );
  const managed = host(cold);
  const writer = await connect(cold);
  const saving = writer.write(id, [put('draft', 'b')]);
  await staged.promise;
  const copy = new MemoryBackend();
  const pass = managed.compact(target);
  const backup = managed.exclusive(() => copyBackend(cold.backend, copy));
  publish.resolve();
  await Promise.all([saving, pass, backup]);
  expect((await managed.compact(target)).bytes).toBe(0);
  const restored = await connect(await s.reopen(copy));
  expect(text((await restored.readFile(id, 'draft'))?.bytes)).toBe('b');
  expect(
    await s.backend.get(factsKey('acme', 'web', file('a')))
  ).toBeUndefined();
  await s.backend.delete(journalKey('acme', 'web', id, 2));
  await refused(managed.compact(target), 'invalid_record');
  expect(await s.backend.get(key('b'))).toBeDefined();
});

test('THA-157: a failed multi-file save drains in-flight writes before an exclusive backup starts', async () => {
  const { s, connect, id } = await setup();
  const slowStarted = Promise.withResolvers<void>();
  const failNow = Promise.withResolvers<void>();
  const failThrew = Promise.withResolvers<void>();
  const releaseSlow = Promise.withResolvers<void>();
  const slowKey = contentKey('acme', 'web', {
    path: 'slow',
    contentId: hash('slow-body'),
  });
  const failKey = contentKey('acme', 'web', {
    path: 'fail',
    contentId: hash('fail-body'),
  });
  let slowDone = false;
  const on = await s.reopen(
    interceptBackend(s.backend, {
      async putIfAbsent(name, _bytes, next) {
        if (name === slowKey) {
          slowStarted.resolve();
          await releaseSlow.promise;
          const result = await next();
          slowDone = true;
          return result;
        }
        if (name === failKey) {
          await failNow.promise;
          failThrew.resolve();
          throw new Error('seal failed');
        }
        return next();
      },
    })
  );
  const managed = host(on);
  const writer = await connect(on);
  const saving = writer
    .write(id, [put('slow', 'slow-body'), put('fail', 'fail-body')])
    .catch((error: unknown) => error);
  await slowStarted.promise;
  let backupStarted = false;
  let backupSawInFlightWrite = false;
  const backup = managed.exclusive(() => {
    backupStarted = true;
    backupSawInFlightWrite = !slowDone;
    return Promise.resolve();
  });
  failNow.resolve();
  await failThrew.promise;
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(backupStarted).toBe(false);
  releaseSlow.resolve();
  await Promise.all([saving, backup]);
  expect(slowDone).toBe(true);
  expect(backupSawInFlightWrite).toBe(false);
});

test('THA-157: a missing final checkpoint referenced by a proposal blocks compaction', async () => {
  const { s, client, id, save } = await setup();
  await save(1, 'first');
  await client.checkpoint(id, 'first');
  await save(2, 'proposed');
  const second = await client.checkpoint(id, 'second');
  await client.propose(id, 'second');
  await save(3, 'newer');
  await save(4, 'latest');
  await s.backend.delete(checkpointKey('acme', 'web', id, second.seq));
  await refused(host(s).compact(target), 'invalid_record');
  expect(await s.backend.get(key('proposed'))).toBeDefined();
});

test('THA-157: graph retention follows only the configured analyzer', async () => {
  const { s, client, id } = await setup();
  const saveTs = (seq: number, body: string) =>
    client.write(id, [put('src/app.ts', body)], {
      retry: 'ts-' + seq,
      expect: { seq: seq - 1 },
      batch: { client: 'editor', seq },
    });
  await saveTs(1, 'export function run() { return 1; }\n');
  await saveTs(2, 'export function run() { return 2; }\n');
  await saveTs(3, 'export function run() { return 3; }\n');
  const ts1 = contentKey('acme', 'web', {
    path: 'src/app.ts',
    contentId: hash('export function run() { return 1; }\n'),
  });
  const analyzer = new TypeScriptAnalyzer({ libRoot: 'lib.es5.d.ts' });
  expect(await host(s, analyzer).compact(target)).toMatchObject({ removed: 0 });
  expect(await s.backend.get(ts1)).toBeDefined();
  expect(await host(s).compact(target)).toMatchObject({ removed: 2 });
  expect(await s.backend.get(ts1)).toBeUndefined();
});
