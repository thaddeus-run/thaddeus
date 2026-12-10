import {
  Authority,
  AuthorityError,
  type Authorization,
  proveAction,
  proveIssue,
  type ServiceSigner,
} from '@thaddeus.run/authority';
import { Identity, ready } from '@thaddeus.run/identity';
import { FileBackend, MemoryBackend, S3Backend } from '@thaddeus.run/persist';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// The agents of `bench coordination` (THA-68). Each service process opens
// its own Authority over one shared backend and runs its agents' landings
// concurrently; this file holds what one process does, so a child process
// and an in-process run share it.

export const REPO = 'app';
export const HOT_VIEW = 'main';
export const TENANTS = ['acme', 'beta'] as const;

export type Scenario = 'hot' | 'spread' | 'tenants' | 'gates';
export const SCENARIOS: readonly Scenario[] = [
  'hot',
  'spread',
  'tenants',
  'gates',
];

export type BackendSpec =
  | {
      readonly kind: 's3';
      readonly bucket: string;
      readonly prefix: string;
      readonly endpoint?: string;
      readonly region: string;
    }
  | { readonly kind: 'file'; readonly dir: string };

// Everything a process needs, written once by the command as JSON.
export interface Config {
  readonly backend: BackendSpec;
  readonly scenario: Scenario;
  readonly processes: number;
  readonly agents: number;
  readonly landings: number;
  // The chance that a head record's create loses its answer after writing.
  readonly lose: number;
  // Hex seeds: the service, each tenant's admin, and every agent by
  // `${process}-${agent}`.
  readonly service: string;
  readonly admins: Record<string, string>;
  readonly agentSeeds: Record<string, string>;
  // Where each process appends its started and acknowledged attempts.
  readonly journalDir: string;
}

// Where one agent lands in a scenario.
export function placement(
  config: Pick<Config, 'scenario'>,
  process: number,
  agent: number
): { tenant: string; view: string } {
  const own = `agent-${process}-${agent}`;
  switch (config.scenario) {
    case 'hot':
    case 'gates':
      return { tenant: 'acme', view: HOT_VIEW };
    case 'spread':
      return { tenant: 'acme', view: own };
    case 'tenants':
      // Even processes crowd acme's one view; odd ones land in beta on
      // views of their own, as a quiet tenant beside a busy one.
      return process % 2 === 0
        ? { tenant: 'acme', view: HOT_VIEW }
        : { tenant: 'beta', view: own };
  }
}

export function agentKey(process: number, agent: number): string {
  return `${process}-${agent}`;
}

const fromHex = (hex: string): Uint8Array =>
  new Uint8Array(Buffer.from(hex, 'hex'));

export function identity(seed: string): Identity {
  return Identity.fromSeed(fromHex(seed));
}

// Opens the shared backend a config names. Every process opens its own
// client; S3 is the only one of these whose conditional writes are shared
// between processes.
export function openBackend(
  spec: BackendSpec
): S3Backend | FileBackend | MemoryBackend {
  if (spec.kind === 'file') return new FileBackend(spec.dir);
  return new S3Backend({
    bucket: spec.bucket,
    prefix: spec.prefix,
    region: spec.region,
    ...(spec.endpoint === undefined ? {} : { endpoint: spec.endpoint }),
    credentials: () =>
      Promise.resolve({
        accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? '',
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? '',
        ...(process.env.AWS_SESSION_TOKEN === undefined
          ? {}
          : { sessionToken: process.env.AWS_SESSION_TOKEN }),
      }),
  });
}

// Wraps a backend so a head record's create, with chance `p`, writes and
// then throws, as a connection lost after the write would.
export function losing<B extends object>(
  backend: B,
  p: number,
  counter: { lost: number }
): B {
  if (p <= 0) return backend;
  return new Proxy(backend, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== 'function') return value;
      const call = (...args: unknown[]) =>
        (value as (...a: unknown[]) => unknown).apply(target, args);
      if (prop !== 'putIfAbsent') return call;
      return async (...args: unknown[]) => {
        const result = await call(...args);
        if (
          String(args[0]).startsWith('authority/head/') &&
          Math.random() < p
        ) {
          counter.lost += 1;
          throw new Error('connection lost');
        }
        return result;
      };
    },
  });
}

