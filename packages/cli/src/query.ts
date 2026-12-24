import type { Client, Release } from '@thaddeus.run/client';
import { Workspace } from '@thaddeus.run/fs';
import { HeuristicExtractor, SymbolGraph } from '@thaddeus.run/graph';
import { type Op, verifyHeadSnapshot } from '@thaddeus.run/log';
import { FileBackend, MemoryBackend } from '@thaddeus.run/persist';
import { Platform, type Repo } from '@thaddeus.run/platform';
import { ProvenanceLog } from '@thaddeus.run/provenance';
import { CodeDB } from '@thaddeus.run/query';
import { type Backend, scoped } from '@thaddeus.run/store';
import { trustMark } from '@thaddeus.run/trust';
import { parseArgs } from 'node:util';

import { loadIdentity } from './identity';
import { CliError, usageError } from './json';
import type { CliEnv } from './run';
import {
  type Config,
  findRoot,
  loadConfig,
  storePath,
  viewOf,
} from './workcopy';

interface QueryContext {
  readonly db: CodeDB;
  readonly graph: SymbolGraph;
  readonly provenance: ProvenanceLog;
  readonly ops: readonly Op[];
  readonly reachable: ReadonlySet<string>;
}

interface QueryOp {
  readonly id: string;
  readonly path: string;
  readonly at: string;
  readonly author: string;
  readonly lamport: number;
  readonly kind: 'write' | 'delete';
}

const QUERY_USAGE =
  'usage: thaddeus query <why|touched-since|by|callers|references> ...';

/** Where a query writes: text lines, or one JSON value with --json. */
export interface QueryIo {
  readonly json: boolean;
  readonly out: (line: string) => void;
  readonly emit: (value: unknown) => void;
}

// The working copy's durable metadata shares the same per-repo namespace as
// Platform.openDurable, so query can join code, history, and provenance offline.
function repoScope(root: string, cfg: Config): Backend {
  return scoped(new FileBackend(storePath(root, cfg)), `repo/${cfg.repo}/`);
}

async function openLocal(root: string, cfg: Config): Promise<Repo> {
  return new Platform().openDurable(
    cfg.repo,
    new FileBackend(storePath(root, cfg))
  );
}

// Return only ops reachable from the current branch, newest-first. A working
// copy can cache other branches and inspect views in the same durable log; they
// must not leak into a query whose scope is the branch the user is standing on.
function opsOnView(repo: Repo, view: string): Op[] {
  const all = repo.log.ops();
  const byId = new Map(all.map((op) => [op.id, op]));
  const seen = new Set<string>();
  const stack = [...repo.log.heads(view)];
  while (stack.length > 0) {
    const id = stack.pop();
    if (id === undefined || seen.has(id)) {
      continue;
    }
    seen.add(id);
    const op = byId.get(id);
    if (op !== undefined) {
      stack.push(...op.parents);
    }
  }
  return all
    .filter((op) => seen.has(op.id))
    .sort((a, b) =>
      a.lamport !== b.lamport ? b.lamport - a.lamport : a.id < b.id ? 1 : -1
    );
}

// Build the live CodeDB over the current committed view. Workspace.open forks
// only an in-memory view in this short-lived process: it never persists, pulls,
// commits, or overlays dirty files from disk.
async function openQueryContext(env: CliEnv): Promise<QueryContext> {
  const root = findRoot(env.cwd);
  if (root === undefined) {
    throw new CliError(
      'not_a_working_copy',
      "not a thaddeus working copy — run 'thaddeus clone' first",
      { exit: 2 }
    );
  }
  const cfg = loadConfig(root);
  const view = viewOf(cfg);
  const identity = loadIdentity(env.home);
  const local = await openLocal(root, cfg);
  const provenance = await ProvenanceLog.load(
    local.store,
    repoScope(root, cfg)
  );
  const workspace = Workspace.open(local.log, local.store, {
    source: view,
    reader: identity,
    name: 'query',
  });
  const graph = SymbolGraph.over(workspace, {
    extractor: new HeuristicExtractor(),
  });
  const ops = opsOnView(local, view);
  return {
    db: CodeDB.over({ graph, log: local.log, provenance }),
    graph,
    provenance,
    ops,
    reachable: new Set(ops.map((op) => op.id)),
  };
}

function queryOp(op: Op): QueryOp {
  return {
    id: op.id,
    path: op.path,
    at: op.at,
    author: op.author,
    lamport: op.lamport,
    kind: op.payload === null ? 'delete' : 'write',
  };
}

function outputOps(ops: readonly Op[], io: QueryIo): void {
  const { out } = io;
  if (io.json) {
    io.emit(ops.map(queryOp));
    return;
  }
  if (ops.length === 0) {
    out('no matches');
    return;
  }
  for (const op of ops) {
    out(
      `${op.id.slice(0, 10)}  ${op.at}  ${op.path}  by ${op.author}${
        op.payload === null ? '  (delete)' : ''
      }`
    );
  }
}

