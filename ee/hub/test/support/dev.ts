import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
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
  try {
    await waitHealthy(base, child, log);
  } catch (error) {
    await terminate(child);
    removeStage(stage);
    await pg.stop();
    throw error;
  }

  return {
    base,
    stage,
    log,
    postgres: pg,
    async restart() {
      await terminate(child);
      child = await launch(stage, port, log, env);
      try {
        await waitHealthy(base, child, log);
      } catch (error) {
        await terminate(child);
        throw error;
      }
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
  // Detached so it does not die with a test's terminal; terminate() stops
  // it and everything it starts.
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
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`alchemy dev exited with ${child.exitCode}; see ${log}`);
    }
    try {
      // The first request after start loads the whole app through Vite,
      // which takes tens of seconds; aborting it early would start over.
      const res = await fetch(`${base}/api/health`, {
        signal: AbortSignal.timeout(150_000),
      });
      if (res.ok) return;
    } catch {
      // still starting
    }
    await Bun.sleep(250);
  }
  throw new Error(`alchemy dev did not answer on ${base}; see ${log}`);
}

// Every process under `pid`, deepest last. Alchemy starts its Vite child and
// workerd in process groups of their own, so killing the group alone would
// leave them running; the tree has to be read before anything dies, because
// orphans are reparented and drop out of it.
function descendants(pid: number): number[] {
  const table = spawnSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8' });
  const children = new Map<number, number[]>();
  for (const line of table.stdout.split('\n')) {
    const [child, parent] = line.trim().split(/\s+/).map(Number);
    if (child === undefined || parent === undefined || Number.isNaN(child))
      continue;
    children.set(parent, [...(children.get(parent) ?? []), child]);
  }
  const out: number[] = [];
  const walk = (p: number) => {
    for (const c of children.get(p) ?? []) {
      out.push(c);
      walk(c);
    }
  };
  walk(pid);
  return out;
}

function signal(pids: readonly number[], name: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      process.kill(pid, name);
    } catch {
      // already gone
    }
  }
}

// The processes of `pids` that are still running. A process that has
// exited but that its parent has not reaped yet, a zombie (`ps` state Z),
// still answers kill(pid, 0). Bun sometimes never reaps the `alchemy dev`
// child, and waiting for that zombie hung the hook that stopped the stage,
// so a zombie counts as gone.
function running(pids: readonly number[]): number[] {
  const answering = pids.filter((pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  });
  if (answering.length === 0) return [];
  const table = spawnSync(
    'ps',
    ['-o', 'pid=,stat=', '-p', answering.join(',')],
    {
      encoding: 'utf8',
    }
  );
  const zombies = new Set<number>();
  for (const line of table.stdout.split('\n')) {
    const [pid, stat] = line.trim().split(/\s+/);
    if (stat?.startsWith('Z') === true) zombies.add(Number(pid));
  }
  return answering.filter((pid) => !zombies.has(pid));
}

// Stops `alchemy dev` and every process it started, waiting until they are
// gone so the port and the local storage are free again. The wait after
// SIGKILL is bounded too, so a process stuck past it cannot hold up the
// hook that called this.
async function terminate(child: ChildProcess): Promise<void> {
  if (child.pid === undefined) return;
  const tree = [child.pid, ...descendants(child.pid)];
  signal(tree, 'SIGTERM');
  const deadline = Date.now() + 10_000;
  while (running(tree).length > 0 && Date.now() < deadline)
    await Bun.sleep(100);
  signal(running(tree), 'SIGKILL');
  const killed = Date.now() + 5_000;
  while (running(tree).length > 0 && Date.now() < killed) await Bun.sleep(50);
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
