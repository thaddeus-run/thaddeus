import { signActorClaim } from '@thaddeus.run/authority';
import { FileBackend } from '@thaddeus.run/persist';
import { afterEach, expect, test } from 'bun:test';

import { closeSession, createWorkspaceHandler, WorkspaceClient } from '../src';
import {
  del,
  everything,
  migrated,
  put,
  refused,
  service,
  session,
  tempDir,
  text,
} from './helpers';

const dirs: ReturnType<typeof tempDir>[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) dir.cleanup();
});

async function fixture() {
  const d = tempDir();
  dirs.push(d);
  const s = await service({ backend: new FileBackend(d.dir) });
  const { owner } = await migrated(
    s,
    [],
    [
      { mode: 'off', old: 'keep' },
      { mode: 'on', old: null, added: 'new' },
      { unrelated: 'later' },
    ]
  );
  let fetch = createWorkspaceHandler(s);
  const client = new WorkspaceClient({
    url: 'http://service/acme',
    tenant: 'acme',
    repo: 'web',
    fetch: (r) => fetch(r),
    key: owner,
    token: await session(s, owner, { kind: 'human', grants: everything() }),
  });
  return {
    s,
    owner,
    client,
    restart: async () => {
      fetch = createWorkspaceHandler(await s.reopen());
    },
  };
}

test('THA-149: bisect keeps both parents, skipped points and separate failures across restart', async () => {
  const { client, restart, owner, s } = await fixture();
  const { id, base } = await client.create({ base: { version: 1 } });
  const edit = await client.write(id, [put('flag', 'yes')]);
  const branch = await client.checkpoint(id, 'flag');
  await client.updateBase(id, { expect: { seq: edit.seq }, retry: 'merge' });
  const merged = await client.checkpoint(id, 'both');
  await client.write(id, [put('mode', 'off')]);
  const fixed = await client.checkpoint(id, 'fixed');
  await client.write(id, [put('mode', 'on')]);
  const again = await client.checkpoint(id, 'again');
  const run = 'interaction';
  let report = await client.bisect(id, { run, from: 1 });
  expect(report.points.find((p) => p.id === merged.id)?.parents).toEqual([
    branch.id,
    merged.base.head,
  ]);
  const order = new Set<string>();
  while (report.next !== null) {
    const point = report.next;
    expect(order.has(point)).toBe(false);
    order.add(point);
    const { files } = await client.bisect(id, {
      run,
      from: 1,
      snapshot: point,
    });
    const read = (path: string) =>
      text(files?.find((f) => f.path === path)?.bytes);
    const failed = read('flag') === 'yes' && read('mode') === 'on';
    const outcome = point === base.head ? 'skip' : failed ? 'bad' : 'good';
    report = await client.bisect(id, {
      run,
      from: 1,
      trial: {
        point,
        outcome,
        command: 'check flags',
        result: outcome,
      },
    });
  }
  expect(report.introductions).toEqual([merged.id, again.id]);
  // One merge parent lies outside this narrower window.
  expect((await client.bisect(id, { run, from: 3 })).introductions).toEqual([
    again.id,
  ]);
  expect(report.points.find((p) => p.id === fixed.id)?.trial?.outcome).toBe(
    'good'
  );
  await restart();
  expect(await client.bisect(id, { run, from: 1 })).toEqual(report);
  await refused(
    client.bisect(id, {
      run,
      trial: {
        point: base.head,
        command: 'check flags',
        outcome: 'bad',
        result: 'changed',
      },
    }),
    'retry_reused'
  );
  await closeSession({
    url: 'http://service/acme',
    tenant: 'acme',
    service: s.authority.did,
    actor: owner,
    target: { did: owner.did },
    fetch: createWorkspaceHandler(s),
  });
  await refused(client.bisect(id, { run, snapshot: merged.id }), 'revoked');
});

test('a bisect snapshot continues at the same checkpoint after a workspace edit', async () => {
  const { client } = await fixture();
  const { id } = await client.create();
  await client.write(
    id,
    Array.from({ length: 200 }, (_, i) => put('f/' + i, ''))
  );
  const cp = await client.checkpoint(id, 'many');
  const run = 'paged';
  const first = await client.bisect(id, { run, snapshot: cp.id });
  expect(first.files).toHaveLength(200);
  if (first.nextFile === null || first.nextFile === undefined)
    throw new Error('missing continuation');
  await client.write(id, [put('mode', 'edited')]);
  const last = await client.bisect(id, { run, snapshot: first.nextFile });
  expect(last.files?.map((f) => [f.path, text(f.bytes)])).toEqual([
    ['f/99', ''],
    ['mode', 'on'],
    ['unrelated', 'later'],
  ]);
  expect(last.nextFile).toBeNull();
});

test('THA-149: a revert compares every affected path and stages one attributed inverse for normal landing', async () => {
  const { client, restart, owner, s } = await fixture();
  const { id } = await client.create();
  const head = await s.authority.headAt('acme', 'web', 'main', 2);
  if (head === null) throw new Error('missing regression');
  const request = { version: 2, head: head.id, retry: 'undo' };
  const branch = await client.create();
  await client.write(branch.id, [put('old/file', 'intervening')]);
  await refused(client.revert(branch.id, request), 'stale_write');
  await client.write(id, [put('added', 'other')]);
  await refused(client.revert(id, request), 'stale_write');
  expect(text((await client.readFile(id, 'mode'))?.bytes)).toBe('on');
  await client.write(id, [put('added', 'new')]);
  const saved = await client.revert(id, request);
  expect(saved.actor.subject).toBe(owner.did);
  expect(saved.reverts).toBe(head.id);
  await restart();
  expect(await client.revert(id, request)).toEqual({ ...saved, retried: true });
  expect(text((await client.readFile(id, 'old'))?.bytes)).toBe('keep');
  expect(await client.readFile(id, 'added')).toBeNull();
  expect(text((await client.readFile(id, 'unrelated'))?.bytes)).toBe('later');
  const cp = await client.checkpoint(id, 'rollback');
  await refused(client.land(id, cp.name), 'not_proposed');
  await client.propose(id, cp.name);
  const claim = signActorClaim(owner, {
    tenant: 'acme',
    repo: 'web',
    view: 'main',
    version: 4,
    previous: cp.base.head,
    revision: cp.revision,
    paths: cp.changes.map((c) => c.path),
  });
  await refused(
    client.land(id, cp.name, { actorClaims: [{ ...claim, signature: '' }] }),
    'invalid_claim'
  );
  const landed = await client.land(id, cp.name, { actorClaims: [claim] });
  expect(landed.previous).toBe(cp.base.head);
  expect(await client.revert(id, request)).toEqual({ ...saved, retried: true });
  const stale = await client.create({ base: { version: 3 } });
  await refused(client.revert(stale.id, request), 'stale_base');
  const masked = await client.create();
  await client.write(masked.id, [
    put('mode', 'on'),
    del('old'),
    put('added', 'new'),
  ]);
  await refused(client.revert(masked.id, request), 'stale_write');
  await refused(
    client.land(id, cp.name, {
      actorClaims: [{ ...claim, signature: 'different' }],
    }),
    'attempt_reused'
  );
  expect((await s.authority.head('acme', 'web', 'main'))?.actorClaims).toEqual([
    claim,
  ]);
  expect(
    text((await client.readFile((await client.create()).id, 'mode'))?.bytes)
  ).toBe('off');
});
