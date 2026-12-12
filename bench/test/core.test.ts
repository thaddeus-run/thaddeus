import { blake3 } from '@noble/hashes/blake3';
import { bytesToHex } from '@noble/hashes/utils';
import { describe, expect, test } from 'bun:test';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';

import e2eCases from '../src/e2e/cases';
import { contentFor } from '../src/fixtures/content';
import { generateFixture, manifestHash } from '../src/fixtures/plan';
import {
  FIXTURES,
  resolveFixture,
  serialSpec,
  sweepSpec,
  tinySpec,
} from '../src/fixtures/spec';
import {
  detectMachine,
  type MachineProbe,
  MACHINES_DIR,
  parseCpuinfo,
  parseMeminfo,
  readMachineFile,
  UNREGISTERED_DESCRIPTION,
} from '../src/machine';
import { registryFor } from '../src/record';
import {
  type BenchRun,
  FILEBACKEND_DURABILITY,
  validateRun,
} from '../src/result';
import {
  cv,
  fitExponent,
  median,
  normalQuantile,
  percentile,
  summarize,
} from '../src/stats';

describe('stats and result schema', () => {
  test('computes median, percentile, cv, fitExponent, summarize, and normalQuantile accurately', () => {
    const oneToHundred = Array.from({ length: 100 }, (_, i) => i + 1);
    const xs = [3, 1, 2];
    expect(median(xs)).toBe(2);
    expect(xs).toEqual([3, 1, 2]);
    expect(median([4, 1, 3, 2])).toBe(2.5);

    expect(percentile(oneToHundred, 95)).toBeCloseTo(95.05, 6);
    expect(percentile(oneToHundred, 50)).toBeCloseTo(50.5, 6);
    expect(percentile(oneToHundred, 0)).toBe(1);
    expect(percentile(oneToHundred, 100)).toBe(100);
    expect(percentile([7], 95)).toBe(7);

    expect(cv([10, 10, 10])).toBe(0);
    expect(cv([5])).toBe(0);
    expect(cv([2, 4, 6, 8])).toBeCloseTo(Math.sqrt(20 / 3) / 5, 9);

    const fit = fitExponent(
      [1e3, 2e3, 4e3, 8e3].map((n) => ({ n, t: n * n }))
    )!;
    expect(fit.exponent).toBeCloseTo(2, 9);
    expect(fit.r2).toBeCloseTo(1, 9);
    expect(
      fitExponent([
        { n: 1, t: 1 },
        { n: 2, t: 2 },
      ])
    ).toBeNull();
    expect(
      fitExponent([
        { n: 1e3, t: 1 },
        { n: 2e3, t: 2 },
        { n: 4e3, t: 0 },
      ])
    ).toBeNull();

    expect(summarize(oneToHundred).p50Ms).toBeCloseTo(50.5, 6);
    expect(summarize([])).toEqual({ p50Ms: null, p95Ms: null, cv: null });

    expect(normalQuantile(0.5)).toBeCloseTo(0, 9);
    expect(normalQuantile(0.975)).toBeCloseTo(1.9599639845, 7);
    expect(normalQuantile(0.99)).toBeCloseTo(2.326348, 6);
    expect(normalQuantile(0.9999)).toBeCloseTo(3.7190164855, 7);
    expect(normalQuantile(0.01)).toBeCloseTo(-2.326347874, 7);
    expect(() => normalQuantile(0)).toThrow(RangeError);
    expect(() => normalQuantile(1)).toThrow(RangeError);
  });

  test('validateRun accepts minimal/full/dirty runs and rejects malformed or unknown properties', () => {
    const validRun: BenchRun = {
      schemaVersion: 1,
      commit: '92a8e7b',
      dirty: false,
      suiteVersion: '1',
      recordedAt: '2026-10-25T12:00:00.000Z',
      machine: {
        id: 'kvm-epyc-rome-4vcpu',
        description: 'shared, virtualized guest',
        cpu: 'AMD EPYC Rome',
        vcpus: 4,
        memoryBytes: 7 * 1024 ** 3,
        virtualization: 'KVM',
        os: 'linux',
        bun: '1.3.0',
        loadAvg1: 0.1,
        memAvailableBytes: 6 * 1024 ** 3,
      },
      method: {
        repeats: 5,
        warmup: 1,
        budgetMs: 60_000,
        isolation: 'subprocess',
      },
      cases: [
        {
          id: 'store.write',
          version: 1,
          suite: 'library',
          fixture: 'small',
          manifestHash: 'abc123',
          status: 'ok',
          budgetMs: 60_000,
          repeats: 5,
          warmup: 1,
          samplesMs: [1, 2, 3, 4, 5],
          p50Ms: 3,
          p95Ms: 4.8,
          cv: 0.5,
          peakRssBytes: 1024,
        },
      ],
      sweeps: [
        {
          id: 'sweep.history',
          version: 1,
          points: [
            { n: 1000, p50Ms: 1, manifestHash: 'h1000' },
            { n: 2000, p50Ms: 2, manifestHash: 'h2000' },
          ],
          exponent: null,
          r2: null,
          status: 'ok',
        },
      ],
    };
    expect(validateRun(validRun)).toEqual([]);
    expect(validateRun({ ...validRun, dirty: true })).toEqual([]);
    expect(
      validateRun({
        ...validRun,
        method: { ...validRun.method, prebuildBudgetMs: 1_800_000 },
        cases: [
          {
            ...validRun.cases[0],
            status: 'exceeded',
            phase: 'run',
            failedAtN: 4000,
            samplesMs: [],
            p50Ms: null,
            p95Ms: null,
            cv: null,
            throughput: { value: 12.5, unit: 'MB/s' },
            diskBytes: 4096,
            durability: FILEBACKEND_DURABILITY,
            pageCache: 'dropped',
            serveFlags: ['--max-objects', '1000000'],
            note: 'killed at budget',
          },
        ],
        sweeps: [
          {
            ...validRun.sweeps[0],
            status: 'exceeded',
            failedAtN: 4000,
            durability: FILEBACKEND_DURABILITY,
            note: 'pre-build failed',
          },
        ],
      })
    ).toEqual([]);

    for (const bad of [
      null,
      { ...validRun, machine: undefined },
      { ...validRun, extra: 1 },
      { ...validRun, cases: [{ ...validRun.cases[0], status: 'slow' }] },
      { ...validRun, cases: [{ ...validRun.cases[0], extra: 1 }] },
      { ...validRun, machine: { ...validRun.machine, extra: 1 } },
      {
        ...validRun,
        sweeps: [{ ...validRun.sweeps[0], points: [{ n: 1000, p50Ms: 1 }] }],
      },
      { ...validRun, sweeps: [{ ...validRun.sweeps[0], pageCache: 'warm' }] },
    ]) {
      expect(validateRun(bad).length).toBeGreaterThan(0);
    }
  });
});