// One landing an agent tried to make: its outcome and what it took.
export interface LandingSample {
  readonly agent: string;
  readonly tenant: string;
  readonly view: string;
  readonly attempt: string;
  // Wall-clock time the first call started, and the whole time until the
  // landing was acknowledged or refused, across every retry.
  readonly startedAt: number;
  readonly ms: number;
  readonly calls: number;
  readonly staleHeads: number;
  readonly lostAnswers: number;
  // `landed`, or the code of the refusal that ended it.
  readonly outcome: string;
  readonly id?: string;
  readonly version?: number;
}

export interface ProcessResult {
  readonly process: number;
  readonly incarnation: number;
  readonly samples: LandingSample[];
  // Signatures over head records: one per round a landing reached signing,
  // so more than one per landing call means a landing started over.
  readonly signatures: number;
  readonly landCalls: number;
  readonly lostAnswers: number;
  readonly callMs: number[];
}

// A journal line: an attempt started on a base, or acknowledged.
type JournalLine =
  | { readonly start: string; readonly base: string | null }
  | { readonly ack: string; readonly id: string; readonly version: number };

export function journalPath(config: Config, process: number): string {
  return join(config.journalDir, `journal-${process}.jsonl`);
}

// In the gates scenario the gatekeeper writes this file once the victim's
// revocation has been acknowledged. The victim, agent 0 of process 0, waits
// for it halfway through its landings, so every landing it starts after
// that comes after the acknowledgment and must be refused.
export function victimRevokedPath(config: Config): string {
  return join(config.journalDir, 'victim-revoked');
}

async function waitForFile(path: string): Promise<void> {
  for (let i = 0; !existsSync(path); i++) {
    if (i > 30_000) throw new Error(`${path} did not appear within 60 s`);
    await Bun.sleep(2);
  }
}

export function readJournal(path: string): JournalLine[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as JournalLine);
}

/**
 * Runs one service process's agents to the end and returns what each
 * landing took. A restarted process (`incarnation` > 0) first retries every
 * attempt its journal shows started and not acknowledged, then lands what
 * is left of each agent's quota.
 */
