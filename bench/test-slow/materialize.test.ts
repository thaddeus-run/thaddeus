import { FileBackend, MemoryBackend } from '@thaddeus.run/persist';
import { allowAll, Platform } from '@thaddeus.run/platform';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fixtureDir, linkCopy } from '../src/fixtures/cache';
import { materializeFixture } from '../src/fixtures/materialize';
import { generateFixture, manifestHash } from '../src/fixtures/plan';
import { FIXTURES, serialSpec, tinySpec } from '../src/fixtures/spec';

let tmp: string;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'bench-materialize-'));
});
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const leftovers = (root: string): string[] =>
  readdirSync(root).filter(
    (n) => n.startsWith('.tmp-') || n.includes('.stale-')
  );

test('fixtureDir caches, rebuilds missing markers, adds filler repos, handles publish races/failures, and linkCopy clones cleanly', async () => {
  const plan = generateFixture({
    ...tinySpec(),
    ops: 200,
    files: 20,
    views: 4,
  });
  const root = await fixtureDir(plan, { cacheRoot: tmp });
  const repo = await new Platform().openDurable('bench', new FileBackend(root));
  expect(repo.log.ops()).toHaveLength(200);
  expect(repo.log.conflicts().length).toBeGreaterThan(0);

  const tiny = generateFixture(tinySpec());
  const a = await fixtureDir(tiny, { cacheRoot: tmp });
  const mtime = statSync(join(a, '.complete')).mtimeMs;
  expect(await fixtureDir(tiny, { cacheRoot: tmp })).toBe(a);
  expect(statSync(join(a, '.complete')).mtimeMs).toBe(mtime);

  rmSync(join(a, '.complete'));
  await fixtureDir(tiny, { cacheRoot: tmp });
  expect(readFileSync(join(a, '.complete'), 'utf8')).toBe(manifestHash(tiny));
  expect(leftovers(tmp)).toEqual([]);

  const dst = join(tmp, 'copy');
  await linkCopy(a, dst);
  const copied = await new Platform().openDurable(
    'bench',
    new FileBackend(dst)
  );
  expect(copied.log.ops()).toHaveLength(tiny.spec.ops);

  const fillerDir = await fixtureDir(tiny, { cacheRoot: tmp, repos: 3 });
  const repos = new Set(
    (await new FileBackend(fillerDir).list('repo/')).map((k) => k.split('/')[1])
  );
  expect(repos.size).toBe(3);

  const raceRoot = mkdtempSync(join(tmp, 'race-'));
  const final = join(raceRoot, manifestHash(tiny));
  expect(
    await fixtureDir(tiny, {
      cacheRoot: raceRoot,
      beforePublish: () => {
        mkdirSync(final);
        writeFileSync(join(final, 'winner'), 'x');
        writeFileSync(join(final, '.complete'), manifestHash(tiny));
      },
    })
  ).toBe(final);
  expect(existsSync(join(final, 'winner'))).toBe(true);
  expect(leftovers(raceRoot)).toEqual([]);

  const failRoot = mkdtempSync(join(tmp, 'fail-'));
  const bad = {
    ...tiny,
    steps: tiny.steps.map((s) =>
      s.kind === 'write' ? { ...s, author: 99 } : s
    ),
  };
  expect(
    await fixtureDir(bad, { cacheRoot: failRoot }).then(
      () => 'ok',
      () => 'threw'
    )
  ).toBe('threw');
  expect(readdirSync(failRoot)).toEqual([]);
});

test('materializeFixture handles idempotent/refused lands, conflict-free serial specs, and direct-vs-Repo.land parity', async () => {
  const tiny = generateFixture(tinySpec());
  const land = tiny.steps.find((s) => s.kind === 'land')!;
  const again = await materializeFixture(
    { ...tiny, steps: [...tiny.steps, land, land] },
    new MemoryBackend()
  );
  expect(again.log.ops()).toHaveLength(tiny.spec.ops);

  expect(
    await materializeFixture(tiny, new MemoryBackend(), 'bench', {
      policy: () => ({ allow: false, reason: 'denied for the test' }),
    }).then(
      () => {
        throw new Error('expected rejection');
      },
      (err: unknown) => String(err)
    )
  ).toContain('denied for the test');

  const serial = await materializeFixture(
    generateFixture(serialSpec(FIXTURES.small)),
    new MemoryBackend()
  );
  expect(serial.log.ops()).toHaveLength(FIXTURES.small.ops);
  expect(serial.conflicts()).toEqual([]);

  const plan = generateFixture({
    ...tinySpec(),
    ops: 300,
    files: 30,
    authors: 3,
    views: 6,
    landEvery: 20,
  });
  const direct = join(tmp, 'land-direct');
  const viaLand = join(tmp, 'land-via-repo');
  await materializeFixture(plan, new FileBackend(direct));
  await materializeFixture(plan, new FileBackend(viaLand), 'bench', {
    policy: allowAll,
  });
  const shape = async (dir: string) => {
    const repo = await new Platform().openDurable(
      'bench',
      new FileBackend(dir)
    );
    const byId = new Map(repo.log.ops().map((op) => [op.id, op]));
    const k = (id: string) => `${byId.get(id)?.at} ${byId.get(id)?.path}`;
    return {
      ops: byId.size,
      main: repo.log.heads('main').map(k).sort(),
      tree: Object.fromEntries(
        [...repo.log.materialize('main')].map(([p, e]) => [p, k(e.op.id)])
      ),
    };
  };
  const a = await shape(direct);
  expect(a.main.length).toBeGreaterThan(1);
  expect(a).toEqual(await shape(viaLand));
}, 120_000);
