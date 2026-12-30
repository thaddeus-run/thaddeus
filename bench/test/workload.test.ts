import { MemoryBackend } from '@thaddeus.run/persist';
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { run } from '../src/cli';
import type { Scenario } from '../src/coordination/agents';
import {
  newConfig,
  runScenario,
  verifyStore,
} from '../src/coordination/command';
import { createPrng } from '../src/prng';
import { defaultHost, type Host } from '../src/record';
import { workloadCommand } from '../src/workload/command';
import {
  COVERAGE,
  type DriveOptions,
  type DriveOutput,
} from '../src/workload/driver';
import { Ledger } from '../src/workload/ledger';
import { startProxy } from '../src/workload/proxy';
import {
  validateWorkloadResult,
  type WorkloadResult,
} from '../src/workload/result';
import {
  agentDir,
  FAULT_KINDS,
  fileContent,
  generateSchedule,
  type Schedule,
  type Step,
  type WorkloadConfig,
} from '../src/workload/schedule';
import {
  MAX_FILE_BYTES,
  measureWorkspaces,
  patchedFile,
  patchEdit,
  unusableSize,
} from '../src/workspaces/measure';

const tmp = mkdtempSync(join(tmpdir(), 'bench-workload-test-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe('workload ledger, schedule, proxy, and CLI', () => {
  test('Ledger detects missing, rolled-back, and forbidden writes while tolerating unacked and lost-answer writes', () => {
    const REPO = 'bench/hot';
    const PATH = 'agents/a0/f0.ts';
    const main = (entries: [string, number][]) =>
      new Map(entries.map(([p, t]) => [p, fileContent(p, t)]));

    const l1 = new Ledger();
    l1.attempt(REPO, [{ path: PATH, token: 1 }]);
    expect(l1.check(REPO, new Map())).toEqual({ checked: 0, violations: [] });
    l1.ack(REPO, [{ path: PATH, token: 1 }]);
    expect(l1.check(REPO, main([[PATH, 1]]))).toEqual({
      checked: 1,
      violations: [],
    });
    expect(l1.check(REPO, new Map()).violations[0]).toContain(
      'missing from main'
    );

    l1.attempt(REPO, [{ path: PATH, token: 2 }]);
    expect(l1.check(REPO, main([[PATH, 2]])).violations).toEqual([]);
    expect(l1.check(REPO, main([[PATH, 1]])).violations).toEqual([]);
    l1.ack(REPO, [{ path: PATH, token: 2 }]);
    expect(l1.check(REPO, main([[PATH, 1]])).violations[0]).toContain('#2');

    l1.forbid(REPO, 'probe/a0-3.ts');
    expect(
      l1.check(
        REPO,
        main([
          [PATH, 2],
          ['probe/a0-3.ts', 3],
        ])
      ).violations
    ).toEqual([`${REPO}: refused write probe/a0-3.ts is on main`]);
    expect(() => new Ledger().ack(REPO, [{ path: PATH, token: 1 }])).toThrow(
      'unattempted'
    );
  });

  test('generateSchedule is deterministic, respects hot/many shapes, probes isolation, and gates faults', () => {
    const base: WorkloadConfig = {
      seed: 1,
      agents: 4,
      rounds: 5,
      shape: 'hot',
      start: 'cold',
      faults: [...FAULT_KINDS],
      integrators: 1,
    };
    const allSteps = (s: Schedule): Step[] =>
      s.agents.flatMap((a) => a.rounds.flat());

    const hot = generateSchedule(base);
    expect(hot).toEqual(generateSchedule(base));
    expect(generateSchedule({ ...base, seed: 2 })).not.toEqual(hot);
    const tokens: number[] = [];
    for (const agent of hot.agents) {
      for (const round of agent.rounds) {
        const saveIdx = round.findIndex((s) => s.kind === 'save');
        expect(round[saveIdx + 1]?.kind).toBe('integrate');
        for (const step of round) {
          if (step.kind !== 'save') continue;
          for (const edit of step.edits) {
            expect(edit.path.startsWith(`${agentDir(agent.agent)}/`)).toBe(
              true
            );
            tokens.push(edit.token);
          }
        }
      }
    }
    expect(new Set(tokens).size).toBe(tokens.length);

    const many = generateSchedule({ ...base, shape: 'many', seed: 9 });
    const manyKinds = new Set(allSteps(many).map((s) => s.kind));
    expect(manyKinds.has('integrate')).toBe(false);
    expect(manyKinds.has('probe-scope')).toBe(false);
    for (let seed = 0; seed < 10; seed++) {
      const sHot = allSteps(
        generateSchedule({ ...base, seed, agents: 1, rounds: 1 })
      );
      expect(sHot.some((s) => s.kind === 'probe-scope')).toBe(true);
      expect(sHot.some((s) => s.kind === 'probe-tenant')).toBe(true);
    }

    const noFaults = generateSchedule({ ...base, faults: [] });
    expect(noFaults.events).toEqual([]);
    expect(noFaults.requests).toEqual({
      duplicateRate: 0,
      delayRate: 0,
      maxDelayMs: 0,
    });
    const stale = generateSchedule({ ...base, faults: ['stale'] });
    const syncs = (s: Schedule) =>
      allSteps(s).filter((x) => x.kind === 'sync').length;
    expect(syncs(stale)).toBeLessThan(syncs(noFaults));
    const warm = generateSchedule({ ...base, start: 'warm' });
    expect([warm.warmupRounds, warm.agents[0].rounds.length]).toEqual([
      1,
      base.rounds + 1,
    ]);
    const after = hot.events.map((e) => e.afterActions);
    expect(after).toEqual([...after].sort((a, b) => a - b));
  });

  test('FaultProxy forwards bytes, returns 502 without upstream, replays only signed writes, and reorders delayed calls', async () => {
    const seen: { method: string; path: string; body: string }[] = [];
    let statusFn = (_n: number) => 200;
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (req) => {
        const u = new URL(req.url);
        seen.push({
          method: req.method,
          path: `${u.pathname}${u.search}`,
          body: await req.text(),
        });
        return new Response(`answer ${seen.length}`, {
          status: statusFn(seen.length),
        });
      },
    });
    const url = `http://127.0.0.1:${server.port}`;
    try {
      const p1 = startProxy(1, {
        duplicateRate: 1,
        delayRate: 0,
        maxDelayMs: 0,
      });
      try {
        expect((await fetch(`${p1.url}/version`)).status).toBe(502);
        expect(p1.stats().unreachable).toBe(1);

        p1.setUpstream(url);
        statusFn = (n) => (n === 1 ? 200 : 409);
        const signed = await fetch(`${p1.url}/repos/x/land`, {
          method: 'POST',
          headers: {
            'x-thaddeus-nonce': 'n1',
            'content-type': 'application/json',
          },
          body: '{"v":1}',
        });
        expect(signed.status).toBe(200);
        await p1.settle();
        expect(seen).toHaveLength(2);
        expect(p1.stats().duplicates).toEqual([
          { method: 'POST', path: '/repos/x/land', status: 409 },
        ]);

        statusFn = () => 200;
        await (await fetch(`${p1.url}/version`)).text();
        await (
          await fetch(`${p1.url}/repos/x/pull`, { method: 'POST', body: '{}' })
        ).text();
        await p1.settle();
        expect(seen).toHaveLength(4);
      } finally {
        await p1.stop();
      }

      // Deterministic delay lets second request overtake first.
      seen.length = 0;
      let seed = 0;
      for (; ; seed++) {
        const prng = createPrng(seed);
        const first = prng.next() < 0.5;
        const ms = 1 + prng.int(200);
        prng.next();
        if (first && ms >= 100 && !(prng.next() < 0.5)) break;
      }
      const p2 = startProxy(seed, {
        duplicateRate: 0,
        delayRate: 0.5,
        maxDelayMs: 200,
      });
      p2.setUpstream(url);
      try {
        const first = fetch(`${p2.url}/first`);
        await Bun.sleep(15);
        const second = fetch(`${p2.url}/second`);
        await Promise.all([first, second]);
        expect(seen.map((r) => r.path)).toEqual(['/second', '/first']);
      } finally {
        await p2.stop();
      }
    } finally {
      await server.stop(true);
    }
  });

  test('workloadCommand writes valid results, replays exact schedules, logs violations, and rejects invalid results/flags', async () => {
    const check = (violations: string[] = []) => ({ checked: 1, violations });
    const fakeDrive =
      (violations: string[] = [], seen: DriveOptions[] = []) =>
      (opts: DriveOptions): Promise<DriveOutput> => {
        seen.push(opts);
        return Promise.resolve({
          schedule: opts.schedule,
          coverage: COVERAGE,
          durationMs: 1000,
          actions: [
            {
              kind: 'save',
              attempts: 2,
              ok: 1,
              fault: 1,
              error: 0,
              p50Ms: 10,
              p95Ms: 10,
              p99Ms: 10,
              maxMs: 10,
            },
          ],
          throughput: { actionsPerSecond: 1, acknowledgedWritesPerSecond: 1 },
          queueWait: { samples: 0, p50Ms: null, p95Ms: null, maxMs: null },
          recovery: { kills: [], storage: [] },
          network: {
            requests: 1,
            requestBytes: 10,
            responseBytes: 20,
            delayed: 0,
            duplicated: 0,
            duplicateStatuses: {},
            unreachable: 0,
          },
          server: {
            peakRssBytes: null,
            meanRssBytes: null,
            diskBytes: 100,
            restarts: 0,
          },
          checks: {
            durability: check(violations),
            authority: check(),
            revisionBound: check(),
            tenantIsolation: check(),
          },
          errors: [],
          failures: [],
          ok: violations.length === 0,
        });
      };
    const makeHost = () => {
      const lines: string[] = [];
      const host: Host = {
        ...defaultHost(),
        machineId: undefined,
        log: (l) => lines.push(l),
      };
      return { host, lines };
    };

    const okPath = join(tmp, 'ok.json');
    expect(
      await workloadCommand(
        ['--agents', '2', '--rounds', '1', '--seed', '5', '--out', okPath],
        makeHost().host,
        fakeDrive()
      )
    ).toBe(0);
    const okRes = JSON.parse(readFileSync(okPath, 'utf8')) as WorkloadResult;
    expect(validateWorkloadResult(okRes)).toEqual([]);

    const seen: DriveOptions[] = [];
    expect(
      await workloadCommand(
        ['--replay', okPath, '--out', join(tmp, 'rep.json')],
        makeHost().host,
        fakeDrive([], seen)
      )
    ).toBe(0);
    expect(seen[0].schedule).toEqual(okRes.schedule);

    const badOut = join(tmp, 'bad.json');
    const badHost = makeHost();
    expect(
      await workloadCommand(
        ['--out', badOut],
        badHost.host,
        fakeDrive(['missing from main'])
      )
    ).toBe(1);
    const kept = /kept the work directory (\S+)/.exec(
      badHost.lines.join('\n')
    )?.[1];
    if (kept) rmSync(kept, { recursive: true, force: true });

    const never = join(tmp, 'never.json');
    expect(
      await workloadCommand(
        ['--out', never],
        makeHost().host,
        async (opts) => ({
          ...(await fakeDrive()(opts)),
          durationMs: -1,
        })
      ).then(
        () => {
          throw new Error('expected rejection');
        },
        (err: unknown) => String(err)
      )
    ).toContain('schema');
    expect(existsSync(never)).toBe(false);
    expect(
      await run(['workload', '--faults', 'kill,meteor'], makeHost().host)
    ).toBe(2);
  });
});

