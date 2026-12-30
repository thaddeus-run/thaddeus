import {
  DEFAULT_ROLLING_WINDOW_MS,
  MAX_ROLLING_WINDOW_MS,
  MIN_ROLLING_WINDOW_MS,
  parseUtcTimestamp,
  signDelegation,
  SPEND_UNIT,
} from '@thaddeus.run/agent';
import {
  type AttestationSummary,
  Client,
  type LandOutcome,
  reachablePids,
  type Release,
  type ReleaseArtifact,
  type RepoPolicyRecord,
  reshareObjects,
  revokeObjects,
} from '@thaddeus.run/client';
import { Workspace } from '@thaddeus.run/fs';
import {
  HeuristicExtractor,
  type Locator,
  locatorKey,
  SymbolGraph,
  SymbolOpLog,
} from '@thaddeus.run/graph';
import { type Identity, PublicIdentity } from '@thaddeus.run/identity';
import type { Conflict, Op } from '@thaddeus.run/log';
import {
  CredentialError,
  CredentialFile,
  credentialKey,
  serveMcp,
  Tools,
} from '@thaddeus.run/mcp';
import {
  compareInventories,
  copyBackend,
  FileBackend,
  inventoriesMatch,
  type Inventory,
  inventoryBackend,
  parseInventory,
  S3Backend,
  serializeInventory,
} from '@thaddeus.run/persist';
import { Platform, type Repo, signRelease } from '@thaddeus.run/platform';
import { type Provenance, ProvenanceLog } from '@thaddeus.run/provenance';
import {
  type AttestationSigner,
  type ContributionClaim,
  decodeReputationArchive,
  encodeReputationArchive,
  type ReputationArchive,
  signClaim,
} from '@thaddeus.run/reputation';
import {
  type ReviewerCapability,
  reviewerCapabilityId,
  ReviewLog,
  reviewScopeMatches,
  signReviewerCapability,
  signReviewRevocation,
  signScopedVeto,
  signVetoWithdrawal,
  verifyVeto,
  vetoId,
  VetoLog,
} from '@thaddeus.run/review';
import {
  DEFAULT_ATTESTATION_RATE_LIMIT,
  DEFAULT_MAX_FIELD_BYTES,
  DEFAULT_MAX_PAGE_RESPONSE_BYTES,
  DEFAULT_MAX_REPUTATION_ARCHIVE_BYTES,
  DEFAULT_MAX_REPUTATION_CONTRIBUTIONS,
  DEFAULT_MAX_REQUEST_BODY_BYTES,
  DEFAULT_PAGE_SIZE,
  DEFAULT_PAGINATION_CURSOR_CAPACITY,
  DEFAULT_PAGINATION_CURSOR_TTL_MS,
  DEFAULT_QUOTAS,
  DEFAULT_REPLAY_NONCE_CAPACITY,
  DEFAULT_REPO_CACHE_BYTES,
  guardNode,
  MAX_ATTESTATION_RATE_LIMIT,
  MAX_PAGE_SIZE,
  MAX_REPLAY_NONCE_CAPACITY,
  type NodeGuard,
  NodeRefusedError,
  REQUEST_SKEW_MS,
  resolveLimits,
  resolveQuotas,
} from '@thaddeus.run/server';
import { type Backend, publicIdentity, scoped } from '@thaddeus.run/store';
import { checked, trustMark } from '@thaddeus.run/trust';
import type { EventKind } from '@thaddeus.run/watch';
import { WORKSPACE_ID, WorkspaceClient } from '@thaddeus.run/workspace';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from 'node:path';
import { parseArgs } from 'node:util';

import { parseCliActorKind } from './actor-kind';
import { createAwsKmsAttestationSigner } from './aws-kms';
import {
  HOSTED_SERVER,
  isReleaseChannel,
  isServerUrl,
  loadCliConfig,
  noServerHint,
  saveCliConfig,
} from './config';
import { type FileDiff, fileDiff, isBinary } from './diff';
import { runFolder } from './folder';
import { runGit } from './git';
import { HELP, USAGE } from './help';
import { runHub } from './hub';
import { IdentityMissingError, initIdentity, loadIdentity } from './identity';
import {
  CliError,
  errorBody,
  errorEnvelope,
  printCliErrorText,
  printJson,
  usageError,
  wantsJson,
  withoutJsonFlag,
} from './json';
import { runPortable } from './portable';
import { outputNext, RemoteHistory, runQuery } from './query';
import { runRecovery } from './recovery';
import { InitConflictError, initRepository } from './repo-init';
import {
  checkS3Store,
  openS3Backend,
  openStore,
  type S3Flags,
} from './s3-store';
import { formatRepoCacheEvent, type RunningServer, startServer } from './serve';
import { runTriage, systemTriageDeps } from './triage';
import { channelOf, runUpdate, type UpdateResult } from './update';
import { VERSION } from './version';
import {
  formatSemanticEvent,
  parseWatchInterval,
  watchRemote,
  type WatchSleep,
} from './watch';
import {
  baseSnapshot,
  type Config,
  diffWorkingTree,
  equalBytes,
  findRoot,
  listWorkingFiles,
  loadConfig,
  materializeToDisk,
  safeTarget,
  saveConfig,
  storePath,
  viewOf,
} from './workcopy';

export interface CliEnv {
  cwd: string;
  home: string;
  // FetchLike matches the server's fetch(req: Request) shape, keeping it
  // structurally compatible with both the injected server handler and global
  // fetch (which also accepts Request). NOT `typeof fetch` to avoid the
  // overloaded global type mismatch with createServer(...).fetch.
  fetchImpl?: (req: Request) => Promise<Response>;
  out?: (line: string) => void;
  err?: (line: string) => void;
  signal?: AbortSignal;
  sleep?: WatchSleep;
  stdin?: () => Promise<string>;
  // Standard input as a stream, for `mcp`, which answers one line at a time;
  // process.stdin unless given.
  input?: AsyncIterable<Uint8Array | string>;
  // Asks one question on the terminal and returns the line typed, for
  // confirmations. bin.ts injects it; without it a prompt reads stdin.
  ask?: (question: string) => Promise<string>;
  // The running executable `thaddeus update` replaces; tests point it at a
  // throwaway file. Defaults to process.execPath.
  execPath?: string;
}

// The message every working-copy command prints outside a working copy.
const NOT_A_WORKING_COPY =
  "not a thaddeus working copy — run 'thaddeus init <name>' or 'thaddeus clone' first";

// The working copy's root above `cwd`, or a `not_a_working_copy` failure
// (exit 2) carrying the command's usual message.
function requireRoot(
  cwd: string,
  message: string = NOT_A_WORKING_COPY,
  stream: 'stdout' | 'stderr' = 'stdout'
): string {
  const root = findRoot(cwd);
  if (root === undefined) {
    throw new CliError('not_a_working_copy', message, { exit: 2, stream });
  }
  return root;
}

/**
 * What one run of the CLI writes to: `out` for text a person reads (stdout,
 * or stderr in JSON mode), `err` for diagnostics, and `emit` for the JSON
 * value (or JSON Lines) that is the only thing on stdout in JSON mode.
 */
interface Io {
  readonly json: boolean;
  readonly stdout: (line: string) => void;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly emit: (value: unknown) => void;
}

// Take expectations from the saved answer, including its workspace and
// revision. A retry never refreshes them behind the caller's back.
async function structuredCommand(
  command: string,
  args: string[],
  env: CliEnv,
  io: Io
): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      credential: { type: 'string' },
      at: { type: 'string' },
      retry: { type: 'string' },
      declaration: { type: 'boolean' },
    },
  });
  const [name, value] = positionals;
  if (
    !values.credential ||
    name === '' ||
    value === '' ||
    positionals.length !== 2
  )
    throw usageError(HELP[command]);
  const tools = new Tools(
    new CredentialFile(resolve(env.cwd, values.credential)),
    env.fetchImpl
  );
  if (command === 'edit-targets') {
    const result = await tools.run('edit-targets', {
      workspace: name,
      path: value,
    });
    if (!result.ok)
      throw new CliError(result.error.code, result.error.message, result.error);
    io.emit(result.value);
    return 0;
  }
  if (
    !values.at ||
    !values.retry ||
    (command === 'rename' && values.declaration === true)
  )
    throw usageError(HELP[command]);
  const saved: unknown = JSON.parse(
    readFileSync(resolve(env.cwd, values.at), 'utf8')
  );
  if (
    saved === null ||
    typeof saved !== 'object' ||
    !('workspace' in saved) ||
    !('at' in saved) ||
    !('state' in saved) ||
    saved.state !== 'ready' ||
    !('file' in saved) ||
    saved.file === null ||
    typeof saved.file !== 'object' ||
    !('symbols' in saved.file) ||
    !Array.isArray(saved.file.symbols)
  )
    throw usageError('pass a ready edit-targets answer in --at');
  // Overload signatures and the implementation share a target. Only
  // the implementation's hash can guard a function replacement.
  type Row = {
    id: string | null;
    locator: Locator;
    declaration: string | null;
    ambiguous: boolean;
    unverified: boolean;
    implementation: boolean;
  };
  const rows: Row[] = saved.file.symbols;
  const matches = rows.filter(
    (s) =>
      (s?.id === name || s?.locator?.name === name) &&
      (command === 'rename' || s.implementation)
  );
  const [symbol] = matches;
  if (
    typeof symbol?.id !== 'string' ||
    matches.some(
      (s) =>
        s.ambiguous !== false ||
        s.unverified !== false ||
        s.id !== symbol.id ||
        locatorKey(s.locator) !== locatorKey(symbol.locator)
    ) ||
    (command !== 'rename' && matches.length !== 1)
  )
    throw new CliError(
      'ambiguous_reference',
      'select one verified symbol by name or full id'
    );
  const target = symbol.id;
  const locator = symbol.locator;
  const step =
    command === 'rename'
      ? { kind: 'rename-symbol', target, expect: { locator }, to: value }
      : {
          kind: 'edit-function',
          target,
          expect: { locator, declaration: symbol.declaration },
          part: values.declaration === true ? 'declaration' : 'body',
          text: readFileSync(resolve(env.cwd, value), 'utf8'),
        };
  const result = await tools.run('patch', {
    workspace: saved.workspace,
    retry: values.retry,
    observed: saved.at,
    steps: [step],
  });
  if (!result.ok)
    throw new CliError(result.error.code, result.error.message, result.error);
  io.emit(result.value);
  return 0;
}

// Read-only remote view inspection is cached under the land/ internal prefix
// so it can never masquerade as a real branch or clobber one in a shared store.
function inspectViewName(view: string): string {
  return `land/inspect/${encodeURIComponent(view)}`;
}

// Re-open the durable repo for a working copy — over its own store, or the
// shared one a `workspace` points at.
async function openLocal(root: string, cfg: Config): Promise<Repo> {
  return new Platform().openDurable(
    cfg.repo,
    new FileBackend(storePath(root, cfg))
  );
}

// The working copy's per-repo backend scope — the same `repo/<name>/` namespace
// openDurable uses — so a ProvenanceLog reads/writes the "why" alongside the code.
function repoScope(root: string, cfg: Config): Backend {
  return scoped(new FileBackend(storePath(root, cfg)), `repo/${cfg.repo}/`);
}

// Replay signed review events against the working copy's pinned owner for offline use.
async function localReviews(
  root: string,
  cfg: Config,
  repo: Repo
): Promise<ReviewLog> {
  const owner = repo.headRecords.owner;
  if (owner === undefined)
    throw new Error('repository owner is not pinned; pull first');
  return ReviewLog.load(repoScope(root, cfg), cfg.repo, owner);
}

// History signatures and the pinned owner determine authority; server labels do not.
async function syncReviews(
  client: Client,
  cfg: Config,
  reviews: ReviewLog
): Promise<void> {
  for (const entry of await client.reviewHistory(cfg.repo)) {
    if ('kind' in entry.record) await reviews.import(entry.record);
  }
}

// A confirmed server mutation stays successful even if local persistence or the
// history read fails. Save its signed evidence first so offline state can advance.
// Returns the warnings it printed, for a JSON result's `warnings`.
async function cacheReviewMutation(
  client: Client,
  cfg: Config,
  reviews: ReviewLog,
  save: () => Promise<void>,
  out: (line: string) => void
): Promise<string[]> {
  const warnings: string[] = [];
  try {
    await save();
  } catch (error) {
    warnings.push(
      `warning: server accepted the review change, but its local record could not be saved: ${error instanceof Error ? error.message : String(error)}; run thaddeus pull to refresh`
    );
  }
  try {
    await syncReviews(client, cfg, reviews);
  } catch (error) {
    warnings.push(
      `warning: server accepted the review change, but history refresh failed: ${error instanceof Error ? error.message : String(error)}; run thaddeus pull to refresh`
    );
  }
  for (const warning of warnings) out(warning);
  return warnings;
}

// The one op a prefix names: `not_found` (exit 1) when none matches and
// `ambiguous` (exit 2) when several do, with the messages log users know.
function singleOp(matches: readonly Op[], prefix: string): Op {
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
  return matches[0];
}

async function readableSnapshot(
  repo: Repo,
  view: string,
  identity: Identity,
  refreshed?: Repo['store']
): Promise<{ snap: Map<string, Uint8Array>; skipped: string[] }> {
  const skipped: string[] = [];
  const snap = await baseSnapshot(
    repo,
    view,
    identity,
    (p) => skipped.push(p),
    refreshed
  );
  skipped.sort();
  return { snap, skipped };
}

// Fetches a remote branch into an internal read-only inspect view and returns
// that view's name; a branch the server does not have is `not_found`.
async function fetchInspectView(opts: {
  client: Client;
  repoName: string;
  local: Repo;
  backend: Backend;
  remoteView: string;
  views?: Record<string, string[]>;
}): Promise<string> {
  const views =
    opts.views ?? (await opts.client.listViews(opts.repoName, opts.local));
  if (views[opts.remoteView] === undefined) {
    throw new CliError(
      'not_found',
      `no branch ${opts.remoteView} — create it with 'thaddeus branch ${opts.remoteView}'`
    );
  }
  const localView = inspectViewName(opts.remoteView);
  await opts.client.pull(
    opts.repoName,
    opts.local,
    opts.backend,
    opts.remoteView,
    localView
  );
  return localView;
}

async function dropInspectViews(
  repo: Repo,
  views: Iterable<string>
): Promise<void> {
  for (const view of new Set(views)) {
    if (view.startsWith('land/inspect/')) {
      await repo.log.dropView(view);
    }
  }
}

// Keep the familiar /h label only for grants that actually use an hour.
function grantRate(
  grant: Pick<
    ReturnType<typeof signDelegation>,
    'maxChangesPerHour' | 'rollingWindowMs'
  >
): string {
  const count = grant.maxChangesPerHour;
  if (count == null) return '';
  const ms = grant.rollingWindowMs ?? DEFAULT_ROLLING_WINDOW_MS;
  return `, ${count}/${ms === DEFAULT_ROLLING_WINDOW_MS ? 'h' : ms + 'ms'}`;
}

function csv(value: string | undefined): string[] {
  return value === undefined
    ? []
    : value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
}

function defaultRepoPolicy(): RepoPolicyRecord {
  return {
    version: 1,
    restrictPaths: [],
    standingQueries: [],
    requireVerifiedProvenance: false,
    requirePassingChecks: null,
    release: { creators: 'owner', allow: [] },
  };
}

function policyIsDefault(policy: RepoPolicyRecord): boolean {
  return (
    policy.restrictPaths.length === 0 &&
    policy.standingQueries.length === 0 &&
    policy.requireVerifiedProvenance !== true &&
    policy.requirePassingChecks === null &&
    policy.release.creators === 'owner' &&
    policy.release.allow.length === 0
  );
}

function policyEquals(a: RepoPolicyRecord, b: RepoPolicyRecord): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function describePolicy(policy: RepoPolicyRecord): string[] {
  if (policyIsDefault(policy)) {
    return ['policy: default'];
  }
  const lines: string[] = ['policy:'];
  if (policy.requireVerifiedProvenance === true) {
    lines.push('  require verified provenance');
  }
  if (policy.requirePassingChecks !== null) {
    lines.push(
      `  require checks: ${policy.requirePassingChecks.checkerKinds.join(', ')}`
    );
  }
  for (const spec of policy.restrictPaths) {
    lines.push(
      `  restrict paths: ${spec.protect.join(', ')} (allow ${
        spec.allow.length > 0 ? spec.allow.join(', ') : '(none)'
      })`
    );
  }
  for (const spec of policy.standingQueries) {
    if (spec.kind === 'forbidDeletes') {
      lines.push('  standing query: forbid deletes');
    } else {
      lines.push(`  standing query: forbid paths ${spec.paths.join(', ')}`);
    }
  }
  if (policy.release.creators !== 'owner' || policy.release.allow.length > 0) {
    lines.push(
      `  release creators: ${policy.release.creators}${
        policy.release.allow.length > 0
          ? ` (${policy.release.allow.join(', ')})`
          : ''
      }`
    );
  }
  return lines;
}

// A policy read or write the server refused, worded as `policy set` always
// has, keeping the refusal's code and status.
function policyNotSet(error: unknown): CliError {
  const body = errorBody(error);
  return new CliError(body.code, `policy not set: ${body.message}`, {
    ...(body.status === undefined ? {} : { status: body.status }),
    ...(body.details === undefined ? {} : { details: body.details }),
  });
}

function releaseJson(release: Release): Record<string, unknown> {
  return {
    ...release,
    sig: Buffer.from(release.sig).toString('base64'),
  };
}

function parseArtifactUri(value: string): ReleaseArtifact | null {
  const hashMarker = ',sha256=';
  const hashAt = value.lastIndexOf(hashMarker);
  const nameEnd = value.indexOf('=');
  if (nameEnd <= 0 || hashAt <= nameEnd + 1) return null;
  const name = value.slice(0, nameEnd);
  const uri = value.slice(nameEnd + 1, hashAt);
  const sha256 = value.slice(hashAt + hashMarker.length);
  if (uri.length === 0 || !/^[0-9a-fA-F]{64}$/.test(sha256)) return null;
  return {
    name,
    uri,
    sha256: sha256.toLowerCase(),
    size: null,
    mediaType: null,
  };
}

function outRelease(release: Release, out: (line: string) => void): void {
  out(`tag: ${release.tag}`);
  out(`date: ${release.at}`);
  out(`signer: ${release.signed_by}`);
  out(`id: ${release.id}`);
  out(`view: ${release.view}`);
  out(`heads: ${release.heads.length}`);
  out(`commits: ${release.commits.length}`);
  out(`notes: ${release.notes ?? '(none)'}`);
  out(`artifacts: ${release.artifacts.length}`);
  for (const artifact of release.artifacts) {
    out(
      `  ${artifact.name}  ${artifact.size === null ? 'external' : `${artifact.size} bytes`}  ${artifact.sha256}  ${artifact.uri}`
    );
  }
}

function mergeHeads(
  a: readonly string[],
  b: readonly string[]
): readonly string[] {
  return [...new Set([...a, ...b])].sort();
}

function closureFromHeads(
  byId: ReadonlyMap<string, Op>,
  heads: readonly string[]
): Set<string> {
  const seen = new Set<string>();
  const stack = [...heads];
  while (stack.length > 0) {
    const id = stack.pop();
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    const op = byId.get(id);
    if (op !== undefined) stack.push(...op.parents);
  }
  return seen;
}

