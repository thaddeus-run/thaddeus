import {
  Authority,
  type IssueRequest,
  type PolicyMember,
  proveAction,
  proveIssue,
  proveRevoke,
  type ServiceHeadRecord,
  verifyHeadRecord,
} from '@thaddeus.run/authority';
import { type Identity, ready } from '@thaddeus.run/identity';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { type Host, UsageError } from '../record';
import { percentile } from '../stats';
import {
  agentKey,
  type BackendSpec,
  type Config,
  HOT_VIEW,
  identity,
  journalPath,
  type LandingSample,
  openBackend,
  placement,
  type ProcessResult,
  readJournal,
  REPO,
  runProcess,
  type Scenario,
  SCENARIOS,
  TENANTS,
  victimRevokedPath,
} from './agents';

// `bench coordination` (THA-68): several trusted-service processes over one
// backend landing on one hot view, on views of their own, and in two
// tenants, with revocations and vetoes during the run, answers lost and a
// process killed and restarted. It checks the history afterwards and
// reports landings, retries and latency percentiles.

export const COORDINATION_USAGE = `  bun src/cli.ts coordination [--scenario hot,spread,tenants,gates]
                     [--processes N] [--agents N] [--landings N] [--lose P] [--kill]
                     [--s3 s3://bucket/prefix [--s3-endpoint URL]] [--out file]
                     N service processes, each with its own Authority over one
                     backend, land concurrently: hot (one view), spread (a view
                     per agent), tenants (a hot tenant beside a quiet one), gates
                     (hot, with revocations and vetoes during the run). --lose
                     drops that share of head-record answers after the write;
                     --kill SIGKILLs one process partway and restarts it. With
                     --s3 every process is a child process over a fresh
                     sub-prefix; without it the processes run in this one over a
                     FileBackend directory`;

function positive(name: string, value: string | undefined, fallback: number) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new UsageError(`--${name} takes a positive integer`);
  }
  return n;
}

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
const seed = (): string => hex(crypto.getRandomValues(new Uint8Array(32)));

// The identities a run uses beyond the agents: an admin per tenant, a
// reviewer, and a member whose credentials the gatekeeper revokes.
export interface Cast {
  readonly reviewer: string;
  readonly churn: string;
}

/** Writes a fresh config for one scenario and its identities. */
export function newConfig(input: {
  readonly backend: BackendSpec;
  readonly scenario: Scenario;
  readonly processes: number;
  readonly agents: number;
  readonly landings: number;
  readonly lose: number;
  readonly journalDir: string;
}): Config & { readonly cast: Cast } {
  const agentSeeds: Record<string, string> = {};
  for (let p = 0; p < input.processes; p++) {
    for (let a = 0; a < input.agents; a++) agentSeeds[agentKey(p, a)] = seed();
  }
  return {
    ...input,
    service: seed(),
    admins: Object.fromEntries(TENANTS.map((t) => [t, seed()])),
    agentSeeds,
    cast: { reviewer: seed(), churn: seed() },
  };
}

/** Creates both tenants, every agent an integrating member. */
export async function seedStore(
  config: Config & { readonly cast: Cast },
  backend: object = openBackend(config.backend)
): Promise<void> {
  await ready();
  const authority = await Authority.open({
    backend: backend as Parameters<typeof Authority.open>[0]['backend'],
    signer: identity(config.service),
  });
  const integrate = [
    { repo: REPO, scopes: ['integrate' as const], paths: ['**'] },
  ];
  for (const tenant of TENANTS) {
    const members: PolicyMember[] = Object.values(config.agentSeeds).map(
      (s) => ({ subject: identity(s).did, kind: 'worker', grants: integrate })
    );
    members.push(
      {
        subject: identity(config.cast.reviewer).did,
        kind: 'human',
        grants: [{ repo: REPO, scopes: ['review'], paths: ['**'] }],
      },
      {
        subject: identity(config.cast.churn).did,
        kind: 'worker',
        grants: [{ repo: REPO, scopes: ['execute'], paths: ['**'] }],
      }
    );
    await authority.createTenant(tenant, {
      admins: [identity(config.admins[tenant] ?? '').did],
      members,
    });
  }
}

