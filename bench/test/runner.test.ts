import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { generateFixture, manifestHash } from '../src/fixtures/plan';
import { FIXTURES, sweepSpec } from '../src/fixtures/spec';
import {
  type BenchRun,
  FILEBACKEND_DURABILITY,
  validateRun,
} from '../src/result';
import { runCase, runSweep, SWEEP_SIZES } from '../src/runner';

const FAKES = join(import.meta.dir, 'fixtures', 'fake-cases.ts');
const o = { repeats: 3, warmup: 1, budgetMs: 600, registry: FAKES };
const SLOW = 20_000;

const probeDir = mkdtempSync(join(tmpdir(), 'bench-runner-test-'));
afterAll(() => rmSync(probeDir, { recursive: true, force: true }));

function probe(name: string): string {
  const file = join(probeDir, name);
  process.env.FAKE_PROBE_FILE = file;
  return file;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function goneWithin(pid: number, ms: number): Promise<boolean> {
  const deadline = performance.now() + ms;
  while (alive(pid)) {
    if (performance.now() > deadline) return false;
    await Bun.sleep(20);
  }
  return true;
}

async function pidFrom(file: string): Promise<number> {
  const deadline = performance.now() + 10_000;
  while (!existsSync(file) || readFileSync(file, 'utf8') === '') {
    if (performance.now() > deadline) throw new Error(`no pid in ${file}`);
    await Bun.sleep(20);
  }
  return Number(readFileSync(file, 'utf8'));
}

const DRIVER = join(import.meta.dir, 'fixtures', 'interrupt-driver.ts');

describe('bench runner', () => {
  test(
    'records samples, peak RSS, errors, OOM signals, and rejects unknown case or fixture',
    async () => {
      expect(SWEEP_SIZES[0]).toBe(1_000);
      expect(SWEEP_SIZES.at(-1)).toBe(256_000);

      const ok = await runCase('fake.ok', 'small', o);
      expect(ok).toMatchObject({
        status: 'ok',
        fixture: 'small',
        manifestHash: manifestHash(generateFixture(FIXTURES.small)),
        repeats: 3,
        warmup: 1,
      });
      expect(ok.samplesMs).toHaveLength(3);
      expect(ok.peakRssBytes).toBeGreaterThan(0);

      const alloc = await runCase('fake.alloc', 'small', o);
      expect(alloc.peakRssBytes).toBeGreaterThan(64 * 1024 * 1024);

      const bad = await runCase('fake.throw', 'small', o);
      expect(bad).toMatchObject({ status: 'error', phase: 'run' });
      expect(bad.note).toContain('boom');
      expect(Buffer.byteLength(bad.note ?? '')).toBeLessThanOrEqual(2_048);

      expect(await runCase('fake.sigkill', 'small', o)).toMatchObject({
        status: 'oom',
        note: 'oom at n = 1000',
        failedAtN: 1_000,
      });
      expect(await runCase('fake.heap', 'small', o)).toMatchObject({
        status: 'oom',
        note: 'oom at n = 1000',
      });

      expect(await runCase('fake.missing', 'small', o).catch(String)).toContain(
        'no case fake.missing'
      );
      expect(await runCase('fake.ok', 'huge', o).catch(String)).toContain(
        'unknown fixture huge'
      );
    },
    SLOW
  );

  test(
    'kills over-budget run, setup, and spawned child processes',
    async () => {
      const slow = await runCase('fake.sleep', 'small', o);
      expect(slow).toMatchObject({
        status: 'exceeded',
        phase: 'run',
        failedAtN: 1_000,
        note: 'exceeded 600 ms at n = 1000',
      });

      const setup = await runCase('fake.setup-sleep', 'small', o);
      expect(setup).toMatchObject({ status: 'exceeded', phase: 'setup' });

      const file = probe('orphan-pid');
      const orphan = await runCase('fake.orphan', 'small', o);
      expect(orphan.status).toBe('exceeded');
      expect(await goneWithin(Number(readFileSync(file, 'utf8')), 2_000)).toBe(
        true
      );
    },
    SLOW
  );

  test(
    'handles per-sample hooks, warm default, diskBytes, workDir cleanup, and serveFlags/caps',
    async () => {
      let calls = 0;
      const dropped = await runCase('fake.cold-write', 'small', {
        ...o,
        repeats: 2,
        warmup: 1,
        budgetMs: 10_000,
        pageCache: 'dropped',
        beforeSample: () => {
          calls += 1;
          return Promise.resolve();
        },
      });
      expect(dropped).toMatchObject({
        status: 'ok',
        durability: FILEBACKEND_DURABILITY,
        pageCache: 'dropped',
      });
      expect([dropped.samplesMs.length, calls]).toEqual([2, 3]);
      expect(dropped.throughput?.unit).toBe('MB/s');

      const warm = await runCase('fake.cold-write', 'small', {
        ...o,
        repeats: 1,
        warmup: 0,
        budgetMs: 10_000,
      });
      expect(warm.pageCache).toBe('warm');

      const workFile = probe('workdir');
      const ctx = await runCase('fake.context', 'sweep-2000', {
        ...o,
        repeats: 1,
        warmup: 0,
        budgetMs: 10_000,
        pageCache: 'dropped',
        durationMs: 1_234,
      });
      expect(ctx.status).toBe('ok');
      expect(existsSync(readFileSync(workFile, 'utf8'))).toBe(false);

      probe('disk-count');
      const disk = await runCase('fake.disk', 'small', {
        ...o,
        repeats: 2,
        warmup: 0,
        budgetMs: 10_000,
      });
      expect(disk.diskBytes).toBe(2_000);

      const flags = await runCase('fake.flags', 'small', o);
      expect(flags).toMatchObject({
        status: 'ok',
        serveFlags: ['--fixture', 'small'],
        repeats: 2,
        warmup: 0,
        note: 'a fixed remark',
      });
      process.env.FAKE_FAIL_SETUP = '1';
      try {
        const failed = await runCase('fake.flags', 'small', o);
        expect(failed).toMatchObject({
          status: 'error',
          phase: 'setup',
          serveFlags: ['--fixture', 'small'],
        });
      } finally {
        delete process.env.FAKE_FAIL_SETUP;
      }
    },
    SLOW
  );

  test(
    'cleans child groups on SIGINT or parent exit and does not hang on leaky grandchildren',
    async () => {
      const sigFile = probe('interrupt-pid');
      const driver = Bun.spawn([process.execPath, DRIVER, 'signal'], {
        env: { ...process.env },
        stdout: 'pipe',
      });
      const orphan = await pidFrom(sigFile);
      driver.kill('SIGINT');
      const out = await new Response(driver.stdout).text();
      await driver.exited;
      expect(JSON.parse(out)).toEqual({
        name: 'Interrupted',
        message: 'Interrupted: interrupted by SIGINT',
        sigints: 1,
      });
      expect(await goneWithin(orphan, 2_000)).toBe(true);

      const exitFile = probe('exit-pid');
      const exiter = Bun.spawn([process.execPath, DRIVER, 'exit'], {
        env: { ...process.env },
      });
      await exiter.exited;
      expect(exiter.exitCode).toBe(0);
      expect(await goneWithin(await pidFrom(exitFile), 2_000)).toBe(true);

      const leakFile = probe('leaky-pid');
      const r = await runCase('fake.leaky', 'small', {
        ...o,
        repeats: 1,
        warmup: 0,
        budgetMs: 10_000,
      });
      const leak = await pidFrom(leakFile);
      try {
        expect(r.status).toBe('ok');
      } finally {
        process.kill(leak, 'SIGKILL');
      }
    },
    SLOW
  );

  test(
    'runSweep fits linear exponent, stops on failure, carries durability, and validates schema',
    async () => {
      const sw = await runSweep('fake.linear', [1_000, 2_000, 4_000, 8_000], {
        ...o,
        repeats: 2,
      });
      expect(sw.status).toBe('ok');
      expect(sw.exponent!).toBeGreaterThan(0.7);
      expect(sw.exponent!).toBeLessThan(1.3);
      expect(sw.r2!).toBeGreaterThan(0.9);

      const writes = await runSweep('fake.cold-write', [1_000, 2_000], {
        ...o,
        repeats: 1,
        warmup: 0,
      });
      expect(writes.durability).toBe(FILEBACKEND_DURABILITY);
      expect(writes.points.map((p) => p.manifestHash)).toEqual(
        [1_000, 2_000].map((n) => manifestHash(generateFixture(sweepSpec(n))))
      );

      const cut = await runSweep('fake.sleep', [1_000, 2_000], o);
      expect(cut).toMatchObject({
        status: 'exceeded',
        failedAtN: 1_000,
        points: [],
        exponent: null,
        r2: null,
      });

      const okCase = await runCase('fake.cold-write', 'small', {
        ...o,
        repeats: 1,
        warmup: 0,
      });
      const sampleRun: BenchRun = {
        schemaVersion: 1,
        commit: '0000000',
        dirty: false,
        suiteVersion: '1',
        recordedAt: '2026-10-25T00:00:00Z',
        machine: {
          id: 'test',
          description: 'test',
          cpu: 'test',
          vcpus: 1,
          memoryBytes: 1,
          virtualization: 'none',
          os: 'linux',
          bun: Bun.version,
          loadAvg1: 0,
          memAvailableBytes: 1,
        },
        method: {
          repeats: 1,
          warmup: 0,
          budgetMs: 600,
          prebuildBudgetMs: 600,
          isolation: 'subprocess',
        },
        cases: [okCase],
        sweeps: [writes, cut],
      };
      expect(validateRun(sampleRun)).toEqual([]);
    },
    SLOW
  );
});
