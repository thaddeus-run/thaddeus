import { MemoryBackend } from '@thaddeus.run/persist';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Scenario } from '../src/coordination/agents';
import {
  newConfig,
  runScenario,
  verifyStore,
} from '../src/coordination/command';

// `bench coordination` in one process over a MemoryBackend: small runs that
// keep the agents, the gatekeeper and the history check working.
async function small(scenario: Scenario, lose = 0) {
  const dir = mkdtempSync(join(tmpdir(), 'thaddeus-coordination-test-'));
  const backend = new MemoryBackend();
  const config = newConfig({
    backend: { kind: 'file', dir },
    scenario,
    processes: 2,
    agents: 2,
    landings: 3,
    lose,
    journalDir: dir,
  });
  const result = await runScenario({
    config,
    kill: false,
    children: false,
    log: () => {},
    backend,
  });
  return { dir, backend, config, result };
}

describe('bench coordination', () => {
  for (const scenario of ['hot', 'spread', 'tenants'] as const) {
    test(`${scenario}: every landing lands once and the history checks out`, async () => {
      const { dir, result } = await small(scenario, 0.2);
      try {
        expect(result.verdict.problems).toEqual([]);
        expect(result.verdict.records).toBe(12);
        expect(result.summaries[0]?.landed).toBe(12);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 60_000);
  }

  test('gates: the revoked agent lands nothing it starts afterwards', async () => {
    const { dir, result } = await small('gates');
    try {
      expect(result.verdict.problems).toEqual([]);
      expect(result.victimRevokedAt).not.toBeNull();
      expect(result.landedAfterRevocation).toBe(0);
      expect(result.gateChanges).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test('with --kill, a service process that fails early fails the run instead of hanging', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'thaddeus-coordination-test-'));
    try {
      const config = newConfig({
        // The child processes open this empty directory, where no tenant
        // exists, so each fails on its first call; the tenants are seeded
        // only into the in-memory backend below.
        backend: { kind: 'file', dir: join(dir, 'empty') },
        scenario: 'hot',
        processes: 1,
        agents: 1,
        landings: 3,
        lose: 0,
        journalDir: dir,
      });
      let failed: unknown;
      try {
        await runScenario({
          config,
          kill: true,
          children: true,
          log: () => {},
          backend: new MemoryBackend(),
        });
      } catch (error) {
        failed = error;
      }
      expect(String(failed)).toContain('a service process failed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test('the history check finds an acknowledged landing that is missing', async () => {
    const { dir, backend, config } = await small('hot');
    try {
      const [last] = [...(await backend.list('authority/head/'))]
        .sort()
        .reverse();
      await backend.delete(last ?? '');
      const verdict = await verifyStore(config, backend);
      expect(verdict.problems.join('\n')).toContain('is not in the history');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
