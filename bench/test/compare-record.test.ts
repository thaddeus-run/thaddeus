import { afterAll, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BenchCase } from '../src/case';
import { run } from '../src/cli';
import {
  compareRuns,
  type Comparison,
  deriveThresholds,
  mergeRuns,
  renderSummary,
  runnerImage,
  type Thresholds,
} from '../src/compare';
import { generateFixture, manifestHash } from '../src/fixtures/plan';
import { sweepSpec } from '../src/fixtures/spec';
import {
  defaultHost,
  gitDirtyPaths,
  type Host,
  parsePorcelain,
  preflight,
  record,
  runSuite,
  suiteVersion,
} from '../src/record';
import {
  type BenchRun,
  type CaseResult,
  type Machine,
  validateRun,
} from '../src/result';
import { childrenRunning } from '../src/runner';
import { normalQuantile } from '../src/stats';
import {
  fakeProbe,
  fakeHost as makeFakeHost,
  suiteEnv,
} from './fixtures/suite-env';

const scratch = mkdtempSync(join(tmpdir(), 'bench-cmp-rec-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const SUITE_FAKES = join(import.meta.dir, 'fixtures', 'suite-cases.ts');
const machine: Machine = {
  id: 'local',
  description: 'test',
  cpu: 'test cpu',
  vcpus: 4,
  memoryBytes: 7 * 2 ** 30,
  virtualization: 'KVM',
  os: 'linux',
  bun: '1.3.14',
  loadAvg1: 0.1,
  memAvailableBytes: 4 * 2 ** 30,
};
const meta = {
  studiedAt: '2026-10-26T00:00:00.000Z',
  runnerImage: 'ubuntu24-20261020.1',
  suiteVersion: 'suite-a',
  pairs: 20,
};

function caseOf(
  p50: number | null,
  over: Partial<CaseResult> = {}
): CaseResult {
  return {
    id: 'oplog.write',
    version: 1,
    suite: 'library',
    fixture: 'small',
    manifestHash: 'm1',
    status: 'ok',
    budgetMs: 120_000,
    repeats: 1,
    warmup: 0,
    samplesMs: p50 === null ? [] : [p50],
    p50Ms: p50,
    p95Ms: p50,
    cv: p50 === null ? null : 0,
    peakRssBytes: 1024,
    ...over,
  };
}

function runOf(cases: CaseResult[], over: Partial<BenchRun> = {}): BenchRun {
  return {
    schemaVersion: 1,
    commit: 'c'.repeat(40),
    dirty: false,
    suiteVersion: 'suite-a',
    recordedAt: '2026-10-26T01:00:00.000Z',
    machine,
    method: {
      repeats: 1,
      warmup: 0,
      budgetMs: 120_000,
      isolation: 'subprocess',
    },
    cases,
    sweeps: [],
    ...over,
  };
}

const base = (p50: number | null, over: Partial<CaseResult> = {}) =>
  runOf([caseOf(p50, over)], { commit: 'b'.repeat(40) });
const head = (p50: number | null, over: Partial<CaseResult> = {}) =>
  runOf([caseOf(p50, over)], { commit: 'h'.repeat(40) });
const thresholdsOf = (
  perCase: Record<string, number>,
  over: Partial<Thresholds> = {}
): Thresholds => ({
  ...meta,
  method: 'lognormal-family-wise',
  familySize: Object.keys(perCase).length,
  z: 2.5,
  perCase,
  ...over,
});
const cmp = (b: BenchRun, h: BenchRun, t: number): Comparison =>
  compareRuns(b, h, thresholdsOf({ 'oplog.write@1': t }));

function lognormalBound(ratios: number[], z: number): number {
  const logs = ratios.map(Math.log);
  const mu = logs.reduce((a, b) => a + b, 0) / logs.length;
  const variance =
    logs.reduce((a, x) => a + (x - mu) ** 2, 0) / (logs.length - 1);
  return Math.exp(mu + z * Math.sqrt(variance));
}

function fakeCmpHost(
  runs: (call: number) => BenchRun,
  logs: string[],
  env: Record<string, string | undefined> = {}
): Host {
  let call = 0;
  return {
    ...defaultHost(),
    machineId: undefined,
    dirtyPaths: () => [],
    commit: () => ({ sha: 'c'.repeat(40), short: 'ccccccc' }),
    runSuite: () => Promise.resolve(runs(call++)),
    log: (line) => logs.push(line),
    env,
  };
}

function writeJson(name: string, value: unknown): string {
  const path = join(scratch, name);
  writeFileSync(path, `${JSON.stringify(value)}\n`);
  return path;
}

describe('compare, thresholds, and merge', () => {
  test('derives family-wise lognormal thresholds, evaluates verdicts/status/stale/pageCache, renders summary, and merges rounds', () => {
    const a = [1.0, 1.02, 0.98, 1.05, 1.01];
    const b = [1.1, 0.9, 1.0, 1.05];
    const t = deriveThresholds({ 'a@1': a, 'b@1': b, 'few@1': [1, 2] }, meta);
    const z = normalQuantile(1 - 0.01 / 2);
    expect(t.familySize).toBe(2);
    expect(t.perCase['few@1']).toBeUndefined();
    expect(t.z).toBeCloseTo(z, 12);
    expect(t.perCase['a@1']).toBeCloseTo(lognormalBound(a, z), 9);
    expect(
      deriveThresholds({ 'x@1': [0.9, 0.91, 0.92] }, meta).perCase['x@1']
    ).toBe(1);
    expect(deriveThresholds({ 'y@1': [] }, meta).z).toBeNull();

    expect(cmp(base(100), head(130), 1.2)).toMatchObject({ regressed: true });
    expect(cmp(base(100), head(130), 1.2).rows[0].verdict).toBe('regression');
    expect(cmp(base(100), head(110), 1.2).rows[0].verdict).toBe('ok');
    expect(cmp(base(100), head(70), 1.2).rows[0].verdict).toBe('improvement');
    expect(
      cmp(base(100, { version: 1 }), head(100, { version: 2 }), 1.2).rows[0]
        .verdict
    ).toBe('not-compared');
    expect(
      cmp(
        base(100, { manifestHash: 'a' }),
        head(100, { manifestHash: 'b' }),
        1.2
      ).rows[0].verdict
    ).toBe('not-compared');
    expect(
      cmp(base(null, { status: 'exceeded' }), head(50), 1.2).rows[0].verdict
    ).toBe('improvement');
    expect(
      compareRuns(base(50), head(null, { status: 'oom' }), null).regressed
    ).toBe(true);
    expect(compareRuns(base(100), head(150), null).thresholds).toBe('none');
    expect(
      compareRuns(
        base(100),
        head(150),
        thresholdsOf({ 'oplog.write@1': 1.2 }, { suiteVersion: 'old' })
      ).thresholds
    ).toBe('stale');

    const addedRemoved = compareRuns(
      runOf([
        caseOf(10, { id: 'gone' }),
        caseOf(10, { id: 'c', pageCache: 'warm' }),
        caseOf(20, { id: 'c', pageCache: 'dropped' }),
      ]),
      runOf([
        caseOf(10, { id: 'fresh' }),
        caseOf(10, { id: 'c', pageCache: 'warm' }),
        caseOf(20, { id: 'c', pageCache: 'dropped' }),
      ]),
      null
    );
    expect(addedRemoved.rows.map((r) => [r.key, r.verdict])).toEqual([
      ['gone@1 small', 'not-compared'],
      ['c@1 small warm', 'no-threshold'],
      ['c@1 small dropped', 'no-threshold'],
      ['fresh@1 small', 'not-compared'],
    ]);

    const md = renderSummary(
      compareRuns(
        runOf([
          caseOf(100, { id: 'steady' }),
          caseOf(100, { id: 'slower' }),
          caseOf(100, { id: 'faster' }),
        ]),
        runOf([
          caseOf(100, { id: 'steady' }),
          caseOf(200, { id: 'slower' }),
          caseOf(50, { id: 'faster' }),
        ]),
        thresholdsOf({ 'steady@1': 1.1, 'slower@1': 1.1, 'faster@1': 1.1 })
      )
    );
    const tableLines = md.split('\n').filter((l) => l.startsWith('| '));
    expect(tableLines[2]).toContain('slower@1 small');
    expect(md).toContain('1 regression');

    const round = (samples: number[], rss: number) =>
      runOf([
        caseOf(null, {
          samplesMs: samples,
          p50Ms: samples[0],
          repeats: samples.length,
          peakRssBytes: rss,
        }),
      ]);
    const merged = mergeRuns([round([1, 2, 3], 100), round([4, 5, 6], 300)]);
    expect(validateRun(merged)).toEqual([]);
    expect(merged.cases[0]).toMatchObject({
      samplesMs: [1, 2, 3, 4, 5, 6],
      p50Ms: 3.5,
      peakRssBytes: 300,
    });
    expect(
      mergeRuns([
        runOf([caseOf(5)]),
        runOf([caseOf(null, { status: 'exceeded', note: 'over' })]),
      ]).cases[0].status
    ).toBe('exceeded');
    expect(() =>
      mergeRuns([runOf([], { commit: 'a' }), runOf([], { commit: 'b' })])
    ).toThrow('commit');
    expect(
      runnerImage({ ImageOS: 'ubuntu24', ImageVersion: '20261020.1' })
    ).toBe('ubuntu24-20261020.1');
    expect(runnerImage({})).toBe('unknown');
  });

  test('CLI compare, merge, noise incremental writes, and run --exclude behave cleanly', async () => {
    const b = writeJson('cmp-base.json', base(100));
    const h = writeJson('cmp-head.json', head(130));
    const t = writeJson('cmp-t.json', thresholdsOf({ 'oplog.write@1': 1.2 }));
    const summary = join(scratch, 'step-summary.md');
    writeFileSync(summary, 'earlier step\n');
    const out: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string) => {
      out.push(chunk);
      return true;
    }) as typeof process.stdout.write;
    try {
      expect(
        await run(
          ['compare', b, h, '--thresholds', t],
          fakeCmpHost(() => base(100), [], { GITHUB_STEP_SUMMARY: summary })
        )
      ).toBe(1);
      expect(
        await run(['compare', b, h], {
          ...fakeCmpHost(() => base(100), []),
          thresholdsFile: join(scratch, 'absent.json'),
        })
      ).toBe(0);
    } finally {
      process.stdout.write = write;
    }
    expect(readFileSync(summary, 'utf8')).toContain('oplog.write@1 small');
    expect(
      await run(
        ['compare', b, b, '--thresholds', join(scratch, 'nope.json')],
        fakeCmpHost(() => base(100), [])
      )
    ).toBe(2);
    expect(
      await run(
        ['compare', writeJson('bad.json', { nope: 1 }), b],
        fakeCmpHost(() => base(100), [])
      )
    ).toBe(1);

    const mergedPath = join(scratch, 'merged.json');
    expect(
      await run(
        [
          'merge',
          writeJson('r1.json', runOf([caseOf(1)])),
          writeJson('r2.json', runOf([caseOf(3)])),
          '--out',
          mergedPath,
        ],
        fakeCmpHost(() => base(100), [])
      )
    ).toBe(0);
    expect(
      (JSON.parse(readFileSync(mergedPath, 'utf8')) as BenchRun).cases[0].p50Ms
    ).toBe(2);

    // noise rewrites thresholds after each pair even if interrupted later.
    const tOut = join(scratch, 'partial-thresholds.json');
    let calls = 0;
    const host: Host = {
      ...fakeCmpHost(() => base(100), [], {
        ImageOS: 'ubuntu24',
        ImageVersion: '1.0',
      }),
      runSuite: () => {
        const call = calls++;
        const pair = Math.floor(call / 2);
        if (pair === 3) return Promise.reject(new Error('runner went away'));
        return Promise.resolve(
          runOf([caseOf(call % 2 === 0 ? 100 : 100 + pair)])
        );
      },
    };
    expect(
      await run(
        ['noise', '--rounds', '1', '--pairs', '6', '--out', tOut],
        host
      ).then(
        () => {
          throw new Error('expected rejection');
        },
        (err: unknown) => String(err)
      )
    ).toContain('runner went away');
    const saved = JSON.parse(readFileSync(tOut, 'utf8')) as Thresholds;
    expect([saved.pairs, saved.runnerImage]).toEqual([3, 'ubuntu24-1.0']);
    expect(saved.perCase['oplog.write@1']).toBeCloseTo(
      lognormalBound([1.0, 1.01, 1.02], normalQuantile(0.99)),
      9
    );

    // run --exclude skips matching cases while preserving suiteVersion.
    const env = {
      machine,
      commit: 'c'.repeat(40),
      dirty: false,
      log: () => {},
      registryFor: () => SUITE_FAKES,
    };
    const opts = {
      suite: 'library' as const,
      fixtures: ['tiny'],
      sweeps: false,
      pageCache: ['warm' as const],
      repeats: 1,
      warmup: 0,
      budgetMs: 60_000,
    };
    const logs: string[] = [];
    const all = await runSuite(opts, env);
    const some = await runSuite(
      { ...opts, exclude: ['suite.c*', 'no.such.*'] },
      { ...env, log: (l) => logs.push(l) }
    );
    expect([all.cases.length, some.cases.length, some.suiteVersion]).toEqual([
      1,
      0,
      all.suiteVersion,
    ]);
    expect(logs).toContain('--exclude no.such.* matched no case');
  });
});

