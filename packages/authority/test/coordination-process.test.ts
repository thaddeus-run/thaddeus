import { describe, expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { tempDir } from './helpers';

// THA-68 between real processes over one FileBackend directory: a change one
// process acknowledges stops work in another process that was already
// running, with no restart.
const FIXTURE = join(import.meta.dir, 'fixtures', 'coordination-process.ts');

function run(...args: string[]) {
  const result = Bun.spawnSync(['bun', FIXTURE, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  expect(result.stderr.toString()).toBe('');
  return result;
}

// Waits for `file` to exist, and fails the test if it does not within 30 s.
async function created(file: string): Promise<void> {
  for (let i = 0; !existsSync(file); i++) {
    if (i > 3000) throw new Error(`${file} did not appear within 30 s`);
    await Bun.sleep(10);
  }
}

// Starts a warm process, runs `between` once it has landed and gone idle,
// then lets it land again and returns what it printed.
async function warmThen(
  dir: string,
  between: () => void
): Promise<{ landed?: string; refused?: string }> {
  const ready = join(dir, 'ready');
  const go = join(dir, 'go');
  const child = Bun.spawn(['bun', FIXTURE, 'warm', dir], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, READY_FILE: ready, GO_FILE: go },
  });
  await created(ready);
  between();
  writeFileSync(go, '');
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  await child.exited;
  expect(err).toBe('');
  return JSON.parse(out) as { landed?: string; refused?: string };
}

describe('a change in one process stops work in another already running', () => {
  test('with nothing changed, the warm process lands again', async () => {
    const { dir, cleanup } = tempDir();
    try {
      run('setup', dir);
      const result = await warmThen(dir, () => {});
      expect(result.landed).toBeDefined();
    } finally {
      cleanup();
    }
  }, 60_000);

  test('a revocation in one process refuses the next landing in the warm one', async () => {
    const { dir, cleanup } = tempDir();
    try {
      run('setup', dir);
      const result = await warmThen(dir, () => {
        run('revoke', dir);
      });
      expect(result).toEqual({ refused: 'revoked' });
    } finally {
      cleanup();
    }
  }, 60_000);

  test('a veto in one process refuses the next landing in the warm one', async () => {
    const { dir, cleanup } = tempDir();
    try {
      run('setup', dir);
      const result = await warmThen(dir, () => {
        run('veto', dir);
      });
      expect(result).toEqual({ refused: 'vetoed' });
    } finally {
      cleanup();
    }
  }, 60_000);

  test('a process killed right after writing a revocation: it is in force everywhere', async () => {
    const { dir, cleanup } = tempDir();
    try {
      run('setup', dir);
      const result = await warmThen(dir, () => {
        const killed = run('revoke', dir, 'kill');
        expect(killed.signalCode).toBe('SIGKILL');
      });
      expect(result).toEqual({ refused: 'revoked' });
      const inspected = JSON.parse(run('inspect', dir).stdout.toString()) as {
        revocations: string[];
        audit: string[];
      };
      expect(inspected.revocations).toHaveLength(1);
      // The process died before it could audit the revocation.
      expect(inspected.audit).not.toContain('credential.revoke allow');
    } finally {
      cleanup();
    }
  }, 60_000);
});
