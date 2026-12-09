import { describe, expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { tempDir } from './helpers';

// Each landing here runs in its own OS process over one FileBackend
// directory: a process killed by SIGKILL partway through a landing, then a
// new process retrying it, and two processes landing at once.
const FIXTURE = join(import.meta.dir, 'fixtures', 'landing-process.ts');

function run(...args: string[]) {
  const result = Bun.spawnSync(['bun', FIXTURE, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  expect(result.stderr.toString()).toBe('');
  return result;
}

// Starts a landing process that authorizes, creates `ready`, then waits
// for `go` before it lands.
async function start(
  ready: string,
  go: string,
  ...args: string[]
): Promise<unknown> {
  const child = Bun.spawn(['bun', FIXTURE, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, READY_FILE: ready, GO_FILE: go },
  });
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  await child.exited;
  expect(err).toBe('');
  return JSON.parse(out);
}

// Waits for `file` to exist, and fails the test if it does not within 30 s.
async function created(file: string): Promise<void> {
  for (let i = 0; !existsSync(file); i++) {
    if (i > 3000) throw new Error(`${file} did not appear within 30 s`);
    await Bun.sleep(10);
  }
}

// Starts two landing processes and lets them land at the same moment. The
// second starts once the first has authorized: FileBackend's replay nonce
// store belongs to one process, and its first use in a process deletes the
// staging files it finds, including another process's write in flight.
// Landing itself spends no nonce, so once both are ready the landings race.
async function race(dir: string, a: string[], b: string[]): Promise<unknown[]> {
  const go = join(dir, 'go');
  const first = start(join(dir, 'first-ready'), go, ...a);
  await created(join(dir, 'first-ready'));
  const second = start(join(dir, 'second-ready'), go, ...b);
  await created(join(dir, 'second-ready'));
  writeFileSync(go, '');
  return Promise.all([first, second]);
}

const json = (result: ReturnType<typeof run>) =>
  JSON.parse(result.stdout.toString()) as {
    chain: { version: number; id: string; attempt: string }[];
    audit: string[];
  } & { landed?: string; version?: number; refused?: string };

describe('landing across process death and between processes', () => {
  test('a process killed after reserving its version: the retry lands once', () => {
    const { dir, cleanup } = tempDir();
    try {
      run('setup', dir);
      const killed = run('land', dir, 'a-1', 'reserve');
      expect(killed.signalCode).toBe('SIGKILL');
      expect(json(run('inspect', dir)).chain).toEqual([]);

      const retry = json(run('land', dir, 'a-1'));
      expect(retry.version).toBe(0);
      const after = json(run('inspect', dir));
      expect(after.chain).toEqual([
        { version: 0, id: retry.landed ?? '', attempt: 'a-1' },
      ]);
    } finally {
      cleanup();
    }
  }, 60_000);

  test('a process killed after writing the record: the retry finds it and lands nothing new', () => {
    const { dir, cleanup } = tempDir();
    try {
      run('setup', dir);
      const killed = run('land', dir, 'a-1', 'record');
      expect(killed.signalCode).toBe('SIGKILL');
      const before = json(run('inspect', dir));
      expect(before.chain).toHaveLength(1);
      // The process died before it could audit the landing.
      expect(before.audit).toEqual([]);

      const retry = json(run('land', dir, 'a-1'));
      expect(retry.landed).toBe(before.chain[0]?.id ?? '');
      const after = json(run('inspect', dir));
      expect(after.chain).toEqual(before.chain);
      // The retry audits the landing it returned.
      expect(after.audit).toEqual(['allow']);
    } finally {
      cleanup();
    }
  }, 60_000);

  test('two processes landing from one base: exactly one wins', async () => {
    const { dir, cleanup } = tempDir();
    try {
      run('setup', dir);
      const results = (await race(
        dir,
        ['land', dir, 'p-1'],
        ['land', dir, 'p-2']
      )) as { landed?: string; refused?: string }[];
      expect(results.filter((r) => r.landed !== undefined)).toHaveLength(1);
      expect(results.filter((r) => r.refused === 'stale_head')).toHaveLength(1);
      expect(json(run('inspect', dir)).chain).toHaveLength(1);
    } finally {
      cleanup();
    }
  }, 60_000);

  test('two processes retrying one attempt land it once', async () => {
    const { dir, cleanup } = tempDir();
    try {
      run('setup', dir);
      const results = (await race(
        dir,
        ['land', dir, 'same'],
        ['land', dir, 'same']
      )) as { landed?: string; refused?: string }[];
      const chain = json(run('inspect', dir)).chain;
      expect(chain).toHaveLength(1);
      for (const result of results) {
        // Each either got the one record or was told another try of the
        // same attempt was landing.
        if (result.landed === undefined) {
          expect(result.refused).toBe('conflict');
        } else {
          expect(result.landed).toBe(chain[0]?.id ?? '');
        }
      }
    } finally {
      cleanup();
    }
  }, 60_000);
});