describe('preflight, record CLI, and pre-build budgets', () => {
  test('preflight, gitDirtyPaths, suiteVersion, and record CLI guardrails', async () => {
    const quiet = {
      loadAvg1: 0.2,
      memAvailableBytes: 3 * 2 ** 30,
      dirtyPaths: [],
      sudoOk: true,
      needSudo: true,
    };
    expect(preflight(quiet)).toBeNull();
    const multi =
      preflight({
        ...quiet,
        loadAvg1: 3,
        memAvailableBytes: 1.5 * 2 ** 30,
        dirtyPaths: ['a.ts'],
        sudoOk: false,
      }) ?? '';
    expect(multi).toContain('above 0.5');
    expect(multi).toContain('less than 2 GiB');
    expect(multi).toContain('a.ts');
    expect(multi).toContain('sudo -v');
    expect(parsePorcelain(' M bench/moon.yml\n?? a b.ts\n')).toEqual([
      'bench/moon.yml',
      'a b.ts',
    ]);

    const root = mkdtempSync(join(scratch, 'git-'));
    const git = (...args: string[]) =>
      Bun.spawnSync(['git', '-C', root, ...args]);
    git('init', '-q');
    for (const f of [
      'package.json',
      'bench/src/cli.ts',
      'bench/results/m/baseline.json',
    ]) {
      mkdirSync(join(root, f, '..'), { recursive: true });
      writeFileSync(join(root, f), 'committed\n');
    }
    git('add', '.');
    git('-c', 'user.name=b', '-c', 'user.email=b@e', 'commit', '-qm', 'init');
    expect(gitDirtyPaths(root)).toEqual([]);
    writeFileSync(join(root, 'package.json'), 'changed\n');
    writeFileSync(join(root, 'bench/results/m/new.json'), '{}\n');
    expect(gitDirtyPaths(root)).toEqual(['package.json']);

    const a = { id: 'a', version: 1 } as BenchCase;
    const b = { id: 'b', version: 1 } as BenchCase;
    expect(suiteVersion([a, b])).toBe(suiteVersion([b, a]));
    expect(suiteVersion([a, { ...b, version: 2 }])).not.toBe(
      suiteVersion([a, b])
    );

    const ok = makeFakeHost(scratch);
    expect(await record(['--baseline'], ok.host)).toBe(0);
    const dir = join(ok.host.resultsDir, 'kvm-epyc-rome-4vcpu');
    expect(existsSync(join(dir, 'baseline.json'))).toBe(true);
    expect(
      validateRun(JSON.parse(readFileSync(join(dir, 'baseline.json'), 'utf8')))
    ).toEqual([]);

    let checks = 0;
    const midDirty = makeFakeHost(scratch, {
      dirtyPaths: () => (checks++ === 0 ? [] : ['a.ts']),
    });
    expect(await record(['--baseline'], midDirty.host)).toBe(1);
    expect(midDirty.lines.join('\n')).toContain('changed during the run');

    expect(
      await record([], makeFakeHost(scratch, { sudoOk: () => false }).host)
    ).toBe(1);
    expect(
      await record(
        [],
        makeFakeHost(scratch, { probe: { ...fakeProbe, loadAvg1: () => 1.5 } })
          .host
      )
    ).toBe(1);
    expect(
      await record([], makeFakeHost(scratch, { machineId: 'nope' }).host)
    ).toBe(1);
    expect(
      await run(['run', '--suite', 'nope'], makeFakeHost(scratch).host)
    ).toBe(2);
  });

  test('records pre-build timeouts, errors, sweep stop-on-first-failure, and rejects invalid suite options', async () => {
    const probeDir = mkdtempSync(join(scratch, 'probe-'));
    process.env.SUITE_PROBE_DIR = probeDir;
    try {
      const timedOut = await runSuite(
        {
          suite: 'library',
          fixtures: ['tiny'],
          sweeps: true,
          pageCache: ['warm', 'dropped'],
          repeats: 1,
          warmup: 0,
          budgetMs: 60_000,
          prebuildBudgetMs: 250,
        },
        suiteEnv({
          log: () => {},
          buildCommand: () => ['sleep', '30'],
          dropPageCache: () => Promise.resolve(),
        })
      );
      expect(validateRun(timedOut)).toEqual([]);
      expect(timedOut.method.prebuildBudgetMs).toBe(250);
      expect(
        timedOut.cases.every(
          (c) => c.status === 'exceeded' && c.phase === 'setup'
        )
      ).toBe(true);
      expect(timedOut.sweeps[0].note).toContain('exceeded 250 ms');
      expect(readdirSync(probeDir)).toEqual([]);
      expect(childrenRunning()).toBe(false);
    } finally {
      delete process.env.SUITE_PROBE_DIR;
    }

    const builds: string[] = [];
    const lines: string[] = [];
    const partial = await runSuite(
      {
        suite: 'library',
        fixtures: [],
        sweeps: true,
        pageCache: ['warm'],
        repeats: 1,
        warmup: 0,
        budgetMs: 60_000,
      },
      suiteEnv({
        log: (l) => lines.push(l),
        sweepSizes: [1_000, 2_000, 4_000],
        buildCommand: (fixture) => {
          builds.push(fixture);
          return fixture === 'sweep-2000'
            ? ['sh', '-c', 'echo no space >&2; exit 1']
            : ['true'];
        },
      })
    );
    expect(builds).toEqual(['sweep-1000', 'sweep-2000']);
    expect(lines).toContain('fixture sweep-4000: skipped, sweep-2000 failed');
    expect(partial.sweeps[0]).toMatchObject({
      status: 'error',
      failedAtN: 2_000,
      note: 'fixture pre-build failed: no space',
    });
    expect(partial.sweeps[0].points[0].manifestHash).toBe(
      manifestHash(generateFixture(sweepSpec(1_000)))
    );

    const noDrop = await runSuite(
      {
        suite: 'library',
        fixtures: ['tiny'],
        sweeps: false,
        pageCache: ['dropped'],
        repeats: 1,
        warmup: 0,
        budgetMs: 1_000,
      },
      suiteEnv()
    ).catch(String);
    expect(noDrop).toContain('dropPageCache');
    const badFix = await runSuite(
      {
        suite: 'library',
        fixtures: ['huge'],
        sweeps: false,
        pageCache: ['warm'],
        repeats: 1,
        warmup: 0,
        budgetMs: 1_000,
      },
      suiteEnv()
    ).catch(String);
    expect(badFix).toContain('unknown fixture huge');
  }, 60_000);
});