describe('machine detection and e2e case registry', () => {
  test('parses cpuinfo/meminfo, validates machine files without leaking hostname, and checks e2e case flags/caps', () => {
    const epyc = [0, 1, 2, 3]
      .map((i) => `processor\t: ${i}\nmodel name\t: AMD EPYC-Rome Processor`)
      .join('\n\n');
    const probe: MachineProbe = {
      cpuinfo: () => epyc,
      meminfo: () => 'MemTotal: 7931988 kB\nMemAvailable: 2272212 kB\n',
      loadAvg1: () => 0.12,
      virtualization: () => 'kvm',
      os: () => 'Ubuntu 26.04',
      bun: () => '1.3.0',
    };
    expect(parseCpuinfo(epyc)).toEqual({
      cpu: 'AMD EPYC-Rome Processor',
      vcpus: 4,
    });
    expect(
      parseMeminfo('MemTotal: 8000000 kB\nMemAvailable: 2500000 kB\n')
    ).toEqual({
      totalBytes: 8_192_000_000,
      availableBytes: 2_560_000_000,
    });
    expect(() => parseMeminfo('MemTotal: 8000000 kB\n')).toThrow(
      'MemAvailable'
    );
    expect(detectMachine('kvm-epyc-rome-4vcpu', { probe })).toMatchObject({
      id: 'kvm-epyc-rome-4vcpu',
      vcpus: 4,
      memoryBytes: 7_931_988 * 1024,
      memAvailableBytes: 2_272_212 * 1024,
    });
    expect(detectMachine('local', { probe }).description).toBe(
      UNREGISTERED_DESCRIPTION
    );

    const host = detectMachine('local');
    const { virtualization: _v, ...rest } = host;
    expect(JSON.stringify(rest)).not.toContain(hostname());

    const files = readdirSync(MACHINES_DIR).filter((f) => f.endsWith('.json'));
    expect(files).toContain('kvm-epyc-rome-4vcpu.json');
    for (const file of files) {
      const parsed = JSON.parse(readFileSync(join(MACHINES_DIR, file), 'utf8'));
      expect(Object.keys(parsed).sort()).toEqual(['description', 'id']);
      expect(`${parsed.id}.json`).toBe(file);
    }
    expect(readMachineFile('../package')).toBeUndefined();
    const dir = mkdtempSync(join(tmpdir(), 'bench-machines-'));
    try {
      writeFileSync(
        join(dir, 'a.json'),
        JSON.stringify({ id: 'b', description: 'x' })
      );
      expect(() => readMachineFile('a', dir)).toThrow('id');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // e2e registry shape, caps, and serveFlags.
    expect(registryFor('e2e')).toBe(
      join(import.meta.dir, '..', 'src', 'e2e', 'cases.ts')
    );
    const byId = (id: string) => e2eCases.find((c) => c.id === id)!;
    expect(byId('e2e.repo.create').maxRepeats).toBe(15);
    expect([byId('e2e.pull').maxRepeats, byId('e2e.pull').maxWarmup]).toEqual([
      3, 0,
    ]);
    expect([byId('e2e.land').maxRepeats, byId('e2e.land').maxWarmup]).toEqual([
      3, 0,
    ]);
    expect([
      byId('e2e.repos-per-minute').maxRepeats,
      byId('e2e.repos-per-minute').maxWarmup,
    ]).toEqual([3, 0]);
    expect(byId('e2e.push.10').serveFlags?.('small-serial')).toEqual([]);
    expect(byId('e2e.push.10').serveFlags?.('medium-serial')).toEqual([
      '--max-request-body-bytes',
      '1073741824',
    ]);
    expect(byId('e2e.push.10').serveFlags?.('stress-serial')).toEqual([
      '--max-objects',
      '10000000',
      '--max-request-body-bytes',
      '1073741824',
    ]);
    expect(byId('e2e.repos-per-minute').serveFlags?.('stress-serial')).toEqual([
      '--max-objects',
      '10000000',
      '--repository-creation-limit',
      '1000000',
      '--max-repositories',
      '1000000',
    ]);
    expect(byId('e2e.checkout.cold').note).toContain('cp -al');
    for (const c of e2eCases) {
      expect([c.suite, c.version, c.variant]).toEqual(['e2e', 1, 'serial']);
    }
  });
});

describe('fixture plans, golden hashes, and serial invariants', () => {
  test('pins golden contentFor hashes and base manifest hashes, and resolves/rejects fixture names', () => {
    const golden: [string, number, number, string][] = [
      [
        'src/f0.ts',
        12345,
        200,
        'e046dd679956ecf9d3b6b7dbf1d9ecb8c879d19d35ea39cd3f72514a7c0e9ccb',
      ],
      [
        'src/f7.ts',
        987654,
        3000,
        '17d0369e89951a68e264394d8b90d9ff336c64c06c7d9034432638d6d592354f',
      ],
      [
        'src/f1999.ts',
        2000000000,
        8000,
        'd3524f1e5af248992db2007a0a2760e7c296cc4a70bd4fcacfac34ff3fd8d26d',
      ],
    ];
    for (const [path, contentSeed, bytes, hash] of golden) {
      const bytesOut = contentFor({
        kind: 'write',
        view: 'main',
        path,
        author: 0,
        contentSeed,
        bytes,
        at: '2026-01-01T00:00:00Z',
      });
      expect(bytesToHex(blake3(bytesOut))).toBe(hash);
    }

    expect(resolveFixture('small')).toEqual(FIXTURES.small);
    expect(resolveFixture('tiny')).toEqual(tinySpec());
    expect(resolveFixture('sweep-4000')).toEqual(sweepSpec(4_000));
    expect(resolveFixture('small-serial')).toEqual(serialSpec(FIXTURES.small));
    for (const bad of [
      'huge',
      'sweep-0',
      'sweep-01',
      'toString',
      'small-serial-serial',
    ]) {
      expect(() => resolveFixture(bad)).toThrow(bad);
    }

    const baseSmall = manifestHash(generateFixture(FIXTURES.small));
    expect(
      manifestHash(
        generateFixture({ ...FIXTURES.small, seed: FIXTURES.small.seed + 1 })
      )
    ).not.toBe(baseSmall);
    expect(
      manifestHash({ ...generateFixture(FIXTURES.small), generatorVersion: 99 })
    ).not.toBe(baseSmall);

    const hashes = Object.fromEntries(
      ['tiny', 'small', 'medium', 'stress'].map((name) => [
        name,
        manifestHash(generateFixture(resolveFixture(name))),
      ])
    );
    expect(hashes).toEqual({
      tiny: '53577af06d832477da1a875612d9203b6cb72134cf8ef7182d9b6f4b785f2b49',
      small: '67bcc7fe2bdd924383ca279e23314ed366e7ccfb2557006c6766a8cf8c0b26b3',
      medium:
        '270e91b04da8af705f90139c69b74154056ff8b2f973381d22c316441b289b29',
      stress:
        '40ef49bc1a7ecc08a57d3a6339c14937dcbce396d850807dbacc43cf7e9b5d2e',
    });
  });

  test('serial variants hash apart from base and fork/land without overlapping open views', () => {
    for (const name of ['tiny', 'small', 'medium', 'sweep-1000']) {
      const base = resolveFixture(name);
      const serial = serialSpec(base);
      expect(serial.name).toBe(`${base.name}-serial`);
      const plan = generateFixture(serial);
      expect(manifestHash(plan)).not.toBe(manifestHash(generateFixture(base)));

      const files = new Map<string, Set<string>>([['main', new Set()]]);
      let open: string | undefined;
      let ops = 0;
      for (const step of plan.steps) {
        if (step.kind === 'fork') {
          expect(open).toBeUndefined();
          open = step.view;
          files.set(step.view, new Set(files.get('main')));
        } else if (step.kind === 'land') {
          expect(step.from).toBe(open!);
          files.set('main', new Set(files.get(step.from)));
          open = undefined;
        } else {
          ops += 1;
          expect(step.view).toBe(open ?? 'main');
          const viewFiles = files.get(step.view)!;
          if (step.kind === 'remove') {
            expect(viewFiles.has(step.path)).toBe(true);
            viewFiles.delete(step.path);
          } else viewFiles.add(step.path);
        }
      }
      expect(open).toBeUndefined();
      expect(ops).toBe(plan.spec.ops);
      expect(plan.authorSeeds).toHaveLength(plan.spec.authors);
    }
  });
});