/**
 * Changes the gates while the agents land, from a process of its own: a
 * credential revoked and a veto over docs/** recorded and withdrawn on the
 * hot view every `everyMs`, none of which refuses a landing on src/a.ts.
 * `victim` is called once, when `due()` first says so, to revoke one agent
 * outright; it returns when that revocation was acknowledged.
 */
export async function gatekeeper(
  config: Config & { readonly cast: Cast },
  options: {
    readonly backend?: object;
    readonly everyMs: number;
    readonly stop: () => boolean;
    readonly due: () => boolean;
  }
): Promise<{ changes: number; victimRevokedAt: number | null }> {
  await ready();
  const authority = await Authority.open({
    backend: (options.backend ?? openBackend(config.backend)) as Parameters<
      typeof Authority.open
    >[0]['backend'],
    signer: identity(config.service),
  });
  const tenant = 'acme';
  const admin = identity(config.admins[tenant] ?? '');
  const churn = identity(config.cast.churn);
  const reviewer = identity(config.cast.reviewer);
  const revoke = async (target: { did: string } | { credential: string }) => {
    const request = {
      service: authority.did,
      tenant,
      actor: admin.did,
      target,
    };
    await authority.revoke(request, proveRevoke(admin, request));
  };
  const issued = async (who: Identity, scope: 'execute' | 'review') => {
    const request: IssueRequest = {
      service: authority.did,
      tenant,
      principal: who.did,
      subject: who.did,
      kind: scope === 'review' ? 'human' : 'worker',
      grants: [{ repo: REPO, scopes: [scope], paths: ['**'] }],
    };
    return (await authority.issue(request, proveIssue(who, request))).token;
  };
  const reviewToken = await issued(reviewer, 'review');
  let changes = 0;
  let victimRevokedAt: number | null = null;
  const victim = identity(config.agentSeeds[agentKey(0, 0)] ?? '');
  // Watches for the moment to revoke the victim more often than the churn
  // below runs, so the revocation lands while the victim still has work.
  const watching = (async () => {
    while (!options.stop()) {
      if (options.due()) {
        await revoke({ did: victim.did });
        victimRevokedAt = Date.now();
        writeFileSync(victimRevokedPath(config), String(victimRevokedAt));
        changes += 1;
        return;
      }
      await Bun.sleep(5);
    }
  })();
  while (!options.stop()) {
    await revoke({ credential: await issued(churn, 'execute') });
    const action = {
      scope: 'review' as const,
      tenant,
      repo: REPO,
      paths: ['docs/**'],
    };
    const auth = await authority.authorize(
      reviewToken,
      action,
      proveAction(reviewer, reviewToken, action)
    );
    const veto = await authority.veto(auth, {
      view: HOT_VIEW,
      reason: 'docs freeze',
    });
    await authority.withdrawVeto(auth, { view: HOT_VIEW, veto: veto.id });
    changes += 3;
    await Bun.sleep(options.everyMs);
  }
  await watching;
  return { changes, victimRevokedAt };
}

export interface Verdict {
  readonly views: number;
  readonly records: number;
  readonly problems: string[];
}

/**
 * Reads every view a run landed on and checks it: each record verifies and
 * sits where it says, versions run without a gap and each names the one
 * before, no attempt landed twice, every acknowledged landing is there with
 * the id it was acknowledged with, and every landing in the history was
 * acknowledged.
 */
