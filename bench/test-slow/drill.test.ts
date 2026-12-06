import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { run } from '../src/cli';
import type { DrillResult } from '../src/drill/drill';
import { WORK_ROOT } from '../src/fixtures/cache';
import { defaultHost } from '../src/record';

// The real drill: the CLI from source, real `thaddeus serve` processes and
// real data directories, through backup, a restore into a clean environment,
// a migration and both kinds of rollback.

const BIN = join(
  import.meta.dir,
  '..',
  '..',
  'packages',
  'cli',
  'src',
  'bin.ts'
);
process.env.BENCH_CLI = `${process.execPath} ${BIN}`;

let tmp: string;
beforeAll(() => {
  mkdirSync(WORK_ROOT, { recursive: true });
  tmp = mkdtempSync(join(WORK_ROOT, 'drill-test-'));
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

test('backup, clean restore, migration and rollback all pass', async () => {
  const out = join(tmp, 'drill.json');
  const lines: string[] = [];
  const code = await run(['drill', '--out', out], {
    ...defaultHost(),
    machineId: undefined,
    log: (line: string) => lines.push(line),
  });
  const result = JSON.parse(readFileSync(out, 'utf8')) as DrillResult;
  expect({ code, failed: result.steps.filter((s) => !s.ok) }).toEqual({
    code: 0,
    failed: [],
  });
  expect(result.steps.map((s) => s.phase)).toContain('rollback');
  const refused = result.steps.find((s) =>
    s.name.startsWith('a checkout that saw newer writes')
  );
  expect(refused?.detail).toContain('older than the local pin');
}, 300_000);
