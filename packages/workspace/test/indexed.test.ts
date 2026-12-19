import { proveRevoke } from '@thaddeus.run/authority';
import { TypeScriptAnalyzer } from '@thaddeus.run/graph/typescript';
import { Identity } from '@thaddeus.run/identity';
import { expect, test } from 'bun:test';

import { journalKey } from '../src';
import {
  authorize,
  del,
  editor,
  holder,
  id,
  migrated,
  put,
  refused,
  service,
} from './helpers';

const files = {
  'src/api.ts': 'export function run() { return 1 }',
  'src/app.ts': "import { run } from './api'; export function app() { run() }",
  'private.ts':
    "import { run } from './src/api'; export function secret() { run() }",
};
const analyzer = () => new TypeScriptAnalyzer();

test('THA-42 joins the pinned service history to edits and rebuilds the same view after restart', async () => {
  const s = await service();
  const { owner } = await migrated(
    s,
    [],
    [{ one: 'first' }, { one: 'second' }]
  );
  const read = await authorize(s, owner, 'read', { kind: 'human' });
  const edit = await authorize(s, owner, 'edit', { kind: 'human' });
  const ws = await s.workspaces.create(edit, { retry: 'ws' });
  const w = s.workspaces;
  const initial = await w.indexed(read, ws.id, {
    kind: 'history',
    path: 'one',
  });
  expect(initial.answer.rows).toHaveLength(2);
  expect(
    (await w.indexed(read, ws.id, { kind: 'history', author: owner.did }))
      .answer
  ).toEqual(initial.answer);
  expect(
    (await w.indexed(read, ws.id, { kind: 'history', author: s.identity.did }))
      .answer.rows
  ).toEqual([]);
  s.clock.advance(100);
  const at = s.clock.now();
  const first = await w.write(edit, ws.id, {
    retry: '1',
    edits: [del('one'), put('two', 'two')],
  });
  s.clock.advance(50);
  await w.write(edit, ws.id, { retry: '2', edits: [put('two', 'updated')] });
  const question = {
    kind: 'history',
    author: owner.did,
    from: at,
    to: at,
    path: 'two',
  } as const;
  const hit = await w.indexed(read, ws.id, question);
  expect(hit.answer.rows).toEqual([
    { id: first.entry, kind: 'write', author: owner.did, at, path: 'two' },
  ]);
  const ancestor = {
    kind: 'ancestor',
    ancestor: ws.base.head,
    descendant: first.entry,
  } as const;
  expect((await w.indexed(read, ws.id, ancestor)).answer.rows).toEqual([true]);
  expect(
    (
      await w.indexed(read, ws.id, {
        kind: 'ancestor',
        ancestor: first.entry,
        descendant: ws.base.head,
      })
    ).answer.rows
  ).toEqual([false]);
  const point = await w.checkpoint(edit, ws.id, {
    name: 'point',
    retry: 'save',
  });
  const tree = await w.indexed(read, ws.id, { kind: 'files' });
  expect(tree.version.revision).toBe(point.revision);
  expect(tree.answer.rows).toEqual([
    { path: 'two', contentId: id('updated'), changed: true },
  ]);
  const stale = await refused(
    w.indexed(read, ws.id, question, initial.version.id),
    'stale_result'
  );
  expect(stale.details?.reason).toBe('changed');
  const cold = await s.reopen();
  const again = await cold.workspaces.indexed(
    await authorize(cold, owner, 'read', { kind: 'human' }),
    ws.id,
    question,
    hit.version.id
  );
  expect(again.answer).toEqual(hit.answer);
  expect(again.version).toEqual(hit.version);
  await s.backend.delete(journalKey('acme', 'web', ws.id, tree.version.seq));
  await refused(w.indexed(read, ws.id, question), 'invalid_record');
});

