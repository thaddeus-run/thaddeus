import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serialize } from 'node:v8';

import { type Dev, type DevOptions, startDev } from './dev';
import { gone } from './processes';

const hubDir = join(import.meta.dir, '../..');

// What the production build writes: the client's hashed assets, and the
// Worker's entry with its chunks.
export const distDir = join(hubDir, 'dist');
export const clientDir = join(distDir, 'client');

// Starts the hub on a fresh stage like startDev, but serving the production
// build: it builds dist/ first, then runs `alchemy dev` with HUB_SERVE_BUILD=1,
// which makes alchemy.run.ts declare the Website as the prebuilt Worker in
// dist/server with dist/client as its assets instead of Vite's dev server.
// workerd runs those files unchanged, with the same local Postgres, Durable
// Object and R2 storage, environment and test hooks as startDev.
export async function startProd(options: DevOptions = {}): Promise<Dev> {
  await buildProd();
  return startDev({
    ...options,
    env: { ...options.env, HUB_SERVE_BUILD: '1' },
  });
}

// Writes dist/ the way `alchemy deploy` builds the Website: Alchemy's own
// Vite build child, which runs Vite with Alchemy's Cloudflare plugin, with
// src/worker.ts as the entry and the compatibility settings Alchemy derives
// for alchemy.run.ts's `nodejs_compat`. Alchemy exposes no build command, so
// this starts that child directly, as its deploy does: the config goes in on
// stdin, V8-serialized, and the child exits 0 once dist/ is written.
export async function buildProd(): Promise<void> {
  const alchemy = dirname(
    fileURLToPath(import.meta.resolve('@alchemy.run/cloudflare'))
  );
  const runner = join(alchemy, 'Workers', 'ViteBuildChildRunner.ts');
  const compat = (await import(
    join(alchemy, 'Workers', 'Compatibility.ts')
  )) as {
    getCompatibility(props: object): { date: string; flags: string[] };
    getToolingCompatibility(
      compatibility: { date: string; flags: string[] },
      main: unknown
    ): { date: string; flags: string[] };
  };
  const main = join(hubDir, 'src', 'worker.ts');
  const compatibility = compat.getToolingCompatibility(
    compat.getCompatibility({ compatibility: { flags: ['nodejs_compat'] } }),
    main
  );
  const scratch = mkdtempSync(join(tmpdir(), 'hub-build-'));
  try {
    const config = serialize({
      rootDir: hubDir,
      env: {},
      main,
      compatibilityDate: compatibility.date,
      compatibilityFlags: compatibility.flags,
      viteEnvironments: undefined,
      outputPath: join(scratch, 'result.v8'),
    });
    // NODE_ENV=production, as the deploy sets it: bun test sets it to test,
    // which would otherwise reach the bundle.
    const child = spawn(process.execPath, ['run', runner], {
      cwd: hubDir,
      env: { ...process.env, NODE_ENV: 'production' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stdin.end(config);
    // Bun sometimes never emits 'exit' for a child that has exited (see
    // processes.ts), which left this waiting until the test's hook timed
    // out. So this also stops waiting once the child is gone or a zombie,
    // and then judges the build by its result file, which the child writes
    // only after a build that succeeds.
    const exited = new Promise<number | null>((resolve) =>
      child.on('exit', resolve)
    );
    const outcome =
      child.pid === undefined
        ? await exited
        : await Promise.race([
            exited,
            gone(child.pid, Number.POSITIVE_INFINITY, 500).then(
              () => 'gone' as const
            ),
          ]);
    // Diagnostic only: says when the build ended without an 'exit' event.
    if (outcome === 'gone') {
      console.error(
        `[buildProd] child ${child.pid} gone without an exit event; result file ${existsSync(join(scratch, 'result.v8')) ? 'present' : 'missing'}`
      );
    }
    const built =
      outcome === 'gone'
        ? existsSync(join(scratch, 'result.v8'))
        : outcome === 0;
    if (!built) {
      throw new Error(
        `the production build ${outcome === 'gone' ? 'exited without its result' : `exited with ${outcome}`}:\n${output.slice(-4000)}`
      );
    }
    if (!existsSync(join(distDir, 'server', 'index.js'))) {
      throw new Error(`the production build wrote no ${distDir}/server`);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
