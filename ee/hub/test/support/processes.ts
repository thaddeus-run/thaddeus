import { spawnSync } from 'node:child_process';

// The processes of `pids` that are still running. A process that has
// exited but that its parent has not reaped yet, a zombie (`ps` state Z),
// still answers kill(pid, 0). Bun sometimes never reaps a child it
// spawned, `alchemy dev` or Postgres, and waiting for that zombie hung the
// hook that stopped the stage, so a zombie counts as gone.
export function running(pids: readonly number[]): number[] {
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

// Resolves once `pid` is no longer running, by `running`, or after `ms`,
// checking every `every` ms.
export async function gone(
  pid: number,
  ms: number,
  every = 100
): Promise<void> {
  const deadline = Date.now() + ms;
  while (running([pid]).length > 0 && Date.now() < deadline) {
    await Bun.sleep(every);
  }
}
