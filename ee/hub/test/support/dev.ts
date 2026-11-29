import { type ChildProcess, spawn } from 'node:child_process';
import { createWriteStream, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { freePort } from './ports';
import { startPostgres, type TestPostgres } from './postgres';

export { freePort } from './ports';

// A running `alchemy dev` for the hub on its own stage and port.
export interface Dev {
  readonly base: string;
  readonly stage: string;
  readonly log: string;
  // The Postgres behind the Worker's Hyperdrive binding.
  readonly postgres: TestPostgres;
  // Stops the dev runtime and starts it again on the same stage and port, so
  // the Durable Object, R2 and state files on disk are reused.
  restart(): Promise<void>;
  // Stops it and its Postgres, and deletes the stage's local state.
  stop(): Promise<void>;
}

export interface DevOptions {
  // Whether the stage serves the /__test/ hooks. Defaults to true.
  readonly hooks?: boolean;
  // Extra environment for alchemy.run.ts and the Worker.
  readonly env?: Record<string, string>;
}

const hubDir = join(import.meta.dir, '../..');

// Who may sign in on a test stage unless a test says otherwise.
export const TEST_EMAILS = [
  'alice@hub.test',
  'bob@hub.test',
  'carol@hub.test',
  'dave@hub.test',
  'erin@hub.test',
];
const alchemyDir = join(hubDir, '.alchemy');

// Starts `bun alchemy dev` on a fresh stage and waits until /api/health
// answers. A stage whose name starts with `test` gets the test hooks, which
// alchemy.run.ts switches on by stage name.
export async function startDev(options: DevOptions = {}): Promise<Dev> {
  const hooks = options.hooks ?? true;
  const stage = `${hooks ? 'test' : 'plain'}-${crypto.randomUUID().slice(0, 8)}`;
  const port = await freePort();
  const base = `http://localhost:${port}`;
  mkdirSync(join(alchemyDir, 'test-logs'), { recursive: true });
  const log = join(alchemyDir, 'test-logs', `${stage}.log`);
  // One service seed and root key per stage, reused across restarts so the
  // service keeps its DID and can still unwrap what it wrapped.
  const pg = await startPostgres();
  const env = {
    HUB_SERVICE_SEED: randomHex(32),
    HUB_ROOT_KEY: randomHex(32),
    HUB_DB_HOST: '127.0.0.1',
    HUB_DB_PORT: String(pg.port),
    HUB_DB_NAME: pg.database,
    HUB_DB_USER: pg.user,
    HUB_DB_PASSWORD: pg.password,
    HUB_AUTH_SECRET: randomHex(32),
    HUB_ORIGIN: base,
    HUB_ALLOWED_EMAILS: TEST_EMAILS.join(','),
    // Every test request comes from one address.
    HUB_LINK_START_LIMIT: '10000',
    ...options.env,
  };
  let child = await launch(stage, port, log, env);
  await waitHealthy(base, child, log);

  return {
    base,
    stage,
    log,
    postgres: pg,
    async restart() {
      await terminate(child);
      child = await launch(stage, port, log, env);
      await waitHealthy(base, child, log);
    },
    async stop() {
      await terminate(child);
      removeStage(stage);
      await pg.stop();
    },
  };
}

export function randomHex(bytes: number): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString(
    'hex'
  );
}

async function launch(
  stage: string,
  port: number,
  log: string,
  env: Record<string, string>
): Promise<ChildProcess> {
  const out = createWriteStream(log, { flags: 'a' });
  // Its own process group, so stopping it also stops the Vite child and
  // workerd it starts.
  const child = spawn('bun', ['alchemy', 'dev', '--stage', stage], {
    cwd: hubDir,
    detached: true,
    env: { ...process.env, ...env, HUB_DEV_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.pipe(out);
  child.stderr?.pipe(out);
  return child;
}

async function waitHealthy(
  base: string,
  child: ChildProcess,
  log: string
): Promise<void> {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`alchemy dev exited with ${child.exitCode}; see ${log}`);
    }
    try {
      const res = await fetch(`${base}/api/health`, {
        signal: AbortSignal.timeout(5_000),
      });
      if (res.ok) return;
    } catch {
      // still starting
    }
    await Bun.sleep(250);
  }
  throw new Error(`alchemy dev did not answer on ${base}; see ${log}`);
}

async function terminate(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.pid === undefined) return;
  const exited = new Promise<void>((resolve) =>
    child.once('exit', () => resolve())
  );
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    return;
  }
  const killed = await Promise.race([
    exited.then(() => true),
    Bun.sleep(10_000).then(() => false),
  ]);
  if (!killed) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // already gone
    }
    await exited;
  }
}

// Deletes what `alchemy dev` wrote for one stage: its state and the local
// Durable Object and cache directories, which carry the stage in their name.
function removeStage(stage: string): void {
  rmSync(join(alchemyDir, 'state', 'ThadHub', stage), {
    recursive: true,
    force: true,
  });
  for (const dir of [
    join(alchemyDir, 'local'),
    join(alchemyDir, 'local', 'cache'),
  ]) {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (name.includes(`-${stage}-`)) {
        rmSync(join(dir, name), { recursive: true, force: true });
      }
    }
  }
}