export async function runProcess(
  config: Config,
  index: number,
  incarnation: number,
  backend: object = openBackend(config.backend)
): Promise<ProcessResult> {
  await ready();
  const service = identity(config.service);
  let signatures = 0;
  const signer: ServiceSigner = {
    did: service.did,
    sign: (message) => {
      signatures += 1;
      return service.sign(message);
    },
  };
  const counter = { lost: 0 };
  const authority = await Authority.open({
    backend: losing(backend, config.lose, counter) as Parameters<
      typeof Authority.open
    >[0]['backend'],
    signer,
  });
  const journal = journalPath(config, index);
  const write = (line: JournalLine) =>
    appendFileSync(journal, `${JSON.stringify(line)}\n`);
  const lines = readJournal(journal);
  const acked = new Set(
    lines.flatMap((line) => ('ack' in line ? [line.ack] : []))
  );
  // The base each unacknowledged attempt last asked for: if that call
  // landed before the process died, asking again for exactly it returns the
  // record, and any other base would be refused as `attempt_reused`.
  const started = new Map<string, string | null>();
  for (const line of lines) {
    if ('start' in line) started.set(line.start, line.base);
  }

  const samples: LandingSample[] = [];
  const callMs: number[] = [];
  let landCalls = 0;
  const signaturesBefore = signatures;

  await Promise.all(
    Array.from({ length: config.agents }, async (_, a) => {
      const key = agentKey(index, a);
      const who = identity(config.agentSeeds[key] ?? '');
      const { tenant, view } = placement(config, index, a);
      const grants = [
        { repo: REPO, scopes: ['integrate' as const], paths: ['**'] },
      ];
      const request = {
        service: authority.did,
        tenant,
        principal: who.did,
        subject: who.did,
        kind: 'worker' as const,
        grants,
      };
      const { token } = await authority.issue(
        request,
        proveIssue(who, request)
      );
      const action = {
        scope: 'integrate' as const,
        tenant,
        repo: REPO,
        paths: ['**'],
      };
      let authorization: Authorization | undefined;
      try {
        authorization = await authority.authorize(
          token,
          action,
          proveAction(who, token, action)
        );
      } catch (error) {
        if (!(error instanceof AuthorityError)) throw error;
      }
      const attempts = Array.from(
        { length: config.landings },
        (_, i) => `${key}-${i}`
      );
      const victim = config.scenario === 'gates' && key === agentKey(0, 0);
      for (const [i, attempt] of attempts.entries()) {
        if (victim && i === Math.ceil(config.landings / 2)) {
          await waitForFile(victimRevokedPath(config));
        }
        if (acked.has(attempt)) continue;
        if (authorization === undefined) {
          samples.push({
            agent: key,
            tenant,
            view,
            attempt,
            startedAt: Date.now(),
            ms: 0,
            calls: 0,
            staleHeads: 0,
            lostAnswers: 0,
            outcome: 'revoked',
          });
          continue;
        }
        samples.push(
          await landOnce(
            authority,
            authorization,
            { agent: key, tenant, view, attempt },
            started.get(attempt),
            write,
            callMs,
            () => {
              landCalls += 1;
            }
          )
        );
      }
    })
  );
  return {
    process: index,
    incarnation,
    samples,
    signatures: signatures - signaturesBefore,
    landCalls,
    lostAnswers: counter.lost,
    callMs,
  };
}

// Lands one attempt, retrying a lost answer with the same request and a
// stale head on the new head, and stops at any other refusal.
async function landOnce(
  authority: Authority,
  authorization: Authorization,
  where: {
    readonly agent: string;
    readonly tenant: string;
    readonly view: string;
    readonly attempt: string;
  },
  resumedBase: string | null | undefined,
  write: (line: JournalLine) => void,
  callMs: number[],
  counted: () => void
): Promise<LandingSample> {
  const startedAt = Date.now();
  const t0 = performance.now();
  let calls = 0;
  let staleHeads = 0;
  let lostAnswers = 0;
  let base: string | null | undefined = resumedBase;
  for (;;) {
    if (base === undefined) {
      base = (await authority.head(where.tenant, REPO, where.view))?.id ?? null;
    }
    write({ start: where.attempt, base });
    calls += 1;
    counted();
    const c0 = performance.now();
    try {
      const record = await authority.land(authorization, {
        view: where.view,
        attempt: where.attempt,
        base,
        revision: where.attempt,
        changedPaths: ['src/a.ts'],
      });
      callMs.push(performance.now() - c0);
      write({ ack: where.attempt, id: record.id, version: record.version });
      return {
        ...where,
        startedAt,
        ms: performance.now() - t0,
        calls,
        staleHeads,
        lostAnswers,
        outcome: 'landed',
        id: record.id,
        version: record.version,
      };
    } catch (error) {
      callMs.push(performance.now() - c0);
      if (error instanceof AuthorityError) {
        if (error.code === 'stale_head') {
          staleHeads += 1;
          base = undefined;
          continue;
        }
        return {
          ...where,
          startedAt,
          ms: performance.now() - t0,
          calls,
          staleHeads,
          lostAnswers,
          outcome: error.code,
        };
      }
      if (error instanceof Error && error.message === 'connection lost') {
        // Ask for exactly the same landing again; it returns the record if
        // the lost create had written it.
        lostAnswers += 1;
        continue;
      }
      throw error;
    }
  }
}