export async function verifyStore(
  config: Config,
  backend: object = openBackend(config.backend)
): Promise<Verdict> {
  const authority = await Authority.open({
    backend: backend as Parameters<typeof Authority.open>[0]['backend'],
    signer: identity(config.service),
  });
  const service = identity(config.service).did;
  const acked = new Map<string, string>();
  for (let p = 0; p < config.processes; p++) {
    for (const line of readJournal(journalPath(config, p))) {
      if ('ack' in line) {
        const before = acked.get(line.ack);
        if (before !== undefined && before !== line.id) {
          throw new Error(`attempt ${line.ack} acknowledged as two records`);
        }
        acked.set(line.ack, line.id);
      }
    }
  }
  const views = new Set<string>();
  for (let p = 0; p < config.processes; p++) {
    for (let a = 0; a < config.agents; a++) {
      const { tenant, view } = placement(config, p, a);
      views.add(`${tenant}\n${view}`);
    }
  }
  const problems: string[] = [];
  const seen = new Map<string, string>();
  let records = 0;
  for (const entry of views) {
    const [tenant = '', view = ''] = entry.split('\n');
    let previous: ServiceHeadRecord | null = null;
    for (let version = 0; ; version++) {
      const record = await authority.headAt(tenant, REPO, view, version);
      if (record === null) break;
      records += 1;
      try {
        verifyHeadRecord(record, service);
      } catch (error) {
        problems.push(`${tenant} ${view} ${version}: ${String(error)}`);
      }
      if (record.previous !== (previous?.id ?? null)) {
        problems.push(
          `${tenant} ${view} ${version} does not follow ${version - 1}`
        );
      }
      const attempt = record.v === 2 ? record.attempt : '';
      if (seen.has(attempt)) {
        problems.push(`attempt ${attempt} landed twice`);
      }
      seen.set(attempt, record.id);
      if (acked.get(attempt) === undefined) {
        problems.push(`attempt ${attempt} landed but was never acknowledged`);
      }
      previous = record;
    }
  }
  for (const [attempt, id] of acked) {
    if (seen.get(attempt) !== id) {
      problems.push(
        `acknowledged attempt ${attempt} is not in the history as ${id}`
      );
    }
  }
  return { views: views.size, records, problems };
}

export interface Summary {
  readonly label: string;
  readonly landed: number;
  readonly refused: Record<string, number>;
  readonly landCalls: number;
  readonly staleHeads: number;
  readonly lostAnswers: number;
  // Land calls that did not return a landing, per land call.
  readonly retryRate: number;
  readonly ms: { p50: number; p95: number; p99: number; max: number } | null;
  readonly callMs: { p50: number; p99: number } | null;
  readonly perSecond: number;
}

/**
 * Latency percentiles and retry counts for one group of landings. Landings
 * per second run from the first landing's start to the last one's end, so
 * process start-up is not counted.
 */
export function summarize(
  label: string,
  samples: readonly LandingSample[]
): Summary {
  const landed = samples.filter((s) => s.outcome === 'landed');
  const wallMs =
    samples.length === 0
      ? 0
      : Math.max(...samples.map((s) => s.startedAt + s.ms)) -
        Math.min(...samples.map((s) => s.startedAt));
  const refused: Record<string, number> = {};
  for (const s of samples) {
    if (s.outcome !== 'landed')
      refused[s.outcome] = (refused[s.outcome] ?? 0) + 1;
  }
  const landCalls = samples.reduce((n, s) => n + s.calls, 0);
  const times = landed.map((s) => s.ms);
  const round = (n: number) => Math.round(n * 10) / 10;
  return {
    label,
    landed: landed.length,
    refused,
    landCalls,
    staleHeads: samples.reduce((n, s) => n + s.staleHeads, 0),
    lostAnswers: samples.reduce((n, s) => n + s.lostAnswers, 0),
    retryRate:
      landCalls === 0
        ? 0
        : Math.round((1 - landed.length / landCalls) * 1000) / 1000,
    ms:
      times.length === 0
        ? null
        : {
            p50: round(percentile(times, 50)),
            p95: round(percentile(times, 95)),
            p99: round(percentile(times, 99)),
            max: round(Math.max(...times)),
          },
    callMs: null,
    perSecond: wallMs === 0 ? 0 : round((landed.length / wallMs) * 1000),
  };
}