function isAncestor(
  byId: ReadonlyMap<string, Op>,
  maybeAncestor: string,
  id: string
): boolean {
  const seen = new Set<string>();
  const stack = [id];
  while (stack.length > 0) {
    const next = stack.pop();
    if (next === undefined || seen.has(next)) continue;
    if (next === maybeAncestor) return true;
    seen.add(next);
    const op = byId.get(next);
    if (op !== undefined) stack.push(...op.parents);
  }
  return false;
}

function conflictsForHeads(repo: Repo, heads: readonly string[]): Conflict[] {
  const byId = new Map(repo.log.ops().map((o) => [o.id, o]));
  const reachable = closureFromHeads(byId, heads);
  const ordered = repo.log.ops().filter((o) => reachable.has(o.id));
  const byPath = new Map<string, Op[]>();
  for (const op of ordered) {
    byPath.set(op.path, [...(byPath.get(op.path) ?? []), op]);
  }
  const out: Conflict[] = [];
  for (const [path, ops] of byPath) {
    const concurrent = ops
      .filter((a) =>
        ops.some(
          (b) =>
            a.id !== b.id &&
            !isAncestor(byId, a.id, b.id) &&
            !isAncestor(byId, b.id, a.id)
        )
      )
      .filter(
        (a, _i, kept) =>
          !kept.some((b) => a.id !== b.id && isAncestor(byId, a.id, b.id))
      );
    if (concurrent.length > 1) {
      const winner = concurrent.at(-1);
      if (winner !== undefined) {
        out.push({
          path,
          ops: concurrent.map((o) => o.id),
          winner: winner.id,
        });
      }
    }
  }
  return out;
}

function previewLand(
  repo: Repo,
  into: string,
  from: string
): {
  incoming: Op[];
  conflicts: ReturnType<Repo['conflicts']>;
} {
  const mergedHeads = mergeHeads(repo.log.heads(into), repo.log.heads(from));
  return {
    incoming: opsAhead(repo, repo.log.heads(into), from),
    conflicts: conflictsForHeads(repo, mergedHeads),
  };
}

function outConflicts(
  conflicts: ReturnType<Repo['conflicts']>,
  out: (line: string) => void
): void {
  for (const c of conflicts) {
    out(`conflict: ${c.path} (${c.ops.length} op(s), winner ${c.winner})`);
  }
}

// Delegates may upload operations but cannot sign shared authority. Normalize
// that expected handoff across push, land, and rename without hiding real
// errors: it fails with `owner_signature_required` (exit 1), naming the
// uploaded heads for the owner in its details.
async function landWithOwnerHandoff(
  request: Promise<LandOutcome>,
  heads: readonly string[],
  details: Readonly<Record<string, unknown>> = {}
): Promise<LandOutcome> {
  try {
    return await request;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code =
      error !== null && typeof error === 'object' && 'code' in error
        ? error.code
        : undefined;
    if (
      !message.includes('owner signature required') &&
      code !== 'owner_signature_required'
    ) {
      throw error;
    }
    throw new CliError(
      'owner_signature_required',
      `owner signature required to publish; uploaded head IDs: ${heads.join(', ')}`,
      { details: { heads: [...heads], ...details } }
    );
  }
}

// A land the server blocked, as a failure (exit 1). Its code is the server's
// reason code (conflict, vetoed, delegation_denied, policy_denied,
// nothing_to_land), or `not_landed` from a server older than those codes.
function notLanded(
  landed: LandOutcome,
  fallback: string,
  options: {
    suffix?: string;
    printConflicts?: boolean;
    details?: Readonly<Record<string, unknown>>;
  } = {}
): CliError {
  const reason = landed.reason ?? fallback;
  const line = `not landed: ${reason}${options.suffix ?? ''}`;
  const conflictLines: string[] = [];
  if (options.printConflicts === true) {
    outConflicts(landed.conflicts, (l) => conflictLines.push(l));
  }
  return new CliError(landed.code ?? 'not_landed', line, {
    details: {
      reason,
      conflicts: landed.conflicts,
      ...(landed.budgetCode === undefined
        ? {}
        : { budgetCode: landed.budgetCode }),
      ...(landed.checkpoint === undefined
        ? {}
        : { checkpoint: landed.checkpoint }),
      ...options.details,
    },
    text: [line, ...conflictLines],
  });
}

// The warnings for reputation attestations a land or release skipped. Text
// mode prints them on stderr; JSON mode also returns them in `warnings`.
function attestationWarnings(
  summary: AttestationSummary | undefined,
  err: (line: string) => void
): string[] {
  if (summary === undefined) return [];
  const warnings: string[] = [];
  for (const reason of [
    'rate_limited',
    'limiter_unavailable',
    'signer_unavailable',
  ] as const) {
    const count = summary.skipped[reason];
    if (count > 0) {
      warnings.push(
        `warning: ${count} reputation attestation(s) skipped: ${reason}`
      );
    }
  }
  for (const warning of warnings) err(warning);
  return warnings;
}

// Ops reachable from a view's heads, newest-first (descending lamport, id).
function opsOnView(repo: Repo, view: string): Op[] {
  const all = repo.log.ops();
  const byId = new Map(all.map((o) => [o.id, o]));
  const seen = new Set<string>();
  const stack = [...repo.log.heads(view)];
  while (stack.length > 0) {
    const id = stack.pop();
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    const op = byId.get(id);
    if (op !== undefined) stack.push(...op.parents);
  }
  return all
    .filter((o) => seen.has(o.id))
    .sort((x, y) =>
      x.lamport !== y.lamport ? y.lamport - x.lamport : x.id < y.id ? 1 : -1
    );
}

// The ops reachable from local `main` but not from `base` — i.e. every
// committed-but-unpublished op, newest-first. `push -m` annotates these when no
// new op was committed this invocation (so the why is never silently dropped).
function opsAhead(repo: Repo, base: readonly string[], view: string): Op[] {
  const byId = new Map(repo.log.ops().map((o) => [o.id, o]));
  const closure = (heads: readonly string[]): Set<string> => {
    const seen = new Set<string>();
    const stack = [...heads];
    while (stack.length > 0) {
      const id = stack.pop();
      if (id === undefined || seen.has(id)) continue;
      seen.add(id);
      const op = byId.get(id);
      if (op !== undefined) stack.push(...op.parents);
    }
    return seen;
  };
  const baseClosure = closure(base);
  return opsOnView(repo, view).filter((o) => !baseClosure.has(o.id));
}

// How many ops are reachable from local `main` but not from `base` (the last
// synced server heads) — i.e. committed-but-unpublished.
function headsAhead(repo: Repo, base: readonly string[], view: string): number {
  const all = repo.log.ops();
  const byId = new Map(all.map((o) => [o.id, o]));
  const closure = (heads: readonly string[]): Set<string> => {
    const seen = new Set<string>();
    const stack = [...heads];
    while (stack.length > 0) {
      const id = stack.pop();
      if (id === undefined || seen.has(id)) continue;
      seen.add(id);
      const op = byId.get(id);
      if (op !== undefined) stack.push(...op.parents);
    }
    return seen;
  };
  const baseClosure = closure(base);
  let n = 0;
  for (const id of closure(repo.log.heads(view))) {
    if (!baseClosure.has(id)) n += 1;
  }
  return n;
}

// Build a subject-signed merge claim (P07) for each op the author is publishing,
// so an attesting host can co-sign it on land. Only the author's own ops earn a
// merge (the server re-checks subject === op.author before attesting), and a
// non-attesting server simply ignores the claims — so this is always safe to send.
function mergeClaims(
  repoName: string,
  ops: readonly Op[],
  identity: Identity
): ContributionClaim[] {
  const at = new Date().toISOString();
  return ops
    .filter((op) => op.author === identity.did)
    .map((op) =>
      signClaim({ repo: repoName, ref: op.id, kind: 'merge', at }, identity)
    );
}

// Stage the working-tree diff into a workspace over local main and commit it,
// advancing local main. Returns the new local main heads and whether anything
// was committed.
async function commitDiff(
  root: string,
  repo: Repo,
  identity: Identity,
  view: string
): Promise<{ heads: string[]; committed: boolean; ops: readonly Op[] }> {
  const ws = Workspace.open(repo.log, repo.store, {
    source: view,
    reader: identity,
    name: 'staging',
  });
  const disk = listWorkingFiles(root);
  const diskSet = new Set(disk);
  for (const path of disk) {
    const bytes = new Uint8Array(readFileSync(join(root, path)));
    const current = await ws.read(path);
    if (current === null || !equalBytes(current, bytes)) {
      ws.write(path, bytes);
    }
  }
  for (const path of await ws.list()) {
    if (!diskSet.has(path)) {
      ws.rm(path);
    }
  }
  const ops = await ws.commit(identity);
  if (ops.length === 0) {
    return { heads: [...repo.log.heads(view)], committed: false, ops: [] };
  }
  const heads = [...repo.log.heads('staging')];
  await repo.log.repoint(view, heads);
  return { heads, committed: true, ops };
}

// Share read-capabilities for everything reachable from `heads` with the repo's
// OTHER members (owner + non-revoked delegates). `store.put` seals a new object
// only to its author, so without this nobody else — not even the repo owner —
// can decrypt what we are about to publish.
//
// Fails CLOSED: if the member list can't be read we throw rather than upload
// objects sealed to us alone, which would publish content no collaborator can
// decrypt while `push` still reported success. Nothing is uploaded; retry.
async function reshareToMembers(
  client: Client,
  repoName: string,
  local: Repo,
  heads: readonly string[],
  identity: Identity
): Promise<number> {
  let dids: string[];
  try {
    dids = await client.members(repoName, local);
  } catch (err) {
    // The refusal's code and status stay, so a caller can tell a refusal
    // from a dropped connection; the message says nothing was uploaded.
    const cause = errorBody(err);
    throw new CliError(
      cause.code,
      `could not read the repo's members (${cause.message}) — refusing to publish content collaborators could not decrypt; nothing was uploaded, please retry`,
      {
        ...(cause.status === undefined ? {} : { status: cause.status }),
        ...(cause.details === undefined ? {} : { details: cause.details }),
        text: [
          `error: could not read the repo's members (${cause.message}) — refusing to publish content collaborators could not decrypt; nothing was uploaded, please retry`,
        ],
      }
    );
  }
  const members = dids
    .filter((did) => did !== identity.did)
    .map((did) => PublicIdentity.fromDid(did));
  if (members.length === 0) {
    return 0;
  }
  return reshareObjects(local, reachablePids(local, heads), members, identity);
}

// The snapshot of `view` this working copy can read; a `dirty_tree` or
// `unpublished_commits` failure (exit 2) when the tree is dirty / holds
// unpublished commits. `pull`, `checkout` and `merge` only ever
// advance a clean, not-ahead copy in v1 — merging a divergent local history is
// deferred. Paths we hold no key for are never materialized, so they must not be
// mistaken for local additions (a copy left on disk from before a key rotation
// would otherwise wedge these commands on a phantom dirty tree).
async function readyToSwitch(
  root: string,
  local: Repo,
  cfg: Config,
  view: string,
  identity: Identity
): Promise<Map<string, Uint8Array>> {
  const denied = new Set<string>();
  const before = await baseSnapshot(local, view, identity, (p) =>
    denied.add(p)
  );
  const { added, modified, deleted } = diffWorkingTree(root, before);
  const dirty =
    added.filter((p) => !denied.has(p)).length +
    modified.length +
    deleted.length;
  if (dirty > 0) {
    throw new CliError(
      'dirty_tree',
      'uncommitted changes — commit and push (or discard) first',
      { exit: 2 }
    );
  }
  if (headsAhead(local, cfg.base, view) > 0) {
    throw new CliError(
      'unpublished_commits',
      "unpublished commits — run 'thaddeus push' or 'land' first",
      { exit: 2 }
    );
  }
  return before;
}

// Make the on-disk tree mirror `view`: drop what `before` had and `view` lacks,
// then write out everything the reader can decrypt.
async function retree(
  root: string,
  local: Repo,
  view: string,
  identity: Identity,
  before: ReadonlyMap<string, Uint8Array>
): Promise<void> {
  const after = await baseSnapshot(local, view, identity);
  for (const path of before.keys()) {
    if (!after.has(path)) {
      const full = safeTarget(root, path);
      if (full !== null) {
        rmSync(full, { force: true });
      }
    }
  }
  await materializeToDisk(local, view, identity, root);
}

// Resolve the server for create/clone and strip it from the positionals.
// Precedence: an explicit --server flag (validated by the caller) > a leading
// `https://` positional (back-compat with `create <server> <repo>`) > the saved
// default (`thaddeus use`). Returns null when none is available — the caller
// prints noServerHint. Since every provided path is an http(s) URL, a null here
// unambiguously means "no server set", not "invalid server".
function resolveServer(
  flag: string | undefined,
  positionals: string[],
  home: string
): { server: string; rest: string[] } | null {
  let server = flag;
  let rest = positionals;
  if (server === undefined && isServerUrl(positionals[0])) {
    server = positionals[0];
    rest = positionals.slice(1);
  }
  server ??= loadCliConfig(home).defaultServer;
  if (server === undefined || !isServerUrl(server)) {
    return null;
  }
  return { server, rest };
}

// resolveServer for a command that needs a server: a bad --server is a usage
// failure, and no server at all is `no_server` with the first-run hint. Both
// exit 2.
function requireServer(
  flag: string | undefined,
  positionals: string[],
  home: string,
  command: string
): { server: string; rest: string[] } {
  if (flag !== undefined && !isServerUrl(flag)) {
    throw usageError(`invalid --server url: ${flag}`);
  }
  const resolved = resolveServer(flag, positionals, home);
  if (resolved === null) {
    throw new CliError('no_server', noServerHint(command), { exit: 2 });
  }
  return resolved;
}

// Library callers may run under Node rather than the compiled Bun binary. Read
// its standard stream without referring to Bun; bin.ts injects Bun.stdin for
// the real executable while tests can continue injecting a deterministic reader.
async function readProcessStdin(): Promise<string> {
  process.stdin.setEncoding('utf8');
  let text = '';
  for await (const chunk of process.stdin) text += String(chunk);
  return text;
}

// The --s3-* flags of serve and store-copy, as openS3Backend takes them.
function s3Flags(values: {
  's3-endpoint'?: string;
  's3-region'?: string;
  's3-path-style'?: boolean;
}): S3Flags {
  return {
    ...(values['s3-endpoint'] === undefined
      ? {}
      : { endpoint: values['s3-endpoint'] }),
    ...(values['s3-region'] === undefined
      ? {}
      : { region: values['s3-region'] }),
    ...(values['s3-path-style'] === undefined
      ? {}
      : { pathStyle: values['s3-path-style'] }),
  };
}

// How many keys of each kind store-verify names before it only counts them.
const VERIFY_LISTED = 20;

// A store location as the store commands take it: an s3:// URL as given, a
// directory against the command's working directory.
function storeLocation(cwd: string, location: string): string {
  return location.startsWith('s3://') ? location : resolve(cwd, location);
}

/**
 * Opens a store that must already exist, for the commands that read one. A
 * directory that is not there would read as an empty store, so a typo would
 * pass as "0 keys"; it answers a message instead. A bucket is reached once,
 * so a wrong bucket or credential fails here with the store's answer.
 */
