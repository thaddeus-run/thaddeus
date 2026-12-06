import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { cliCommand } from '../e2e/home';
import { WORK_ROOT } from '../fixtures/cache';
import { type Host, UsageError } from '../record';
import { type DrillResult, runDrill } from './drill';

// `bench drill`: runs the backup, restore, migration and rollback drill
// against the compiled CLI and writes what each step observed. Exits 1 when a
// step failed, so a script or a test can gate on it.

export const DRILL_USAGE = `  bun src/cli.ts drill [--s3 s3://bucket/prefix [--s3-endpoint URL]] [--out file]
                     back up, restore into a clean environment, migrate and roll
                     back a real server; exit 1 if a step fails. --s3 migrates to
                     a fresh sub-prefix of an existing bucket, with AWS_* credentials`;

export async function drillCommand(
  argv: readonly string[],
  host: Host,
  drill: typeof runDrill = runDrill
): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      s3: { type: 'string' },
      's3-endpoint': { type: 'string' },
      out: { type: 'string' },
    },
    strict: true,
  });
  if (values['s3-endpoint'] !== undefined && values.s3 === undefined) {
    throw new UsageError('--s3-endpoint needs --s3');
  }
  if (values.s3 !== undefined && !values.s3.startsWith('s3://')) {
    throw new UsageError('--s3 takes an s3://bucket/prefix URL');
  }
  mkdirSync(WORK_ROOT, { recursive: true });
  const workDir = mkdtempSync(join(WORK_ROOT, 'drill-'));
  const result: DrillResult = await drill({
    cli: cliCommand(),
    workDir,
    log: host.log,
    ...(values.s3 === undefined
      ? {}
      : {
          s3: {
            url: values.s3,
            ...(values['s3-endpoint'] === undefined
              ? {}
              : { endpoint: values['s3-endpoint'] }),
          },
        }),
  });
  const { short } = host.commit();
  const out =
    values.out === undefined
      ? join(
          host.outDir,
          `drill-${result.startedAt.slice(0, 10)}-${short}-${result.migrationTarget}.json`
        )
      : resolve(values.out);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(
    out,
    `${JSON.stringify({ commit: host.commit().sha, ...result }, null, 2)}\n`
  );
  const failed = result.steps.filter((step) => !step.ok).length;
  host.log(
    `drill: ${result.steps.length - failed} of ${result.steps.length} steps passed in ${result.ms} ms`
  );
  // A failed drill keeps its stores and checkouts for debugging.
  if (result.ok) rmSync(workDir, { recursive: true, force: true });
  else host.log(`drill: kept the work directory ${workDir}`);
  host.log(`wrote ${out}`);
  return result.ok ? 0 : 1;
}