// Waits for every child, returning each one's parsed result.
async function collect(
  child: ReturnType<typeof Bun.spawn>
): Promise<ProcessResult | null> {
  const [out, err] = await Promise.all([
    new Response(child.stdout as ReadableStream).text(),
    new Response(child.stderr as ReadableStream).text(),
  ]);
  const code = await child.exited;
  if (child.signalCode === 'SIGKILL') return null;
  if (code !== 0) throw new Error(`a service process failed: ${err}`);
  return JSON.parse(out) as ProcessResult;
}

// How many landings the journals show acknowledged, all of them or only
// those of attempts starting with `prefix`.
function acks(config: Config, prefix = ''): number {
  let n = 0;
  for (let p = 0; p < config.processes; p++) {
    n += readJournal(journalPath(config, p)).filter(
      (l) => 'ack' in l && l.ack.startsWith(prefix)
    ).length;
  }
  return n;
}

export interface ScenarioResult {
  readonly scenario: Scenario;
  readonly processes: number;
  readonly agents: number;
  readonly landings: number;
  readonly lose: number;
  readonly killed: boolean;
  readonly wallMs: number;
  readonly signatures: number;
  readonly gateChanges: number;
  readonly victimRevokedAt: number | null;
  // Victim landings that started after its revocation was acknowledged and
  // still landed. Always zero when the boundary holds.
  readonly landedAfterRevocation: number;
  readonly summaries: Summary[];
  readonly verdict: Verdict;
}

/** Runs one scenario to the end and checks the history it left. */
export async function runScenario(input: {
  readonly config: Config & { readonly cast: Cast };
  readonly kill: boolean;
  readonly children: boolean;
  readonly log: (line: string) => void;
  // For a run inside this process: one backend shared by every authority.
  readonly backend?: object;
}): Promise<ScenarioResult> {
  const { config } = input;
  await seedStore(config, input.backend);
  const total = config.processes * config.agents * config.landings;
  const worker = join(import.meta.dir, 'worker.ts');
  const configPath = join(config.journalDir, 'config.json');
  writeFileSync(configPath, JSON.stringify(config));
  const started = performance.now();
  let finished = false;
  const gates =
    config.scenario === 'gates'
      ? gatekeeper(config, {
          ...(input.backend === undefined ? {} : { backend: input.backend }),
          everyMs: 100,
          stop: () => finished,
          // Halfway through the victim's own landings, so some come after.
          due: () =>
            acks(config, `${agentKey(0, 0)}-`) >=
            Math.ceil(config.landings / 2),
        })
      : Promise.resolve({ changes: 0, victimRevokedAt: null });
  const spawn = (p: number, incarnation: number) =>
    Bun.spawn(['bun', worker, configPath, String(p), String(incarnation)], {
      stdout: 'pipe',
      stderr: 'pipe',
      env: process.env,
    });
  let results: (ProcessResult | null)[];
  // Whether a process was killed, which --kill skips when one ended first.
  let killed = false;
  try {
    if (input.children) {
      const children = Array.from({ length: config.processes }, (_, p) =>
        spawn(p, 0)
      );
      const pending = children.map((child) => collect(child));
      // A process that ends early, failed or done, ends the wait to kill.
      let ended = false;
      for (const done of pending) {
        void done.then(
          () => {
            ended = true;
          },
          () => {
            ended = true;
          }
        );
      }
      if (input.kill) {
        while (acks(config) < total / 3 && !ended) await Bun.sleep(20);
        if (!ended) {
          killed = true;
          children[0]?.kill('SIGKILL');
          input.log('  killed process 0; restarting it');
          pending[0] = (pending[0] ?? Promise.resolve(null)).then(() => {
            // Kept with the others, so a failure elsewhere stops it too.
            const replacement = spawn(0, 1);
            children[0] = replacement;
            return collect(replacement);
          });
        }
      }
      try {
        results = await Promise.all(pending);
      } catch (error) {
        // One process failed: stop the others rather than leave them.
        for (const child of children) child.kill('SIGKILL');
        throw error;
      }
    } else {
      results = await Promise.all(
        Array.from({ length: config.processes }, (_, p) =>
          runProcess(config, p, 0, input.backend)
        )
      );
    }
  } finally {
    // The gatekeeper stops with the agents, also when one failed.
    finished = true;
  }
  const wallMs = performance.now() - started;
  const gate = await gates;
  const done = results.filter((r): r is ProcessResult => r !== null);
  const samples = done.flatMap((r) => r.samples);
  const victim = agentKey(0, 0);
  const landedAfterRevocation =
    gate.victimRevokedAt === null
      ? 0
      : samples.filter(
          (s) =>
            s.agent === victim &&
            s.startedAt > (gate.victimRevokedAt ?? 0) &&
            s.outcome === 'landed'
        ).length;
  const summaries: Summary[] = [summarize('all', samples)];
  if (config.scenario === 'tenants') {
    for (const tenant of TENANTS) {
      summaries.push(
        summarize(
          tenant,
          samples.filter((s) => s.tenant === tenant)
        )
      );
    }
  }
  const callMs = done.flatMap((r) => r.callMs);
  if (callMs.length > 0 && summaries[0] !== undefined) {
    summaries[0] = {
      ...summaries[0],
      callMs: {
        p50: Math.round(percentile(callMs, 50) * 10) / 10,
        p99: Math.round(percentile(callMs, 99) * 10) / 10,
      },
    };
  }
  const verdict = await verifyStore(config, input.backend);
  return {
    scenario: config.scenario,
    processes: config.processes,
    agents: config.agents,
    landings: config.landings,
    lose: config.lose,
    killed,
    wallMs: Math.round(wallMs),
    signatures: done.reduce((n, r) => n + r.signatures, 0),
    gateChanges: gate.changes,
    victimRevokedAt: gate.victimRevokedAt,
    landedAfterRevocation,
    summaries,
    verdict,
  };
}