async function openExistingStore(
  location: string,
  flags: S3Flags
): Promise<FileBackend | S3Backend | string> {
  let backend: FileBackend | S3Backend;
  try {
    backend = openStore(location, flags);
  } catch (error) {
    return `invalid store: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (backend instanceof S3Backend) {
    try {
      await checkS3Store(backend);
    } catch (error) {
      return `cannot reach ${backend.location}: ${error instanceof Error ? error.message : String(error)}`;
    }
    return backend;
  }
  if (statSync(location, { throwIfNoEntry: false })?.isDirectory() !== true) {
    return `no store at ${location}: not a directory`;
  }
  return backend;
}

function hasS3Flags(values: {
  's3-endpoint'?: string;
  's3-region'?: string;
  's3-path-style'?: boolean;
}): boolean {
  return Object.keys(s3Flags(values)).length > 0;
}

/**
 * Runs the injectable CLI entry point and returns its process exit code.
 * With `--json` anywhere before `--`, stdout carries one JSON value (or JSON
 * Lines for a streaming command) and a failure prints the error envelope
 * (see json.ts and docs/cli-json.md).
 */
export async function run(
  argv: readonly string[],
  env: CliEnv
): Promise<number> {
  const stdout = env.out ?? ((l: string): void => console.log(l));
  const err = env.err ?? ((l: string): void => console.error(l));
  const json = wantsJson(argv);
  // In JSON mode every line meant for a person goes to stderr. The last one
  // is kept to word a failure that a command reported only as text.
  let lastLine: string | undefined;
  const out = json
    ? (line: string): void => {
        lastLine = line;
        err(line);
      }
    : stdout;
  let emitted = false;
  const emit = (value: unknown): void => {
    emitted = true;
    printJson(stdout, value);
  };
  const args = json ? withoutJsonFlag(argv) : [...argv];
  const code = await dispatch(args, env, { json, stdout, out, err, emit });
  if (json && !emitted && !STREAM_ONLY.has(args[0] ?? '')) {
    // Every command emits its own result or error; this only keeps the
    // promise that stdout holds one JSON value if one ever does not.
    emit(
      code === 0
        ? {}
        : errorEnvelope(
            new CliError(
              'failed',
              lastLine ?? `${args[0] ?? 'thaddeus'} exited ${code}`,
              { exit: code }
            )
          )
    );
  }
  return code;
}

// Commands whose stdout is a stream of their own in every mode: `watch`
// keeps it for its events, as it always has, and `mcp` for the Model Context
// Protocol's JSON-RPC messages. Their failures go to stderr, with exit code 2
// or 1: as text, and with --json as the envelope on one line, so stdout stays
// a clean stream.
const STREAM_ONLY: ReadonlySet<string> = new Set(['watch', 'mcp']);

// One command, dispatched by name. A failure throws (a CliError names its
// code and exit) and is printed here, as text or as the JSON envelope.
async function dispatch(
  argv: readonly string[],
  env: CliEnv,
  io: Io
): Promise<number> {
  const { json, out, err, emit } = io;
  const [command, ...rest] = argv;

  // Global flags, handled before dispatch so they work with or without a repo.
  if (command === '--version' || command === '-v' || command === 'version') {
    if (json) emit({ version: VERSION });
    else out(VERSION);
    return 0;
  }
  // `thaddeus help [<cmd>]`, bare `thaddeus`, and `thaddeus --help` show the
  // overview or a specific command's detailed help.
  if (command === undefined || command === 'help' || command === '--help') {
    const asked = command === 'help' ? rest[0] : undefined;
    const topic =
      asked !== undefined && Object.hasOwn(HELP, asked) ? asked : null;
    const text = topic === null ? USAGE : HELP[topic];
    if (json) emit({ topic, text });
    else out(text);
    return 0;
  }
  // `thaddeus <cmd> --help/-h` prints that command's detailed help.
  const flags =
    command === 'bisect' && rest.includes('--')
      ? rest.slice(0, rest.indexOf('--'))
      : rest;
  if (
    (flags.includes('--help') || flags.includes('-h')) &&
    Object.hasOwn(HELP, command)
  ) {
    if (json) emit({ topic: command, text: HELP[command] });
    else out(HELP[command]);
    return 0;
  }

  try {
    switch (command) {
      case 'init': {
        const { values, positionals } = parseArgs({
          args: [...rest],
          options: { server: { type: 'string' }, force: { type: 'boolean' } },
          allowPositionals: true,
        });
        if (
          positionals.length !== 1 ||
          values.force !== undefined ||
          positionals[0].trim() === '' ||
          /\p{Cc}/u.test(positionals[0])
        ) {
          throw usageError([
            'usage: thaddeus init <name> [--server <url>]',
            'For identity setup, run thaddeus identity init.',
          ]);
        }
        const server = values.server ?? loadCliConfig(env.home).defaultServer;
        if (server === undefined) {
          throw new CliError('no_server', noServerHint('init'), { exit: 2 });
        }
        if (!isServerUrl(server)) {
          throw usageError(`invalid --server url: ${server}`);
        }
        const result = await initRepository({
          cwd: env.cwd,
          home: env.home,
          name: positionals[0],
          server,
          fetchImpl: env.fetchImpl,
        });
        if (json) {
          emit({ ...result, server });
          return 0;
        }
        out(
          `${result.alreadyInitialized ? 'already initialized' : 'initialized'} ${result.repo} in ${result.root}`
        );
        out(`owner ${result.owner}`);
        out(
          `ignore rules: ${result.ignoreSource}; ${result.includedFiles} included file(s); ${result.skippedEntries} skipped symlink/special entries`
        );
        if (!result.alreadyInitialized) {
          out(
            'Existing files remain uncommitted. No file contents were uploaded.'
          );
          out(
            'Run thaddeus status to review them, then thaddeus push -m "initial import".'
          );
        }
        for (const warning of result.warnings) err(warning);
        return 0;
      }
      case 'identity': {
        const [action, ...args] = rest;
        const { values, positionals } = parseArgs({
          args,
          options: { force: { type: 'boolean' } },
          allowPositionals: true,
        });
        if (action !== 'init' || positionals.length !== 0) {
          throw usageError('usage: thaddeus identity init [--force]');
        }
        const { did, created } = initIdentity(env.home, values.force === true);
        if (json) emit({ did, created });
        else out(created ? `created identity ${did}` : `identity ${did}`);
        return 0;
      }
      case 'whoami': {
        const identity = loadIdentity(env.home);
        if (json) emit({ did: identity.did });
        else out(identity.did);
        return 0;
      }
      case 'triage':
        return await runTriage(rest, {
          ...systemTriageDeps({
            home: env.home,
            cwd: env.cwd,
            out,
            err,
            fetchImpl: env.fetchImpl,
          }),
          ...(json ? { emit } : {}),
        });
      case 'use': {
        const { values, positionals } = parseArgs({
          args: [...rest],
          options: {
            hosted: { type: 'boolean' },
            clear: { type: 'boolean' },
          },
          allowPositionals: true,
        });
        const cfg = loadCliConfig(env.home);
        if (values.clear === true) {
          saveCliConfig(env.home, { ...cfg, defaultServer: undefined });
          if (json) emit({ defaultServer: null });
          else out('cleared the default server');
          return 0;
        }
        // `use --hosted` opts in to the official server; `use <url>` sets a
        // custom one; bare `use` shows the current default (never pre-filled).
        // Passing both is ambiguous — reject rather than silently pick one.
        if (values.hosted === true && positionals[0] !== undefined) {
          throw usageError('use either --hosted or a <url>, not both');
        }
        const url = values.hosted === true ? HOSTED_SERVER : positionals[0];
        if (url === undefined) {
          if (json) {
            emit({ defaultServer: cfg.defaultServer ?? null });
            return 0;
          }
          out(
            cfg.defaultServer ??
              `no default server — set one with 'thaddeus use <url>', or the hosted server with 'thaddeus use --hosted' (${HOSTED_SERVER})`
          );
          return 0;
        }
        if (!isServerUrl(url)) {
          throw usageError(`invalid server url: ${url}`);
        }
        saveCliConfig(env.home, { ...cfg, defaultServer: url });
        if (json) emit({ defaultServer: url });
        else out(`default server set to ${url}`);
        return 0;
      }
      case 'folder':
        return await runFolder(rest, env, io);
      case 'git':
        return await runGit(
          rest,
          env,
          io,
          (url) => requireServer(url, [], env.home, 'git').server
        );
      case 'portable':
        return await runPortable(rest, env, io);
      case 'hub':
        return await runHub(rest, {
          home: env.home,
          fetchImpl: env.fetchImpl,
          out,
          err,
          sleep: env.sleep,
          signal: env.signal,
          ask: env.ask,
          stdin: env.stdin ?? readProcessStdin,
          cwd: env.cwd,
          ...(json ? { emit } : {}),
        });
      case 'mcp': {
        // An MCP server over stdio for one agent credential file. Its stdout
        // carries only JSON-RPC messages, so every failure is text on stderr.
        let credential: string | undefined;
        try {
          const parsed = parseArgs({
            args: [...rest],
            options: { credential: { type: 'string' } },
            allowPositionals: true,
          });
          if (parsed.positionals.length === 0) {
            credential = parsed.values.credential;
          }
        } catch {
          credential = undefined;
        }
        if (credential === undefined) {
          throw usageError('usage: thaddeus mcp --credential <file>', 'stderr');
        }
        try {
          await serveMcp({
            credential: resolve(env.cwd, credential),
            version: VERSION,
            input: env.input ?? process.stdin,
            write: io.stdout,
            log: err,
            ...(env.fetchImpl === undefined ? {} : { fetch: env.fetchImpl }),
          });
        } catch (error) {
          throw new CliError(
            error instanceof CredentialError ? error.code : 'failed',
            error instanceof Error ? error.message : String(error),
            { stream: 'stderr' }
          );
        }
        return 0;
      }
      case 'update': {
        const { values, positionals } = parseArgs({
          args: [...rest],
          options: { channel: { type: 'string' }, check: { type: 'boolean' } },
          allowPositionals: true,
        });
        const requested = values.channel;
        if (
          positionals.length !== 0 ||
          (requested !== undefined && !isReleaseChannel(requested))
        ) {
          throw usageError(
            'usage: thaddeus update [--channel release|nightly] [--check]'
          );
        }
        const cfg = loadCliConfig(env.home);
        // --channel is remembered, so a later bare `update` stays on it. With
        // no saved channel, a binary follows the channel it was built from.
        const channelChanged =
          requested !== undefined && requested !== cfg.channel;
        if (channelChanged) {
          saveCliConfig(env.home, { ...cfg, channel: requested });
          out(`update channel set to ${requested}`);
        }
        const channel =
          requested ??
          (isReleaseChannel(cfg.channel) ? cfg.channel : channelOf(VERSION));
        return await runUpdate(
          {
            fetchImpl: env.fetchImpl ?? ((req: Request) => fetch(req)),
            execPath: env.execPath ?? process.execPath,
            platform: process.platform,
            arch: process.arch,
            version: VERSION,
            out,
            ...(json
              ? {
                  onResult: (result: UpdateResult): void =>
                    emit({ ...result, channelChanged }),
                }
              : {}),
          },
          { channel, check: values.check === true }
        );
      }
      case 'repos': {
        const { values } = parseArgs({
          args: [...rest],
          options: {
            server: { type: 'string' },
            mine: { type: 'boolean' },
          },
          allowPositionals: true,
        });
        const resolved = requireServer(values.server, [], env.home, 'repos');
        const identity = loadIdentity(env.home);
        const client = new Client(resolved.server, identity, env.fetchImpl);
        let repos = await client.listReposWithOwners();
        if (values.mine === true) {
          repos = repos.filter((r) => r.owner === identity.did);
        }
        if (json) {
          emit(repos);
          return 0;
        }
        if (repos.length === 0) {
          out(values.mine === true ? 'no repos owned by you' : 'no repos');
          return 0;
        }
        for (const r of repos) {
          out(`${r.name}${r.owner !== null ? `  (owner ${r.owner})` : ''}`);
        }
        return 0;
      }
      case 'delete': {
        const { values, positionals } = parseArgs({
          args: [...rest],
          options: { server: { type: 'string' }, yes: { type: 'boolean' } },
          allowPositionals: true,
        });
        const resolved = requireServer(
          values.server,
          positionals,
          env.home,
          'delete'
        );
        const repo = resolved.rest[0];
        if (repo === undefined) {
          throw usageError(
            'usage: thaddeus delete <repo> [--server <url>] --yes'
          );
        }
        // Destructive and irreversible (no undo/GC yet), so require an explicit
        // --yes; the server independently gates the delete on repo ownership.
        if (values.yes !== true) {
          throw new CliError(
            'confirmation_required',
            `refusing to delete ${repo} without --yes (this is irreversible)`,
            { exit: 2 }
          );
        }
        const client = new Client(
          resolved.server,
          loadIdentity(env.home),
          env.fetchImpl
        );
        await client.deleteRepo(repo);
        if (json) emit({ deleted: repo, server: resolved.server });
        else out(`deleted ${repo}`);
        return 0;
      }
      case 'create': {
        const { values, positionals } = parseArgs({
          args: [...rest],
          options: { server: { type: 'string' } },
          allowPositionals: true,
        });
        const { server, rest: args } = requireServer(
          values.server,
          positionals,
          env.home,
          'create'
        );
        const repo = args[0];
        if (repo === undefined) {
          throw usageError('usage: thaddeus create <repo> [--server <url>]');
        }
        const client = new Client(
          server,
          loadIdentity(env.home),
          env.fetchImpl
        );
        const created = await client.createRepo(repo);
        if (json) emit({ ...created, server });
        else out(`created ${created.name} (owner ${created.owner})`);
        return 0;
      }
      case 'verify': {
        const { values, positionals } = parseArgs({
          args: [...rest],
          options: {
            server: { type: 'string' },
            checkpoint: { type: 'string', multiple: true },
            'trust-host': { type: 'string', multiple: true },
          },
          allowPositionals: true,
        });
        const { server, rest: args } = requireServer(
          values.server,
          positionals,
          env.home,
          'verify'
        );
        if (args.length !== 1 || args[0].trim() === '')
          throw usageError(HELP.verify);
        const checkpoints = (values.checkpoint ?? []).map((file): unknown => {
          const content = readFileSync(resolve(env.cwd, file), 'utf8');
          try {
            return JSON.parse(content);
          } catch {
            throw usageError(`Invalid checkpoint JSON in ${file}`);
          }
        });
        // All reads are public. Never load a private signing key for an audit.
        const client = new Client(server, publicIdentity(), env.fetchImpl);
        const report = await client.verifyRepository(args[0], {
          checkpoints,
          trustedHosts: values['trust-host'],
        });
        const counts = Object.entries(report.counts)
          .map(([name, n]) => `${name}=${n}`)
          .join(' ');
        const text = [
          `${report.code}  ${report.message}`,
          counts,
          ...report.unresolvedVetoTargets.map(
            (id) => `Unpublished veto target ${id}. Path scope unchecked.`
          ),
          report.limitation,
        ];
        if (report.code !== 'verified')
          throw new CliError(report.code, report.message, {
            details: { ...report },
            text,
          });
        if (json) emit(report);
        else for (const line of text) out(line);
        return 0;
      }
      case 'clone': {
        const { values, positionals } = parseArgs({
          args: [...rest],
          options: {
            server: { type: 'string' },
            owner: { type: 'string' },
          },
          allowPositionals: true,
        });
        const { server, rest: args } = requireServer(
          values.server,
          positionals,
          env.home,
          'clone'
        );
        const [repo, dirArg] = args;
        if (repo === undefined) {
          throw usageError(
            'usage: thaddeus clone <repo> [dir] [--server <url>] [--owner <did>]'
          );
        }
        const dir = dirArg ?? repo.split('/').pop() ?? repo;
        // Resolve relative dirs against cwd; absolute paths are used as-is.
        const target = isAbsolute(dir) ? dir : join(env.cwd, dir);
        const identity = loadIdentity(env.home);
        const client = new Client(server, identity, env.fetchImpl);
        const { repo: local, heads } = await client.clone(
          repo,
          new FileBackend(join(target, '.thaddeus', 'store')),
          'main',
          { expectedOwner: values.owner }
        );
        await materializeToDisk(local, 'main', identity, target);
        const cfg: Config = { server, repo, base: [...heads], view: 'main' };
        saveConfig(target, cfg);
        if (json) {
          emit({
            repo,
            server,
            dir: target,
            branch: 'main',
            owner: local.headRecords.owner ?? null,
            heads: [...heads],
          });
          return 0;
        }
        out(
          `cloned ${repo} into ${dir} (${heads.length === 0 ? 'empty' : `${heads.length} head(s)`})`
        );
        return 0;
      }
      case 'pull': {
        const { values } = parseArgs({
          args: [...rest],
          options: { 'bootstrap-head': { type: 'boolean' } },
          allowPositionals: true,
        });
        const root = requireRoot(env.cwd);
        const cfg = loadConfig(root);
        const view = viewOf(cfg);
        const identity = loadIdentity(env.home);
        const backend = new FileBackend(storePath(root, cfg));
        const local = await new Platform().openDurable(cfg.repo, backend);
        const before = await readyToSwitch(root, local, cfg, view, identity);
        const client = new Client(cfg.server, identity, env.fetchImpl);
        let bootstrapped = false;
        if (values['bootstrap-head'] === true) {
          if (local.headRecords.current(view) !== undefined) {
            throw new CliError(
              'exists',
              `signed head history already exists for ${view}`,
              { exit: 2 }
            );
          }
          await client.bootstrapHead(cfg.repo, local, view, cfg.base);
          bootstrapped = true;
        }
        let heads: readonly string[];
        try {
          ({ heads } = await client.pull(cfg.repo, local, backend, view));
        } catch (error) {
          if (bootstrapped) {
            // The pull's own code and status stay; the details add that the
            // bootstrap went through, so only an ordinary pull is left.
            const cause = errorBody(error);
            throw new CliError(
              cause.code,
              `head bootstrap succeeded, but pull failed (${cause.message}); rerun ordinary 'thaddeus pull'`,
              {
                ...(cause.status === undefined ? {} : { status: cause.status }),
                details: { ...cause.details, bootstrapped: true },
              }
            );
          }
          throw error;
        }
        await retree(root, local, view, identity, before);
        saveConfig(root, { ...cfg, base: [...heads] });
        if (json) {
          emit({
            repo: cfg.repo,
            branch: view,
            heads: [...heads],
            bootstrapped,
          });
          return 0;
        }
        out(`pulled ${cfg.repo}@${view} (${heads.length} head(s))`);
        return 0;
      }
      case 'watch': {
        // Watch streams events on stdout in BOTH text and JSON modes, so every
        // diagnostic goes to stderr — a redirected stdout stays events-only
        // (see STREAM_ONLY).
        let values: {
          kind?: string[];
          interval?: string;
        };
        let positionals: string[];
        try {
          ({ values, positionals } = parseArgs({
            args: [...rest],
            options: {
              kind: { type: 'string', multiple: true },
              interval: { type: 'string' },
            },
            allowPositionals: true,
          }));
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          throw new CliError('usage', message, {
            exit: 2,
            stream: 'stderr',
            text: [`error: ${message}`],
          });
        }
        if (positionals.length > 1) {
          throw usageError(
            'usage: thaddeus watch [symbol] [--kind <event>]... [--interval <duration>] [--json]',
            'stderr'
          );
        }
        let intervalMs: number;
        try {
          intervalMs = parseWatchInterval(values.interval);
        } catch (error) {
          throw usageError(
            error instanceof Error ? error.message : String(error),
            'stderr'
          );
        }
        const allowed: readonly EventKind[] = [
          'defined',
          'removed',
          'renamed',
          'moved',
          'references-changed',
        ];
        const kinds = values.kind ?? [];
        const invalid = kinds.find(
          (kind): boolean => !allowed.includes(kind as EventKind)
        );
        if (invalid !== undefined) {
          throw usageError(`invalid watch kind: ${invalid}`, 'stderr');
        }
        const root = requireRoot(env.cwd, NOT_A_WORKING_COPY, 'stderr');
        let cfg: Config;
        try {
          cfg = loadConfig(root);
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          throw new CliError('failed', message, {
            stream: 'stderr',
            text: [`error: ${message}`],
          });
        }
        const ownedController =
          env.signal === undefined ? new AbortController() : null;
        const signal = env.signal ?? ownedController!.signal;
        const onSigint = (): void => ownedController?.abort();
        if (ownedController !== null) {
          process.once('SIGINT', onSigint);
        }
        try {
          await watchRemote({
            server: cfg.server,
            repo: cfg.repo,
            view: viewOf(cfg),
            identity: loadIdentity(env.home),
            fetchImpl: env.fetchImpl,
            symbol: positionals[0],
            kinds: kinds.length === 0 ? undefined : (kinds as EventKind[]),
            intervalMs,
            signal,
            sleep: env.sleep,
            // stdout in both modes: one SemanticEvent per line with --json.
            onEvent: (event) =>
              json ? emit(event) : io.stdout(formatSemanticEvent(event)),
            onError: (error) => err(`watch error: ${error.message}`),
          });
          return 0;
        } catch (error) {
          // stdout stays events-only: the failure goes to stderr, as the
          // envelope with --json (see STREAM_ONLY).
          err(
            json
              ? JSON.stringify(errorEnvelope(error))
              : `error: ${error instanceof Error ? error.message : String(error)}`
          );
          return 1;
        } finally {
          if (ownedController !== null) {
            process.removeListener('SIGINT', onSigint);
          }
        }
      }
      case 'branch': {
        const root = requireRoot(env.cwd);
        const cfg = loadConfig(root);
        const view = viewOf(cfg);
        const identity = loadIdentity(env.home);
        const client = new Client(cfg.server, identity, env.fetchImpl);
        const local = await openLocal(root, cfg);
        const name = rest.find((a) => !a.startsWith('-'));
        if (name === undefined) {
          const views = await client.listViews(cfg.repo, local);
          const names = Object.keys(views).sort();
          if (json) {
            emit({ current: view, branches: names });
            return 0;
          }
          for (const b of names) {
            out(`${b === view ? '*' : ' '} ${b}`);
          }
          return 0;
        }
        // A branch is a name over the current head-set — copy-on-write, never a
        // copy of files. Its genesis is still shared authority, so the client
        // requires the pinned repository owner's signature.
        // The server only accepts heads it has ingested; local-only commits
        // would fail with a cryptic "unknown head". Ask for a push instead.
        if (headsAhead(local, cfg.base, view) > 0) {
          throw new CliError(
            'unpublished_commits',
            "unpublished commits — run 'thaddeus push' first",
            { exit: 2 }
          );
        }
        const heads = [...local.log.heads(view)];
        const created = await client.createView(cfg.repo, local, name, heads);
        if (json) {
          emit({ branch: name, heads: [...created.heads] });
          return 0;
        }
        out(
          `created branch ${name} at ${created.heads.length} head(s) — open it with 'thaddeus workspace ${name}'`
        );
        return 0;
      }
      case 'workspace': {
        const { positionals } = parseArgs({
          args: [...rest],
          options: {},
          allowPositionals: true,
        });
        const [name, dirArg] = positionals;
        if (name === undefined) {
          throw usageError('usage: thaddeus workspace <branch> [dir]');
        }
        const root = requireRoot(env.cwd);
        const cfg = loadConfig(root);
        const identity = loadIdentity(env.home);
        // Workspaces share the ORIGIN's object store: if this copy is itself a
        // workspace, follow its pointer instead of nesting another level. The
        // new directory holds a config + materialized files, never a store —
        // that is what makes a working copy per branch effectively free.
        const store = storePath(root, cfg);
        const fallback = join(
          dirname(root),
          `${basename(root)}-${name.replaceAll('/', '-')}`
        );
        const dir = dirArg ?? fallback;
        const target = isAbsolute(dir) ? dir : join(env.cwd, dir);
        // Inside a working copy it would be tracked as working files; and the
        // same directory twice would clobber someone's tree.
        const rel = relative(root, target);
        if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
          throw usageError(
            'a workspace cannot live inside another working copy — pick a sibling directory'
          );
        }
        const backend = new FileBackend(store);
        const local = await new Platform().openDurable(cfg.repo, backend);
        const client = new Client(cfg.server, identity, env.fetchImpl);
        // The branch must exist server-side ('branch' always registers it
        // there); pulling an unknown view would silently repoint to empty.
        const views = await client.listViews(cfg.repo, local);
        if (views[name] === undefined) {
          throw new CliError(
            'not_found',
            `no branch ${name} — create it with 'thaddeus branch ${name}'`
          );
        }
        // `base` must be the heads the pull ACTUALLY fetched — a collaborator
        // could land between the existence check and the pull, and a stale base
        // would make the fresh workspace read as "ahead" of the server.
        const { heads } = await client.pull(cfg.repo, local, backend, name);
        // Atomic create: a non-recursive mkdir throws EEXIST instead of
        // accepting a directory created meanwhile, so we can never materialize
        // into someone else's path.
        try {
          mkdirSync(dirname(target), { recursive: true });
          mkdirSync(target);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
            throw new CliError('exists', `${target} already exists`, {
              exit: 2,
            });
          }
          throw err;
        }
        await materializeToDisk(local, name, identity, target);
        saveConfig(target, {
          server: cfg.server,
          repo: cfg.repo,
          view: name,
          base: [...heads],
          store,
        });
        if (json) {
          emit({ dir: target, branch: name, heads: [...heads], store });
          return 0;
        }
        out(
          `workspace ${target} on ${name} (${heads.length} head(s), shared store — copy-on-write)`
        );
        return 0;
      }
      case 'checkout':
      case 'switch': {
        // Deliberately not a command: switching implies ONE tree that a branch
        // can hijack, plus a clean-tree gate — the worktree model. Working
        // copies here are cheap, so you open another one instead.
        throw usageError(
          'thaddeus has no checkout — you never switch a tree, you open another:\n' +
            '  thaddeus workspace <branch> [dir]   # a second working copy, copy-on-write\n' +
            'Each branch gets its own directory over the same store; the same branch\ncan be open in several at once.'
        );
      }
      case 'merge': {
        throw usageError(
          'thaddeus has no merge ceremony — landing IS the merge, under policy:\n' +
            '  thaddeus land <branch>   # land that branch into the one you are on'
        );
      }
      case 'show': {
        const { values, positionals } = parseArgs({
          args: [...rest],
          options: {
            view: { type: 'string' },
          },
          allowPositionals: true,
        });
        const root = requireRoot(env.cwd);
        const cfg = loadConfig(root);
        const current = viewOf(cfg);
        const identity = loadIdentity(env.home);
        const backend = new FileBackend(storePath(root, cfg));
        const local = await new Platform().openDurable(cfg.repo, backend);
        const client = new Client(cfg.server, identity, env.fetchImpl);
        let view = current;
        const inspectViews: string[] = [];
        if (values.view !== undefined) {
          const fetched = await fetchInspectView({
            client,
            repoName: cfg.repo,
            local,
            backend,
            remoteView: values.view,
          });
          view = fetched;
          inspectViews.push(fetched);
        }
        const { snap, skipped } = await readableSnapshot(local, view, identity);
        const skippedSet = new Set(skipped);
        const requested = positionals;
        const missing = requested
          .filter((p) => !snap.has(p) && !skippedSet.has(p))
          .sort();
        const unreadable = requested.filter((p) => skippedSet.has(p)).sort();
        const paths =
          requested.length > 0
            ? requested.filter((p) => snap.has(p))
            : [...snap.keys()].sort();

        if (json) {
          const decoder = new TextDecoder();
          emit({
            view: values.view ?? current,
            files: paths.map((path) => {
              const bytes = snap.get(path);
              if (bytes === undefined) {
                throw new Error(`internal show path missing: ${path}`);
              }
              const binary = isBinary(bytes);
              return {
                path,
                binary,
                bytes: bytes.length,
                ...(binary ? {} : { text: decoder.decode(bytes) }),
              };
            }),
            skipped,
            unreadable,
            missing,
          });
          await dropInspectViews(local, inspectViews);
          return missing.length + unreadable.length > 0 ? 1 : 0;
        }

        if (requested.length === 0) {
          for (const path of paths) out(path);
          if (skipped.length > 0) {
            out(
              `(${skipped.length} file(s) not readable with your keys — skipped)`
            );
          }
          await dropInspectViews(local, inspectViews);
          return 0;
        }

        const decoder = new TextDecoder();
        for (const path of paths) {
          const bytes = snap.get(path);
          if (bytes === undefined) {
            continue;
          }
          if (paths.length > 1) {
            out(`==> ${path} <==`);
          }
          if (isBinary(bytes)) {
            out(`${path}: binary file (${bytes.length} bytes)`);
            continue;
          }
          const lines = decoder.decode(bytes).split('\n');
          if (lines.at(-1) === '') {
            lines.pop();
          }
          if (lines.length === 0) {
            out('');
          } else {
            for (const line of lines) out(line);
          }
        }
        for (const path of unreadable) out(`not readable: ${path}`);
        for (const path of missing) out(`missing: ${path}`);
        await dropInspectViews(local, inspectViews);
        return missing.length + unreadable.length > 0 ? 1 : 0;
      }
      case 'status': {
        const root = requireRoot(env.cwd);
        const cfg = loadConfig(root);
        const view = viewOf(cfg);
        const identity = loadIdentity(env.home);
        const local = await openLocal(root, cfg);
        // Files this identity holds no capability for are skipped, not fatal.
        const skipped: string[] = [];
        const snap = await baseSnapshot(local, view, identity, (p) =>
          skipped.push(p)
        );
        // A path we hold no key for is absent from the snapshot, so a leftover
        // copy on disk would read as `added`; it is skipped, not new work.
        const skippedSet = new Set(skipped);
        const diff = diffWorkingTree(root, snap);
        const added = diff.added.filter((p) => !skippedSet.has(p));
        const { modified, deleted } = diff;
        const ahead = headsAhead(local, cfg.base, view);
        const clean =
          added.length + modified.length + deleted.length === 0 && ahead === 0;
        if (json) {
          emit({
            branch: view,
            clean,
            added,
            modified,
            deleted,
            ahead,
            skipped,
          });
          return 0;
        }
        out(`on branch ${view}`);
        if (clean && skipped.length === 0) {
          out('clean');
          return 0;
        }
        if (clean) {
          out('clean');
        }
        for (const p of added) out(`added:    ${p}`);
        for (const p of modified) out(`modified: ${p}`);
        for (const p of deleted) out(`deleted:  ${p}`);
        if (ahead > 0)
          out(
            `(${ahead} commit(s) not published — run 'thaddeus push' or 'land')`
          );
        if (skipped.length > 0)
          out(
            `(${skipped.length} file(s) not readable with your keys — skipped)`
          );
        return 0;
      }
      case 'diff': {
        const { values, positionals } = parseArgs({
          args: [...rest],
          options: {
            staged: { type: 'boolean' },
            from: { type: 'string' },
            to: { type: 'string' },
            tags: { type: 'boolean' },
          },
          allowPositionals: true,
        });
        if (
          values.tags === true &&
          (values.from === undefined || values.to === undefined)
        ) {
          throw usageError(
            'usage: thaddeus diff --tags --from <tag> --to <tag> [path...] [--json]'
          );
        }
        if (
          values.staged === true &&
          (values.from !== undefined || values.to !== undefined)
        ) {
          throw usageError('diff --staged cannot be combined with --from/--to');
        }
        const root = requireRoot(env.cwd);
        const cfg = loadConfig(root);
        const view = viewOf(cfg);
        const identity = loadIdentity(env.home);
        const local = await openLocal(root, cfg);
        if (values.from !== undefined || values.to !== undefined) {
          const client = new Client(cfg.server, identity, env.fetchImpl);
          const remote = new RemoteHistory(client, local);
          const views =
            values.tags === true ? {} : await client.listViews(cfg.repo, local);
          const resolve = async (name: string | undefined) => {
            if (name === undefined) return { repo: local, view };
            if (Object.hasOwn(views, name)) {
              return { repo: await remote.branch(name), view: name };
            }
            const { repo, release } = await remote.release(name);
            const tagView = `land/release/${release.id}`;
            repo.log.view(tagView, release.heads);
            return { repo, view: tagView };
          };
          const from = await resolve(values.from);
          const to = await resolve(values.to);
          await remote.pin(root, cfg);
          const { snap: base, skipped: skippedBase } = await readableSnapshot(
            from.repo,
            from.view,
            identity,
            from.repo === local ? to.repo.store : undefined
          );
          const { snap: target, skipped: skippedTarget } =
            await readableSnapshot(
              to.repo,
              to.view,
              identity,
              to.repo === local ? from.repo.store : undefined
            );
          const skipped = new Set([...skippedBase, ...skippedTarget]);
          const only = new Set(positionals);
          const skippedPaths = [...skipped]
            .filter((p) => only.size === 0 || only.has(p))
            .sort();
          const changed: FileDiff[] = [];
          for (const p of [
            ...new Set([...base.keys(), ...target.keys()]),
          ].sort()) {
            if (skipped.has(p)) {
              continue;
            }
            if (only.size > 0 && !only.has(p)) {
              continue;
            }
            const b = base.get(p);
            const t = target.get(p);
            if (b !== undefined && t !== undefined && equalBytes(b, t)) {
              continue;
            }
            changed.push(fileDiff(p, b, t));
          }
          if (json) {
            emit(changed);
            return 0;
          }
          if (changed.length === 0) {
            out('no changes');
            if (skippedPaths.length > 0) {
              out(
                `(${skippedPaths.length} file(s) not readable with your keys — skipped)`
              );
            }
            return 0;
          }
          for (const fd of changed) {
            out(`diff ${fd.path} (${fd.status})`);
            if (fd.binary) {
              out('  binary file differs');
              continue;
            }
            if (fd.truncated) {
              out('  file too large to diff');
              continue;
            }
            for (const line of fd.lines) {
              out(`${line.tag}${line.text}`);
            }
          }
          if (skippedPaths.length > 0) {
            out(
              `(${skippedPaths.length} file(s) not readable with your keys — skipped)`
            );
          }
          return 0;
        }
        // Two modes. Default: the base 'main' snapshot vs the working tree on
        // disk. --staged: the last-synced base heads vs local 'main' — i.e. the
        // committed-but-unpublished changes.
        let base: Map<string, Uint8Array>;
        let target: Map<string, Uint8Array>;
        if (values.staged === true) {
          local.log.view('_diffbase', cfg.base);
          base = await baseSnapshot(local, '_diffbase', identity);
          target = await baseSnapshot(local, view, identity);
        } else {
          base = await baseSnapshot(local, view, identity);
          target = new Map<string, Uint8Array>();
          for (const p of listWorkingFiles(root)) {
            target.set(p, new Uint8Array(readFileSync(join(root, p))));
          }
        }
        const only = new Set(positionals);
        const changed: FileDiff[] = [];
        for (const p of [
          ...new Set([...base.keys(), ...target.keys()]),
        ].sort()) {
          if (only.size > 0 && !only.has(p)) {
            continue;
          }
          const b = base.get(p);
          const t = target.get(p);
          if (b !== undefined && t !== undefined && equalBytes(b, t)) {
            continue; // unchanged
          }
          changed.push(fileDiff(p, b, t));
        }
        if (json) {
          emit(changed);
          return 0;
        }
        if (changed.length === 0) {
          out('no changes');
          return 0;
        }
        for (const fd of changed) {
          out(`diff ${fd.path} (${fd.status})`);
          if (fd.binary) {
            out('  binary file differs');
            continue;
          }
          if (fd.truncated) {
            out('  file too large to diff');
            continue;
          }
          for (const line of fd.lines) {
            out(`${line.tag}${line.text}`);
          }
        }
        return 0;
      }
      case 'push': {
        const { values } = parseArgs({
          args: [...rest],
          options: {
            'no-land': { type: 'boolean' },
            message: { type: 'string', short: 'm' },
            'actor-kind': { type: 'string' },
          },
          allowPositionals: true,
        });
        const actorKind = parseCliActorKind(
          values['actor-kind'],
          values.message
        );
        if ('error' in actorKind) {
          throw usageError(actorKind.error);
        }
        const root = requireRoot(env.cwd);
        const cfg = loadConfig(root);
        const view = viewOf(cfg);
        const identity = loadIdentity(env.home);
        const local = await openLocal(root, cfg);
        const { heads, committed, ops } = await commitDiff(
          root,
          local,
          identity,
          view
        );
        const ahead = headsAhead(local, cfg.base, view);
        if (!committed && ahead === 0) {
          if (json) {
            emit({
              status: 'nothing_to_publish',
              branch: view,
              uploaded: null,
              rejected: [],
              heads: [...heads],
              synced: null,
              warnings: [],
            });
            return 0;
          }
          out('nothing to publish');
          return 0;
        }
        // A `-m "<why>"` attaches a signed provenance record (the reason for the
        // change) to the op(s) this push publishes — the ops just committed, or
        // (when nothing new was staged) the already-committed-but-unpublished
        // ops — persisted locally and shipped with the push, so the why is never
        // silently dropped and every clone carries it.
        const message = values.message;
        const provenance: Provenance[] = [];
        const whyTarget =
          ops.length > 0 ? ops : opsAhead(local, cfg.base, view);
        if (
          message !== undefined &&
          message.length > 0 &&
          whyTarget.length > 0
        ) {
          const provLog = new ProvenanceLog(local.store, repoScope(root, cfg));
          for (const op of whyTarget) {
            provenance.push(
              await provLog.record(
                op,
                {
                  intent: message,
                  reasoning: message,
                  actorKind: actorKind.kind,
                },
                identity
              )
            );
          }
        }
        const client = new Client(cfg.server, identity, env.fetchImpl);
        // Give every other member a key to what we publish, before uploading —
        // the bundle carries whatever caps the store holds at build time.
        await reshareToMembers(client, cfg.repo, local, heads, identity);
        const pushed = await client.push(cfg.repo, local, heads, provenance);
        out(
          `uploaded ${pushed.accepted.ops} op(s), ${pushed.accepted.objects} object(s)${
            pushed.accepted.prov > 0 ? `, ${pushed.accepted.prov} why` : ''
          }`
        );
        if (pushed.rejected.length > 0) {
          out(
            `rejected ${pushed.rejected.length} item(s): ${pushed.rejected.map((r) => r.reason).join('; ')}`
          );
        }
        const uploaded = {
          uploaded: pushed.accepted,
          rejected: pushed.rejected,
        };
        if (values['no-land'] === true) {
          if (json) {
            emit({
              status: 'uploaded',
              branch: view,
              ...uploaded,
              heads: [...heads],
              synced: false,
              warnings: [],
            });
            return 0;
          }
          out("uploaded (not landed — run 'thaddeus land' to publish)");
          return 0;
        }
        // Ship a merge claim per published op; an attesting host co-signs it.
        const landed = await landWithOwnerHandoff(
          client.land(
            cfg.repo,
            local,
            heads,
            view,
            mergeClaims(cfg.repo, whyTarget, identity)
          ),
          heads,
          uploaded
        );
        if (!landed.landed) {
          throw notLanded(landed, 'blocked by policy', {
            suffix: ' (content uploaded)',
            details: uploaded,
          });
        }
        const warnings = attestationWarnings(landed.attestations, err);
        const localOps = new Set(local.log.ops().map((o) => o.id));
        const allPresent = landed.heads.every((h) => localOps.has(h));
        if (allPresent) {
          await local.log.repoint(view, landed.heads);
          saveConfig(root, { ...cfg, base: [...landed.heads] });
        }
        if (json) {
          emit({
            status: 'landed',
            branch: view,
            ...uploaded,
            heads: [...landed.heads],
            synced: allPresent,
            warnings,
          });
          return 0;
        }
        if (allPresent) {
          out(`published to ${view} (${landed.heads.length} head(s))`);
        } else {
          out(
            'published, but the remote has changes not in your clone — re-clone to sync'
          );
        }
        return 0;
      }
      case 'land': {
        const { values, positionals } = parseArgs({
          args: [...rest],
          options: {
            'dry-run': { type: 'boolean' },
          },
          allowPositionals: true,
        });
        const root = requireRoot(env.cwd);
        const cfg = loadConfig(root);
        const view = viewOf(cfg);
        const identity = loadIdentity(env.home);
        const client = new Client(cfg.server, identity, env.fetchImpl);
        const branch = positionals[0];
        if (values['dry-run'] === true && branch === undefined) {
          throw usageError('usage: thaddeus land <branch> --dry-run [--json]');
        }
        // `land <branch>`: land that branch's ops into the current view, under
        // the server's policy. There is no merge ceremony — landing IS the
        // merge; the ops were signed at commit, this is one governed re-point.
        if (branch !== undefined) {
          if (branch === view) {
            throw usageError(`cannot land ${branch} into itself`);
          }
          const backend = new FileBackend(storePath(root, cfg));
          const local = await new Platform().openDurable(cfg.repo, backend);
          const views = await client.listViews(cfg.repo, local);
          const source = await fetchInspectView({
            client,
            repoName: cfg.repo,
            local,
            backend,
            remoteView: branch,
            views,
          });
          try {
            if (values['dry-run'] === true) {
              const { incoming, conflicts } = previewLand(local, view, source);
              if (json) {
                emit({
                  from: branch,
                  into: view,
                  incoming: incoming.map((op) => op.id),
                  conflicts,
                });
                return 0;
              }
              out(
                `dry-run: ${branch} into ${view} (${incoming.length} incoming op(s))`
              );
              if (conflicts.length === 0) {
                out('no conflicts');
              } else {
                outConflicts(conflicts, out);
              }
              return 0;
            }
            const before = await readyToSwitch(
              root,
              local,
              cfg,
              view,
              identity
            );
            const branchHeads = [...local.log.heads(source)];
            if (branchHeads.length === 0) {
              if (json) {
                emit({
                  status: 'nothing_to_land',
                  from: branch,
                  into: view,
                  incoming: [],
                  heads: [...local.log.heads(view)],
                  synced: null,
                  warnings: [],
                });
                return 0;
              }
              out(`branch ${branch} has nothing to land`);
              return 0;
            }
            const { incoming } = previewLand(local, view, source);
            const landed = await landWithOwnerHandoff(
              client.land(
                cfg.repo,
                local,
                branchHeads,
                view,
                mergeClaims(cfg.repo, incoming, identity)
              ),
              branchHeads
            );
            if (!landed.landed) {
              throw notLanded(landed, 'blocked by policy', {
                printConflicts: true,
              });
            }
            const warnings = attestationWarnings(landed.attestations, err);
            const localOps = new Set(local.log.ops().map((o) => o.id));
            const result = {
              status: 'landed',
              from: branch,
              into: view,
              incoming: incoming.map((op) => op.id),
              heads: [...landed.heads],
              warnings,
            };
            if (!landed.heads.every((h) => localOps.has(h))) {
              if (json) {
                emit({ ...result, synced: false });
                return 0;
              }
              out(
                'landed, but the remote has changes not in your clone — pull'
              );
              return 0;
            }
            await local.log.repoint(view, landed.heads);
            await retree(root, local, view, identity, before);
            saveConfig(root, { ...cfg, base: [...landed.heads] });
            if (json) {
              emit({ ...result, synced: true });
              return 0;
            }
            out(
              `landed ${branch} into ${view} (${incoming.length} op(s), ${landed.heads.length} head(s))`
            );
            return 0;
          } finally {
            await dropInspectViews(local, [source]);
          }
        }
        const local = await openLocal(root, cfg);
        const heads = [...local.log.heads(view)];
        // Mint a merge claim for each committed-but-unpublished op being landed.
        const claims = mergeClaims(
          cfg.repo,
          opsAhead(local, cfg.base, view),
          identity
        );
        const incoming = opsAhead(local, cfg.base, view).map((op) => op.id);
        const landed = await landWithOwnerHandoff(
          client.land(cfg.repo, local, heads, view, claims),
          heads
        );
        if (!landed.landed) {
          throw notLanded(landed, 'nothing to land', { printConflicts: true });
        }
        const warnings = attestationWarnings(landed.attestations, err);
        const localOps = new Set(local.log.ops().map((o) => o.id));
        const allPresent = landed.heads.every((h) => localOps.has(h));
        if (allPresent) {
          await local.log.repoint(view, landed.heads);
          saveConfig(root, { ...cfg, base: [...landed.heads] });
        }
        if (json) {
          emit({
            status: 'landed',
            from: null,
            into: view,
            incoming,
            heads: [...landed.heads],
            synced: allPresent,
            warnings,
          });
          return 0;
        }
        if (allPresent) {
          out(`landed to ${view} (${landed.heads.length} head(s))`);
        } else {
          out(
            'published, but the remote has changes not in your clone — re-clone to sync'
          );
        }
        return 0;
      }
      case 'bisect':
      case 'revert':
        return await runRecovery(command, rest, env, io);
      case 'conflicts': {
        const { values, positionals } = parseArgs({
          args: rest,
          allowPositionals: true,
          options: {
            credential: { type: 'string' },
            seq: { type: 'string' },
            side: { type: 'string' },
          },
        });
        const [workspace, path] = positionals;
        const { side } = values;
        const seq = values.seq === undefined ? undefined : Number(values.seq);
        if (
          !values.credential ||
          workspace === undefined ||
          !WORKSPACE_ID.test(workspace) ||
          positionals.length > 2 ||
          (side !== undefined &&
            (path === undefined ||
              (side !== 'base' && side !== 'ours' && side !== 'theirs'))) ||
          (seq !== undefined && (!Number.isSafeInteger(seq) || seq < 1))
        )
          throw usageError(HELP.conflicts);
        const c = new CredentialFile(
          resolve(env.cwd, values.credential)
        ).current();
        const client = new WorkspaceClient({
          url: c.url,
          tenant: c.tenant,
          repo: c.repo,
          key: credentialKey(c),
          token: c.token,
          ...(env.fetchImpl !== undefined ? { fetch: env.fetchImpl } : {}),
        });
        const result = await client.conflicts(workspace, {
          ...(side === undefined ? {} : { side }),
          ...(seq === undefined ? {} : { seq }),
          ...(path === undefined ? {} : { path }),
        });
        if (result === null) {
          if (json) emit(null);
          else out('no conflicts');
          return 0;
        }
        const { contents, ...record } = result;
        if (json) {
          const base64 = (bytes: Uint8Array | null | undefined) =>
            bytes == null ? bytes : Buffer.from(bytes).toString('base64');
          emit(
            contents !== undefined
              ? {
                  ...record,
                  base64: {
                    base: base64(contents.base),
                    ours: base64(contents.ours),
                    theirs: base64(contents.theirs),
                  },
                }
              : record
          );
          return 0;
        }
        out(
          `${record.state} at ${record.seq} (${record.entry}) by ${record.actor.subject}`
        );
        if (record.resolves) out(`resolves ${record.resolves}`);
        out(
          `base ${record.from.revision}  ours ${record.ours}  theirs ${record.to.revision}`
        );
        for (const file of record.files) {
          if (path !== undefined && path !== file.path) continue;
          out(
            `${file.path} (${file.reason}, ${file.result?.kind ?? 'unresolved'})`
          );
          for (const side of ['base', 'ours', 'theirs'] as const) {
            const bytes = contents?.[side];
            out(
              `  ${side} ${file[side] ?? 'absent'}${bytes != null ? ' ' + JSON.stringify(new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)) : ''}`
            );
          }
        }
        return 0;
      }
      case 'edit-targets':
      case 'edit-function':
        return await structuredCommand(command, rest, env, io);
      case 'rename': {
        if (rest.some((arg) => /^--(credential|at|retry)(=|$)/.test(arg)))
          return await structuredCommand(command, rest, env, io);
        const { values, positionals } = parseArgs({
          args: [...rest],
          options: {
            message: { type: 'string', short: 'm' },
            'actor-kind': { type: 'string' },
            'no-land': { type: 'boolean' },
          },
          allowPositionals: true,
        });
        const [oldName, newName] = positionals;
        if (oldName === undefined || newName === undefined) {
          throw usageError('usage: thaddeus rename <old> <new> [-m "<why>"]');
        }
        const actorKind = parseCliActorKind(
          values['actor-kind'],
          values.message
        );
        if ('error' in actorKind) {
          throw usageError(actorKind.error);
        }
        const root = requireRoot(env.cwd);
        const cfg = loadConfig(root);
        const view = viewOf(cfg);
        const identity = loadIdentity(env.home);
        const local = await openLocal(root, cfg);
        // Fold any pending disk edits into main first, so the rename operates on
        // the latest committed code.
        await commitDiff(root, local, identity, view);
        // Open a workspace over main and resolve the symbol by its current name.
        const ws = Workspace.open(local.log, local.store, {
          source: view,
          reader: identity,
          name: 'rename',
        });
        // Hydrate identity from the durable SymbolOp log first: every rename
        // runs in its own process, so without replaying the landed chain the
        // current name would mint a fresh birth id and the chain would fork
        // (a watcher would see removed+defined instead of the next renamed).
        const symopLog = await SymbolOpLog.load(repoScope(root, cfg));
        const graph = SymbolGraph.over(ws, {
          extractor: new HeuristicExtractor(),
          ops: symopLog,
        });
        await graph.syncRenames(symopLog.all());
        const symbolId = await graph.resolve(oldName);
        if (symbolId === null) {
          throw new CliError('not_found', `no symbol named ${oldName}`);
        }
        // rename mints one signed SymbolOp + rewrites the text as P03 ops.
        const { symbolOp, ops } = await graph.rename(
          symbolId,
          newName,
          identity
        );
        if (ops.length === 0) {
          if (json) {
            emit({
              status: 'nothing_renamed',
              from: oldName,
              to: newName,
              symbol: symbolId,
              edits: 0,
              branch: view,
              heads: [...local.log.heads(view)],
              synced: null,
              warnings: [],
            });
            return 0;
          }
          out('nothing renamed');
          return 0;
        }
        // Legacy encrypted repositories have no workspace journal. Keep the
        // rendered ops off the working branch until the upload includes the
        // signed rename, so a failed upload cannot leave text for push alone.
        const heads = [...local.log.heads('rename')];
        // A `-m "<why>"` attaches a signed provenance record to each rendered op.
        const provenance: Provenance[] = [];
        const message = values.message;
        if (message !== undefined && message.length > 0) {
          const provLog = new ProvenanceLog(local.store, repoScope(root, cfg));
          for (const op of ops) {
            provenance.push(
              await provLog.record(
                op,
                {
                  intent: message,
                  reasoning: message,
                  actorKind: actorKind.kind,
                },
                identity
              )
            );
          }
        }
        const client = new Client(cfg.server, identity, env.fetchImpl);
        // The rewritten files are new objects, sealed to us alone — share them.
        await reshareToMembers(client, cfg.repo, local, heads, identity);
        const pushed = await client.push(cfg.repo, local, heads, provenance, [
          symbolOp,
        ]);
        const refused = pushed.rejected.find((r) => r.kind === 'symop');
        if (refused !== undefined)
          throw new CliError(
            'rejected',
            `rename record rejected: ${refused.reason}`,
            { details: { rejected: pushed.rejected } }
          );
        await symopLog.ingest(symbolOp);
        await local.log.repoint(view, heads);
        await materializeToDisk(local, view, identity, root);
        const renamed = {
          from: oldName,
          to: newName,
          symbol: symbolOp.symbol,
          edits: ops.length,
          branch: view,
          uploaded: pushed.accepted,
          rejected: pushed.rejected,
        };
        out(
          `renamed ${oldName} → ${newName} (symbol ${symbolOp.symbol.slice(0, 10)}, ${ops.length} edit(s), ${pushed.accepted.symop} symbol op)`
        );
        if (values['no-land'] === true) {
          if (json) {
            emit({
              status: 'uploaded',
              ...renamed,
              heads: [...heads],
              synced: false,
              warnings: [],
            });
            return 0;
          }
          out("uploaded (not landed — run 'thaddeus land' to publish)");
          return 0;
        }
        const landed = await landWithOwnerHandoff(
          client.land(
            cfg.repo,
            local,
            heads,
            view,
            mergeClaims(cfg.repo, ops, identity)
          ),
          heads,
          renamed
        );
        if (!landed.landed) {
          throw notLanded(landed, 'blocked by policy', {
            suffix: ' (content uploaded)',
            details: renamed,
          });
        }
        const warnings = attestationWarnings(landed.attestations, err);
        const localOps = new Set(local.log.ops().map((o) => o.id));
        const synced = landed.heads.every((h) => localOps.has(h));
        if (synced) {
          await local.log.repoint(view, landed.heads);
          saveConfig(root, { ...cfg, base: [...landed.heads] });
        }
        if (json) {
          emit({
            status: 'landed',
            ...renamed,
            heads: [...landed.heads],
            synced,
            warnings,
          });
          return 0;
        }
        if (synced) {
          out(`published to ${view} (${landed.heads.length} head(s))`);
        } else {
          out(
            'published, but the remote has changes not in your clone — re-clone to sync'
          );
        }
        return 0;
      }
      case 'history': {
        const arg = rest.find((a) => !a.startsWith('-'));
        if (arg === undefined) {
          throw usageError('usage: thaddeus history <symbol>');
        }
        const root = requireRoot(env.cwd);
        const cfg = loadConfig(root);
        const view = viewOf(cfg);
        const identity = loadIdentity(env.home);
        const local = await openLocal(root, cfg);
        const symopLog = await SymbolOpLog.load(repoScope(root, cfg));
        // Resolve `arg` as a current symbol name (via the graph); fall back to
        // treating it as a raw symbol id (e.g. an old, now-renamed name's id).
        const ws = Workspace.open(local.log, local.store, {
          source: view,
          reader: identity,
          name: 'history',
        });
        const graph = SymbolGraph.over(ws, {
          extractor: new HeuristicExtractor(),
          ops: symopLog,
        });
        // Replay durable renames before resolving the live name so the ledger
        // binds it to the original stable symbol id, just as `rename` does.
        await graph.syncRenames(symopLog.all());
        // Resolve in three ways: a live symbol NAME, a full symbol id, or an id
        // PREFIX (as `rename` prints), matched against known records.
        let symbolId = await graph.resolve(arg);
        if (symbolId === null) {
          const ids = [...new Set(symopLog.all().map((o) => o.symbol))];
          const matches = ids.filter((id) => id.startsWith(arg));
          if (matches.length > 1) {
            throw new CliError(
              'ambiguous',
              `ambiguous symbol prefix ${arg} (${matches.length} matches)`,
              { exit: 2 }
            );
          }
          symbolId = matches.length === 1 ? matches[0] : arg;
        }
        const chain = symopLog.forSymbol(symbolId);
        if (json) {
          emit({
            symbol: symbolId,
            renames: chain.map((op) => ({
              from: op.from,
              to: op.to,
              verified: symopLog.verify(op),
              author: op.author,
            })),
          });
          return 0;
        }
        if (chain.length === 0) {
          out(`no rename history for ${arg}`);
          return 0;
        }
        for (const op of chain) {
          out(
            `  ${op.from} → ${op.to}  ${trustMark(checked(symopLog.verify(op)))}  by ${op.author}`
          );
        }
        return 0;
      }
      case 'log': {
        const { values } = parseArgs({
          args: [...rest],
          options: {
            path: { type: 'string' },
            since: { type: 'string' },
            until: { type: 'string' },
          },
          allowPositionals: true,
        });
        if (
          values.path !== undefined &&
          values.path
            .split('/')
            .some((part) => part === '' || part === '.' || part === '..')
        ) {
          throw usageError(
            'invalid --path: expected an exact repository-relative path'
          );
        }
        const root = requireRoot(env.cwd);
        const cfg = loadConfig(root);
        const view = viewOf(cfg);
        const local = await openLocal(root, cfg);
        const provLog = await ProvenanceLog.load(
          local.store,
          repoScope(root, cfg)
        );
        const vetoLog = await VetoLog.load(repoScope(root, cfg));
        const reviews = await localReviews(root, cfg, local);
        // --since/--until filter by the op's signed wall-clock timestamp
        // (op.at), both bounds inclusive. Parse the bounds AND op.at to instants
        // (epoch ms) and compare those — a lexical string compare would misorder
        // a non-UTC offset like `+05:30` against op.at's canonical `…Z` form.
        const sinceMs =
          values.since !== undefined ? Date.parse(values.since) : undefined;
        // A path query includes the last UTC day. Plain log keeps its
        // existing midnight cutoff for date-only bounds.
        const until =
          values.path !== undefined &&
          values.until !== undefined &&
          /^\d{4}-\d{2}-\d{2}$/.test(values.until)
            ? `${values.until}T23:59:59.999Z`
            : values.until;
        const untilMs = until !== undefined ? Date.parse(until) : undefined;
        if (sinceMs !== undefined && Number.isNaN(sinceMs)) {
          throw usageError(`invalid --since: ${values.since}`);
        }
        if (untilMs !== undefined && Number.isNaN(untilMs)) {
          throw usageError(`invalid --until: ${values.until}`);
        }
        const ops = opsOnView(local, view).filter((op) => {
          if (values.path !== undefined && op.path !== values.path)
            return false;
          const t = Date.parse(op.at);
          return (
            (sinceMs === undefined || t >= sinceMs) &&
            (untilMs === undefined || t <= untilMs)
          );
        });
        const isVetoed = (op: Op): boolean =>
          [...vetoLog.forOp(op.id), ...reviews.vetoes()].some(
            (v) => reviews.status(v, op) === 'active'
          );
        if (json) {
          emit(
            ops.map((op) => ({
              id: op.id,
              at: op.at,
              path: op.path,
              author: op.author,
              vetoed: isVetoed(op),
              reviewState: 'last-synced',
              why: provLog.forOp(op.id).map((p) => ({
                status: provLog.status(p),
                actor_kind: p.actor_kind,
                intent: p.intent,
              })),
            }))
          );
          return 0;
        }
        if (ops.length === 0) {
          out('no history');
          return 0;
        }
        out('review state: last-synced; pull to refresh');
        for (const op of ops) {
          const why = provLog.forOp(op.id);
          // A blocking marker reflects authority in the last-synced review history.
          out(
            `${op.id.slice(0, 10)}  ${op.at}  ${op.path}${isVetoed(op) ? '  ⛔ vetoed' : ''}`
          );
          // A why whose signature does not check out keeps its mark, and its
          // text is quoted, so nothing in it (a "; ", a newline) can pass
          // for a signed why after it.
          const intents = why.map((p) => {
            const status = provLog.status(p);
            return status === 'verified'
              ? p.intent
              : `${trustMark(status)} ${JSON.stringify(p.intent)}`;
          });
          out(`    ${intents.length > 0 ? intents.join('; ') : '(no why)'}`);
        }
        return 0;
      }
      case 'next': {
        const { positionals } = parseArgs({
          args: rest,
          allowPositionals: true,
        });
        const tag = positionals[0];
        if (tag === undefined || tag.length === 0 || positionals.length !== 1) {
          throw usageError('usage: thaddeus next <tag> [--json]');
        }
        const root = requireRoot(env.cwd);
        const cfg = loadConfig(root);
        const client = new Client(
          cfg.server,
          loadIdentity(env.home),
          env.fetchImpl
        );
        const remote = new RemoteHistory(client, await openLocal(root, cfg));
        const { repo, release } = await remote.release(tag);
        await remote.pin(root, cfg);
        outputNext(repo, release, io);
        return 0;
      }
      case 'query':
        return await runQuery(rest, env, io);
      case 'why':
        return await runQuery(['why', ...rest], env, io);
      case 'schedule-reveal': {
        const { values, positionals } = parseArgs({
          args: [...rest],
          options: {
            at: { type: 'string' },
          },
          allowPositionals: true,
        });
        const path = positionals[0];
        if (path === undefined || values.at === undefined) {
          throw usageError(
            'usage: thaddeus schedule-reveal <path> --at <ISO> [--json]'
          );
        }
        const atMs = Date.parse(values.at);
        if (Number.isNaN(atMs)) {
          throw usageError(`invalid --at timestamp: ${values.at}`);
        }
        if (positionals.length > 1) {
          throw usageError(
            'schedule-reveal accepts exactly one committed path'
          );
        }
        const root = requireRoot(env.cwd);
        const cfg = loadConfig(root);
        const identity = loadIdentity(env.home);
        const local = await openLocal(root, cfg);
        const entry = local.log.materialize(viewOf(cfg), identity).get(path);
        if (entry === undefined || entry.ref === null) {
          throw new CliError('not_found', `no committed file at ${path}`);
        }
        const at = new Date(atMs).toISOString();
        const result = await new Client(
          cfg.server,
          identity,
          env.fetchImpl
        ).scheduleReveal(cfg.repo, local.store, entry.ref, at);
        if (json) {
          emit({ path, ...result });
        } else if (result.released) {
          out(`revealed ${path} publicly (scheduled for ${result.at})`);
        } else {
          out(
            `${result.scheduled ? 'scheduled' : 'already scheduled'} ${path} for public reveal at ${result.at}`
          );
        }
        return 0;
      }
      case 'reveal': {
        const { positionals } = parseArgs({
          args: [...rest],
          options: {},
          allowPositionals: true,
        });
        const path = positionals[0];
        if (path === undefined || positionals.length > 1) {
          throw usageError('usage: thaddeus reveal <path> [--json]');
        }
        const root = requireRoot(env.cwd);
        const cfg = loadConfig(root);
        const identity = loadIdentity(env.home);
        const local = await openLocal(root, cfg);
        const entry = local.log.materialize(viewOf(cfg), identity).get(path);
        if (entry === undefined || entry.ref === null) {
          throw new CliError('not_found', `no committed file at ${path}`);
        }
        const result = await new Client(
          cfg.server,
          identity,
          env.fetchImpl
        ).reveal(cfg.repo, local.store, entry.ref);
        if (json) {
          emit({ path, ...result });
        } else if (result.public) {
          out(
            result.released
              ? `revealed ${path} publicly`
              : `${path} is already public`
          );
        } else {
          out(`${path} remains private — its scheduled time has not arrived`);
        }
        return 0;
      }
      case 'veto': {
        const { values, positionals } = parseArgs({
          args: [...rest],
          options: {
            message: { type: 'string', short: 'm' },
            grant: { type: 'string' },
          },
          allowPositionals: true,
        });
        const prefix = positionals[0];
        if (prefix === undefined) {
          throw usageError(
            'usage: thaddeus veto <op> [-m "<reason>"] [--grant id] | veto withdraw <veto-id> [-m reason]'
          );
        }
        const root = requireRoot(env.cwd);
        const cfg = loadConfig(root);
        const view = viewOf(cfg);
        const identity = loadIdentity(env.home);
        const local = await openLocal(root, cfg);
        const client = new Client(cfg.server, identity, env.fetchImpl);
        const reviews = await localReviews(root, cfg, local);
        if (prefix === 'withdraw') {
          const id = positionals[1];
          if (id === undefined) {
            throw usageError(
              'usage: thaddeus veto withdraw <veto-id> [-m reason]'
            );
          }
          const withdrawal = signVetoWithdrawal(
            {
              repo: cfg.repo,
              veto: id,
              reason: values.message ?? 'withdrawn',
              at: new Date().toISOString(),
            },
            identity
          );
          const result = await client.withdrawVeto(cfg.repo, withdrawal);
          if (!result.withdrawn) {
            throw new CliError('rejected', 'veto withdrawal not accepted');
          }
          out(`withdrew veto ${id}`);
          const warnings = await cacheReviewMutation(
            client,
            cfg,
            reviews,
            () => reviews.import({ kind: 'withdraw', withdrawal }),
            out
          );
          if (json) emit({ withdrawn: id, warnings });
          return 0;
        }
        // Resolve a short op-id prefix (as printed by `log`) to a full op.
        const matches = opsOnView(local, view).filter((o) =>
          o.id.startsWith(prefix)
        );
        const op = singleOp(matches, prefix);
        const reason = values.message ?? 'vetoed';
        let grant = 'owner';
        let selectedCapability: ReviewerCapability | undefined;
        if (
          identity.did !== local.headRecords.owner ||
          (values.grant !== undefined && values.grant !== 'owner')
        ) {
          const capabilities = await client.listReviewers(
            cfg.repo,
            local.headRecords.owner!
          );
          const grants = capabilities
            .filter(
              (cap) =>
                cap.reviewer === identity.did &&
                cap.paths.some((path) => reviewScopeMatches(path, op.path))
            )
            .map((cap) => reviewerCapabilityId(cap))
            .sort();
          const selected =
            values.grant === undefined
              ? grants[0]
              : grants.find((id) => id === values.grant);
          if (selected === undefined) {
            throw new CliError(
              'forbidden',
              'no active reviewer grant covers this operation'
            );
          }
          grant = selected;
          selectedCapability = capabilities.find(
            (cap) => reviewerCapabilityId(cap) === selected
          );
        }
        const veto = signScopedVeto(
          {
            repo: cfg.repo,
            grant,
            op: op.id,
            reason,
            at: new Date().toISOString(),
          },
          identity
        );
        const pushed = await client.pushVetoes(cfg.repo, [veto]);
        if (pushed.accepted.veto === 0) {
          throw new CliError(
            'rejected',
            `veto not accepted${
              pushed.rejected.length > 0
                ? `: ${pushed.rejected.map((r) => r.reason).join('; ')}`
                : ''
            }`,
            { details: { rejected: pushed.rejected } }
          );
        }
        out(`vetoed ${op.id.slice(0, 10)}: ${reason} [${vetoId(veto)}]`);
        const warnings = await cacheReviewMutation(
          client,
          cfg,
          reviews,
          async () => {
            if (selectedCapability !== undefined)
              await reviews.import({
                kind: 'grant',
                capability: selectedCapability,
              });
            // Keep the signed veto without inventing a server receipt timestamp.
            await new VetoLog(repoScope(root, cfg)).ingest(veto);
          },
          out
        );
        if (json) {
          emit({ veto: vetoId(veto), op: op.id, reason, grant, warnings });
        }
        return 0;
      }
      case 'vetoes': {
        const prefix = rest.find((a) => !a.startsWith('-'));
        if (prefix === undefined) {
          throw usageError('usage: thaddeus vetoes <op>');
        }
        const root = requireRoot(env.cwd);
        const cfg = loadConfig(root);
        const view = viewOf(cfg);
        const local = await openLocal(root, cfg);
        const vetoLog = await VetoLog.load(repoScope(root, cfg));
        const reviews = await localReviews(root, cfg, local);
        const op = singleOp(
          opsOnView(local, view).filter((o) => o.id.startsWith(prefix)),
          prefix
        );
        const records = [
          ...new Map(
            [
              ...vetoLog.forOp(op.id),
              ...reviews.vetoes().filter((v) => v.op === op.id),
            ].map((v) => [vetoId(v), v])
          ).values(),
        ];
        if (json) {
          emit({
            op: { id: op.id, path: op.path },
            reviewState: 'last-synced',
            vetoes: records.map((v) => ({
              id: vetoId(v),
              status: checked(verifyVeto(v)),
              lifecycle: reviews.status(v, op),
              reviewer: v.reviewer,
              reason: v.reason,
              at: v.at,
            })),
          });
          return 0;
        }
        if (records.length === 0) {
          out('no vetoes');
          return 0;
        }
        out('review state: last-synced; pull to refresh');
        out(`op ${op.id.slice(0, 10)}  ${op.path}`);
        for (const v of records) {
          out(
            `  ${trustMark(checked(verifyVeto(v)))} [${reviews.status(v, op)}] ${vetoId(v)} ${v.reviewer}: ${v.reason}`
          );
        }
        return 0;
      }
      case 'release': {
        const { values, positionals } = parseArgs({
          args: [...rest],
          options: {
            view: { type: 'string' },
            notes: { type: 'string' },
            'notes-file': { type: 'string' },
            artifact: { type: 'string', multiple: true },
            'artifact-uri': { type: 'string', multiple: true },
          },
          allowPositionals: true,
        });
        const tag = positionals[0];
        if (tag === undefined || tag.length === 0 || positionals.length > 1) {
          throw usageError(
            'usage: thaddeus release <tag> [--view <branch>] [--notes <text>] [--notes-file <path>] [--artifact <path>]... [--artifact-uri <name=uri,sha256=<hex>>]... [--json]'
          );
        }
        if (values.notes !== undefined && values['notes-file'] !== undefined) {
          throw usageError('use either --notes or --notes-file, not both');
        }
        const root = requireRoot(env.cwd);
        const cfg = loadConfig(root);
        const view = values.view ?? viewOf(cfg) ?? 'main';
        let notes = values.notes ?? null;
        if (values['notes-file'] !== undefined) {
          const path = isAbsolute(values['notes-file'])
            ? values['notes-file']
            : join(env.cwd, values['notes-file']);
          notes = readFileSync(path, 'utf8');
        }
        if (notes !== null && notes.length === 0) {
          throw usageError('release notes must not be empty');
        }

        const artifacts: ReleaseArtifact[] = [];
        for (const pathArg of values.artifact ?? []) {
          const path = isAbsolute(pathArg) ? pathArg : join(env.cwd, pathArg);
          const bytes = new Uint8Array(readFileSync(path));
          const sha256 = createHash('sha256').update(bytes).digest('hex');
          artifacts.push({
            name: basename(pathArg),
            uri: `urn:sha256:${sha256}`,
            sha256,
            size: bytes.byteLength,
            mediaType: null,
          });
        }
        for (const value of values['artifact-uri'] ?? []) {
          const artifact = parseArtifactUri(value);
          if (artifact === null) {
            throw usageError(
              `invalid --artifact-uri: ${value} (expected name=uri,sha256=<64 hex>)`
            );
          }
          artifacts.push(artifact);
        }

        const identity = loadIdentity(env.home);
        const client = new Client(cfg.server, identity, env.fetchImpl);
        const backend = new FileBackend(storePath(root, cfg));
        const local = await new Platform().openDurable(cfg.repo, backend);
        const inspect = await fetchInspectView({
          client,
          repoName: cfg.repo,
          local,
          backend,
          remoteView: view,
        });
        try {
          const at = new Date().toISOString();
          const release = signRelease(
            {
              repo: cfg.repo,
              tag,
              view,
              at,
              heads: [...local.log.heads(inspect)],
              commits: opsOnView(local, inspect).map((op) => op.id),
              notes,
              artifacts,
            },
            identity
          );
          const claim = signClaim(
            { repo: cfg.repo, ref: release.id, kind: 'release', at },
            identity
          );
          const outcome = await client.createReleaseWithOutcome(
            cfg.repo,
            release,
            claim
          );
          const created = outcome.release;
          attestationWarnings(outcome.attestations, err);
          if (json) {
            emit(releaseJson(created));
          } else {
            out(
              `released ${created.tag} from ${created.view} (${created.commits.length} commit(s), ${created.artifacts.length} artifact(s))`
            );
            out(`  id ${created.id}`);
          }
          return 0;
        } finally {
          await dropInspectViews(local, [inspect]);
        }
      }
      case 'releases': {
        const { positionals } = parseArgs({
          args: [...rest],
          options: {},
          allowPositionals: true,
        });
        if (positionals.length > 1) {
          throw usageError('usage: thaddeus releases [tag] [--json]');
        }
        const root = requireRoot(env.cwd);
        const cfg = loadConfig(root);
        const identity = loadIdentity(env.home);
        const client = new Client(cfg.server, identity, env.fetchImpl);
        const tag = positionals[0];
        if (tag !== undefined) {
          const release = await client.getRelease(cfg.repo, tag);
          if (json) {
            emit(releaseJson(release));
          } else {
            outRelease(release, out);
          }
          return 0;
        }
        const releases = await client.listReleases(cfg.repo);
        if (json) {
          emit(releases.map(releaseJson));
          return 0;
        }
        if (releases.length === 0) {
          out('no releases');
          return 0;
        }
        for (const release of releases) {
          out(
            `${release.tag}  ${release.at}  ${release.view}  ${release.commits.length} commit(s)`
          );
        }
        return 0;
      }
      case 'policy': {
        const { values, positionals } = parseArgs({
          args: [...rest],
          options: {
            'require-provenance': { type: 'boolean' },
            'require-checks': { type: 'string' },
            protect: { type: 'string' },
            allow: { type: 'string' },
            'forbid-deletes': { type: 'boolean' },
            'forbid-paths': { type: 'string' },
            'release-creators': { type: 'string' },
            'release-allow': { type: 'string' },
          },
          allowPositionals: true,
        });
        const action = positionals[0];
        const mutationFlag =
          values['require-provenance'] === true ||
          values['require-checks'] !== undefined ||
          values.protect !== undefined ||
          values.allow !== undefined ||
          values['forbid-deletes'] === true ||
          values['forbid-paths'] !== undefined ||
          values['release-creators'] !== undefined ||
          values['release-allow'] !== undefined;
        const root = requireRoot(env.cwd);
        const cfg = loadConfig(root);
        const identity = loadIdentity(env.home);
        const client = new Client(cfg.server, identity, env.fetchImpl);

        if (action === undefined) {
          if (mutationFlag) {
            throw usageError("use 'thaddeus policy set ...' to change policy");
          }
          const policy = await client.getPolicy(cfg.repo);
          if (json) {
            emit(policy);
          } else {
            for (const line of describePolicy(policy)) out(line);
          }
          return 0;
        }

        if (action === 'clear') {
          if (positionals.length > 1 || mutationFlag) {
            throw usageError('usage: thaddeus policy clear [--json]');
          }
          const policy = await client.setPolicy(cfg.repo, defaultRepoPolicy());
          if (json) {
            emit(policy);
          } else {
            out('policy cleared');
          }
          return 0;
        }

        if (action !== 'set' || positionals.length > 1) {
          throw usageError('usage: thaddeus policy [set|clear] [--json]');
        }

        const protect = csv(values.protect);
        const allow = csv(values.allow);
        const forbidPaths = csv(values['forbid-paths']);
        const checkerKinds = csv(values['require-checks']);
        const releaseAllow = csv(values['release-allow']);
        const releaseCreators = values['release-creators'];
        if (values.protect !== undefined && protect.length === 0) {
          throw usageError(
            'invalid --protect: expected comma-separated path globs'
          );
        }
        if (values.allow !== undefined && allow.length === 0) {
          throw usageError('invalid --allow: expected comma-separated dids');
        }
        if (values.allow !== undefined && protect.length === 0) {
          throw usageError('--allow requires --protect');
        }
        if (values['forbid-paths'] !== undefined && forbidPaths.length === 0) {
          throw usageError(
            'invalid --forbid-paths: expected comma-separated path globs'
          );
        }
        if (
          values['require-checks'] !== undefined &&
          checkerKinds.length === 0
        ) {
          throw usageError(
            'invalid --require-checks: expected comma-separated checker kinds'
          );
        }
        if (
          releaseCreators !== undefined &&
          releaseCreators !== 'owner' &&
          releaseCreators !== 'delegates' &&
          releaseCreators !== 'allowList'
        ) {
          throw usageError(
            'invalid --release-creators: expected owner, delegates, or allowList'
          );
        }
        if (
          values['release-allow'] !== undefined &&
          releaseAllow.length === 0
        ) {
          throw usageError(
            'invalid --release-allow: expected comma-separated dids'
          );
        }
        if (
          values['release-allow'] !== undefined &&
          releaseCreators !== 'allowList'
        ) {
          throw usageError(
            '--release-allow requires --release-creators allowList'
          );
        }

        const policy: RepoPolicyRecord = {
          version: 1,
          restrictPaths:
            protect.length > 0
              ? [
                  {
                    protect,
                    allow: allow.length > 0 ? allow : [identity.did],
                    name: 'protected paths',
                  },
                ]
              : [],
          standingQueries: [
            ...(values['forbid-deletes'] === true
              ? [{ kind: 'forbidDeletes' as const, name: 'forbid deletes' }]
              : []),
            ...(forbidPaths.length > 0
              ? [
                  {
                    kind: 'forbidPaths' as const,
                    paths: forbidPaths,
                    name: 'forbid paths',
                  },
                ]
              : []),
          ],
          requireVerifiedProvenance: values['require-provenance'] === true,
          requirePassingChecks:
            checkerKinds.length > 0 ? { checkerKinds } : null,
          release: {
            creators: releaseCreators ?? 'owner',
            allow: releaseAllow,
          },
        };
        if (policyIsDefault(policy)) {
          throw usageError(
            'policy set needs at least one non-default rule — use --require-provenance, --require-checks, --protect, --forbid-deletes, --forbid-paths, or --release-creators'
          );
        }
        const replacementWarning: string[] = [];
        if (!json) {
          let existing: RepoPolicyRecord;
          try {
            existing = await client.getPolicy(cfg.repo);
          } catch (error) {
            throw policyNotSet(error);
          }
          if (!policyIsDefault(existing) && !policyEquals(existing, policy)) {
            replacementWarning.push('replacing existing policy:');
            for (const line of describePolicy(existing).slice(1)) {
              replacementWarning.push(`  old ${line.trim()}`);
            }
            replacementWarning.push('with:');
            for (const line of describePolicy(policy).slice(1)) {
              replacementWarning.push(`  new ${line.trim()}`);
            }
          }
        }
        let saved: RepoPolicyRecord;
        try {
          saved = await client.setPolicy(cfg.repo, policy);
        } catch (error) {
          throw policyNotSet(error);
        }
        if (json) {
          emit(saved);
        } else {
          for (const line of replacementWarning) out(line);
          for (const line of describePolicy(saved)) out(line);
        }
        return 0;
      }
      case 'reviewer': {
        const { values, positionals } = parseArgs({
          args: [...rest],
          options: {
            paths: { type: 'string' },
            'max-vetoes-per-hour': { type: 'string' },
            'max-active-vetoes': { type: 'string' },
            message: { type: 'string', short: 'm' },
          },
          allowPositionals: true,
        });
        const [action, target] = positionals;
        if (
          !['grant', 'list', 'revoke'].includes(action ?? '') ||
          (action !== 'list' && target === undefined)
        ) {
          throw usageError(
            'usage: thaddeus reviewer grant <did> --paths a,b | list [--json] | revoke <grant-id> [-m reason]'
          );
        }
        const root = requireRoot(env.cwd, 'not a thaddeus working copy');
        const cfg = loadConfig(root);
        const local = await openLocal(root, cfg);
        const identity = loadIdentity(env.home);
        const reviews = await localReviews(root, cfg, local);
        const client = new Client(cfg.server, identity, env.fetchImpl);
        if (action === 'list') {
          const caps = await client.listReviewers(
            cfg.repo,
            local.headRecords.owner!
          );
          await syncReviews(client, cfg, reviews);
          const rows = caps.map((cap) => ({
            id: reviewerCapabilityId(cap),
            reviewer: cap.reviewer,
            paths: cap.paths,
            maxVetoesPerHour: cap.maxVetoesPerHour,
            maxActiveVetoes: cap.maxActiveVetoes,
          }));
          if (json) emit(rows);
          else if (rows.length === 0) out('no reviewer grants');
          else
            for (const cap of rows)
              out(
                `${cap.id} ${cap.reviewer} ${cap.paths.join(', ')} (max ${cap.maxVetoesPerHour}/hour, ${cap.maxActiveVetoes} active)`
              );
          return 0;
        }
        if (identity.did !== local.headRecords.owner) {
          throw new CliError(
            'not_owner',
            'only the repository owner can manage reviewers'
          );
        }
        if (action === 'grant') {
          let cap: ReviewerCapability;
          try {
            cap = signReviewerCapability(
              {
                repo: cfg.repo,
                reviewer: target,
                paths:
                  values.paths?.split(',').map((path) => path.trim()) ?? [],
                maxVetoesPerHour: Number(values['max-vetoes-per-hour'] ?? 60),
                maxActiveVetoes: Number(values['max-active-vetoes'] ?? 256),
                at: new Date().toISOString(),
                nonce: crypto.randomUUID(),
              },
              identity
            );
          } catch (error) {
            if (!(error instanceof TypeError)) throw error;
            throw usageError(
              `invalid reviewer grant options: ${error.message}`
            );
          }
          const result = await client.grantReviewer(cfg.repo, cap);
          if (result.grant !== reviewerCapabilityId(cap))
            throw new Error('reviewer grant not accepted');
          out(`granted review ${result.grant} to ${target}`);
          const warnings = await cacheReviewMutation(
            client,
            cfg,
            reviews,
            () => reviews.import({ kind: 'grant', capability: cap }),
            out
          );
          if (json) {
            emit({
              grant: result.grant,
              reviewer: cap.reviewer,
              paths: cap.paths,
              maxVetoesPerHour: cap.maxVetoesPerHour,
              maxActiveVetoes: cap.maxActiveVetoes,
              warnings,
            });
          }
        } else {
          const revocation = signReviewRevocation(
            {
              repo: cfg.repo,
              grant: target,
              reason: values.message ?? 'revoked',
              at: new Date().toISOString(),
            },
            identity
          );
          const result = await client.revokeReviewer(cfg.repo, revocation);
          if (!result.revoked) {
            throw new CliError('rejected', 'reviewer revocation not accepted');
          }
          out(`revoked review ${target}`);
          const warnings = await cacheReviewMutation(
            client,
            cfg,
            reviews,
            () => reviews.import({ kind: 'revoke', revocation }),
            out
          );
          if (json) emit({ revoked: target, warnings });
        }
        return 0;
      }
      case 'grant': {
        const { values, positionals } = parseArgs({
          args: [...rest],
          options: {
            paths: { type: 'string' },
            'max-changes': { type: 'string' },
            'max-spend': { type: 'string' },
            'max-changes-per-hour': { type: 'string' },
            'not-before': { type: 'string' },
            'not-after': { type: 'string' },
            'rolling-window-ms': { type: 'string' },
          },
          allowPositionals: true,
        });
        const did = positionals[0];
        if (did === undefined) {
          throw usageError(
            'usage: thaddeus grant <did> [--paths a,b] [--max-changes N] [--max-spend N] [--max-changes-per-hour N] [--not-before ISO] [--not-after ISO] [--rolling-window-ms MS]'
          );
        }
        const root = requireRoot(env.cwd);
        const cfg = loadConfig(root);
        const view = viewOf(cfg);
        const identity = loadIdentity(env.home);
        const paths =
          values.paths !== undefined
            ? values.paths
                .split(',')
                .map((p) => p.trim())
                .filter(Boolean)
            : ['**'];
        // Guard blank values on all budget flags: Number('') and Number(' ')
        // are 0, which would silently sign a zero-cap (fully blocking) grant
        // from a script's empty or whitespace-expanded variable.
        const rawMaxChanges = values['max-changes'];
        const maxChanges =
          rawMaxChanges !== undefined ? Number(rawMaxChanges) : 1_000_000;
        if (
          rawMaxChanges?.trim() === '' ||
          !Number.isInteger(maxChanges) ||
          maxChanges < 0
        ) {
          throw usageError(`invalid --max-changes: ${rawMaxChanges}`);
        }
        const rawMaxSpend = values['max-spend'];
        const maxSpend =
          rawMaxSpend !== undefined ? Number(rawMaxSpend) : 1_000_000;
        if (
          rawMaxSpend?.trim() === '' ||
          !Number.isSafeInteger(maxSpend) ||
          maxSpend < 0
        ) {
          throw usageError(`invalid --max-spend: ${rawMaxSpend}`);
        }
        // Rolling rate window: absent = no rate cap (null); 0 is legal (zero
        // changes per window).
        const rawRate = values['max-changes-per-hour'];
        const maxChangesPerHour =
          rawRate !== undefined ? Number(rawRate) : null;
        if (
          rawRate?.trim() === '' ||
          (maxChangesPerHour !== null &&
            (!Number.isInteger(maxChangesPerHour) || maxChangesPerHour < 0))
        ) {
          throw usageError(`invalid --max-changes-per-hour: ${rawRate}`);
        }
        const rawNotBefore = values['not-before'];
        let notBefore: string | null = null;
        let notBeforeMs: number | null = null;
        if (rawNotBefore !== undefined) {
          try {
            notBeforeMs = parseUtcTimestamp(rawNotBefore, '--not-before');
            notBefore = rawNotBefore;
          } catch (error) {
            throw usageError(
              error instanceof Error
                ? error.message
                : `invalid --not-before: ${rawNotBefore}`
            );
          }
        }
        const rawNotAfter = values['not-after'];
        let notAfter: string | null = null;
        let notAfterMs: number | null = null;
        if (rawNotAfter !== undefined) {
          try {
            notAfterMs = parseUtcTimestamp(rawNotAfter, '--not-after');
            notAfter = rawNotAfter;
          } catch (error) {
            throw usageError(
              error instanceof Error
                ? error.message
                : `invalid --not-after: ${rawNotAfter}`
            );
          }
        }
        if (
          notBeforeMs !== null &&
          notAfterMs !== null &&
          notBeforeMs >= notAfterMs
        ) {
          throw usageError('--not-before must be strictly before --not-after');
        }
        const rawWindowMs = values['rolling-window-ms'];
        const rollingWindowMs =
          rawWindowMs !== undefined ? Number(rawWindowMs) : null;
        if (
          rawWindowMs?.trim() === '' ||
          (rollingWindowMs !== null &&
            (!Number.isSafeInteger(rollingWindowMs) ||
              rollingWindowMs < MIN_ROLLING_WINDOW_MS ||
              rollingWindowMs > MAX_ROLLING_WINDOW_MS))
        ) {
          throw usageError(
            `invalid --rolling-window-ms: ${rawWindowMs} (expected ${MIN_ROLLING_WINDOW_MS}..${MAX_ROLLING_WINDOW_MS})`
          );
        }
        const delegation = signDelegation(
          {
            agent: did,
            paths,
            maxChanges,
            maxSpend,
            maxChangesPerHour,
            not_before: notBefore,
            not_after: notAfter,
            rollingWindowMs,
            spendUnit: SPEND_UNIT,
          },
          identity
        );
        const client = new Client(cfg.server, identity, env.fetchImpl);
        const g = await client.grant(cfg.repo, delegation);
        const windowSummary =
          notBefore !== null || notAfter !== null
            ? `, valid ${notBefore ?? '..'}..${notAfter ?? '..'}`
            : '';
        out(
          `granted ${g.agent} → ${g.paths.join(', ')} (max ${g.maxChanges} changes${grantRate(delegation)}, land limit ${g.maxSpend}${windowSummary})`
        );
        // A delegation conveys WRITE authority only. To actually collaborate the
        // delegate also needs the decryption capability, so re-wrap every object
        // we can read for them and publish the new caps (reusing push). We can
        // only share what this working copy can decrypt — pull first if stale.
        const local = await openLocal(root, cfg);
        const heads = [...local.log.heads(view)];
        const shared = await reshareObjects(
          local,
          reachablePids(local, heads),
          [PublicIdentity.fromDid(did)],
          identity
        );
        if (shared > 0) {
          await client.push(cfg.repo, local, heads);
        }
        if (json) {
          emit({
            agent: g.agent,
            paths: [...g.paths],
            maxChanges: g.maxChanges,
            maxSpend: g.maxSpend,
            spendUnit: g.spendUnit ?? SPEND_UNIT,
            maxChangesPerHour: delegation.maxChangesPerHour ?? null,
            not_before: delegation.not_before ?? null,
            not_after: delegation.not_after ?? null,
            rollingWindowMs:
              delegation.rollingWindowMs ?? DEFAULT_ROLLING_WINDOW_MS,
            delegationId: g.delegationId ?? null,
            shared,
          });
          return 0;
        }
        out(
          shared > 0
            ? `shared ${shared} object(s) — ${g.agent} can now read this repo`
            : 'nothing to share yet (no landed content this copy can read)'
        );
        return 0;
      }
      case 'revoke': {
        const did = rest[0];
        if (did === undefined) {
          throw usageError('usage: thaddeus revoke <did>');
        }
        const root = requireRoot(env.cwd);
        const cfg = loadConfig(root);
        const view = viewOf(cfg);
        const identity = loadIdentity(env.home);
        const backend = new FileBackend(storePath(root, cfg));
        const local = await new Platform().openDurable(cfg.repo, backend);
        const client = new Client(cfg.server, identity, env.fetchImpl);
        // Recall must use the server's current branch view, not a stale local
        // branch cache. Fetch into the internal inspect view so revoking keys
        // never touches working files or clobbers a real branch view.
        const recallView = await fetchInspectView({
          client,
          repoName: cfg.repo,
          local,
          backend,
          remoteView: view,
        });
        try {
          const heads = [...local.log.heads(recallView)];
          const pids = reachablePids(local, heads);
          // Pending public caps are intentionally absent from pull. Fetch them
          // over the owner-only route before rotating so a revoke from any
          // owner clone preserves the scheduled start times.
          await client.syncPendingReveals(cfg.repo, local.store, [...pids]);
          const recalled = await revokeObjects(
            local,
            pids,
            PublicIdentity.fromDid(did),
            identity
          );
          const result = await client.revoke(cfg.repo, did, {
            repo: local,
            heads,
          });
          const rejected = result.recalled?.rejected ?? [];
          const outcome = {
            revoked: did,
            rotated: recalled.rotated,
            uploaded: result.recalled?.accepted.objects ?? 0,
            skipped: recalled.skipped,
            rejected,
          };
          out(`revoked ${did}`);
          out(
            `rotated ${recalled.rotated} object(s); uploaded ${result.recalled?.accepted.objects ?? 0} recalled object(s)`
          );
          const problems: string[] = [];
          if (recalled.skipped.length > 0) {
            problems.push(
              `recall incomplete: ${recalled.skipped.length} object(s) were not readable by this identity`
            );
          }
          if (rejected.length > 0) {
            problems.push(
              `recall rejected ${rejected.length} item(s): ${rejected.map((r) => r.reason).join('; ')}`
            );
          }
          if (problems.length > 0) {
            // The DID is revoked either way; what failed is part of the recall.
            throw new CliError('recall_incomplete', problems, {
              details: outcome,
            });
          }
          if (json) emit(outcome);
          return 0;
        } finally {
          await dropInspectViews(local, [recallView]);
        }
      }
      case 'grants': {
        const root = requireRoot(env.cwd);
        const cfg = loadConfig(root);
        const identity = loadIdentity(env.home);
        const client = new Client(cfg.server, identity, env.fetchImpl);
        const did = rest[0];
        if (did !== undefined) {
          const report = await client.grantBudget(cfg.repo, did);
          if (json) {
            emit(report);
            return 0;
          }
          const stateLabel = report.eligible
            ? 'eligible'
            : `blocked (${report.rejectionCode}: ${report.rejectionReason})`;
          out(`${report.agent}: ${stateLabel}`);
          out(
            `  expiry: ${report.expiry.status} (${report.expiry.notBefore ?? 'unbounded'} .. ${report.expiry.notAfter ?? 'unbounded'})`
          );
          out(
            `  changes: ${report.used.lifetimeChanges}/${report.limits.maxChanges} (${report.remaining.lifetimeChanges} remaining)`
          );
          out(
            `  spend: ${report.used.lifetimeSpend}/${report.limits.maxSpend} ${report.limits.spendUnit} (${report.remaining.lifetimeSpend} remaining)`
          );
          if (report.limits.maxChangesPerHour !== null) {
            out(
              `  rolling window (${report.limits.rollingWindowMs}ms): ${report.used.windowChanges}/${report.limits.maxChangesPerHour} (${report.remaining.windowChanges} remaining)`
            );
          }
          out(
            `  checkpoint: seq ${report.checkpoint.seq} (${report.checkpoint.hash.slice(0, 12)})`
          );
          const consumedEvents = report.events.filter(
            (e) => e.kind === 'consume'
          ).length;
          out(`  events: ${report.events.length} (${consumedEvents} consumed)`);
          if (report.lastRejection !== null) {
            out(
              `  last rejection: ${report.lastRejection.code ?? 'denied'} (${report.lastRejection.reason ?? 'rejected'})`
            );
          }
          return 0;
        }
        const grants = await client.listGrants(cfg.repo);
        if (json) {
          emit(
            grants.map((g) => ({
              agent: g.agent,
              paths: [...g.paths],
              maxChanges: g.maxChanges,
              maxSpend: g.maxSpend,
              spendUnit: g.spendUnit ?? SPEND_UNIT,
              maxChangesPerHour: g.maxChangesPerHour ?? null,
              not_before: g.not_before ?? null,
              not_after: g.not_after ?? null,
              rollingWindowMs: g.rollingWindowMs ?? DEFAULT_ROLLING_WINDOW_MS,
            }))
          );
          return 0;
        }
        if (grants.length === 0) {
          out('no grants');
          return 0;
        }
        for (const g of grants) {
          const valid =
            g.not_before != null || g.not_after != null
              ? `, valid ${g.not_before ?? '..'}..${g.not_after ?? '..'}`
              : '';
          out(
            `${g.agent} → ${g.paths.join(', ')} (max ${g.maxChanges} changes${grantRate(g)}, land limit ${g.maxSpend}${valid})`
          );
        }
        return 0;
      }
      case 'reputation': {
        // Reputation is server-wide. Preserve the original `<did>` profile
        // form while adding explicit export/import portability subcommands.
        const action = rest[0];
        const actionArgs =
          action === 'export' || action === 'import' ? rest.slice(1) : rest;
        const { values, positionals } = parseArgs({
          args: [...actionArgs],
          options: {
            server: { type: 'string' },
            output: { type: 'string' },
            from: { type: 'string' },
          },
          allowPositionals: true,
        });
        if (values.server !== undefined && !isServerUrl(values.server)) {
          throw usageError(`invalid --server url: ${values.server}`);
        }
        let repServer: string | undefined = values.server;
        if (repServer === undefined) {
          const root = findRoot(env.cwd);
          if (root !== undefined) repServer = loadConfig(root).server;
        }
        repServer ??= requireServer(
          undefined,
          [],
          env.home,
          'reputation'
        ).server;
        const identity = loadIdentity(env.home);

        if (action === 'export') {
          const did = positionals[0];
          if (did === undefined || positionals.length !== 1) {
            throw usageError(
              'usage: thaddeus reputation export <did> [--server <url>] [--output <path>]'
            );
          }
          if (values.from !== undefined) {
            throw usageError(
              'reputation export accepts --server and --output only'
            );
          }
          const client = new Client(repServer, identity, env.fetchImpl);
          const archive = await client.exportReputation(did);
          const encoded = encodeReputationArchive(archive);
          const toStdout = values.output === undefined || values.output === '-';
          if (!toStdout) {
            const path = isAbsolute(values.output!)
              ? values.output!
              : join(env.cwd, values.output!);
            writeFileSync(path, encoded, 'utf8');
          }
          if (json) {
            // The archive itself in its file format (parsed back), unless it
            // went to --output.
            emit({
              subject: archive.subject,
              contributions: archive.contributions.length,
              output: toStdout ? null : values.output,
              archive: toStdout ? (JSON.parse(encoded) as unknown) : null,
            });
          } else if (toStdout) {
            out(encoded.trimEnd());
          } else {
            out(
              `exported ${archive.contributions.length} contribution(s) to ${values.output}`
            );
          }
          return 0;
        }

        if (action === 'import') {
          const path = positionals[0];
          if (
            positionals.length > 1 ||
            (path !== undefined && values.from !== undefined)
          ) {
            throw usageError('use either an archive path or --from, not both');
          }
          if (path === undefined && values.from === undefined) {
            throw usageError(
              'usage: thaddeus reputation import <path|-> [--server <url>]\n       thaddeus reputation import --from <source-url> [--server <destination>]'
            );
          }
          if (values.output !== undefined) {
            throw usageError('reputation import does not accept --output');
          }
          let archive: ReputationArchive;
          if (values.from !== undefined) {
            if (!isServerUrl(values.from)) {
              throw usageError(`invalid --from url: ${values.from}`);
            }
            archive = await new Client(
              values.from,
              identity,
              env.fetchImpl
            ).exportReputation(identity.did);
          } else {
            const json =
              path === '-'
                ? await (env.stdin ?? readProcessStdin)()
                : readFileSync(
                    isAbsolute(path) ? path : join(env.cwd, path),
                    'utf8'
                  );
            archive = decodeReputationArchive(json);
          }
          if (archive.subject !== identity.did) {
            throw new Error(
              `archive subject ${archive.subject} does not match current identity ${identity.did}`
            );
          }
          const outcome = await new Client(
            repServer,
            identity,
            env.fetchImpl
          ).importReputation(archive);
          if (json) {
            emit(outcome);
          } else {
            out(
              `imported ${outcome.imported} contribution(s) for ${outcome.subject} (${outcome.duplicates} already present, ${outcome.total} total)`
            );
          }
          return 0;
        }

        const did = positionals[0];
        if (did === undefined || positionals.length !== 1) {
          throw usageError('usage: thaddeus reputation <did> [--server <url>]');
        }
        if (values.output !== undefined || values.from !== undefined) {
          throw usageError(
            'reputation profile accepts --server and --json only'
          );
        }
        const client = new Client(repServer, identity, env.fetchImpl);
        const profile = await client.reputation(did);
        if (json) {
          emit(profile);
          return 0;
        }
        out(profile.subject);
        out(
          `  attested: ${profile.attested}  counted: ${profile.counted}  untrusted: ${profile.untrusted}  claimed: ${profile.claimed}`
        );
        const kinds = Object.entries(profile.byKind)
          .filter(([, n]) => n > 0)
          .map(([k, n]) => `${k}=${n}`)
          .join(', ');
        out(`  by kind: ${kinds.length > 0 ? kinds : '(none)'}`);
        return 0;
      }
      case 'store-copy': {
        const { values } = parseArgs({
          args: [...rest],
          options: {
            from: { type: 'string' },
            to: { type: 'string' },
            's3-endpoint': { type: 'string' },
            's3-region': { type: 'string' },
            's3-path-style': { type: 'boolean' },
          },
          allowPositionals: false,
        });
        if (values.from === undefined || values.to === undefined) {
          throw usageError(`usage: ${HELP['store-copy'].split('\n')[0]}`);
        }
        // A directory is relative to the command's working directory.
        const localPath = (location: string): string =>
          location.startsWith('s3://') ? location : resolve(env.cwd, location);
        let from: Backend;
        let to: Backend;
        try {
          from = openStore(localPath(values.from), s3Flags(values));
          to = openStore(localPath(values.to), s3Flags(values));
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          throw usageError(`invalid store: ${message}`);
        }
        const report = await copyBackend(from, to, {
          onProgress: (copied) => err(`copied ${copied} keys`),
        });
        if (json) {
          emit({
            from: values.from,
            to: values.to,
            keys: report.keys,
            bytes: report.bytes,
          });
          return 0;
        }
        out(
          `copied ${report.keys} keys (${report.bytes} bytes) from ${values.from} to ${values.to}, and read every key back from both to compare`
        );
        return 0;
      }
      case 'store-inventory': {
        const { values } = parseArgs({
          args: [...rest],
          options: {
            store: { type: 'string' },
            out: { type: 'string' },
            's3-endpoint': { type: 'string' },
            's3-region': { type: 'string' },
            's3-path-style': { type: 'boolean' },
          },
          allowPositionals: false,
        });
        if (values.store === undefined) {
          throw usageError(`usage: ${HELP['store-inventory'].split('\n')[0]}`);
        }
        const location = storeLocation(env.cwd, values.store);
        const backend = await openExistingStore(location, s3Flags(values));
        if (typeof backend === 'string') {
          throw usageError(backend);
        }
        const inventory = await inventoryBackend(backend, {
          onProgress: (read) => err(`read ${read} keys`),
        });
        let wrote = '';
        let written: string | null = null;
        if (values.out !== undefined) {
          const path = resolve(env.cwd, values.out);
          // 'wx' refuses to overwrite: an inventory is the record a backup
          // is checked against later, so replacing one by mistake loses it.
          writeFileSync(path, serializeInventory(inventory), { flag: 'wx' });
          wrote = `; wrote ${path}`;
          written = path;
        }
        if (json) {
          emit({
            store: values.store,
            keys: inventory.keys,
            bytes: inventory.bytes,
            digest: inventory.digest,
            out: written,
          });
          return 0;
        }
        out(
          `inventoried ${inventory.keys} keys (${inventory.bytes} bytes) in ${values.store}, digest ${inventory.digest}${wrote}`
        );
        return 0;
      }
      case 'store-verify': {
        const { values } = parseArgs({
          args: [...rest],
          options: {
            store: { type: 'string' },
            against: { type: 'string' },
            's3-endpoint': { type: 'string' },
            's3-region': { type: 'string' },
            's3-path-style': { type: 'boolean' },
          },
          allowPositionals: false,
        });
        if (values.store === undefined || values.against === undefined) {
          throw usageError(`usage: ${HELP['store-verify'].split('\n')[0]}`);
        }
        const location = storeLocation(env.cwd, values.store);
        const backend = await openExistingStore(location, s3Flags(values));
        if (typeof backend === 'string') {
          throw usageError(backend);
        }
        // The other side is a store, read now (dual read), or an inventory
        // file written by store-inventory.
        const againstPath = storeLocation(env.cwd, values.against);
        let expected: Promise<Inventory>;
        if (
          !againstPath.startsWith('s3://') &&
          statSync(againstPath, { throwIfNoEntry: false })?.isFile() === true
        ) {
          expected = Promise.resolve(
            parseInventory(readFileSync(againstPath, 'utf8'))
          );
        } else {
          const other = await openExistingStore(againstPath, s3Flags(values));
          if (typeof other === 'string') {
            throw usageError(other);
          }
          expected = inventoryBackend(other);
        }
        const [wanted, actual] = await Promise.all([
          expected,
          inventoryBackend(backend, {
            onProgress: (read) => err(`read ${read} keys`),
          }),
        ]);
        const diff = compareInventories(wanted, actual);
        if (inventoriesMatch(diff)) {
          if (json) {
            emit({
              store: values.store,
              against: values.against,
              match: true,
              keys: actual.keys,
              bytes: actual.bytes,
              digest: actual.digest,
            });
            return 0;
          }
          out(
            `match: ${values.store} holds the same ${actual.keys} keys (${actual.bytes} bytes) as ${values.against}, digest ${actual.digest}`
          );
          return 0;
        }
        const summary = `mismatch: ${values.store} lacks ${diff.missing.length} keys of ${values.against}, has ${diff.extra.length} it does not, and ${diff.changed.length} with different bytes`;
        const lines = [summary];
        for (const [label, keys] of [
          ['missing', diff.missing],
          ['extra', diff.extra],
          ['changed', diff.changed],
        ] as const) {
          for (const key of keys.slice(0, VERIFY_LISTED)) {
            lines.push(`  ${label} ${JSON.stringify(key)}`);
          }
          if (keys.length > VERIFY_LISTED) {
            lines.push(
              `  ... and ${keys.length - VERIFY_LISTED} more ${label}`
            );
          }
        }
        // The details list the first VERIFY_LISTED keys of each kind, as the
        // text does, and the full counts.
        throw new CliError('store_mismatch', summary, {
          text: lines,
          details: {
            store: values.store,
            against: values.against,
            missing: diff.missing.length,
            extra: diff.extra.length,
            changed: diff.changed.length,
            keys: {
              missing: diff.missing.slice(0, VERIFY_LISTED),
              extra: diff.extra.slice(0, VERIFY_LISTED),
              changed: diff.changed.slice(0, VERIFY_LISTED),
            },
          },
        });
      }
      case 'serve': {
        const { values } = parseArgs({
          args: [...rest],
          options: {
            port: { type: 'string' },
            data: { type: 'string' },
            s3: { type: 'string' },
            's3-endpoint': { type: 'string' },
            's3-region': { type: 'string' },
            's3-path-style': { type: 'boolean' },
            host: { type: 'boolean' },
            'sign-served-heads': { type: 'boolean' },
            'attestation-aws-kms-key-arn': { type: 'string' },
            'attestation-rate-limit': { type: 'string' },
            'min-merges': { type: 'string' },
            'max-request-body-bytes': { type: 'string' },
            'max-reputation-archive-bytes': { type: 'string' },
            'max-reputation-contributions': { type: 'string' },
            'max-field-bytes': { type: 'string' },
            'default-page-size': { type: 'string' },
            'max-page-size': { type: 'string' },
            'max-page-response-bytes': { type: 'string' },
            'pagination-cursor-capacity': { type: 'string' },
            'pagination-cursor-ttl-ms': { type: 'string' },
            'repo-cache-bytes': { type: 'string' },
            'max-repositories': { type: 'string' },
            'max-objects': { type: 'string' },
            'max-object-bytes': { type: 'string' },
            'repository-creation-limit': { type: 'string' },
            'object-creation-limit': { type: 'string' },
            'creation-window-ms': { type: 'string' },
            'replay-nonce-capacity': { type: 'string' },
            'request-skew-ms': { type: 'string' },
            'trust-host': { type: 'string', multiple: true },
          },
          allowPositionals: true,
        });
        const dataDir = values.data ?? join(env.cwd, 'thaddeus-data');
        // --s3 keeps the store in a bucket instead of the data directory.
        let s3Backend: S3Backend | undefined;
        if (values.s3 !== undefined) {
          if (values.data !== undefined) {
            throw usageError('use either --data or --s3, not both');
          }
          try {
            s3Backend = openS3Backend(values.s3, s3Flags(values));
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            throw usageError(`invalid --s3: ${message}`);
          }
        } else if (hasS3Flags(values)) {
          throw usageError(
            '--s3-endpoint, --s3-region and --s3-path-style need --s3'
          );
        }
        const port = values.port !== undefined ? Number(values.port) : 4000;
        if (!Number.isInteger(port) || port < 0 || port > 65535) {
          throw usageError(`invalid --port: ${values.port}`);
        }
        const rawMaxRequestBodyBytes = values['max-request-body-bytes'];
        const maxRequestBodyBytes =
          rawMaxRequestBodyBytes === undefined
            ? DEFAULT_MAX_REQUEST_BODY_BYTES
            : Number(rawMaxRequestBodyBytes);
        if (
          (rawMaxRequestBodyBytes !== undefined &&
            !/^\d+$/.test(rawMaxRequestBodyBytes)) ||
          !Number.isSafeInteger(maxRequestBodyBytes) ||
          maxRequestBodyBytes <= 0 ||
          maxRequestBodyBytes > Number.MAX_SAFE_INTEGER - 1
        ) {
          throw usageError(
            `invalid --max-request-body-bytes: ${rawMaxRequestBodyBytes}`
          );
        }
        const configuredLimits = {
          maxReputationArchiveBytes: DEFAULT_MAX_REPUTATION_ARCHIVE_BYTES,
          maxReputationContributions: DEFAULT_MAX_REPUTATION_CONTRIBUTIONS,
          maxFieldBytes: DEFAULT_MAX_FIELD_BYTES,
          defaultPageSize: DEFAULT_PAGE_SIZE,
          maxPageSize: MAX_PAGE_SIZE,
          maxPageResponseBytes: DEFAULT_MAX_PAGE_RESPONSE_BYTES,
          paginationCursorCapacity: DEFAULT_PAGINATION_CURSOR_CAPACITY,
          paginationCursorTtlMs: DEFAULT_PAGINATION_CURSOR_TTL_MS,
          repoCacheBytes: DEFAULT_REPO_CACHE_BYTES,
        };
        const limitFlags = [
          ['max-reputation-archive-bytes', 'maxReputationArchiveBytes'],
          ['max-reputation-contributions', 'maxReputationContributions'],
          ['max-field-bytes', 'maxFieldBytes'],
          ['default-page-size', 'defaultPageSize'],
          ['max-page-size', 'maxPageSize'],
          ['max-page-response-bytes', 'maxPageResponseBytes'],
          ['pagination-cursor-capacity', 'paginationCursorCapacity'],
          ['pagination-cursor-ttl-ms', 'paginationCursorTtlMs'],
          ['repo-cache-bytes', 'repoCacheBytes'],
        ] as const;
        for (const [flag, property] of limitFlags) {
          const raw = values[flag];
          if (raw === undefined) continue;
          const parsed = Number(raw);
          if (
            !/^\d+$/.test(raw) ||
            !Number.isSafeInteger(parsed) ||
            parsed <= 0
          ) {
            throw usageError(`invalid --${flag}: ${raw}`);
          }
          configuredLimits[property] = parsed;
        }
        try {
          resolveLimits({ maxRequestBodyBytes, ...configuredLimits });
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          throw usageError(`invalid server limit configuration: ${message}`);
        }
        const quotas = { ...DEFAULT_QUOTAS } as Record<
          keyof typeof DEFAULT_QUOTAS,
          number
        >;
        const quotaFlags = [
          ['max-repositories', 'maxRepositories'],
          ['max-objects', 'maxObjects'],
          ['max-object-bytes', 'maxObjectBytes'],
          ['repository-creation-limit', 'repositoryCreationLimit'],
          ['object-creation-limit', 'objectCreationLimit'],
          ['creation-window-ms', 'creationWindowMs'],
        ] as const;
        for (const [flag, property] of quotaFlags) {
          const raw = values[flag];
          if (raw === undefined) continue;
          if (!/^\d+$/.test(raw)) {
            throw usageError(`invalid --${flag}`);
          }
          quotas[property] = Number(raw);
        }
        try {
          resolveQuotas(quotas);
        } catch {
          throw usageError('invalid quota configuration');
        }
        const rawReplayNonceCapacity = values['replay-nonce-capacity'];
        const replayNonceCapacity =
          rawReplayNonceCapacity === undefined
            ? DEFAULT_REPLAY_NONCE_CAPACITY
            : Number(rawReplayNonceCapacity);
        if (
          (rawReplayNonceCapacity !== undefined &&
            !/^\d+$/.test(rawReplayNonceCapacity)) ||
          !Number.isSafeInteger(replayNonceCapacity) ||
          replayNonceCapacity <= 0 ||
          replayNonceCapacity > MAX_REPLAY_NONCE_CAPACITY
        ) {
          throw usageError(
            `invalid --replay-nonce-capacity: ${rawReplayNonceCapacity}`
          );
        }
        const rawRequestSkewMs = values['request-skew-ms'];
        const requestSkewMs =
          rawRequestSkewMs === undefined
            ? REQUEST_SKEW_MS
            : Number(rawRequestSkewMs);
        if (
          (rawRequestSkewMs !== undefined && !/^\d+$/.test(rawRequestSkewMs)) ||
          !Number.isSafeInteger(requestSkewMs) ||
          requestSkewMs <= 0 ||
          requestSkewMs > REQUEST_SKEW_MS
        ) {
          throw usageError(`invalid --request-skew-ms: ${rawRequestSkewMs}`);
        }
        const kmsKeyArn = values['attestation-aws-kms-key-arn'];
        if (values.host === true && kmsKeyArn !== undefined) {
          throw usageError(
            'use either --host or --attestation-aws-kms-key-arn, not both'
          );
        }
        if (
          values['sign-served-heads'] === true &&
          values.host !== true &&
          kmsKeyArn === undefined
        ) {
          throw usageError(
            '--sign-served-heads requires --host or --attestation-aws-kms-key-arn'
          );
        }
        const rawAttestationRateLimit = values['attestation-rate-limit'];
        const configuredAttestationRateLimit =
          rawAttestationRateLimit === undefined
            ? DEFAULT_ATTESTATION_RATE_LIMIT
            : Number(rawAttestationRateLimit);
        if (
          (rawAttestationRateLimit !== undefined &&
            !/^\d+$/.test(rawAttestationRateLimit)) ||
          !Number.isSafeInteger(configuredAttestationRateLimit) ||
          configuredAttestationRateLimit < 0 ||
          configuredAttestationRateLimit > MAX_ATTESTATION_RATE_LIMIT
        ) {
          throw usageError(
            `invalid --attestation-rate-limit: ${rawAttestationRateLimit}`
          );
        }
        if (
          rawAttestationRateLimit !== undefined &&
          values.host !== true &&
          kmsKeyArn === undefined
        ) {
          throw usageError(
            '--attestation-rate-limit requires --host or --attestation-aws-kms-key-arn'
          );
        }

        // `--host` is retained for local development only. Production resolves
        // a KMS public key before opening the listener.
        const host = values.host === true ? loadIdentity(env.home) : undefined;
        if (host !== undefined) {
          err(
            'warning: serve --host loads a local private signing seed; use AWS KMS in production'
          );
        }
        let attester: AttestationSigner | undefined;
        if (kmsKeyArn !== undefined) {
          try {
            attester = await createAwsKmsAttestationSigner(kmsKeyArn);
          } catch {
            // AWS errors may echo role and key ARNs. Keep CLI output fixed so
            // credentials and infrastructure identifiers never reach logs.
            throw new Error('AWS KMS attester startup validation failed');
          }
        }
        let minMerges: number | undefined;
        if (values['min-merges'] !== undefined) {
          minMerges = Number(values['min-merges']);
          if (!Number.isInteger(minMerges) || minMerges < 0) {
            throw usageError(`invalid --min-merges: ${values['min-merges']}`);
          }
        }
        const trustedReputationHosts = values['trust-host'] ?? [];
        for (const did of trustedReputationHosts) {
          try {
            PublicIdentity.fromDid(did);
          } catch {
            throw usageError(`invalid --trust-host DID: ${did}`);
          }
        }
        if (s3Backend !== undefined) {
          try {
            await checkS3Store(s3Backend);
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            throw new CliError(
              'unreachable',
              `cannot reach ${s3Backend.location}: ${message}`
            );
          }
        }
        // One server per store: refuse to start beside a running server,
        // and stop serving if another one takes the store over. The signal
        // handlers come first, so a server stopped while it waits for
        // another one's record still deletes its own.
        const starting = new AbortController();
        const running: { guard?: NodeGuard; server?: RunningServer } = {};
        let stopping = false;
        const shutdown = (): void => {
          // A second signal must not exit before the first stop finishes.
          if (stopping) return;
          stopping = true;
          const { guard, server } = running;
          if (guard === undefined) {
            starting.abort(new Error('stopped while starting'));
            return;
          }
          void (async () => {
            await server?.stop();
            await guard.release();
          })().then(
            () => process.exit(0),
            () => process.exit(1)
          );
        };
        const removeHandlers = (): void => {
          process.off('SIGINT', shutdown);
          process.off('SIGTERM', shutdown);
        };
        process.on('SIGINT', shutdown);
        process.on('SIGTERM', shutdown);
        let guard: NodeGuard;
        try {
          guard = await guardNode(s3Backend ?? new FileBackend(dataDir), {
            version: VERSION,
            log: err,
            signal: starting.signal,
          });
        } catch (error) {
          removeHandlers();
          if (starting.signal.aborted) {
            err('stopped before serving');
            if (json) emit({ type: 'stopped' });
            return 0;
          }
          if (!(error instanceof NodeRefusedError)) throw error;
          throw new CliError('store_in_use', error.message, {
            text: [`error: ${error.message}`],
          });
        }
        if (starting.signal.aborted) {
          removeHandlers();
          await guard.release();
          err('stopped before serving');
          if (json) emit({ type: 'stopped' });
          return 0;
        }
        running.guard = guard;
        let server: RunningServer;
        try {
          server = startServer({
            quotas,
            backend: guard.backend,
            port,
            attester,
            host,
            servedHeadSigner:
              values['sign-served-heads'] === true
                ? (attester ?? host)
                : undefined,
            attestationRateLimit: configuredAttestationRateLimit,
            minMerges,
            maxRequestBodyBytes,
            ...configuredLimits,
            replayNonceCapacity,
            requestSkewMs,
            trustedReputationHosts,
            // With --json, out() is stderr, so stdout keeps its one line.
            onRepoCache: (event) => out(formatRepoCacheEvent(event)),
          });
        } catch (error) {
          // A port in use, say: give the store back before reporting it.
          removeHandlers();
          await guard.release().catch(() => {});
          throw error;
        }
        running.server = server;
        if (json) {
          emit({
            type: 'listening',
            url: server.url,
            port: server.port,
            store: s3Backend === undefined ? dataDir : s3Backend.location,
            backend: s3Backend === undefined ? 'file' : 's3',
            version: VERSION,
            attester:
              attester !== undefined
                ? attester.did
                : host !== undefined
                  ? host.did
                  : null,
            limits: {
              maxRequestBodyBytes,
              ...configuredLimits,
              replayNonceCapacity,
              requestSkewMs,
            },
            trustedReputationHosts,
          });
        }
        out(
          `thaddeus serving on ${server.url} (${
            s3Backend === undefined
              ? `data: ${dataDir}`
              : `store: ${s3Backend.location}`
          }, max body: ${maxRequestBodyBytes} bytes, archive: ${configuredLimits.maxReputationArchiveBytes} bytes/${configuredLimits.maxReputationContributions} contributions, field: ${configuredLimits.maxFieldBytes} bytes, pages: ${configuredLimits.defaultPageSize}/${configuredLimits.maxPageSize} items and ${configuredLimits.maxPageResponseBytes} bytes, cursors: ${configuredLimits.paginationCursorCapacity}/${configuredLimits.paginationCursorTtlMs} ms, replay nonces: ${replayNonceCapacity}, request skew: ${requestSkewMs} ms, repo cache: ${configuredLimits.repoCacheBytes} bytes${
            attester !== undefined
              ? `, attesting as ${attester.did} via AWS KMS`
              : host !== undefined
                ? `, attesting as ${host.did} (development key)`
                : ''
          }${
            trustedReputationHosts.length > 0
              ? `, trusting ${trustedReputationHosts.length} reputation host(s)`
              : ''
          })`
        );
        void guard.lost.then(async (reason) => {
          err(`error: ${reason}. This server has stopped serving.`);
          if (json) {
            emit(
              errorEnvelope(
                new CliError(
                  'store_lost',
                  `${reason}. This server has stopped serving.`
                )
              )
            );
          }
          await server.stop().catch(() => {});
          process.exit(1);
        });
        await new Promise<never>(() => {}); // block until interrupted
        return 0; // unreachable
      }
      default:
        throw new CliError('usage', `unknown command: ${command}`, {
          exit: 2,
          text: [`unknown command: ${command}\n\n${USAGE}`],
        });
    }
  } catch (e) {
    // The exit code of a failure no command classified is the one the CLI
    // has always used: 2 for a rejected flag to init or identity, or init
    // without an identity or with a conflict; 1 otherwise.
    const exit =
      e instanceof CliError
        ? e.exit
        : (command === 'init' || command === 'identity') &&
            e instanceof Error &&
            'code' in e &&
            typeof e.code === 'string' &&
            e.code.startsWith('ERR_PARSE_ARGS')
          ? 2
          : command === 'init' &&
              (e instanceof IdentityMissingError ||
                e instanceof InitConflictError)
            ? 2
            : 1;
    if (json && !STREAM_ONLY.has(command)) {
      emit(errorEnvelope(e));
    } else if (json) {
      // A stream command keeps stdout for its stream; its failure is the
      // envelope as one JSON line on stderr.
      err(JSON.stringify(errorEnvelope(e)));
    } else if (e instanceof CliError) {
      printCliErrorText(e, io.stdout, err);
    } else {
      out(`error: ${e instanceof Error ? e.message : String(e)}`);
    }
    return exit;
  }
}
