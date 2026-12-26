import { TypeScriptAnalyzer } from '@thaddeus.run/graph/typescript';
import { Identity } from '@thaddeus.run/identity';
import { expect, test } from 'bun:test';

import { createWorkspaceHandler, WorkspaceClient } from '../src';
import {
  bytes,
  del,
  everything,
  id,
  migrated,
  put,
  refused,
  service,
  session,
  text,
} from './helpers';

async function pair(
  files: Record<string, string>,
  mode?: 'edit-only' | 'limited'
) {
  const s = await service({
    analyzer: () => new TypeScriptAnalyzer(),
    ...(mode === 'limited' ? { graph: { graphLimits: { files: 1 } } } : {}),
  });
  const { owner } = await migrated(s, [], [files]);
  let fetch = createWorkspaceHandler(s);
  const connect = async (key: Identity) =>
    new WorkspaceClient({
      url: 'http://service/acme',
      tenant: 'acme',
      repo: 'web',
      key,
      fetch: (r) => fetch(r),
      token: await session(s, key, { via: owner, grants: everything() }),
    });
  const local = Identity.create();
  const a = await connect(local);
  const key = Identity.create();
  const b = await connect(key);
  const { id: w } = await a.create();
  const { id: v } = await b.create();
  if (mode === 'edit-only')
    a.renew(
      await session(s, local, {
        via: owner,
        grants: [{ repo: 'web', paths: ['**'], scopes: ['edit'] }],
      })
    );
  const publish = async () => {
    await b.checkpoint(v, 'other');
    await b.propose(v, 'other');
    return b.land(v, 'other');
  };
  return {
    a,
    b,
    w,
    v,
    publish,
    other: key.did,
    restart: async () => {
      fetch = createWorkspaceHandler(await s.reopen());
    },
  };
}

const signal = { expect: { seq: 1 }, retry: 'boundary' };

test('THA-12: a pause pins three versions, keeps clean hunks and resolves exactly once', async () => {
  const { a, b, w, v, publish, other, restart } = await pair({
    f: 'old',
    lines: 'a\nb\nc\n',
    gone: 'base',
  });
  await a.write(w, [
    put('f', 'ours'),
    put('lines', 'A\nb\nc\n'),
    del('gone'),
    put('local', 'mine'),
  ]);
  const ours = await a.checkpoint(w, 'before');
  await a.propose(w, 'before');
  await b.write(v, [
    put('f', 'theirs'),
    put('lines', 'a\nb\nC\n'),
    put('gone', 'changed'),
    put('shared', 'new'),
  ]);
  const theirs = await publish();
  const paused = await a.updateBase(w, signal);
  expect(paused.state).toBe('paused');
  await refused(a.land(w, 'before'), 'stale_base');
  await refused(b.conflicts(w), 'not_found');
  const inspection = await a.conflicts(w);
  expect(inspection).toMatchObject({
    ours: ours.revision,
    from: ours.base,
    to: { head: theirs.head },
    files: [
      {
        path: 'f',
        base: id('old'),
        ours: id('ours'),
        theirs: id('theirs'),
        result: null,
      },
      { path: 'gone', ours: null, reason: 'delete-edit', result: null },
      { path: 'lines', result: { kind: 'merge', contentId: id('A\nb\nC\n') } },
    ],
  });
  await restart();
  expect(await a.conflicts(w)).toEqual(inspection);
  expect((await a.conflicts(w, { path: 'f', side: 'ours' }))?.contents).toEqual(
    { ours: bytes('ours') }
  );
  const resolve = {
    entry: paused.entry,
    edits: [put('f', 'both'), del('gone')],
  };
  const request = { expect: { seq: paused.seq }, retry: 'resolve', resolve };
  await refused(
    a.updateBase(w, {
      ...request,
      resolve: { ...resolve, edits: [del('gone')] },
    }),
    'conflict'
  );
  await refused(
    a.updateBase(w, { ...request, resolve: { ...resolve, entry: ours.id } }),
    'stale_result'
  );
  const result = await a.updateBase(w, request);
  await restart();
  expect(await a.updateBase(w, request)).toEqual({ ...result, retried: true });
  await refused(
    a.updateBase(w, {
      ...request,
      resolve: { ...resolve, edits: [del('f'), del('gone')] },
    }),
    'retry_reused'
  );
  const checkpoint = await a.checkpoint(w, 'resolved');
  expect(checkpoint.changes.map((c) => c.path)).toEqual([
    'f',
    'gone',
    'lines',
    'local',
  ]);
  await a.propose(w, 'resolved');
  await a.land(w, 'resolved');
  const fresh = (await b.create()).id;
  expect(await b.readFile(fresh, 'gone')).toBeNull();
  for (const [path, value] of Object.entries({
    f: 'both',
    lines: 'A\nb\nC\n',
    local: 'mine',
    shared: 'new',
  }))
    expect(text((await b.readFile(fresh, path))?.bytes)).toBe(value);
  expect(
    (await a.indexed(w, { kind: 'history', path: 'f' })).answer.rows
  ).toContainEqual(expect.objectContaining({ author: other, kind: 'head' }));
  expect(await a.conflicts(w)).toMatchObject({
    resolves: paused.entry,
    actor: checkpoint.createdBy,
    files: [
      { result: { kind: 'write', contentId: id('both') } },
      { result: { kind: 'delete' } },
      { result: { kind: 'merge' } },
    ],
  });
});