function report(result: ScenarioResult): string[] {
  const lines = [
    `${result.scenario}: ${result.processes} processes x ${result.agents} agents x ${result.landings} landings, ${result.wallMs} ms` +
      (result.lose > 0 ? `, lose ${result.lose}` : '') +
      (result.killed ? ', one process killed and restarted' : '') +
      (result.gateChanges > 0 ? `, ${result.gateChanges} gate changes` : ''),
  ];
  for (const s of result.summaries) {
    const refused = Object.entries(s.refused)
      .map(([code, n]) => `${n} ${code}`)
      .join(', ');
    lines.push(
      `  ${s.label.padEnd(5)} landed ${s.landed}${refused === '' ? '' : ` (refused: ${refused})`}, ${s.landCalls} calls, ${s.staleHeads} stale_head, ${s.lostAnswers} lost, retry rate ${s.retryRate}, ` +
        (s.ms === null
          ? 'no landings'
          : `landing ms p50 ${s.ms.p50} p95 ${s.ms.p95} p99 ${s.ms.p99} max ${s.ms.max}, ${s.perSecond}/s`) +
        (s.callMs === null
          ? ''
          : `, one call p50 ${s.callMs.p50} p99 ${s.callMs.p99}`)
    );
  }
  lines.push(
    `  history: ${result.verdict.records} records on ${result.verdict.views} views, ${result.verdict.problems.length} problems; ${result.signatures} signatures` +
      (result.victimRevokedAt === null
        ? ''
        : `; victim landings started after its revocation that landed: ${result.landedAfterRevocation}`)
  );
  for (const problem of result.verdict.problems.slice(0, 20)) {
    lines.push(`  problem: ${problem}`);
  }
  return lines;
}