test('THA-42 follows symbol uses, catches up in bounded steps and drops removed callers', async () => {
  const s = await service({
    analyzer,
    graph: { graphEntries: 1, cachedWorkspaces: 1 },
  });
  const { owner } = await migrated(s, [], [files]);
  const read = await authorize(s, owner, 'read', { kind: 'human' });
  const edit = await authorize(s, owner, 'edit', { kind: 'human' });
  const w = s.workspaces;
  const ws = await w.create(edit, { retry: 'ws' });
  const query = { kind: 'symbols', name: 'run' } as const;
  const found = await w.indexed(read, ws.id, query);
  const graph = await w.graph(read, ws.id, { path: 'src/api.ts' });
  const symbol = graph.file?.symbols[0]?.id;
  if (!symbol) throw new Error('missing run');
  expect(found.answer.rows).toMatchObject([{ id: symbol, path: 'src/api.ts' }]);
  expect(found.version.analyzer).toEqual(graph.analyzer);
  const watch = w.subscribe(
    read,
    ws.id,
    { kind: 'callers', symbol },
    found.version.id
  );
  expect((await watch.poll()).answer?.rows).toMatchObject([
    { path: 'private.ts' },
    { path: 'src/app.ts' },
  ]);
  expect(await watch.poll()).toMatchObject({
    answer: null,
    work: { records: 0, parsed: 0, resolved: 0, indexedFiles: 0 },
  });
  await w.write(edit, ws.id, {
    retry: '1',
    edits: [put('other.ts', 'export const x = 1')],
  });
  expect((await watch.poll()).answer).toBeNull();
  await w.write(edit, ws.id, { retry: '2', edits: [del('private.ts')] });
  await w.write(edit, ws.id, {
    retry: '3',
    edits: [put('src/app.ts', files['src/app.ts'] + '\nrun()')],
  });
  await refused(watch.poll(), 'stale_result');
  const change = await watch.poll();
  expect(change.version.seq).toBe(3);
  expect(change.answer?.rows).toMatchObject([
    { path: 'src/app.ts', line: 1 },
    { path: 'src/app.ts', line: 2, caller: null },
  ]);
  const refs = await w.indexed(
    read,
    ws.id,
    { kind: 'references', symbol },
    change.version.id
  );
  expect(refs.answer.rows).toHaveLength(3);
  const cold = await s.reopen();
  const again = await authorize(cold, owner, 'read', { kind: 'human' });
  const replay = () =>
    cold.workspaces.indexed(again, ws.id, { kind: 'references', symbol });
  const behind = await refused(replay(), 'stale_result');
  expect(behind.details?.reason).toBe('behind');
  await refused(replay(), 'stale_result');
  expect(await replay()).toMatchObject({
    version: refs.version,
    answer: refs.answer,
    coverage: refs.coverage,
  });
  // Evict the workspace fold while its current graph stays cached.
  await w.create(edit, { retry: 'another' });
  await refused(watch.poll(), 'stale_result');
  await refused(watch.poll(), 'stale_result');
  expect((await watch.poll()).answer).toBeNull();
  await w.write(edit, ws.id, {
    retry: '4',
    edits: [put('src/api.ts', 'export function broken(')],
  });
  expect(await watch.poll()).toMatchObject({
    answer: { rows: [] },
    coverage: { unanalyzed: 1 },
  });
});

test('THA-42 retries a temporary analyzer limit and keeps replay progress between other reads', async () => {
  const s = await service({
    analyzer,
    graph: {
      graphEntries: 1,
      cachedGraphs: 1,
      cachedWorkspaces: 1,
      graphLimits: { files: 1 },
    },
  });
  const { owner } = await migrated(
    s,
    [],
    [{ 'src/api.ts': files['src/api.ts'] }]
  );
  const edit = await authorize(s, owner, 'edit', { kind: 'human' });
  const { id } = await s.workspaces.create(edit, { retry: 'ws' });
  await s.workspaces.write(edit, id, {
    retry: '1',
    edits: [put('extra.ts', 'export const x = 1')],
  });
  await s.workspaces.write(edit, id, { retry: '2', edits: [del('extra.ts')] });
  const second = await s.workspaces.create(edit, { retry: 'second' });
  const cold = await s.reopen();
  const w = cold.workspaces;
  const read = await authorize(cold, owner, 'read', { kind: 'human' });
  const narrow = await authorize(cold, owner, 'read', {
    kind: 'human',
    paths: ['src/**'],
  });
  const symbols = { kind: 'symbols', name: 'run' } as const;
  const first = await refused(w.indexed(read, id, symbols), 'stale_result');
  expect(first.details?.reason).toBe('behind');
  expect((await w.indexed(read, id, symbols)).answer.rows).toHaveLength(1);
  const history = w.subscribe(read, id, { kind: 'history', path: 'extra.ts' });
  // A scoped file listing and a second model interleave with a four-record replay.
  await refused(history.poll(), 'stale_result');
  await w.indexed(narrow, id, { kind: 'files' });
  await refused(history.poll(), 'stale_result');
  await w.indexed(read, second.id, symbols);
  const [, caughtUp] = await Promise.all([
    refused(history.poll(), 'stale_result'),
    history.poll(),
  ]);
  expect(caughtUp.answer?.rows).toHaveLength(2);
});