test('THA-12: divergent moves and a changed caller of a renamed export require a decision', async () => {
  const { a, b, w, v, publish } = await pair({
    'api.ts': 'export const run = () => 1',
    'app.ts': "import {run} from './api'; run()",
    old: 'moved',
    left: 'tracked',
    right: 'tracked too',
    'added.ts': 'export const start = 1;\nexport const end = 2;\n',
    'math.ts': 'function sum(){\n const x=1;\n const y=2;\n return x+y;\n}',
  });
  await a.write(w, [
    del('old'),
    put('left', 'moved'),
    put(
      'added.ts',
      'export const duplicate = 1;\nexport const start = 1;\nexport const end = 2;\n'
    ),
    put(
      'math.ts',
      'function sum(){\n const x=3;\n const y=2;\n return x+y;\n}'
    ),
    put('app.ts', "import {run} from './api'; run(); run()"),
  ]);
  await b.write(v, [
    del('old'),
    put('right', 'moved'),
    put(
      'added.ts',
      'export const start = 1;\nexport const end = 2;\nexport const duplicate = 2;\n'
    ),
    put(
      'math.ts',
      'function sum(){\n const x=1;\n const y=2;\n return x-y;\n}'
    ),
    put('api.ts', 'export const renamed = () => 1'),
  ]);
  await publish();
  expect((await a.updateBase(w, signal)).state).toBe('paused');
  expect((await a.conflicts(w))?.files.map((f) => [f.path, f.reason])).toEqual([
    ['added.ts', 'semantic'],
    ['api.ts', 'semantic'],
    ['app.ts', 'semantic'],
    ['left', 'rename'],
    ['math.ts', 'semantic'],
    ['right', 'rename'],
  ]);
  const first = await a.conflicts(w);
  const retry = await a.updateBase(w, { expect: { seq: 2 }, retry: 'recheck' });
  expect((await a.conflicts(w))?.files).toEqual(first?.files);
  const fresh = (await b.create()).id;
  await b.write(fresh, [put('new', 'third')]);
  await b.checkpoint(fresh, 'later');
  await b.propose(fresh, 'later');
  await b.land(fresh, 'later');
  await refused(
    a.updateBase(w, {
      expect: { seq: retry.seq },
      retry: 'old-view',
      resolve: {
        entry: retry.entry,
        edits: [
          del('added.ts'),
          put('api.ts', 'export const renamed = () => 1'),
          put('app.ts', "import {renamed} from './api'; renamed(); renamed()"),
          del('left'),
          put('right', 'moved'),
          put('math.ts', 'function sum(){ return 3-2; }'),
        ],
      },
    }),
    'stale_base'
  );
});

test('THA-12: independent edits on one path advance and replay without losing line endings', async () => {
  const { a, b, w, v, publish, restart } = await pair({ f: '1\r\n2\r\n3' });
  await a.write(w, [put('f', 'one\r\n2\r\n3')]);
  await b.write(v, [put('f', '1\r\n2\r\nthree')]);
  await publish();
  expect((await a.updateBase(w, signal)).state).toBe('advanced');
  await restart();
  expect(text((await a.readFile(w, 'f'))?.bytes)).toBe('one\r\n2\r\nthree');
});

test('THA-12: a file and directory at one path cannot advance together', async () => {
  const { a, b, w, v, publish, restart } = await pair({ node: 'old' });
  await a.write(w, [put('node', 'same'), put('node/child', 'child')]);
  await b.write(v, [put('node', 'same')]);
  await publish();
  const pause = await a.updateBase(w, signal);
  expect(pause.state).toBe('paused');
  expect((await a.conflicts(w))?.files.map((f) => f.path)).toEqual([
    'node',
    'node/child',
  ]);
  const resolve = (edits: Parameters<typeof a.write>[1]) =>
    a.updateBase(w, {
      expect: { seq: pause.seq },
      retry: 'pick',
      resolve: { entry: pause.entry, edits },
    });
  await refused(
    resolve([put('node', 'file'), put('node/child', 'child')]),
    'conflict'
  );
  expect((await resolve([del('node'), put('node/child', 'child')])).state).toBe(
    'advanced'
  );
  await restart();
  expect(await a.readFile(w, 'node')).toBeNull();
  expect(text((await a.readFile(w, 'node/child'))?.bytes)).toBe('child');
});

for (const mode of ['edit-only', 'limited'] as const) {
  test(`THA-12: independent edits advance with ${mode} access to analysis`, async () => {
    const { a, b, w, v, publish } = await pair(
      { 'a.ts': 'const a=1', 'b.ts': 'const b=2' },
      mode
    );
    await a.write(w, [put('a.ts', 'const a=3')]);
    await b.write(v, [put('b.ts', 'const b=4')]);
    await publish();
    expect((await a.updateBase(w, signal)).state).toBe('advanced');
  });
}