// Keep each remote branch in memory for one command. Importing newer signed
// heads into the checkout could advance its local branch on the next open.
export class RemoteHistory {
  readonly #branches = new Map<string, Repo>();

  constructor(
    private readonly client: Client,
    private readonly local: Repo
  ) {}

  async branch(view: string): Promise<Repo> {
    const cached = this.#branches.get(view);
    if (cached !== undefined) return cached;
    const { repo } = await this.client.clone(
      this.local.name,
      new MemoryBackend(),
      view,
      {
        expectedOwner: this.local.headRecords.owner,
      }
    );
    this.#branches.set(view, repo);
    return repo;
  }

  async release(tag: string): Promise<{ repo: Repo; release: Release }> {
    const release = await this.client.getRelease(this.local.name, tag);
    const { view } = release;
    const repo = await this.branch(view);
    // The release signer can be a delegate. Bind the tag to an owner-signed
    // revision and require exactly its operations, already verified by clone.
    const heads = new Set(release.heads);
    const revision = repo.headRecords
      .history(view)
      .find(
        (record) =>
          record.heads.length === heads.size &&
          record.heads.every((id) => heads.has(id))
      );
    const invalid = new CliError(
      'invalid_record',
      `release ${tag} does not match signed history`
    );
    if (revision === undefined) throw invalid;
    const ops = release.commits.map((id) => {
      const op = repo.log.get(id);
      if (op === undefined) throw invalid;
      return op;
    });
    if (!verifyHeadSnapshot(revision, ops, { opsVerified: true }).ok)
      throw invalid;
    return { repo, release };
  }

  // Check and remember signed chains only after all requested names resolve.
  pin(root: string, cfg: Config): Promise<void> {
    return this.client.pinInspection(
      this.local,
      new FileBackend(storePath(root, cfg)),
      this.#branches
    );
  }
}

// A signed branch retains old heads. Later operations can still name one
// of them as a parent, but a first child has no parents outside the tag.
export function outputNext(repo: Repo, release: Release, io: QueryIo): void {
  const commits = new Set(release.commits);
  const heads = new Set(release.heads);
  const children = opsOnView(repo, release.view).filter((op) => {
    if (commits.has(op.id)) return false;
    if (heads.size === 0) return op.parents.length === 0;
    return (
      op.parents.some((id) => heads.has(id)) &&
      op.parents.every((id) => commits.has(id))
    );
  });
  outputOps(children, io);
}

// A usage failure for a time bound that is not an ISO-8601 instant.
function checkInstant(label: string, value: string | undefined): void {
  if (value !== undefined && Number.isNaN(Date.parse(value))) {
    throw usageError(`invalid ${label}: ${value}`);
  }
}

function scopedNewest(context: QueryContext, ops: readonly Op[]): Op[] {
  const rank = new Map(context.ops.map((op, index) => [op.id, index]));
  return ops
    .filter((op) => context.reachable.has(op.id))
    .sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));
}

async function whyQuery(
  args: readonly string[],
  env: CliEnv,
  io: QueryIo
): Promise<number> {
  const { out } = io;
  const { positionals } = parseArgs({
    args: [...args],
    options: {},
    allowPositionals: true,
  });
  const prefix = positionals[0];
  if (prefix === undefined || positionals.length !== 1) {
    throw usageError('usage: thaddeus query why <op> [--json]');
  }
  const context = await openQueryContext(env);
  const matches = context.ops.filter((op) => op.id.startsWith(prefix));
  if (matches.length === 0) {
    throw new CliError('not_found', `no op matching ${prefix}`);
  }
  if (matches.length > 1) {
    throw new CliError(
      'ambiguous',
      `ambiguous op prefix ${prefix} (${matches.length} matches)`,
      { exit: 2 }
    );
  }
  const answer = context.db.why(matches[0].id);
  const op = answer.op;
  if (op === null) {
    throw new CliError('not_found', `no op matching ${prefix}`);
  }
  const records = answer.why.map((record) => ({
    status: context.provenance.status(record),
    actor: record.actor,
    actor_kind: record.actor_kind,
    intent: record.intent,
    reasoning: record.reasoning,
    task: record.task,
  }));
  if (io.json) {
    io.emit({
      op: queryOp(op),
      verified: answer.verified,
      records,
    });
    return 0;
  }
  out(`op ${op.id.slice(0, 10)}  ${op.at}  ${op.path}  by ${op.author}`);
  if (records.length === 0) {
    out('  (no why recorded)');
    return 0;
  }
  for (const record of records) {
    out(`  ${trustMark(record.status)} ${record.actor_kind}: ${record.intent}`);
    if (record.reasoning.length > 0 && record.reasoning !== record.intent) {
      out(`    reasoning: ${record.reasoning}`);
    }
    if (record.task !== null) {
      out(`    task: ${record.task}`);
    }
  }
  return 0;
}