test('THA-42 isolates tenants and rechecks the credential and membership on every poll', async () => {
  const s = await service({ analyzer });
  const [a, b] = [Identity.create(), Identity.create()];
  const members = [
    { who: a, grants: editor() },
    { who: b, grants: editor() },
  ];
  await migrated(s, members, [
    {
      ...files,
      'a.ts': 'interface Item { a: string }',
      'src/item.ts': 'interface Item { b: string } let item: Item;',
    },
  ]);
  await migrated(
    s,
    members,
    [{ 'src/api.ts': 'export const foreign = 1' }],
    undefined,
    'other'
  );
  const w = s.workspaces;
  const edit = await authorize(s, a, 'edit');
  const ws = await w.create(edit, { retry: 'ws' });
  const second = await w.create(
    await authorize(s, a, 'edit', { tenant: 'other' }),
    { retry: 'ws' }
  );
  const other = await authorize(s, a, 'read', { tenant: 'other' });
  const question = { kind: 'symbols', name: 'run' } as const;
  await refused(w.indexed(other, ws.id, question), 'not_found');
  expect((await w.indexed(other, second.id, question)).answer.rows).toEqual([]);
  const guest = await holder(s, b);
  const read = await guest.can('read');
  const peer = await s.reopen();
  const author = await authorize(peer, a, 'edit');
  const share = (expectedVersion: number, paths: string[]) =>
    peer.workspaces.share(author, ws.id, {
      expectedVersion,
      members: [{ did: b.did, scopes: ['read'], paths }],
    });
  await share(0, ['**']);
  const full = await w.indexed(read, ws.id, question);
  if (full.answer.kind !== 'symbols' || !full.answer.rows[0]?.id)
    throw new Error('missing symbol');
  // The merged interface was first declared in a.ts. Hiding that file
  // changes its birth locator even though the same use stays visible.
  async function item() {
    const { answer, version } = await w.indexed(read, ws.id, {
      kind: 'symbols',
      path: 'src/item.ts',
      name: 'Item',
    });
    if (answer.kind !== 'symbols' || !answer.rows[0]?.id)
      throw new Error('missing Item');
    return { symbol: answer.rows[0].id, version: version.id };
  }
  const { symbol, version } = await item();
  const references = { kind: 'references', symbol } as const;
  const watch = w.subscribe(read, ws.id, references, version);
  const delayed = w.subscribe(read, ws.id, references, version);
  const initial = await watch.poll();
  expect(initial.answer?.rows).toHaveLength(1);
  await share(1, ['src/**']);
  await refused(
    w.indexed(read, ws.id, question, full.version.id),
    'stale_result'
  );
  await refused(watch.poll(), 'stale_result');
  const stale = await refused(delayed.poll(), 'stale_result');
  expect(stale.details?.reason).toBe('changed');
  const { symbol: current } = await item();
  expect(current).not.toBe(symbol);
  expect(initial.answer).toEqual(
    (await w.indexed(read, ws.id, { kind: 'references', symbol: current }))
      .answer
  );
  expect(
    (
      await w.indexed(read, ws.id, {
        kind: 'callers',
        symbol: full.answer.rows[0].id,
      })
    ).answer.rows
  ).toMatchObject([{ path: 'src/app.ts' }]);
  for (const kind of ['files', 'history', 'symbols'] as const) {
    const visible = await w.indexed(read, ws.id, { kind });
    expect(JSON.stringify(visible)).not.toContain('private.ts');
  }
  expect(
    (
      await w.indexed(await guest.can('read', ['src/api.ts']), ws.id, {
        kind: 'symbols',
        name: 'app',
      })
    ).answer.rows
  ).toEqual([]);
  await peer.workspaces.share(author, ws.id, {
    expectedVersion: 2,
    members: [],
  });
  await refused(watch.poll(), 'not_found');
  await share(3, ['src/**']);
  const request = {
    service: s.authority.did,
    tenant: 'acme',
    actor: b.did,
    target: { credential: guest.token },
  };
  await peer.authority.revoke(
    request,
    proveRevoke(b, request, { now: s.clock.now() })
  );
  await refused(watch.poll(), 'revoked');
});