describe('bench coordination and workspaces', () => {
  async function smallCoord(scenario: Scenario, lose = 0) {
    const dir = mkdtempSync(join(tmp, 'coord-'));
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
    return { backend, config, result };
  }

  test('coordination scenarios verify single-land history, revocation gates, missing-head detection, and early child failure', async () => {
    for (const scenario of ['hot', 'tenants'] as const) {
      const { backend, config, result } = await smallCoord(scenario, 0.2);
      expect(result.verdict.problems).toEqual([]);
      expect(result.verdict.records).toBe(12);
      if (scenario === 'hot') {
        const [last] = [...(await backend.list('authority/head/'))]
          .sort()
          .reverse();
        await backend.delete(last ?? '');
        expect(
          (await verifyStore(config, backend)).problems.join('\n')
        ).toContain('is not in the history');
      }
    }

    const gated = (await smallCoord('gates')).result;
    expect(gated.verdict.problems).toEqual([]);
    expect(gated.victimRevokedAt).not.toBeNull();
    expect(gated.landedAfterRevocation).toBe(0);
    expect(gated.gateChanges).toBeGreaterThan(0);

    const failDir = mkdtempSync(join(tmp, 'coord-fail-'));
    const config = newConfig({
      backend: { kind: 'file', dir: join(failDir, 'empty') },
      scenario: 'hot',
      processes: 1,
      agents: 1,
      landings: 3,
      lose: 0,
      journalDir: failDir,
    });
    expect(
      await runScenario({
        config,
        kill: true,
        children: true,
        log: () => {},
        backend: new MemoryBackend(),
      }).then(
        () => {
          throw new Error('expected rejection');
        },
        (err: unknown) => String(err)
      )
    ).toContain('a service process failed');
  }, 60_000);

  test('workspaces measures warm/cold origin counts, repeated patch progression, and rejects unusable inputs', async () => {
    expect([0, 2, 4].map((i) => patchedFile(i, 22))).toEqual([3, 3, 3]);
    expect(patchEdit(3, 0)).toEqual({ find: '= 3;', replace: '= 3 + 1;' });
    expect(patchEdit(3, 2)).toEqual({
      find: '= 3 + 1 + 1;',
      replace: '= 3 + 1 + 1 + 1;',
    });

    const result = await measureWorkspaces({
      files: 22,
      size: 256,
      repeats: 4,
      coldRepeats: 1,
      origin: new MemoryBackend(),
      originName: 'MemoryBackend',
      log: () => {},
    });
    const call = (name: string, state: 'warm' | 'cold') =>
      result.calls.find((c) => c.name === name && c.state === state)!;
    // Publication orders create/save/checkpoint with revocations via one
    // tenant slot create plus a null marker (+2 puts per published record).
    expect(call('create', 'warm').origin.puts).toBe(5);
    // Only the first write has no journal parent to record. Across four
    // writes the mean is (6 + 7 + 7 + 7) / 4, reported to one decimal.
    expect(call('write 1 file', 'warm').origin.puts).toBe(6.8);
    expect(call('write 3 files', 'warm').origin.puts).toBe(13);
    expect(call('write 1 file', 'warm').origin.lists).toBe(0);
    const batch = call('autosave 8 edits', 'warm');
    expect(batch.origin.nonces).toBe(1);
    expect(batch.origin.puts).toBe(call('write 1 file', 'warm').origin.puts);
    expect(batch.origin.putBytes).toBeLessThan(
      call('write 8 edits', 'warm').origin.putBytes
    );
    expect(result.autosave.localBytes).toBeGreaterThan(8 * result.size);
    expect(call('read 1 base file', 'warm').origin.puts).toBe(1);
    expect(call('get', 'warm').origin.puts).toBe(0);
    expect(call('patch 1 line', 'warm').origin.nonces).toBe(2);
    expect(call('patch 1 line', 'warm').wire.requestBytes).toBeLessThan(600);
    expect(call('read 1 base file', 'cold').origin.getBytes).toBeGreaterThan(
      call('read 1 base file', 'warm').origin.getBytes +
        result.revisionBytes / 2
    );
    // THA-169: a whole change moves three files and the edits on the wire,
    // not the repository. Its landing writes the revision record that lists
    // every path, and the process that landed keeps that revision, so the
    // next change's read loads no revision record.
    const read3 = call('change: read 3 files', 'warm');
    expect(read3.wire.responseBytes).toBeGreaterThan(3 * 256);
    expect(read3.wire.responseBytes).toBeLessThan(3 * 256 + 1500);
    for (const name of [
      'change: patch 3 files',
      'change: checkpoint',
      'change: propose',
      'change: land',
    ]) {
      expect([name, call(name, 'warm').wire.requestBytes < 1500]).toEqual([
        name,
        true,
      ]);
    }
    expect(call('change: checkpoint', 'warm').origin.puts).toBe(3);
    expect(call('change: land', 'warm').origin.putBytes).toBeGreaterThan(
      result.revisionBytes / 2
    );
    expect(read3.origin.getBytes).toBeLessThanOrEqual(
      3 * call('read 1 base file', 'warm').origin.getBytes + 256
    );

    const lines: string[] = [];
    const host = {
      ...defaultHost(),
      machineId: undefined,
      log: (l: string) => lines.push(l),
    };
    expect(unusableSize(3_000_000)).toContain('a file takes at most');
    expect(unusableSize(MAX_FILE_BYTES)).toBeNull();
    expect(await run(['workspaces', '--size', '1'], host)).toBe(2);
    expect(await run(['workspaces', '--size', '3000000'], host)).toBe(2);
    expect(await run(['workspaces', '--files', '100,100'], host)).toBe(2);
    expect(lines.join('\n')).not.toContain('publishing');
  }, 60_000);
});