async function touchedSinceQuery(
  args: readonly string[],
  env: CliEnv,
  io: QueryIo
): Promise<number> {
  const { positionals } = parseArgs({
    args: [...args],
    options: {},
    allowPositionals: true,
  });
  const at = positionals[0];
  if (at === undefined || positionals.length !== 1) {
    throw usageError('usage: thaddeus query touched-since <ISO> [--json]');
  }
  checkInstant('timestamp', at);
  const context = await openQueryContext(env);
  outputOps(scopedNewest(context, context.db.touchedSince(at)), io);
  return 0;
}

async function byQuery(
  args: readonly string[],
  env: CliEnv,
  io: QueryIo
): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    options: {
      since: { type: 'string' },
      until: { type: 'string' },
    },
    allowPositionals: true,
  });
  const did = positionals[0];
  if (did === undefined || positionals.length !== 1) {
    throw usageError(
      'usage: thaddeus query by <did> [--since <ISO>] [--until <ISO>] [--json]'
    );
  }
  checkInstant('--since', values.since);
  checkInstant('--until', values.until);
  const context = await openQueryContext(env);
  const matches = context.db.by(did, {
    from: values.since,
    to: values.until,
  });
  outputOps(scopedNewest(context, matches), io);
  return 0;
}

// Resolve a live symbol by current name first, then by full id or a unique id
// prefix. This mirrors `history` and lets callers consume ids printed as JSON.
async function resolveSymbol(
  graph: SymbolGraph,
  value: string
): Promise<string> {
  const named = await graph.resolve(value);
  if (named !== null) {
    return named;
  }
  const matches = (await graph.symbols()).filter((symbol) =>
    symbol.id.startsWith(value)
  );
  if (matches.length === 0) {
    throw new CliError('not_found', `no symbol matching ${value}`);
  }
  if (matches.length > 1) {
    throw new CliError(
      'ambiguous',
      `ambiguous symbol prefix ${value} (${matches.length} matches)`,
      { exit: 2 }
    );
  }
  return matches[0].id;
}

async function callersQuery(
  args: readonly string[],
  env: CliEnv,
  io: QueryIo
): Promise<number> {
  const { out } = io;
  const { positionals } = parseArgs({
    args: [...args],
    options: {},
    allowPositionals: true,
  });
  const value = positionals[0];
  if (value === undefined || positionals.length !== 1) {
    throw usageError('usage: thaddeus query callers <symbol> [--json]');
  }
  const context = await openQueryContext(env);
  const resolved = await resolveSymbol(context.graph, value);
  const callers = await context.db.callers(resolved);
  if (io.json) {
    io.emit(callers);
    return 0;
  }
  if (callers.length === 0) {
    out('no callers');
    return 0;
  }
  for (const caller of callers) {
    const definition = caller.definition;
    out(
      definition === null
        ? `${caller.symbol.id.slice(0, 10)}  [${caller.symbol.kind}]  (definition unavailable)`
        : `${definition.name}  ${definition.path}:${definition.line}  [${caller.symbol.kind}]  ${caller.symbol.id.slice(0, 10)}`
    );
  }
  return 0;
}

async function referencesQuery(
  args: readonly string[],
  env: CliEnv,
  io: QueryIo
): Promise<number> {
  const { out } = io;
  const { positionals } = parseArgs({
    args: [...args],
    options: {},
    allowPositionals: true,
  });
  const name = positionals[0];
  if (name === undefined || positionals.length !== 1) {
    throw usageError('usage: thaddeus query references <name> [--json]');
  }
  const context = await openQueryContext(env);
  if ((await context.graph.resolve(name)) === null) {
    throw new CliError('not_found', `no symbol named ${name}`);
  }
  const references = await context.db.references(name);
  if (io.json) {
    io.emit(references);
    return 0;
  }
  if (references.length === 0) {
    out('no references');
    return 0;
  }
  for (const reference of references) {
    out(`${reference.path}:${reference.line}`);
  }
  return 0;
}

// Execute one query subcommand. Every branch is read-only and works from the
// local durable clone without a server round trip.
export async function runQuery(
  args: readonly string[],
  env: CliEnv,
  io: QueryIo
): Promise<number> {
  const [query, ...rest] = args;
  switch (query) {
    case 'why':
      return whyQuery(rest, env, io);
    case 'touched-since':
      return touchedSinceQuery(rest, env, io);
    case 'by':
      return byQuery(rest, env, io);
    case 'callers':
      return callersQuery(rest, env, io);
    case 'references':
      return referencesQuery(rest, env, io);
    default:
      throw usageError(QUERY_USAGE);
  }
}
