import { describe, expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { tempDir } from './helpers';

// Workspaces between real processes over one FileBackend directory: what a
// process acknowledged is there for the next one, a process that dies
// leaves a transaction whole or absent, and a running process sees what
// another wrote.
const FIXTURE = join(import.meta.dir, 'fixtures', 'workspace-process.ts');

interface Ack {
  n: number;
  seq: number;
  retried: boolean;
}
interface Seen {
  seq: number;
  head: string | null;
  contents: Record<string, string>;
}

function run(...args: string[]): {
  out: string;
  signal: string | undefined;
  code: number | null;
} {
  const result = Bun.spawnSync(['bun', FIXTURE, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (result.signalCode === undefined || result.signalCode === null) {
    expect(result.stderr.toString()).toBe('');
  }
  return {
    out: result.stdout.toString().trim(),
    signal: result.signalCode ?? undefined,
    code: result.exitCode,
  };
}

const acks = (out: string): Ack[] =>
  out === '' ? [] : out.split('\n').map((line) => JSON.parse(line) as Ack);
const inspect = (dir: string, ws: string): Seen =>
  JSON.parse(run('inspect', dir, ws).out) as Seen;
const expected = (from: number, to: number): Record<string, string> =>
  Object.fromEntries(
    Array.from({ length: to - from + 1 }, (_, i) => [
      `work/file-${from + i}.txt`,
      `write ${from + i}\n`,
    ])
  );

async function created(file: string): Promise<void> {
  for (let i = 0; !existsSync(file); i += 1) {
    if (i > 3000) throw new Error(`${file} did not appear within 30 s`);
    await Bun.sleep(10);
  }
}

describe('workspaces across processes', () => {
  test('what one process acknowledged, the next process reads', async () => {
    const { dir, cleanup } = tempDir();
    try {
      const ws = run('setup', dir).out;
      expect(ws).toMatch(/^[0-9a-f]{32}$/);
      expect(acks(run('write', dir, ws, '1', '3').out)).toEqual([
        { n: 1, seq: 1, retried: false },
        { n: 2, seq: 2, retried: false },
        { n: 3, seq: 3, retried: false },
      ]);
      const seen = inspect(dir, ws);
      expect(seen.seq).toBe(3);
      expect(seen.contents).toEqual(expected(1, 3));
      // A third process goes on from there.
      expect(acks(run('write', dir, ws, '4', '4').out)).toEqual([
        { n: 4, seq: 4, retried: false },
      ]);
      expect(inspect(dir, ws).contents).toEqual(expected(1, 4));
    } finally {
      cleanup();
    }
  }, 60_000);

  test('a process killed right after a journal entry is created leaves that write whole, and its retry answers from it', async () => {
    const { dir, cleanup } = tempDir();
    try {
      const ws = run('setup', dir).out;
      const killed = run('write', dir, ws, '1', '5', 'journal:3');
      expect(killed.signal).toBe('SIGKILL');
      // Writes 1 and 2 were acknowledged. Write 3 was committed and the
      // process died before it could say so.
      expect(acks(killed.out).map((a) => a.n)).toEqual([1, 2]);
      const seen = inspect(dir, ws);
      expect(seen.seq).toBe(3);
      expect(seen.contents).toEqual(expected(1, 3));
      // The agent sends everything again with the same retry ids.
      expect(acks(run('write', dir, ws, '1', '5').out)).toEqual([
        { n: 1, seq: 1, retried: true },
        { n: 2, seq: 2, retried: true },
        { n: 3, seq: 3, retried: true },
        { n: 4, seq: 4, retried: false },
        { n: 5, seq: 5, retried: false },
      ]);
      const after = inspect(dir, ws);
      expect(after.seq).toBe(5);
      expect(after.contents).toEqual(expected(1, 5));
    } finally {
      cleanup();
    }
  }, 60_000);

  test('a process killed after sealing content and before the journal entry leaves the workspace as it was', async () => {
    const { dir, cleanup } = tempDir();
    try {
      const ws = run('setup', dir).out;
      const killed = run('write', dir, ws, '1', '5', 'content:3');
      expect(killed.signal).toBe('SIGKILL');
      expect(acks(killed.out).map((a) => a.n)).toEqual([1, 2]);
      const seen = inspect(dir, ws);
      expect(seen.seq).toBe(2);
      expect(seen.contents).toEqual(expected(1, 2));
      expect(acks(run('write', dir, ws, '3', '5').out)).toEqual([
        { n: 3, seq: 3, retried: false },
        { n: 4, seq: 4, retried: false },
        { n: 5, seq: 5, retried: false },
      ]);
      expect(inspect(dir, ws).contents).toEqual(expected(1, 5));
    } finally {
      cleanup();
    }
  }, 60_000);

  test('a running process sees what another process wrote, and its stale write is refused', async () => {
    const { dir, cleanup } = tempDir();
    try {
      const ws = run('setup', dir).out;
      run('write', dir, ws, '1', '1');
      const ready = join(dir, 'ready');
      const go = join(dir, 'go');
      const child = Bun.spawn(['bun', FIXTURE, 'warm', dir, ws], {
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, READY_FILE: ready, GO_FILE: go },
      });
      await created(ready);
      // While the warm process sits idle, another one writes twice.
      run('write', dir, ws, '2', '3');
      writeFileSync(go, '');
      const [out, err] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      await child.exited;
      expect(err).toBe('');
      const result = JSON.parse(out) as {
        before: Seen;
        after: Seen;
        stale: { code: string; details: unknown };
      };
      expect(result.before.seq).toBe(1);
      expect(result.after.seq).toBe(3);
      expect(result.after.contents).toEqual(expected(1, 3));
      expect(result.stale).toEqual({
        code: 'stale_write',
        details: { seq: 3, expected: 1 },
      });
    } finally {
      cleanup();
    }
  }, 60_000);
});