export async function coordinationCommand(
  argv: readonly string[],
  host: Host
): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      scenario: { type: 'string' },
      processes: { type: 'string' },
      agents: { type: 'string' },
      landings: { type: 'string' },
      lose: { type: 'string' },
      kill: { type: 'boolean' },
      s3: { type: 'string' },
      's3-endpoint': { type: 'string' },
      out: { type: 'string' },
    },
    strict: true,
  });
  const scenarios = (values.scenario ?? SCENARIOS.join(',')).split(',');
  for (const s of scenarios) {
    if (!SCENARIOS.includes(s as Scenario)) {
      throw new UsageError(`unknown scenario ${s}`);
    }
  }
  const lose = values.lose === undefined ? 0 : Number(values.lose);
  if (!(lose >= 0 && lose < 1)) {
    throw new UsageError('--lose takes a share from 0 up to 1');
  }
  if (values['s3-endpoint'] !== undefined && values.s3 === undefined) {
    throw new UsageError('--s3-endpoint needs --s3');
  }
  const match =
    values.s3 === undefined ? null : /^s3:\/\/([^/]+)\/?(.*)$/.exec(values.s3);
  if (values.s3 !== undefined && match === null) {
    throw new UsageError('--s3 takes an s3://bucket/prefix URL');
  }
  if (values.kill === true && match === null) {
    throw new UsageError(
      '--kill needs --s3: only child processes can be killed'
    );
  }
  const userPrefix =
    match === null || (match[2] ?? '') === ''
      ? ''
      : (match[2] ?? '').replace(/\/?$/, '/');
  const run = `coordination-${Date.now().toString(36)}/`;
  const work = mkdtempSync(join(tmpdir(), 'thaddeus-coordination-'));
  const results: ScenarioResult[] = [];
  try {
    for (const scenario of scenarios as Scenario[]) {
      const journalDir = join(work, scenario);
      mkdirSync(journalDir, { recursive: true });
      const backend: BackendSpec =
        match === null
          ? { kind: 'file', dir: join(journalDir, 'store') }
          : {
              kind: 's3',
              bucket: match[1] ?? '',
              prefix: `${userPrefix}${run}${scenario}/`,
              region: process.env.AWS_REGION ?? 'us-east-1',
              ...(values['s3-endpoint'] === undefined
                ? {}
                : { endpoint: values['s3-endpoint'] }),
            };
      const config = newConfig({
        backend,
        scenario,
        processes: positive('processes', values.processes, 4),
        agents: positive('agents', values.agents, 4),
        landings: positive('landings', values.landings, 10),
        lose,
        journalDir,
      });
      host.log(`coordination: ${scenario}`);
      const result = await runScenario({
        config,
        kill: values.kill === true,
        children: match !== null,
        log: host.log,
        // In this process every authority shares one FileBackend client, as
        // FileBackend's conditional writes are only atomic within a process.
        ...(match === null ? { backend: openBackend(backend) } : {}),
      });
      for (const line of report(result)) host.log(line);
      results.push(result);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  const { sha, short } = host.commit();
  const startedAt = new Date().toISOString();
  const out =
    values.out === undefined
      ? join(
          host.outDir,
          `coordination-${startedAt.slice(0, 10)}-${short}-${match === null ? 'file' : 's3'}.json`
        )
      : resolve(values.out);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(
    out,
    `${JSON.stringify(
      {
        commit: sha,
        startedAt,
        backend:
          match === null
            ? 'FileBackend, every service process inside one OS process'
            : `S3Backend ${values['s3-endpoint'] ?? 'AWS'} s3://${match[1]}/${userPrefix}${run}`,
        results,
      },
      null,
      2
    )}\n`
  );
  host.log(`wrote ${out}`);
  const failed = results.some(
    (r) => r.verdict.problems.length > 0 || r.landedAfterRevocation > 0
  );
  return failed ? 1 : 0;
}
