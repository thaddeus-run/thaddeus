import {
  DEFAULT_ROLLING_WINDOW_MS,
  type Delegation,
  type DelegationDenyCode,
  DelegationLedger,
  SPEND_UNIT,
  verifyDelegation,
} from '@thaddeus.run/agent';
import { SymbolOpLog } from '@thaddeus.run/graph';
import { type Identity, PublicIdentity } from '@thaddeus.run/identity';
import {
  decodeHeadRecord,
  encodeHeadRecord,
  type HeadRecord,
  type HeadRecordWire,
  HeadSlot,
  HeadStore,
  type HeadVerification,
  HeadVerificationError,
  MissingReachableOperationError,
  type Op,
  type ServedHeadSigner,
  verifyHeadChain,
  verifyHeadSnapshot,
} from '@thaddeus.run/log';
import {
  blockOnConflict,
  blockOnVeto,
  INTERNAL_VIEW_PREFIX,
  type LandPolicy,
  type LandResult,
  Platform,
  type Release,
  type Repo,
  requireReputationTier,
  verifyRelease,
} from '@thaddeus.run/platform';
import { ProvenanceLog } from '@thaddeus.run/provenance';
import {
  type AttestationSigner,
  attestWithSigner,
  type Contribution,
  type ContributionClaim,
  decodeReputationArchive,
  encodeReputationArchive,
  REPUTATION_ARCHIVE_FORMAT,
  type ReputationArchive,
  ReputationArchiveLimitError,
  ReputationLog,
  verifyClaim,
  verifyContribution,
} from '@thaddeus.run/reputation';
import {
  DEFAULT_REVIEW_LIMITS,
  type ReviewerCapability,
  reviewerCapabilityId,
  ReviewError,
  ReviewLog,
  type ReviewRevocation,
  verifyVeto,
  type Veto,
  vetoId,
  VetoLog,
  type VetoWithdrawal,
} from '@thaddeus.run/review';
import {
  type Backend,
  BackendError,
  type BudgetCheckpoint,
  BudgetStateError,
  type Capability,
  decodeRecord,
  DEFAULT_REPLAY_NONCE_CAPACITY,
  encodeRecord,
  hasConditionalWrites,
  MAX_REPLAY_NONCE_CAPACITY,
  publicDid,
  type ReplayNonceBackend,
  scoped,
  verifyCapability,
} from '@thaddeus.run/store';

import { AttestationRateLimiter } from './attestation-rate';
import {
  type Bundle,
  decodeBundle as decodeBundleWire,
  decodeCapability as decodeCapabilityWire,
  decodeClaim as decodeClaimWire,
  decodeDelegation as decodeDelegationWire,
  decodeRelease as decodeReleaseWire,
  decodeReviewRecord,
  encodeCapability,
  encodeContribution,
  encodeDelegation,
  encodeRelease,
  encodeReviewRecord,
} from './dto';
import { withErrorCode } from './errors';
import {
  inputLimitBody,
  InputLimitError,
  type LimitConfig,
  resolveLimits,
  validateLogicalText,
} from './limits';
import {
  arrayPageSource,
  asyncIteratorPageSource,
  backendPageSource,
  CursorRegistry,
  type PageRequest,
  PaginationError,
  paginationErrorBody,
  parsePagination,
  type PreparePage,
} from './pagination';
import {
  QUOTA_OF_CODE,
  QuotaAccounting,
  type QuotaConfig,
  QuotaError,
} from './quotas';
import {
  DEFAULT_REPO_POLICY,
  normalizeRepoPolicy,
  repoPolicyGates,
  type RepoPolicyRecord,
} from './repo-policy';
import {
  type Receipt,
  receiptBackend,
  ServedHeads,
  ServedHeadUnavailable,
  signingSignal,
} from './served-heads';
import {
  replayNonceKey,
  REQUEST_SKEW_MS,
  type SignedHeaders,
  verifyRequest as verifySignedEnvelope,
} from './sign';
import {
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  SERVER_VERSION_HEADER,
} from './wire-version';

export { DEFAULT_MAX_REQUEST_BODY_BYTES } from './limits';

// Parse a JSON request body, returning undefined on malformed input (so a handler
// can answer 400 rather than throwing a 500). Used by every body-parsing handler.
function safeParseJson(body: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(body));
  } catch {
    return undefined;
  }
}

// Decode a percent-encoded path segment, returning undefined on a malformed
// escape sequence (e.g. %E0%A4%A) rather than throwing. Callers respond 400.
function safePercentDecode(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

function safeDecode(segment: string, maxBytes: number): string | undefined {
  const decoded = safePercentDecode(segment);
  if (decoded !== undefined) validateLogicalText(decoded, maxBytes);
  return decoded;
}

export const DEFAULT_ATTESTATION_RATE_LIMIT = 20;
export const MAX_ATTESTATION_RATE_LIMIT = 20;
const REQUEST_BODY_BUFFER_BLOCK_BYTES = 64 * 1024;

interface RevisionClock {
  activeMutations: number;
  sequence: number;
}

function revisionValue(clock: RevisionClock): number {
  return clock.sequence * 2 + (clock.activeMutations > 0 ? 1 : 0);
}

/** Keeps a snapshot revision unstable until every overlapping mutation ends. */
function beginRevision(clock: RevisionClock): () => void {
  clock.sequence += 1;
  clock.activeMutations += 1;
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    clock.sequence += 1;
    clock.activeMutations -= 1;
  };
}

function bumpRevision(clock: RevisionClock): void {
  clock.sequence += 1;
}

/** Resolves the canonical replay capacity and its deprecated alias. */
function replayNonceCapacity(config: ServerConfig): number {
  if (
    config.replayNonceCapacity !== undefined &&
    config.replayCacheCapacity !== undefined
  ) {
    throw new TypeError(
      'replayNonceCapacity and replayCacheCapacity cannot both be set'
    );
  }
  const capacity =
    config.replayNonceCapacity ??
    config.replayCacheCapacity ??
    DEFAULT_REPLAY_NONCE_CAPACITY;
  if (
    !Number.isSafeInteger(capacity) ||
    capacity <= 0 ||
    capacity > MAX_REPLAY_NONCE_CAPACITY
  ) {
    throw new RangeError(
      `replayNonceCapacity must be a positive safe integer no greater than ${MAX_REPLAY_NONCE_CAPACITY}`
    );
  }
  return capacity;
}

/** Resolves the accepted timestamp skew within the protocol's five-minute cap. */
function requestTimestampSkew(value: number | undefined): number {
  const skew = value ?? REQUEST_SKEW_MS;
  if (!Number.isSafeInteger(skew) || skew < 1 || skew > REQUEST_SKEW_MS) {
    throw new RangeError(
      `requestSkewMs must be a positive safe integer no greater than ${REQUEST_SKEW_MS}`
    );
  }
  return skew;
}

/** Resolves the per-subject rolling-hour attestation security ceiling. */
function attestationRateLimit(value: number | undefined): number {
  const limit = value ?? DEFAULT_ATTESTATION_RATE_LIMIT;
  if (
    !Number.isSafeInteger(limit) ||
    limit < 0 ||
    limit > MAX_ATTESTATION_RATE_LIMIT
  ) {
    throw new RangeError(
      `attestationRateLimit must be an integer between 0 and ${MAX_ATTESTATION_RATE_LIMIT}`
    );
  }
  return limit;
}

export interface ServerConfig extends LimitConfig {
  quotas?: QuotaConfig;
  // Release version reported by GET /version and the x-thaddeus-version
  // response header. Defaults to 'unknown' for embedders that do not set it.
  version?: string;
  backend: Backend & ReplayNonceBackend;
  // Largest request body accepted by application routes. Bun hosts use one
  // additional sentinel byte so the streamed guard can observe the boundary.
  maxRequestBodyBytes?: number;
  policy?: LandPolicy;
  now?: () => string;
  // Operational failures that can be isolated (for example, one repo's reveal
  // scan) are reported here while work for other repos continues.
  onError?: (
    error: unknown,
    context:
      | { operation: 'reveal'; repo?: string }
      | { operation: 'nonce-consumption' }
      | { operation: 'attestation-sign' }
      | { operation: 'attestation-rate-store' }
  ) => void;
  // Preferred production attester. Managed implementations keep private key
  // bytes outside this process, though authorization to sign remains sensitive.
  attester?: AttestationSigner;
  // Opt in to durable service receipts on view, list and pull reads.
  servedHeadSigner?: ServedHeadSigner;
  /** @deprecated Development-only local signer; use attester in production. */
  host?: Identity;
  // Per-subject rolling-hour security ceiling. Operators may tighten but never
  // raise the compiled maximum; zero disables issuance.
  attestationRateLimit?: number;
  /** Per-repository reviewer submission ceilings, independent of write budgets. */
  reviewLimits?: {
    maxVetoesPerHour?: number;
    maxActiveVetoes?: number;
    maxVetoesPerRequest?: number;
  };
  // When set, land is additionally gated on durable server-wide reputation:
  // every incoming op's author must have at least this many ATTESTED merges.
  minMerges?: number;
  // Exact host-DID allowlist for profiles and gates. There is no transitive
  // trust; the active local or managed attester is added automatically.
  trustedReputationHosts?: readonly string[];
  // Maximum live durable nonces. Full stores fail closed until the oldest live
  // record passes its exact expiry boundary.
  replayNonceCapacity?: number;
  /** @deprecated Use replayNonceCapacity. */
  replayCacheCapacity?: number;
  // Accepted signed timestamp skew. The protocol ceiling is five minutes.
  requestSkewMs?: number;
  // Clock skew tolerance behind the authoritative delegation budget high-water
  // mark before failing closed. Defaults to 5_000 ms.
  budgetClockSkewMs?: number;
  // Called when a repository is opened into memory or evicted from the
  // repository cache, so an operator can see what the server holds.
  onRepoCache?: (event: RepoCacheEvent) => void;
}

/**
 * One repository entering or leaving the in-memory repository cache. Sizes are
 * estimates: ciphertext bytes plus a fixed overhead per object.
 */
export interface RepoCacheEvent {
  readonly action: 'open' | 'evict';
  readonly repo: string;
  readonly objects: number;
  readonly estimatedBytes: number;
  // How long opening took (open only).
  readonly openMs?: number;
  // The cache after this change.
  readonly cachedRepos: number;
  readonly cachedBytes: number;
  readonly budgetBytes: number;
}

export interface Server {
  /** Handles one HTTP request against the configured server. */
  fetch(req: Request): Promise<Response>;
  /** Promotes every scheduled public capability whose not-before time is due. */
  revealDue(): Promise<number>;
  /** Releases process-local pagination sessions. Safe to call repeatedly. */
  close(): Promise<void>;
}

interface RepoMeta {
  owner: string;
}

class LandEffectsError extends Error {
  constructor(cause: unknown) {
    super('land bookkeeping is unavailable', { cause });
  }
}

interface LandReservation {
  readonly id: string;
  readonly phase: 'preparing' | 'publishing' | 'recovering' | 'cancelled';
  readonly startedAt: number;
  readonly slotVersion: string | null;
  readonly deadlineMs: number | null;
  readonly agents: readonly string[];
  readonly successor: HeadRecord;
}

interface LandEffects {
  readonly reservation?: LandReservation;
  readonly repo: string;
  readonly view: string;
  readonly head: string;
  readonly meters: readonly {
    readonly agent: string;
    readonly changes: number;
  }[];
  readonly contributions: readonly Contribution[];
  readonly attestationReservations?: readonly string[];
}

const ATTESTATION_SKIP_REASONS = [
  'not_attesting',
  'ineligible',
  'duplicate',
  'rate_limited',
  'limiter_unavailable',
  'signer_unavailable',
] as const;

type AttestationSkipReason = (typeof ATTESTATION_SKIP_REASONS)[number];

interface AttestationSummary {
  received: number;
  issued: number;
  skipped: Record<AttestationSkipReason, number>;
}

function emptyAttestationSummary(received: number): AttestationSummary {
  return {
    received,
    issued: 0,
    skipped: {
      not_attesting: 0,
      ineligible: 0,
      duplicate: 0,
      rate_limited: 0,
      limiter_unavailable: 0,
      signer_unavailable: 0,
    },
  };
}

// Every op reachable from `heads` by walking parents (inclusive), in
// (lamport, id) order.
function reachableOps(all: readonly Op[], heads: readonly string[]): Op[] {
  const byId = new Map(all.map((o) => [o.id, o]));
  const seen = new Set<string>();
  const stack = [...heads];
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
    .filter((o) => seen.has(o.id))
    .sort((x, y) =>
      x.lamport !== y.lamport ? x.lamport - y.lamport : x.id < y.id ? -1 : 1
    );
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const left = [...a].sort();
  const right = [...b].sort();
  return left.every((value, index) => value === right[index]);
}

/**
 * Why a land was blocked, sent as `code` beside `landed: false`: `conflict`
 * (the default conflict policy), `vetoed` (a standing veto), `delegation_denied`
 * (a delegate's scope, budget or hourly window), `policy_denied` (the repo's
 * land policy, a reputation floor or a custom server policy), or
 * `nothing_to_land` (no incoming operations).
 */
export type LandRefusalCode =
  | 'conflict'
  | 'vetoed'
  | 'delegation_denied'
  | 'policy_denied'
  | 'nothing_to_land';

// Compose LandPolicies: allow only if every policy allows; the first rejection
// (with its reason) wins. Each policy is awaited since policies may be async.
function all(...policies: LandPolicy[]): LandPolicy {
  return async (p) => {
    for (const policy of policies) {
      const decision = await policy(p);
      if (!decision.allow) {
        return decision;
      }
    }
    return { allow: true };
  };
}

// Merge capabilities by logical grant, preserving unrelated concurrent grants.
// Incoming caps overwrite matching stored caps so a re-wrapped key supersedes
// its stale seal instead of leaving the read path to select the stale one first.
function unionCaps(
  existing: readonly Capability[],
  incoming: readonly Capability[]
): Capability[] {
  const byGrant = new Map<string, Capability>();
  for (const cap of [...existing, ...incoming]) {
    const key = `${cap.grantee}\n${cap.granted_by}\n${cap.not_before}`;
    byGrant.set(key, cap);
  }
  return [...byGrant.values()];
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

function isValidPublicCapability(capability: Capability): boolean {
  try {
    return (
      verifyCapability(capability) &&
      capability.grantee === publicDid() &&
      !Number.isNaN(Date.parse(capability.not_before))
    );
  } catch {
    return false;
  }
}

// A recall replacement keeps the signed reveal schedule but must wrap the new
// content key. Requiring different sealed bytes catches a clone that merely
// echoes the server's old pending capability instead of re-wrapping it.
function replacesPendingReveal(
  previous: Capability,
  replacement: Capability
): boolean {
  let valid = false;
  try {
    valid = verifyCapability(replacement);
  } catch {
    valid = false;
  }
  return (
    valid &&
    replacement.grantee === publicDid() &&
    !Number.isNaN(Date.parse(replacement.not_before)) &&
    replacement.object === previous.object &&
    replacement.granted_by === previous.granted_by &&
    replacement.not_before === previous.not_before &&
    !sameBytes(replacement.wrapped_key, previous.wrapped_key)
  );
}

// Most repositories that may keep hot state (open store, registry, logs) at
// once, whatever their size. The byte budget usually binds first.
const MAX_CACHED_REPOS = 128;
// Memory one open object costs beyond its ciphertext. See estimatedRepoBytes.
const ESTIMATED_OBJECT_OVERHEAD_BYTES = 8 * 1024;

/**
 * Earliest not_before in one stored pending/ record, or undefined when the
 * record holds none that can become due. A record that fails to decode is
 * skipped, as MemoryStore.open skips it.
 */
function earliestPendingReveal(
  bytes: Uint8Array | undefined
): number | undefined {
  if (bytes === undefined) return undefined;
  let capabilities: unknown;
  try {
    capabilities = decodeRecord(bytes);
  } catch {
    return undefined;
  }
  if (!Array.isArray(capabilities)) return undefined;
  let next: number | undefined;
  for (const capability of capabilities as Partial<Capability>[]) {
    if (typeof capability?.not_before !== 'string') continue;
    const at = Date.parse(capability.not_before);
    if (!Number.isNaN(at) && (next === undefined || at < next)) next = at;
  }
  return next;
}

/**
 * Creates a Bun-compatible handler over a durable platform. It verifies and
 * serves ciphertext; timed reveals are the explicit store-honest exception to
 * the normal key-free trust boundary. Request validation stays ahead of
 * authentication and persistence. Per-node caches and counters rebuild from
 * the backend or intentionally reset after restart.
 */
export function createServer(config: ServerConfig): Server {
  const rawBackend = config.backend;
  const quotas = new QuotaAccounting(rawBackend, config.quotas, () =>
    Date.parse(config.now?.() ?? new Date().toISOString())
  );
  config = {
    ...config,
    backend: {
      ...quotas.backend,
      consumeNonce: rawBackend.consumeNonce.bind(rawBackend),
    },
  };
  const limits = resolveLimits(config);
  const { maxRequestBodyBytes } = limits;
  const serverVersion = config.version ?? 'unknown';
  if (typeof serverVersion !== 'string' || serverVersion.length === 0)
    throw new TypeError('invalid server version');
  // Fail at construction, not on every response, if the version cannot be
  // carried in an HTTP header.
  new Headers({ [SERVER_VERSION_HEADER]: serverVersion });
  if (
    config.reviewLimits !== undefined &&
    (config.reviewLimits === null ||
      typeof config.reviewLimits !== 'object' ||
      Array.isArray(config.reviewLimits))
  )
    throw new TypeError('invalid review limits');
  const reviewLimits = {
    ...DEFAULT_REVIEW_LIMITS,
    maxVetoesPerRequest: 256,
    ...config.reviewLimits,
  };
  for (const [key, value] of Object.entries(reviewLimits)) {
    if (
      !['maxVetoesPerHour', 'maxActiveVetoes', 'maxVetoesPerRequest'].includes(
        key
      ) ||
      !Number.isSafeInteger(value) ||
      value < 1
    ) {
      throw new TypeError(`invalid review limit: ${key}`);
    }
  }
  const validateDecoded = <T>(value: T): T => {
    validateLogicalText(value, limits.maxFieldBytes);
    return value;
  };
  const decodeBundle = (wire: Bundle) => {
    if (
      Array.isArray(wire.veto) &&
      wire.veto.length > reviewLimits.maxVetoesPerRequest
    ) {
      throw new InputLimitError(
        'veto_limit_exceeded',
        reviewLimits.maxVetoesPerRequest
      );
    }
    return validateDecoded(decodeBundleWire(wire));
  };
  const decodeCapability = (wire: string) =>
    validateDecoded(decodeCapabilityWire(wire));
  const decodeClaim = (wire: string) => validateDecoded(decodeClaimWire(wire));
  const decodeDelegation = (wire: string) =>
    validateDecoded(decodeDelegationWire(wire));
  const decodeRelease = (wire: string) =>
    validateDecoded(decodeReleaseWire(wire));
  const configuredReplayNonceCapacity = replayNonceCapacity(config);
  const configuredRequestSkewMs = requestTimestampSkew(config.requestSkewMs);
  if (
    config.budgetClockSkewMs !== undefined &&
    (!Number.isSafeInteger(config.budgetClockSkewMs) ||
      config.budgetClockSkewMs < 0)
  ) {
    throw new RangeError('budgetClockSkewMs must be a non-negative integer');
  }
  const configuredAttestationRateLimit = attestationRateLimit(
    config.attestationRateLimit
  );
  const cursorRegistry = new CursorRegistry({
    defaultPageSize: limits.defaultPageSize,
    maxPageSize: limits.maxPageSize,
    maxPageResponseBytes: limits.maxPageResponseBytes,
    cursorCapacity: limits.paginationCursorCapacity,
    cursorTtlMs: limits.paginationCursorTtlMs,
  });
  const catalogRevision: RevisionClock = {
    activeMutations: 0,
    sequence: 0,
  };
  const reputationRevision: RevisionClock = {
    activeMutations: 0,
    sequence: 0,
  };
  const repoRevisions = new Map<string, RevisionClock>();
  const repoRevisionClock = (name: string): RevisionClock => {
    let clock = repoRevisions.get(name);
    if (clock === undefined) {
      clock = { activeMutations: 0, sequence: 0 };
      repoRevisions.set(name, clock);
      trimRepoCache(name);
    }
    return clock;
  };
  const repoRevisionNow = (name: string): (() => number) => {
    const clock = repoRevisionClock(name);
    return () => revisionValue(clock);
  };
  const bumpRepoRevision = (name: string): void => {
    bumpRevision(repoRevisionClock(name));
  };
  /** Keeps one authenticated repository commit unstable until it finishes. */
  const withRepoRevision = async <T>(
    name: string,
    mutation: () => Promise<T>
  ): Promise<T> => {
    const finish = beginRevision(repoRevisionClock(name));
    try {
      return await mutation();
    } finally {
      finish();
    }
  };
  if (config.attester !== undefined && config.host !== undefined) {
    throw new TypeError('attester and host cannot both be set');
  }
  const localHost = config.host;
  const attester: AttestationSigner | undefined =
    config.attester ??
    (localHost === undefined
      ? undefined
      : {
          did: localHost.did,
          sign: (message) => Promise.resolve(localHost.sign(message)),
        });
  const platform = new Platform();
  const policy = config.policy ?? blockOnConflict;
  const now = config.now ?? ((): string => new Date().toISOString());
  const servedHeads =
    config.servedHeadSigner === undefined
      ? undefined
      : new ServedHeads(config.servedHeadSigner, now);
  if (
    servedHeads !== undefined &&
    typeof rawBackend.putIfAbsent !== 'function'
  ) {
    throw new TypeError('served heads require atomic create');
  }
  const trustedReputationHosts = new Set<string>();
  for (const did of config.trustedReputationHosts ?? []) {
    try {
      PublicIdentity.fromDid(did);
    } catch {
      throw new TypeError(`invalid trusted reputation host DID: ${did}`);
    }
    trustedReputationHosts.add(did);
  }
  if (attester !== undefined) {
    try {
      PublicIdentity.fromDid(attester.did);
    } catch {
      throw new TypeError(`invalid attester DID: ${attester.did}`);
    }
    trustedReputationHosts.add(attester.did);
  }
  const attestationLimiter = new AttestationRateLimiter(
    config.backend,
    configuredAttestationRateLimit
  );
  // Open repositories, least recently used first. An open repository holds
  // every object's ciphertext in memory, so trimRepoCache bounds the cache by
  // estimated bytes as well as by count.
  const repoCache = new Map<string, Repo>();
  // Each repository's next pending reveal time (epoch ms). revealDue opens
  // only repositories whose time has come, instead of loading every repository
  // on every tick. One scan of the small pending/ records fills it the first
  // time revealDue runs; after that it is refreshed from the open repository
  // whenever that repository's lock is released or it is opened. Only this
  // process writes pending reveals (one server per store), so no write is
  // missed.
  const revealSchedule = new Map<string, number>();
  let revealScheduleLoad: Promise<void> | undefined;
  // Per-repo promise chain: each mutation awaits the previous, so a land's
  // read-heads -> re-point can't interleave with a concurrent push.
  const locks = new Map<string, Promise<unknown>>();
  const metaBackend = (name: string): Backend =>
    scoped(config.backend, `repo/${name}/`);
  // Direct backend scope preserving ConditionalBackend (`getVersioned`/`putIf`)
  // for durable multi-node delegation and budget records.
  const rawMetaBackend = (name: string): Backend =>
    scoped(rawBackend, `repo/${name}/`);

  async function readMeta(name: string): Promise<RepoMeta | undefined> {
    const bytes = await metaBackend(name).get('meta/repo');
    return bytes === undefined ? undefined : (decodeRecord(bytes) as RepoMeta);
  }

  async function readRepoPolicy(name: string): Promise<RepoPolicyRecord> {
    const bytes = await metaBackend(name).get('meta/policy');
    if (bytes === undefined) {
      return DEFAULT_REPO_POLICY;
    }
    try {
      return normalizeRepoPolicy(decodeRecord(bytes));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`stored repo policy is invalid: ${msg}`);
    }
  }

  function policyReadFailure(err: unknown): Response {
    const msg = err instanceof Error ? err.message : String(err);
    return json(500, { error: msg });
  }

  // Bounded per-repo DelegationLedger cache, keyed by in-flight open promise so
  // concurrent cold-cache callers share one instance. Every decision still
  // reads the shared delegation log forward and enforces budgets atomically
  // against durable conditional storage rather than process-local counters.
  const ledgers = new Map<string, Promise<DelegationLedger>>();

  function ledgerFor(name: string): Promise<DelegationLedger> {
    let p = ledgers.get(name);
    if (p === undefined) {
      p = DelegationLedger.open(rawMetaBackend(name), {
        now: () => Date.parse(now()),
        maxClockSkewMs: config.budgetClockSkewMs,
      }).catch((e: unknown) => {
        ledgers.delete(name);
        throw e;
      });
      ledgers.set(name, p);
      trimRepoCache(name);
    }
    return p;
  }

  /** Map delegation ledger open or read failures to fail-closed 503 responses. */
  function ledgerErrorResponse(
    error: unknown,
    fallbackMessage = 'delegation storage is unavailable'
  ): Response {
    if (error instanceof BudgetStateError) {
      return json(503, { error: error.message, code: error.code });
    }
    return json(503, {
      error: fallbackMessage,
      code: 'budget_storage_unavailable',
    });
  }

  // Durable per-repo ProvenanceLog cache — the "why" (P04) alongside the code.
  // Single-flight like registries so concurrent callers share one instance.
  const provenances = new Map<string, Promise<ProvenanceLog>>();

  async function buildProvenance(name: string): Promise<ProvenanceLog> {
    const repo = await getRepo(name);
    if (repo === undefined) {
      throw new Error(`no repo ${name}`);
    }
    return ProvenanceLog.load(repo.store, metaBackend(name));
  }

  function provenanceFor(name: string): Promise<ProvenanceLog> {
    let p = provenances.get(name);
    if (p === undefined) {
      // Evict a REJECTED load so a transient backend error self-heals next call
      // rather than caching the failure forever (same fix as registryFor).
      p = buildProvenance(name).catch((e: unknown) => {
        provenances.delete(name);
        throw e;
      });
      provenances.set(name, p);
      trimRepoCache(name);
    }
    return p;
  }

  // Durable per-repo VetoLog cache — the standing human "no" (P10) alongside the
  // code. Single-flight like provenances so concurrent callers share one
  // instance; store-free (a veto carries no capability-gated payload).
  const reviews = new Map<string, Promise<ReviewLog>>();
  function reviewFor(name: string, owner: string): Promise<ReviewLog> {
    let pending = reviews.get(name);
    if (pending === undefined) {
      pending = ReviewLog.load(metaBackend(name), name, owner).catch(
        (error: unknown) => {
          reviews.delete(name);
          throw error;
        }
      );
      reviews.set(name, pending);
    }
    return pending;
  }

  const vetoes = new Map<string, Promise<VetoLog>>();

  function vetoFor(name: string): Promise<VetoLog> {
    let p = vetoes.get(name);
    if (p === undefined) {
      // Evict a REJECTED load so a transient backend error self-heals next call.
      p = VetoLog.load(metaBackend(name)).catch((e: unknown) => {
        vetoes.delete(name);
        reviews.delete(name);
        throw e;
      });
      vetoes.set(name, p);
      trimRepoCache(name);
    }
    return p;
  }

  // Durable per-repo SymbolOpLog cache — the signed semantic-graph ops (P08)
  // alongside the code. Single-flight + evict-on-reject like vetoFor.
  const symops = new Map<string, Promise<SymbolOpLog>>();

  function symopFor(name: string): Promise<SymbolOpLog> {
    let p = symops.get(name);
    if (p === undefined) {
      p = SymbolOpLog.load(metaBackend(name)).catch((e: unknown) => {
        symops.delete(name);
        throw e;
      });
      symops.set(name, p);
      trimRepoCache(name);
    }
    return p;
  }

  // The durable server-wide ReputationLog (P07). Reputation spans repos, so it is
  // held ONCE over the un-scoped backend (top-level `rep/` prefix), not a per-repo
  // scope. Single-flight so concurrent callers share one instance; evict a
  // rejected load so a transient backend error self-heals.
  let reputationPromise: Promise<ReputationLog> | undefined;
  function reputationLog(): Promise<ReputationLog> {
    reputationPromise ??= ReputationLog.load(config.backend).catch(
      (e: unknown) => {
        reputationPromise = undefined;
        throw e;
      }
    );
    return reputationPromise;
  }

  const attestationOutcomes: Record<'issued' | AttestationSkipReason, number> =
    {
      issued: 0,
      not_attesting: 0,
      ineligible: 0,
      duplicate: 0,
      rate_limited: 0,
      limiter_unavailable: 0,
      signer_unavailable: 0,
    };
  let cleanedAttestationRateRecords = 0;

  interface PreparedAttestations {
    readonly contributions: Contribution[];
    readonly reservations: string[];
  }

  function recordAttestationSummary(summary: AttestationSummary): void {
    attestationOutcomes.issued += summary.issued;
    for (const reason of ATTESTATION_SKIP_REASONS) {
      attestationOutcomes[reason] += summary.skipped[reason];
    }
  }

  async function releaseAttestationReservations(
    reservations: readonly string[]
  ): Promise<void> {
    for (const key of reservations) {
      try {
        await attestationLimiter.release(key);
      } catch (error) {
        config.onError?.(error, { operation: 'attestation-rate-store' });
      }
    }
  }

  // Reserve and sign eligible claims in deterministic caller order. A signer
  // failure trips a request-local circuit so one batch cannot hammer KMS.
  async function prepareAttestations(
    claims: readonly ContributionClaim[],
    summary: AttestationSummary,
    landAttempt?: string
  ): Promise<PreparedAttestations> {
    const contributions: Contribution[] = [];
    const reservations: string[] = [];
    let signerUnavailable = false;
    for (const claim of claims) {
      if (signerUnavailable || attester === undefined) {
        summary.skipped.signer_unavailable += 1;
        continue;
      }
      const issuedAt = Date.parse(now());
      if (!Number.isSafeInteger(issuedAt) || issuedAt < 0) {
        summary.skipped.limiter_unavailable += 1;
        config.onError?.(new Error('server clock is invalid'), {
          operation: 'attestation-rate-store',
        });
        continue;
      }
      // A late journal write or a repeated recovery must never release the
      // rate slot of another land attempt for the same claim and clock tick.
      const event = JSON.stringify([
        claim.subject,
        claim.repo,
        claim.kind,
        claim.ref,
        ...(landAttempt === undefined ? [] : [landAttempt]),
      ]);
      let reservation: Awaited<ReturnType<AttestationRateLimiter['reserve']>>;
      try {
        reservation = await attestationLimiter.reserve(
          claim.subject,
          event,
          issuedAt
        );
        cleanedAttestationRateRecords += reservation.cleaned;
      } catch (error) {
        summary.skipped.limiter_unavailable += 1;
        config.onError?.(error, { operation: 'attestation-rate-store' });
        continue;
      }
      if (reservation.status === 'rate_limited') {
        summary.skipped.rate_limited += 1;
        continue;
      }
      try {
        contributions.push(await attestWithSigner(claim, attester));
        reservations.push(reservation.key);
      } catch (error) {
        await releaseAttestationReservations([reservation.key]);
        summary.skipped.signer_unavailable += 1;
        signerUnavailable = true;
        config.onError?.(error, { operation: 'attestation-sign' });
      }
    }
    return { contributions, reservations };
  }

  /** Keep journal failures distinct from exceptions thrown by a caller's policy. */
  async function writeLandEffects<T>(write: Promise<T>): Promise<T> {
    try {
      return await write;
    } catch (error) {
      throw new LandEffectsError(error);
    }
  }

  // The writer can cancel only while it owns the outbox. After a crash a
  // peer takes over publication by CAS, so a late writer cannot refund a
  // successor the peer is about to persist. The signed chain decides forks.
  async function settleReservation(
    name: string,
    heads: HeadStore,
    key: string,
    effects: LandEffects,
    reservation: LandReservation,
    version: string,
    failure?: 'unwritten' | 'unknown'
  ): Promise<'committed' | 'cancelled' | 'pending'> {
    const backend = rawMetaBackend(name);
    if (!hasConditionalWrites(backend))
      throw new Error('land reservations require conditional writes');
    const { id, agents, successor, phase } = reservation;
    if (
      successor.id !== effects.head ||
      successor.view !== effects.view ||
      successor.repo !== name ||
      (reservation.slotVersion !== null &&
        typeof reservation.slotVersion !== 'string') ||
      (reservation.deadlineMs !== null &&
        !Number.isSafeInteger(reservation.deadlineMs)) ||
      !Array.isArray(agents) ||
      agents.some((agent) => typeof agent !== 'string') ||
      key !== `meta/land-effects/${effects.head}-${id}`
    ) {
      throw new BudgetStateError('corrupt_state', 'invalid land reservation');
    }
    const transition = async (next: LandReservation['phase']) => {
      const written = await backend.putIf(
        key,
        encodeRecord({
          ...effects,
          reservation: { ...reservation, phase: next },
        }),
        { version }
      );
      if (written.status === 'conflict') return false;
      version = written.version;
      return true;
    };
    if (
      phase === 'publishing' &&
      heads.history(effects.view)[successor.version]?.id === effects.head
    )
      return 'committed';
    // The grace period postpones takeover, never visibility of a durable winner.
    const active =
      failure === undefined &&
      Date.parse(now()) - reservation.startedAt < 60_000;
    if (active && phase === 'preparing') return 'pending';
    if (phase === 'publishing' || phase === 'recovering') {
      let durable = await HeadStore.load(name, backend);
      const winner = durable.history(effects.view)[successor.version];
      if (winner === undefined && active && phase === 'publishing')
        return 'pending';
      // A timed-out create can still arrive after an empty read. Only a
      // definite no-write failure lets the original publisher cancel here.
      if (
        winner === undefined &&
        (failure !== 'unwritten' || phase === 'recovering')
      ) {
        if (phase === 'publishing' && !(await transition('recovering')))
          return 'pending';
        const slot = await HeadSlot.open(backend, successor);
        const expired =
          reservation.deadlineMs !== null &&
          Date.parse(now()) >= reservation.deadlineMs;
        if (slot === undefined) {
          durable = await HeadStore.load(name, backend);
        } else if (slot.version === reservation.slotVersion) {
          if (!expired) {
            await durable.advance(successor, slot);
          } else if (!(await slot.fence())) {
            // A late head won or a peer fenced the same empty slot. Read the
            // verified winner before choosing whether to keep the charge.
            durable = await HeadStore.load(name, backend);
          }
        }
        // A different fence version also proves the old write cannot land.
      }
      // A warm cache predating a peer commit may lack its objects and ops.
      // Reopen the whole snapshot instead of importing just the signed tip.
      const chain = durable.history(effects.view);
      const tip = chain.at(-1);
      if (tip !== undefined && tip.version >= successor.version) {
        if (
          repoCache.get(name)?.headRecords === heads &&
          tip.version > (heads.current(effects.view)?.version ?? -1)
        )
          evictRepo(name);
        if (chain[successor.version]?.id === effects.head) return 'committed';
      }
    } else if (phase !== 'preparing' && phase !== 'cancelled') {
      throw new BudgetStateError(
        'corrupt_state',
        'invalid land reservation phase'
      );
    }
    if (phase !== 'cancelled' && !(await transition('cancelled')))
      return 'pending';
    await (await ledgerFor(name)).releaseLand(effects.head, id, agents);
    return 'cancelled';
  }

  // Apply a committed land's secondary durable effects from a write-ahead
  // record. Contributions are content-addressed; legacy pre-THA-116 meter
  // entries replay idempotently through the atomic budget contract.
  async function recoverLandEffects(
    name: string,
    heads: HeadStore,
    failed?: { key: string; outcome: 'unwritten' | 'unknown' }
  ): Promise<void> {
    const backend = rawMetaBackend(name);
    const keys =
      failed === undefined
        ? [...(await backend.list('meta/land-effects/'))].sort()
        : [failed.key];
    for (const key of keys) {
      if (key.slice('meta/land-effects/'.length).includes('/')) continue;
      const current = hasConditionalWrites(backend)
        ? await backend.getVersioned(key)
        : undefined;
      const bytes = hasConditionalWrites(backend)
        ? current?.bytes
        : await backend.get(key);
      if (bytes === undefined) continue;
      const effects = decodeRecord(bytes) as LandEffects;
      if (
        effects === null ||
        typeof effects !== 'object' ||
        effects.repo !== name ||
        typeof effects.view !== 'string' ||
        typeof effects.head !== 'string' ||
        !Array.isArray(effects.meters) ||
        !Array.isArray(effects.contributions) ||
        (effects.attestationReservations !== undefined &&
          !Array.isArray(effects.attestationReservations))
      ) {
        throw new Error(`stored land effects are invalid: ${key}`);
      }
      let committed: boolean;
      if (effects.reservation !== undefined) {
        if (current === undefined)
          throw new Error('missing conditional land outbox');
        const outcome = await settleReservation(
          name,
          heads,
          key,
          effects,
          effects.reservation,
          current.version,
          failed?.outcome
        );
        if (outcome === 'pending') continue;
        committed = outcome === 'committed';
      } else {
        committed = heads
          .history(effects.view)
          .some((record) => record.id === effects.head);
      }
      if (!committed) {
        await releaseAttestationReservations(
          effects.attestationReservations ?? []
        );
        await backend.delete(key);
        continue;
      }
      if (effects.meters.length > 0) {
        const ledger = await ledgerFor(name);
        const recoveredAt = Date.parse(now());
        for (const meter of effects.meters) {
          if (
            typeof meter.agent !== 'string' ||
            !Number.isSafeInteger(meter.changes) ||
            meter.changes < 0
          ) {
            throw new Error(`stored land meter is invalid: ${key}`);
          }
          await ledger.recoverLegacyMeter({
            headId: effects.head,
            agent: meter.agent,
            changes: meter.changes,
            now: recoveredAt,
          });
        }
      }
      if (effects.contributions.length > 0) {
        const finishReputationMutation = beginRevision(reputationRevision);
        try {
          const reps = await reputationLog();
          for (const contribution of effects.contributions) {
            const verification = verifyContribution(contribution);
            if (
              contribution.repo !== name ||
              !verification.authentic ||
              !verification.attested
            ) {
              throw new Error(`stored land contribution is invalid: ${key}`);
            }
            await reps.ingest(contribution);
          }
        } finally {
          finishReputationMutation();
        }
      }
      await backend.delete(key);
    }
  }

  async function getRepo(name: string): Promise<Repo | undefined> {
    const cached = repoCache.get(name);
    if (cached !== undefined) {
      // Move it to the most recently used end so trimRepoCache evicts it last.
      repoCache.delete(name);
      repoCache.set(name, cached);
      return cached;
    }
    const meta = await readMeta(name);
    if (meta === undefined) {
      return undefined; // unknown repo
    }
    // Opening durable stores may finish pre-quota recall journals. Reserve and
    // commit those object writes with the owner's usage before serving reads.
    return quotaMutation(name, meta.owner, false, async () => {
      const loaded = repoCache.get(name);
      if (loaded !== undefined) return loaded;
      const openStarted = performance.now();
      const repo = await platform.openDurable(
        name,
        config.backend,
        async (heads) => {
          if (heads.owner !== undefined && heads.owner !== meta.owner) {
            throw new Error(
              `signed-head owner disagrees with repo metadata: ${name}`
            );
          }
          try {
            await recoverLandEffects(name, heads);
            // A peer may have published and deleted its outbox since the initial
            // head load. Check the next slot even when the journal scan was empty.
            for (const view of heads.views()) await heads.refresh(view);
          } catch (error) {
            throw new LandEffectsError(error);
          }
        }
      );
      for (const view of repo.headRecords.views()) {
        const current = repo.headRecords.current(view);
        if (current !== undefined) repo.log.view(view, current.heads);
      }
      repoCache.set(name, repo);
      // Opening may have finished a recall that carries pending reveals.
      refreshRevealSchedule(name);
      // Report the open before trimming, so each eviction it causes follows.
      config.onRepoCache?.({
        action: 'open',
        repo: name,
        objects: repo.store.footprint().objects,
        estimatedBytes: estimatedRepoBytes(repo),
        openMs: Math.round(performance.now() - openStarted),
        cachedRepos: repoCache.size,
        cachedBytes: cachedRepoBytes(),
        budgetBytes: limits.repoCacheBytes,
      });
      trimRepoCache(name);
      return repo;
    });
  }

  // Estimated memory one open repository holds: its ciphertext plus a fixed
  // cost per object for the object record, its map entries and the op that
  // names it. Measured on 2026-12-13, a repository of 5,000 small files held
  // about 54 MB of RSS for 10 MB of ciphertext, roughly 9 KB per object, so
  // counting ciphertext alone would undercount small files several times.
  function estimatedRepoBytes(repo: Repo): number {
    const { objects, ciphertextBytes } = repo.store.footprint();
    return ciphertextBytes + objects * ESTIMATED_OBJECT_OVERHEAD_BYTES;
  }

  function cachedRepoBytes(): number {
    let total = 0;
    for (const repo of repoCache.values()) total += estimatedRepoBytes(repo);
    return total;
  }

  /** Re-reads one open repository's next reveal time into revealSchedule. */
  function refreshRevealSchedule(name: string): void {
    const repo = repoCache.get(name);
    // A closed repository keeps the time recorded while it was open: only an
    // open repository can change its pending reveals.
    if (repo === undefined) return;
    const next = repo.store.nextRevealAt();
    if (next === undefined) revealSchedule.delete(name);
    else revealSchedule.set(name, next);
  }

  /**
   * Fills revealSchedule from the pending/ records of every repository,
   * without opening any repository or reading any object. A repository with a
   * recall journal is due at once, because opening it finishes the recall and
   * may add pending reveals.
   */
  async function loadRevealSchedule(): Promise<void> {
    const found = new Map<string, number>();
    const repos = new Set<string>();
    const earliest = (name: string, at: number): void => {
      const known = found.get(name);
      if (known === undefined || at < known) found.set(name, at);
    };
    const scan = await config.backend.openScan('repo/');
    try {
      while (true) {
        const page = await scan.read(1_024);
        for (const key of page.keys) {
          if (key.endsWith('/meta/repo')) {
            repos.add(key.slice('repo/'.length, -'/meta/repo'.length));
            continue;
          }
          // Records are repo/<name>/<kind>/<id>, and a name may contain '/'.
          const parent = key.slice('repo/'.length, key.lastIndexOf('/'));
          if (parent.endsWith('/recall')) {
            earliest(parent.slice(0, -'/recall'.length), 0);
          } else if (parent.endsWith('/pending')) {
            const at = earliestPendingReveal(await config.backend.get(key));
            if (at !== undefined) {
              earliest(parent.slice(0, -'/pending'.length), at);
            }
          }
        }
        if (page.done) break;
      }
    } finally {
      await scan.close();
    }
    // A repository opened while the scan ran already recorded its own time.
    // Taking the earlier time is safe: a stale early time only opens the
    // repository once, and the refresh after that corrects it.
    for (const [name, at] of found) {
      if (!repos.has(name)) continue;
      const known = revealSchedule.get(name);
      if (known === undefined || at < known) revealSchedule.set(name, at);
    }
  }

  /** Drops all caches together so failed staged writes cannot remain visible. */
  function evictRepo(name: string): void {
    // Live cursors over the repository would keep it in memory and read a
    // snapshot that is no longer cached. Bump its revision, so a cursor being
    // registered right now is refused too, and release the live ones; their
    // next page fails with pagination_snapshot_changed.
    const clock = repoRevisions.get(name);
    if (clock !== undefined) bumpRevision(clock);
    void cursorRegistry.release(name).catch(() => {});
    repoCache.delete(name);
    platform.forget(name);
    ledgers.delete(name);
    provenances.delete(name);
    vetoes.delete(name);
    reviews.delete(name);
    symops.delete(name);
  }

  /**
   * Retires the least recently used inactive repositories until at most
   * MAX_CACHED_REPOS have hot state and the open ones fit the byte budget.
   * The byte budget never retires `keep`, a locked repository, or one a live
   * cursor reads: a multi-page pull of a repository larger than the budget
   * must be able to finish. The count bound retires cursor-read repositories
   * last, so cursors cannot pin more than MAX_CACHED_REPOS repositories.
   * evictRepo invalidates the retired repository's cursors.
   */
  function trimRepoCache(keep?: string): void {
    const names = new Set([
      ...repoCache.keys(),
      ...ledgers.keys(),
      ...provenances.keys(),
      ...vetoes.keys(),
      ...reviews.keys(),
      ...symops.keys(),
      ...repoRevisions.keys(),
    ]);
    // A stable sort keeps least recently used order within each group.
    const held = cursorRegistry.heldResources();
    const order = [...names].sort(
      (a, b) => Number(held.has(a)) - Number(held.has(b))
    );
    let cachedBytes = cachedRepoBytes();
    for (const cached of order) {
      const overCount = names.size > MAX_CACHED_REPOS;
      if (!overCount && cachedBytes <= limits.repoCacheBytes) break;
      if (cached === keep || locks.has(cached)) continue;
      const repo = repoCache.get(cached);
      // Within the count, only the byte budget binds: skip what holds no
      // bytes and what a live cursor still reads.
      if (!overCount && (repo === undefined || held.has(cached))) continue;
      evictRepo(cached);
      repoRevisions.delete(cached);
      names.delete(cached);
      if (repo === undefined) continue;
      const repoBytes = estimatedRepoBytes(repo);
      cachedBytes -= repoBytes;
      config.onRepoCache?.({
        action: 'evict',
        repo: cached,
        objects: repo.store.footprint().objects,
        estimatedBytes: repoBytes,
        cachedRepos: repoCache.size,
        cachedBytes,
        budgetBytes: limits.repoCacheBytes,
      });
    }
  }

  /** Commits quota-controlled mutations and invalidates hot state on failure. */
  async function quotaMutation<T>(
    name: string,
    owner: string,
    create: boolean,
    action: () => Promise<T>
  ): Promise<T> {
    try {
      return await quotas.run(name, owner, create, action);
    } catch (error) {
      evictRepo(name);
      // A failed write may have stored pending reveals that never reached
      // memory. Mark the repository due so the next scan reopens it from the
      // store and records its real time.
      revealSchedule.set(name, 0);
      throw error;
    }
  }

  // Serialize mutations per repo and retire idle lock entries. Every write to
  // a repository's pending reveals runs under this lock, so its reveal time
  // is refreshed before the lock is released.
  function withRepoLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(name) ?? Promise.resolve();
    const run = async (): Promise<T> => {
      try {
        return await fn();
      } finally {
        refreshRevealSchedule(name);
      }
    };
    const next = prev.then(run, run);
    locks.set(name, next);
    void next
      .finally(() => {
        if (locks.get(name) === next) locks.delete(name);
        trimRepoCache();
      })
      .catch(() => {});
    return next;
  }

  function headers(req: Request): SignedHeaders | null {
    const did = req.headers.get('x-thaddeus-did');
    const timestamp = req.headers.get('x-thaddeus-timestamp');
    const nonce = req.headers.get('x-thaddeus-nonce');
    const signature = req.headers.get('x-thaddeus-signature');
    if (
      did === null ||
      timestamp === null ||
      nonce === null ||
      signature === null
    ) {
      return null;
    }
    return { did, timestamp, nonce, signature };
  }

  const signedRequestOutcomes = {
    accepted: 0,
    invalid: 0,
    replayed: 0,
    capacity: 0,
    store_error: 0,
  };
  let cleanedReplayNonceRecords = 0;

  /**
   * Verifies and durably consumes a signed envelope before route processing.
   * No parsing, locking, or persistence mutation happens before this returns.
   */
  async function verifyRequest(
    method: string,
    pathWithQuery: string,
    body: Uint8Array,
    signedHeaders: SignedHeaders | null,
    nowMs: number
  ): Promise<string | Response> {
    const signer = verifySignedEnvelope(
      method,
      pathWithQuery,
      body,
      signedHeaders,
      nowMs,
      configuredRequestSkewMs
    );
    if (signer === null || signedHeaders === null) {
      signedRequestOutcomes.invalid += 1;
      return json(401, { error: 'unsigned or invalid request' });
    }

    try {
      const result = await config.backend.consumeNonce({
        key: replayNonceKey(signer, signedHeaders.nonce),
        expiresAt: Date.parse(signedHeaders.timestamp) + REQUEST_SKEW_MS,
        now: nowMs,
        capacity: configuredReplayNonceCapacity,
      });
      cleanedReplayNonceRecords += result.cleanedCount;
      if (result.status === 'replayed') {
        signedRequestOutcomes.replayed += 1;
        return json(401, { error: 'unsigned or invalid request' });
      }
      if (result.status === 'capacity') {
        signedRequestOutcomes.capacity += 1;
        const response = json(429, {
          error: 'replay protection capacity exceeded',
          code: 'replay_capacity_exceeded',
        });
        response.headers.set(
          'retry-after',
          String(Math.max(1, Math.ceil((result.retryAt - nowMs) / 1_000)))
        );
        return response;
      }
      signedRequestOutcomes.accepted += 1;
      return signer;
    } catch (error) {
      signedRequestOutcomes.store_error += 1;
      config.onError?.(error, { operation: 'nonce-consumption' });
      return json(503, {
        error: 'replay protection unavailable',
        code: 'replay_store_unavailable',
      });
    }
  }

  // Every JSON answer goes through here. An error body (status 400 and up,
  // with an `error` message) that names no `code` gets the default code for
  // its status, so every refusal carries a stable code (see errors.ts).
  const json = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(withErrorCode(status, body)), {
      status,
      headers: { 'content-type': 'application/json' },
    });

  const inputLimitRejections = {
    archive_too_large: 0,
    contribution_limit_exceeded: 0,
    field_too_large: 0,
    veto_limit_exceeded: 0,
  };
  const paginationOutcomes = {
    completed: 0,
    invalid_query: 0,
    cursor_invalid: 0,
    capacity: 0,
    snapshot_changed: 0,
    item_too_large: 0,
  };

  function inputLimitResponse(error: InputLimitError): Response {
    inputLimitRejections[error.code] += 1;
    return json(413, inputLimitBody(error));
  }

  function paginationErrorResponse(error: PaginationError): Response {
    const outcome =
      error.code === 'invalid_pagination'
        ? 'invalid_query'
        : error.code === 'pagination_cursor_invalid'
          ? 'cursor_invalid'
          : error.code === 'pagination_capacity_exceeded'
            ? 'capacity'
            : error.code === 'pagination_snapshot_changed'
              ? 'snapshot_changed'
              : 'item_too_large';
    paginationOutcomes[outcome] += 1;
    const response = json(error.status, paginationErrorBody(error));
    response.headers.set('cache-control', 'no-store');
    if (error.status === 429) {
      response.headers.set(
        'retry-after',
        String(Math.max(1, Math.ceil(limits.paginationCursorTtlMs / 1_000)))
      );
    }
    return response;
  }

  /** Builds one revision-bound page and maps stable pagination failures. */
  async function paged<T>(input: {
    readonly url?: URL;
    readonly request?: PageRequest;
    readonly binding: string;
    // The repository the pages read. A live cursor keeps it in memory, so
    // trimRepoCache evicts it last and evictRepo releases the cursor.
    readonly repo?: string;
    readonly revisionNow: () => number;
    readonly createSource: () => Promise<import('./pagination').PageSource<T>>;
    readonly prepare?: PreparePage<T>;
    readonly render: (
      items: readonly T[],
      nextCursor: string | null
    ) => unknown;
    readonly maxBytes?: number;
    readonly itemBytes?: (item: T) => number;
    readonly isWithinLimit?: (body: unknown) => boolean;
  }): Promise<Response> {
    try {
      const request =
        input.request ??
        parsePagination(input.url as URL, {
          defaultPageSize: limits.defaultPageSize,
          maxPageSize: limits.maxPageSize,
        });
      const result = await cursorRegistry.page({
        request,
        binding: input.binding,
        resource: input.repo,
        revisionNow: input.revisionNow,
        createSource: input.createSource,
        render: input.render,
        prepare: input.prepare,
        maxBytes: input.maxBytes,
        itemBytes: input.itemBytes,
        isWithinLimit: input.isWithinLimit,
      });
      if (result.nextCursor === null) paginationOutcomes.completed += 1;
      const response = json(200, result.body);
      response.headers.set('cache-control', 'no-store');
      return response;
    } catch (error) {
      if (error instanceof PaginationError)
        return paginationErrorResponse(error);
      throw error;
    }
  }

  const headError = (
    status: number,
    verification: Exclude<HeadVerification, { ok: true }>
  ): Response =>
    json(status, {
      error: verification.message,
      code: verification.code,
    });

  function decodeHead(wire: unknown): HeadRecord | Response {
    try {
      return validateDecoded(decodeHeadRecord(wire));
    } catch (error) {
      if (error instanceof InputLimitError) return inputLimitResponse(error);
      return json(400, {
        error:
          error instanceof Error
            ? error.message
            : 'malformed signed head record',
        code: 'malformed_record',
      });
    }
  }

  function unsignedView(repo: Repo, view: string): boolean {
    return (
      repo.headRecords.current(view) === undefined && repo.log.hasView(view)
    );
  }

  const bodyRejections = {
    declared_too_large: 0,
    streamed_too_large: 0,
    invalid_content_length: 0,
  };

  /** Cancels an unread body without allowing cleanup failure to mask a reply. */
  const cancelBody = async (body: ReadableStream<Uint8Array> | null) => {
    try {
      await body?.cancel();
    } catch {
      // The response is already determined. Cancellation is best-effort cleanup
      // and must not turn a stable client error into a 500.
    }
  };

  /** Builds a stable JSON body error and closes the partially read connection. */
  const bodyError = (status: number, body: unknown): Response => {
    const response = json(status, body);
    response.headers.set('connection', 'close');
    return response;
  };

  /** Builds the application-detected 413 response with its configured limit. */
  const bodyTooLarge = (): Response =>
    bodyError(413, {
      error: 'request body too large',
      maxBytes: maxRequestBodyBytes,
    });

  /**
   * Reads a body without retaining more than the configured payload maximum.
   * Declared overflow is rejected without pulling; streamed input is coalesced
   * into bounded blocks before the exact bytes are assembled at end-of-stream.
   */
  async function readRequestBody(req: Request): Promise<Uint8Array | Response> {
    const contentLength = req.headers.get('content-length');
    if (contentLength !== null) {
      if (!/^\d+$/.test(contentLength)) {
        bodyRejections.invalid_content_length += 1;
        await cancelBody(req.body);
        return bodyError(400, { error: 'invalid content-length header' });
      }
      const declaredBytes = Number(contentLength);
      if (!Number.isSafeInteger(declaredBytes)) {
        bodyRejections.invalid_content_length += 1;
        await cancelBody(req.body);
        return bodyError(400, { error: 'invalid content-length header' });
      }
      if (declaredBytes > maxRequestBodyBytes) {
        bodyRejections.declared_too_large += 1;
        await cancelBody(req.body);
        return bodyTooLarge();
      }
    }

    if (req.body === null) {
      return new Uint8Array();
    }

    const bodyStream = req.body;
    const reader = (() => {
      try {
        return bodyStream.getReader();
      } catch {
        return undefined;
      }
    })();
    if (reader === undefined) {
      await cancelBody(req.body);
      return bodyError(400, { error: 'invalid request body' });
    }
    const chunks: Uint8Array[] = [];
    let pendingChunk: Uint8Array | undefined;
    let pendingChunkBytes = 0;
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value.byteLength > maxRequestBodyBytes - totalBytes) {
          bodyRejections.streamed_too_large += 1;
          try {
            await reader.cancel();
          } catch {
            // Best-effort cleanup; preserve the stable 413 response.
          }
          return bodyTooLarge();
        }
        if (value.byteLength === 0) {
          continue;
        }

        // Coalesce arbitrarily small stream reads into fixed-size blocks. This
        // keeps object overhead bounded alongside payload bytes instead of
        // retaining one Uint8Array wrapper per adversarial one-byte read.
        let valueOffset = 0;
        while (valueOffset < value.byteLength) {
          if (pendingChunk === undefined) {
            pendingChunk = new Uint8Array(
              Math.min(
                REQUEST_BODY_BUFFER_BLOCK_BYTES,
                maxRequestBodyBytes - totalBytes - valueOffset
              )
            );
            pendingChunkBytes = 0;
          }
          const copiedBytes = Math.min(
            pendingChunk.byteLength - pendingChunkBytes,
            value.byteLength - valueOffset
          );
          pendingChunk.set(
            value.subarray(valueOffset, valueOffset + copiedBytes),
            pendingChunkBytes
          );
          pendingChunkBytes += copiedBytes;
          valueOffset += copiedBytes;
          if (pendingChunkBytes === pendingChunk.byteLength) {
            chunks.push(pendingChunk);
            pendingChunk = undefined;
            pendingChunkBytes = 0;
          }
        }
        totalBytes += value.byteLength;
      }
    } catch {
      try {
        await reader.cancel();
      } catch {
        // The stream has already failed; there is nothing else to clean up.
      }
      return bodyError(400, { error: 'invalid request body' });
    } finally {
      reader.releaseLock();
    }

    if (pendingChunk !== undefined && pendingChunkBytes > 0) {
      chunks.push(pendingChunk.subarray(0, pendingChunkBytes));
    }
    const body = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return body;
  }

  /** Renders configured limits and fixed-label process-local rejection counts. */
  function metrics(): Response {
    const lines = [
      '# HELP thaddeus_quota_outcomes_total Durable quota outcomes by fixed reason.',
      '# TYPE thaddeus_quota_outcomes_total counter',
      ...Object.entries(quotas.outcomes).map(
        ([outcome, count]) =>
          `thaddeus_quota_outcomes_total{outcome="${outcome}"} ${count}`
      ),
      '# HELP thaddeus_quota_limit Configured per-owner storage and creation limits.',
      '# TYPE thaddeus_quota_limit gauge',
      ...Object.entries(quotas.limits).map(
        ([kind, value]) => `thaddeus_quota_limit{kind="${kind}"} ${value}`
      ),
      '# HELP thaddeus_http_request_body_limit_bytes Maximum request body bytes accepted by application routes.',
      '# TYPE thaddeus_http_request_body_limit_bytes gauge',
      `thaddeus_http_request_body_limit_bytes ${maxRequestBodyBytes}`,
      '# HELP thaddeus_http_request_body_transport_limit_bytes Bun transport request body ceiling, including the overflow sentinel byte.',
      '# TYPE thaddeus_http_request_body_transport_limit_bytes gauge',
      `thaddeus_http_request_body_transport_limit_bytes ${maxRequestBodyBytes + 1}`,
      '# HELP thaddeus_http_request_body_rejections_total Request bodies rejected by the application guard.',
      '# TYPE thaddeus_http_request_body_rejections_total counter',
      `thaddeus_http_request_body_rejections_total{reason="declared_too_large"} ${bodyRejections.declared_too_large}`,
      `thaddeus_http_request_body_rejections_total{reason="streamed_too_large"} ${bodyRejections.streamed_too_large}`,
      `thaddeus_http_request_body_rejections_total{reason="invalid_content_length"} ${bodyRejections.invalid_content_length}`,
      '# HELP thaddeus_reputation_archive_limit_bytes Maximum nested reputation archive bytes.',
      '# TYPE thaddeus_reputation_archive_limit_bytes gauge',
      `thaddeus_reputation_archive_limit_bytes ${limits.maxReputationArchiveBytes}`,
      '# HELP thaddeus_reputation_contribution_limit Maximum raw reputation contributions.',
      '# TYPE thaddeus_reputation_contribution_limit gauge',
      `thaddeus_reputation_contribution_limit ${limits.maxReputationContributions}`,
      '# HELP thaddeus_input_field_limit_bytes Maximum UTF-8 bytes in one logical text field.',
      '# TYPE thaddeus_input_field_limit_bytes gauge',
      `thaddeus_input_field_limit_bytes ${limits.maxFieldBytes}`,
      '# HELP thaddeus_pagination_default_page_size Default collection page item count.',
      '# TYPE thaddeus_pagination_default_page_size gauge',
      `thaddeus_pagination_default_page_size ${limits.defaultPageSize}`,
      '# HELP thaddeus_pagination_max_page_size Maximum accepted collection page item count.',
      '# TYPE thaddeus_pagination_max_page_size gauge',
      `thaddeus_pagination_max_page_size ${limits.maxPageSize}`,
      '# HELP thaddeus_pagination_page_limit_bytes Maximum encoded JSON page bytes.',
      '# TYPE thaddeus_pagination_page_limit_bytes gauge',
      `thaddeus_pagination_page_limit_bytes ${limits.maxPageResponseBytes}`,
      '# HELP thaddeus_pagination_cursor_capacity Maximum active cursor sessions.',
      '# TYPE thaddeus_pagination_cursor_capacity gauge',
      `thaddeus_pagination_cursor_capacity ${limits.paginationCursorCapacity}`,
      '# HELP thaddeus_pagination_cursor_ttl_ms Sliding cursor idle expiry in milliseconds.',
      '# TYPE thaddeus_pagination_cursor_ttl_ms gauge',
      `thaddeus_pagination_cursor_ttl_ms ${limits.paginationCursorTtlMs}`,
      '# HELP thaddeus_pagination_active_cursors Active process-local cursor sessions.',
      '# TYPE thaddeus_pagination_active_cursors gauge',
      `thaddeus_pagination_active_cursors ${cursorRegistry.activeCount}`,
      '# HELP thaddeus_input_limit_rejections_total Input limit rejections by fixed reason.',
      '# TYPE thaddeus_input_limit_rejections_total counter',
      `thaddeus_input_limit_rejections_total{reason="archive_too_large"} ${inputLimitRejections.archive_too_large}`,
      `thaddeus_input_limit_rejections_total{reason="contribution_limit_exceeded"} ${inputLimitRejections.contribution_limit_exceeded}`,
      `thaddeus_input_limit_rejections_total{reason="field_too_large"} ${inputLimitRejections.field_too_large}`,
      `thaddeus_input_limit_rejections_total{reason="veto_limit_exceeded"} ${inputLimitRejections.veto_limit_exceeded}`,
      '# HELP thaddeus_pagination_outcomes_total Pagination outcomes by fixed result.',
      '# TYPE thaddeus_pagination_outcomes_total counter',
      `thaddeus_pagination_outcomes_total{outcome="completed"} ${paginationOutcomes.completed}`,
      `thaddeus_pagination_outcomes_total{outcome="invalid_query"} ${paginationOutcomes.invalid_query}`,
      `thaddeus_pagination_outcomes_total{outcome="cursor_invalid"} ${paginationOutcomes.cursor_invalid}`,
      `thaddeus_pagination_outcomes_total{outcome="capacity"} ${paginationOutcomes.capacity}`,
      `thaddeus_pagination_outcomes_total{outcome="snapshot_changed"} ${paginationOutcomes.snapshot_changed}`,
      `thaddeus_pagination_outcomes_total{outcome="item_too_large"} ${paginationOutcomes.item_too_large}`,
      '# HELP thaddeus_replay_nonce_capacity Maximum live replay nonces configured for this process.',
      '# TYPE thaddeus_replay_nonce_capacity gauge',
      `thaddeus_replay_nonce_capacity ${configuredReplayNonceCapacity}`,
      '# HELP thaddeus_request_skew_ms Accepted signed request timestamp skew in milliseconds.',
      '# TYPE thaddeus_request_skew_ms gauge',
      `thaddeus_request_skew_ms ${configuredRequestSkewMs}`,
      '# HELP thaddeus_signed_request_outcomes_total Signed request authentication outcomes.',
      '# TYPE thaddeus_signed_request_outcomes_total counter',
      `thaddeus_signed_request_outcomes_total{outcome="accepted"} ${signedRequestOutcomes.accepted}`,
      `thaddeus_signed_request_outcomes_total{outcome="invalid"} ${signedRequestOutcomes.invalid}`,
      `thaddeus_signed_request_outcomes_total{outcome="replayed"} ${signedRequestOutcomes.replayed}`,
      `thaddeus_signed_request_outcomes_total{outcome="capacity"} ${signedRequestOutcomes.capacity}`,
      `thaddeus_signed_request_outcomes_total{outcome="store_error"} ${signedRequestOutcomes.store_error}`,
      '# HELP thaddeus_replay_nonce_records_cleaned_total Expired replay nonce records cleaned by signed requests.',
      '# TYPE thaddeus_replay_nonce_records_cleaned_total counter',
      `thaddeus_replay_nonce_records_cleaned_total ${cleanedReplayNonceRecords}`,
      '# HELP thaddeus_attestation_enabled Whether reputation attestation issuance is enabled.',
      '# TYPE thaddeus_attestation_enabled gauge',
      `thaddeus_attestation_enabled ${attester === undefined || configuredAttestationRateLimit === 0 ? 0 : 1}`,
      '# HELP thaddeus_attestation_rate_limit Per-subject rolling-hour attestation ceiling.',
      '# TYPE thaddeus_attestation_rate_limit gauge',
      `thaddeus_attestation_rate_limit ${configuredAttestationRateLimit}`,
      '# HELP thaddeus_attestation_outcomes_total Reputation attestation outcomes.',
      '# TYPE thaddeus_attestation_outcomes_total counter',
      `thaddeus_attestation_outcomes_total{outcome="issued"} ${attestationOutcomes.issued}`,
      ...ATTESTATION_SKIP_REASONS.map(
        (outcome) =>
          `thaddeus_attestation_outcomes_total{outcome="${outcome}"} ${attestationOutcomes[outcome]}`
      ),
      '# HELP thaddeus_attestation_rate_records_cleaned_total Expired attestation rate records cleaned by issuance attempts.',
      '# TYPE thaddeus_attestation_rate_records_cleaned_total counter',
      `thaddeus_attestation_rate_records_cleaned_total ${cleanedAttestationRateRecords}`,
      '',
    ];
    return new Response(lines.join('\n'), {
      headers: {
        'cache-control': 'no-store',
        'content-type': 'text/plain; version=0.0.4; charset=utf-8',
      },
    });
  }

  /** Creates a repository after consuming and authorizing its signed envelope. */
  async function createRepo(req: Request, body: Uint8Array): Promise<Response> {
    const signer = await verifyRequest(
      'POST',
      '/repos',
      body,
      headers(req),
      Date.parse(now())
    );
    if (signer instanceof Response) return signer;
    // Authentication and nonce persistence stay outside the repository lock.
    const parsed = safeParseJson(body);
    if (parsed === undefined || parsed === null || typeof parsed !== 'object') {
      return json(400, { error: 'invalid JSON body' });
    }
    const { name, head: wire } = parsed as { name: string; head?: unknown };
    if (typeof name !== 'string' || name.length === 0) {
      return json(400, { error: 'missing repo name' });
    }
    const decoded = decodeHead(wire);
    if (decoded instanceof Response) {
      return decoded;
    }
    if (decoded.owner !== signer) {
      return json(403, {
        error: 'head signer is not the repository owner',
        code: 'wrong_owner',
      });
    }
    if (
      decoded.repo !== name ||
      decoded.view !== 'main' ||
      decoded.version !== 0 ||
      decoded.previous !== null ||
      decoded.heads.length !== 0
    ) {
      return json(400, {
        error: 'repository genesis must sign empty main at version 0',
        code: 'wrong_repo',
      });
    }
    // Wrap the existence-check-through-write in the per-repo lock so two
    // concurrent creates for the same name cannot both pass the existence check
    // (TOCTOU). The second request sees the meta written by the first → 409.
    return withRepoLock(name, async () => {
      if ((await readMeta(name)) !== undefined) {
        return json(409, {
          error: `repo ${name} already exists`,
          code: 'exists',
        });
      }
      const finishCatalogMutation = beginRevision(catalogRevision);
      try {
        return await quotaMutation(name, signer, true, () =>
          withRepoRevision(name, async () => {
            const repo = await platform.createDurable(name, config.backend);
            await repo.headRecords.bootstrap(decoded);
            repo.log.view('main', decoded.heads);
            // Metadata is written last: it remains the repository visibility marker,
            // so a failed signed-head write cannot expose an unsigned repository.
            await metaBackend(name).put(
              'meta/repo',
              encodeRecord({ owner: signer })
            );
            repoCache.set(name, repo);
            return json(201, {
              name,
              owner: signer,
              head: encodeHeadRecord(decoded),
            });
          })
        );
      } finally {
        finishCatalogMutation();
      }
    });
  }

  /** Returns one bounded page of repositories and their public owners. */
  async function listRepos(url: URL): Promise<Response> {
    return paged({
      url,
      binding: 'repos',
      revisionNow: () => revisionValue(catalogRevision),
      createSource: async () => {
        const scan = await config.backend.openScan('repo/');
        return backendPageSource(scan, async (key) => {
          if (!key.endsWith('/meta/repo')) return undefined;
          const bytes = await config.backend.get(key);
          if (bytes === undefined) return undefined;
          try {
            const meta = decodeRecord(bytes) as RepoMeta;
            if (typeof meta.owner !== 'string') return undefined;
            return {
              name: key.slice('repo/'.length, -'/meta/repo'.length),
              owner: meta.owner,
            };
          } catch {
            return undefined;
          }
        });
      },
      render: (items, nextCursor) => ({
        repos: items.map((item) => item.name),
        owners: Object.fromEntries(
          items.map((item) => [item.name, item.owner] as const)
        ),
        nextCursor,
      }),
    });
  }

  function objectIsReferenced(repo: Repo, plaintextId: string): boolean {
    return repo.log.referencesPlaintext(plaintextId);
  }

  function currentObjectConflict(
    repo: Repo,
    plaintextId: string,
    objectId: unknown
  ): Response | undefined {
    if (typeof objectId !== 'string') {
      return json(400, { error: 'missing current ciphertext id' });
    }
    const current = repo.store.current(plaintextId);
    if (current === undefined || current.id !== objectId) {
      return json(409, {
        error: 'local ciphertext is stale; pull and retry',
        code: 'stale',
      });
    }
    return undefined;
  }

  // Owner schedules a client-created public capability. The server validates
  // its signature and current ciphertext, then holds it as embargo custodian.
  /** Schedules a signed public reveal for an encrypted object. */
  async function scheduleReveal(
    name: string,
    req: Request,
    body: Uint8Array
  ): Promise<Response> {
    const signer = await verifyRequest(
      'POST',
      new URL(req.url).pathname,
      body,
      headers(req),
      Date.parse(now())
    );
    if (signer instanceof Response) return signer;
    const meta = await readMeta(name);
    if (meta === undefined) {
      return json(404, { error: `no repo ${name}` });
    }
    if (signer !== meta.owner) {
      return json(403, { error: 'not the repo owner', code: 'not_owner' });
    }
    const parsed = safeParseJson(body);
    if (parsed === undefined || parsed === null || typeof parsed !== 'object') {
      return json(400, { error: 'invalid JSON body' });
    }
    const { capability: wire, object } = parsed as {
      capability?: unknown;
      object?: unknown;
    };
    if (typeof wire !== 'string') {
      return json(400, { error: 'missing reveal capability' });
    }
    let capability: Capability;
    try {
      capability = decodeCapability(wire);
    } catch (error) {
      if (error instanceof InputLimitError) return inputLimitResponse(error);
      return json(400, { error: 'malformed reveal capability' });
    }
    if (capability.granted_by !== signer) {
      return json(403, {
        error: 'reveal was not granted by the repo owner',
        code: 'not_owner',
      });
    }
    let validSignature = false;
    try {
      validSignature = verifyCapability(capability);
    } catch {
      validSignature = false;
    }
    if (!validSignature) {
      return json(400, { error: 'invalid reveal capability signature' });
    }
    if (capability.grantee !== publicDid()) {
      return json(400, {
        error: 'reveal capability is not granted to the public',
      });
    }
    if (Number.isNaN(Date.parse(capability.not_before))) {
      return json(400, { error: 'invalid reveal timestamp' });
    }
    return withRepoLock(name, async () => {
      const repo = await getRepo(name);
      if (repo === undefined) {
        return json(404, { error: `no repo ${name}` });
      }
      if (!objectIsReferenced(repo, capability.object)) {
        return json(400, { error: 'object is not referenced by this repo' });
      }
      const conflict = currentObjectConflict(repo, capability.object, object);
      if (conflict !== undefined) {
        return conflict;
      }
      return withRepoRevision(name, async () => {
        let scheduled: boolean;
        try {
          scheduled = await repo.store.ingestReveal(capability);
        } catch (err) {
          // A storage failure can leave the reveal stored but not in memory.
          // Close the repository and mark it due so the next scan rereads it.
          evictRepo(name);
          revealSchedule.set(name, 0);
          const message = err instanceof Error ? err.message : String(err);
          return json(400, { error: message });
        }
        const ref = { id: String(object), plaintext_id: capability.object };
        const released = await repo.store.reveal(ref, now());
        const isPublic = repo.store
          .caps(capability.object)
          .some((cap) => cap.grantee === publicDid());
        return json(scheduled ? 201 : 200, {
          object: capability.object,
          at: capability.not_before,
          scheduled,
          released,
          public: isPublic,
        });
      });
    });
  }

  // Owner-triggered reveal. A trigger cannot bypass the embargo because the
  // store receives the server's trusted clock, never a client-provided time.
  /** Applies a due signed reveal and publishes its object capability. */
  async function reveal(
    name: string,
    plaintextId: string,
    req: Request,
    body: Uint8Array
  ): Promise<Response> {
    const signer = await verifyRequest(
      'POST',
      new URL(req.url).pathname,
      body,
      headers(req),
      Date.parse(now())
    );
    if (signer instanceof Response) return signer;
    const meta = await readMeta(name);
    if (meta === undefined) {
      return json(404, { error: `no repo ${name}` });
    }
    if (signer !== meta.owner) {
      return json(403, { error: 'not the repo owner', code: 'not_owner' });
    }
    const parsed = safeParseJson(body);
    if (parsed === undefined || parsed === null || typeof parsed !== 'object') {
      return json(400, { error: 'invalid JSON body' });
    }
    const { object } = parsed as { object?: unknown };
    return withRepoLock(name, async () => {
      const repo = await getRepo(name);
      if (repo === undefined) {
        return json(404, { error: `no repo ${name}` });
      }
      if (!objectIsReferenced(repo, plaintextId)) {
        return json(400, { error: 'object is not referenced by this repo' });
      }
      const conflict = currentObjectConflict(repo, plaintextId, object);
      if (conflict !== undefined) {
        return conflict;
      }
      return withRepoRevision(name, async () => {
        const released = await repo.store.reveal(
          { id: String(object), plaintext_id: plaintextId },
          now()
        );
        const isPublic = repo.store
          .caps(plaintextId)
          .some((cap) => cap.grantee === publicDid());
        return json(200, { object: plaintextId, released, public: isPublic });
      });
    });
  }

  // Owner-only read of reveal schedules. Include both withheld capabilities
  // and already-served public capabilities so promotion between pull and this
  // request cannot make recall erase a newly public grant.
  /** Lists pending reveal schedules visible to the repository owner. */
  async function pendingReveals(
    name: string,
    req: Request,
    body: Uint8Array
  ): Promise<Response> {
    const signer = await verifyRequest(
      'POST',
      new URL(req.url).pathname,
      body,
      headers(req),
      Date.parse(now())
    );
    if (signer instanceof Response) return signer;
    const meta = await readMeta(name);
    if (meta === undefined) {
      return json(404, { error: `no repo ${name}` });
    }
    const parsed = safeParseJson(body);
    if (parsed === undefined || parsed === null || typeof parsed !== 'object') {
      return json(400, { error: 'invalid JSON body' });
    }
    const { objects, cursor, limit } = parsed as {
      objects?: unknown;
      cursor?: unknown;
      limit?: unknown;
    };
    const continuation = typeof cursor === 'string' && cursor.length > 0;
    if (cursor !== undefined && !continuation) {
      return paginationErrorResponse(new PaginationError('invalid_pagination'));
    }
    if (
      (!continuation &&
        (!Array.isArray(objects) ||
          objects.some((id) => typeof id !== 'string'))) ||
      (continuation && objects !== undefined)
    ) {
      return json(400, {
        error: continuation
          ? 'continuation must not include objects'
          : 'objects must be an array of plaintext ids',
      });
    }
    const pageLimit = limit ?? limits.defaultPageSize;
    if (
      typeof pageLimit !== 'number' ||
      !Number.isSafeInteger(pageLimit) ||
      pageLimit <= 0 ||
      pageLimit > limits.maxPageSize
    ) {
      return paginationErrorResponse(new PaginationError('invalid_pagination'));
    }
    if (signer !== meta.owner) {
      if (!continuation) {
        return json(403, { error: 'not the repo owner', code: 'not_owner' });
      }
      // Let the registry reject the signer-bound token using the stable cursor
      // contract without exposing which owner or repository minted it.
      return paged({
        request: { limit: pageLimit, cursor },
        binding: `pending-reveals:${name}\n${signer}`,
        repo: name,
        revisionNow: repoRevisionNow(name),
        createSource: async () => arrayPageSource([]),
        render: (capabilities, nextCursor) => ({
          capabilities,
          nextCursor,
        }),
      });
    }
    return withRepoLock(name, async () => {
      const repo = await getRepo(name);
      if (repo === undefined) {
        return json(404, { error: `no repo ${name}` });
      }
      return paged({
        request: {
          limit: pageLimit,
          ...(continuation ? { cursor } : {}),
        },
        binding: `pending-reveals:${name}\n${signer}`,
        repo: name,
        revisionNow: repoRevisionNow(name),
        createSource: async () => {
          return asyncIteratorPageSource(
            (async function* () {
              const seen = new Set<string>();
              for (const id of new Set(objects as string[])) {
                if (!objectIsReferenced(repo, id)) continue;
                const capabilities = [
                  ...repo.store.pendingReveals(id),
                  ...repo.store
                    .caps(id)
                    .filter(
                      (capability) =>
                        capability.grantee === publicDid() &&
                        capability.granted_by === meta.owner
                    ),
                ];
                for (const capability of capabilities) {
                  const encoded = encodeCapability(capability);
                  if (seen.has(encoded)) continue;
                  seen.add(encoded);
                  yield encoded;
                }
              }
            })()
          );
        },
        render: (capabilities, nextCursor) => ({
          capabilities,
          nextCursor,
        }),
      });
    });
  }

  // DELETE /repos/:name — owner-only. Drops every backend key under the repo's
  // scope and evicts its per-repo caches. Irreversible (no GC/undo yet). The
  // server-wide ReputationLog (top-level `rep/`) spans repos and is NOT removed.
  /** Deletes a repository after owner-envelope authentication. */
  async function deleteRepo(
    name: string,
    req: Request,
    body: Uint8Array
  ): Promise<Response> {
    const signer = await verifyRequest(
      'DELETE',
      new URL(req.url).pathname,
      body,
      headers(req),
      Date.parse(now())
    );
    if (signer instanceof Response) return signer;
    return withRepoLock(name, async () => {
      const meta = await readMeta(name);
      if (meta === undefined) {
        return json(404, { error: `no repo ${name}` });
      }
      if (signer !== meta.owner) {
        return json(403, { error: 'not the repo owner', code: 'not_owner' });
      }
      return quotaMutation(name, meta.owner, false, async () => {
        const clock = repoRevisionClock(name);
        const finishRepoMutation = beginRevision(clock);
        const finishCatalogMutation = beginRevision(catalogRevision);
        let deleted = false;
        try {
          const b = metaBackend(name);
          const scan = await b.openScan('');
          let inspected = 0;
          const nestedPrefixes = new Map<string, boolean>();
          try {
            while (true) {
              if (inspected >= 1_000_000)
                throw new QuotaError('quota_batch_too_large');
              const budget = Math.min(256, 1_000_000 - inspected);
              const page = await scan.read(budget);
              inspected += budget;
              for (const key of page.keys) {
                // A slash-containing name can share this textual prefix with
                // another repository. Its durable metadata owns that subtree.
                let nested = false;
                for (
                  let boundary = key.indexOf('/');
                  boundary >= 0;
                  boundary = key.indexOf('/', boundary + 1)
                ) {
                  if (!key.slice(boundary + 1).includes('/')) break;
                  const prefix = key.slice(0, boundary);
                  let known = nestedPrefixes.get(prefix);
                  if (known === undefined) {
                    known = (await readMeta(`${name}/${prefix}`)) !== undefined;
                    // Bound memoization even for adversarial nested names.
                    if (nestedPrefixes.size >= 256)
                      nestedPrefixes.delete(
                        nestedPrefixes.keys().next().value!
                      );
                    nestedPrefixes.set(prefix, known);
                  }
                  if (known) {
                    nested = true;
                    break;
                  }
                }
                if (!nested) await b.delete(key);
              }
              if (page.done) break;
            }
          } finally {
            await scan.close();
          }
          // Include receipts in the same journal even if signing has since
          // been turned off. A later repository with this name starts fresh.
          const receipts = receiptBackend(config.backend, name);
          const history = await receipts.openScan('');
          try {
            for (let scanned = 0; ; scanned += 256) {
              if (scanned >= 1_000_000)
                throw new QuotaError('quota_batch_too_large');
              const page = await history.read(256);
              for (const key of page.keys) await receipts.delete(key);
              if (page.done) break;
            }
          } finally {
            await history.close();
          }
          evictRepo(name);
          revealSchedule.delete(name);
          ledgers.delete(name);
          provenances.delete(name);
          vetoes.delete(name);
          reviews.delete(name);
          symops.delete(name);
          deleted = true;
          return json(200, { deleted: name });
        } finally {
          finishRepoMutation();
          finishCatalogMutation();
          if (deleted) repoRevisions.delete(name);
        }
      });
    });
  }

  // The head and its observation must belong to one revision, even if a
  // managed signer takes time to answer. Unsigned hosts keep concurrent reads.
  function readHeads(
    name: string,
    read: () => Promise<Response>
  ): Promise<Response> {
    return servedHeads === undefined ? read() : withRepoLock(name, read);
  }

  /**
   * Returns one signed-history page for a shared view; unsigned legacy views
   * fail closed until their owner bootstraps authority.
   */
  async function getView(
    name: string,
    view: string,
    url: URL,
    signal: AbortSignal
  ): Promise<Response> {
    const repo = await getRepo(name);
    if (repo === undefined) {
      return json(404, { error: `no repo ${name}` });
    }
    const head = repo.headRecords.current(view);
    if (head === undefined) {
      return unsignedView(repo, view)
        ? json(428, {
            error: `view ${view} requires owner head bootstrap`,
            code: 'bootstrap_required',
          })
        : json(404, { error: `no view ${view}` });
    }
    let receipt: Receipt | undefined;
    return paged({
      url,
      prepare:
        servedHeads === undefined
          ? undefined
          : async (_, pending) => {
              receipt = await servedHeads.prepare(
                receiptBackend(config.backend, name),
                repo.headRecords,
                head,
                signingSignal(signal, pending)
              );
              return receipt.commit;
            },
      binding: `view:${name}\n${view}`,
      repo: name,
      revisionNow: repoRevisionNow(name),
      createSource: async () =>
        asyncIteratorPageSource(
          (async function* () {
            for (const record of repo.headRecords.iterateHistory(view)) {
              yield encodeHeadRecord(record);
            }
          })()
        ),
      render: (items, nextCursor) => ({
        view,
        head: encodeHeadRecord(head),
        chain: items,
        ...(receipt === undefined
          ? {}
          : {
              servedHead: receipt.current,
              servedHeads: items.flatMap(
                (record) => receipt?.at(record.version) ?? []
              ),
            }),
        nextCursor,
      }),
    });
  }

  /** Returns one bounded page of a repository's public signed view heads. */
  async function listViews(
    name: string,
    url: URL,
    signal: AbortSignal
  ): Promise<Response> {
    const repo = await getRepo(name);
    if (repo === undefined) {
      return json(404, { error: `no repo ${name}` });
    }
    const receipts = new Map<string, Receipt>();
    return paged({
      url,
      binding: `views:${name}`,
      itemBytes:
        servedHeads === undefined
          ? undefined
          : ({ wire }) => servedHeads.listItemBytes(wire),
      repo: name,
      revisionNow: repoRevisionNow(name),
      createSource: async () =>
        asyncIteratorPageSource(
          (async function* () {
            for (const view of repo.headRecords.iterateViews()) {
              const head = repo.headRecords.current(view);
              if (head !== undefined) {
                yield { view, head, wire: encodeHeadRecord(head) };
              }
            }
          })()
        ),
      prepare:
        servedHeads === undefined
          ? undefined
          : async (items, pending) => {
              const signing = signingSignal(signal, pending);
              for (const { view, head } of items) {
                receipts.set(
                  view,
                  await servedHeads.prepare(
                    receiptBackend(config.backend, name),
                    repo.headRecords,
                    head,
                    signing
                  )
                );
              }
              return async (selected) => {
                for (const { view } of selected)
                  await receipts.get(view)?.commit();
              };
            },
      render: (items, nextCursor) => ({
        views: Object.fromEntries(
          items.map((item) => [item.view, item.wire] as const)
        ),
        ...(servedHeads === undefined
          ? {}
          : {
              servedHeads: Object.fromEntries(
                items.map(({ view }) => [view, receipts.get(view)?.current])
              ),
            }),
        nextCursor,
      }),
    });
  }

  // Normal lists hide revoked grants and damaged releases. Auditors need
  // the stored signatures and the keys they were filed under, even on failure.
  async function storedRecords(
    name: string,
    url: URL,
    prefix: 'grant/' | 'meta/releases/'
  ): Promise<Response> {
    const backend = metaBackend(name);
    return paged({
      url,
      repo: name,
      binding: `verify:${prefix}:${name}`,
      revisionNow: repoRevisionNow(name),
      createSource: async () =>
        backendPageSource(await backend.openScan(prefix), async (key) => {
          // A nested repository can share this prefix. Tags are encoded and
          // agent DIDs occupy a single component.
          if (key.slice(prefix.length).includes('/')) return undefined;
          const bytes = await backend.get(key);
          if (bytes === undefined)
            throw new Error('missing record during verification');
          return {
            key: key.slice(prefix.length),
            record: Buffer.from(bytes).toString('base64'),
          };
        }),
      render: (records, nextCursor) => ({ records, nextCursor }),
    });
  }

  /**
   * Returns one bounded page of immutable releases, defensively skipping
   * corrupt list records while direct lookups report stored corruption.
   */
  async function listReleases(name: string, url: URL): Promise<Response> {
    if ((await readMeta(name)) === undefined) {
      return json(404, { error: `no repo ${name}` });
    }
    if (url.searchParams.get('verify') === '1')
      return storedRecords(name, url, 'meta/releases/');
    const backend = metaBackend(name);
    return paged({
      url,
      binding: `releases:${name}`,
      repo: name,
      revisionNow: repoRevisionNow(name),
      createSource: async () => {
        const scan = await backend.openScan('meta/releases/');
        return backendPageSource(scan, async (key) => {
          const bytes = await backend.get(key);
          if (bytes === undefined) return undefined;
          try {
            const release = decodeRecord(bytes) as Release;
            return verifyRelease(release) && release.repo === name
              ? encodeRelease(release)
              : undefined;
          } catch {
            return undefined;
          }
        });
      },
      render: (releases, nextCursor) => ({ releases, nextCursor }),
    });
  }

  async function getRelease(name: string, tag: string): Promise<Response> {
    if ((await readMeta(name)) === undefined) {
      return json(404, { error: `no repo ${name}` });
    }
    const bytes = await metaBackend(name).get(
      `meta/releases/${encodeURIComponent(tag)}`
    );
    if (bytes === undefined) {
      return json(404, { error: `no release tag ${tag}` });
    }
    try {
      const release = decodeRecord(bytes) as Release;
      if (
        !verifyRelease(release) ||
        release.repo !== name ||
        release.tag !== tag
      ) {
        throw new Error('invalid release record');
      }
      return json(200, { release: encodeRelease(release) });
    } catch {
      return json(500, { error: `stored release ${tag} is invalid` });
    }
  }

  // Signed create under the repo lock: policy, active delegation, current view
  // snapshot, duplicate tag, persistence, and optional attestation are one
  // serialized decision against server-side committed history.
  /** Persists a signed immutable release record for a repository tag. */
  async function createRelease(
    name: string,
    req: Request,
    body: Uint8Array
  ): Promise<Response> {
    const signer = await verifyRequest(
      'POST',
      new URL(req.url).pathname,
      body,
      headers(req),
      Date.parse(now())
    );
    if (signer instanceof Response) return signer;
    const parsed = safeParseJson(body);
    if (parsed === undefined || parsed === null || typeof parsed !== 'object') {
      return json(400, { error: 'invalid JSON body' });
    }
    const { release: wire, claim: claimWire } = parsed as {
      release?: unknown;
      claim?: unknown;
    };
    if (typeof wire !== 'string') {
      return json(400, { error: 'missing release' });
    }
    let release: Release;
    try {
      release = decodeRelease(wire);
    } catch (error) {
      if (error instanceof InputLimitError) return inputLimitResponse(error);
      return json(400, { error: 'malformed release' });
    }
    if (!verifyRelease(release)) {
      return json(400, { error: 'invalid release signature' });
    }
    if (release.signed_by !== signer) {
      return json(403, {
        error: 'release signer does not match request signer',
      });
    }
    if (release.repo !== name) {
      return json(400, { error: `release repo must be ${name}` });
    }
    let claim: ContributionClaim | undefined;
    const receivedClaims = claimWire === undefined ? 0 : 1;
    if (typeof claimWire === 'string') {
      try {
        claim = decodeClaim(claimWire);
      } catch (error) {
        if (error instanceof InputLimitError) return inputLimitResponse(error);
        // A malformed optional claim never invalidates the signed release.
      }
    }

    return withRepoLock(name, async () => {
      const meta = await readMeta(name);
      if (meta === undefined) {
        return json(404, { error: `no repo ${name}` });
      }
      let repoPolicy: RepoPolicyRecord;
      try {
        repoPolicy = await readRepoPolicy(name);
      } catch (err) {
        return policyReadFailure(err);
      }
      let authorized = signer === meta.owner;
      if (!authorized && repoPolicy.release.creators === 'delegates') {
        let ledger: DelegationLedger;
        try {
          ledger = await ledgerFor(name);
        } catch (error) {
          return ledgerErrorResponse(error);
        }
        const check = await ledger.checkDelegate(signer, {
          now: Date.parse(now()),
        });
        if (check.allow) {
          authorized = true;
        } else if (
          check.code === 'storage_unavailable' ||
          check.code === 'clock_skew' ||
          check.code === 'stale_counter' ||
          check.code === 'corrupt_state'
        ) {
          return json(503, {
            error: check.reason,
            code:
              check.code === 'storage_unavailable'
                ? 'budget_storage_unavailable'
                : check.code,
          });
        }
      }
      if (!authorized && repoPolicy.release.creators === 'allowList') {
        authorized = repoPolicy.release.allow.includes(signer);
      }
      if (!authorized) {
        return json(403, { error: 'not authorized to create releases' });
      }

      const backend = metaBackend(name);
      const key = `meta/releases/${encodeURIComponent(release.tag)}`;
      if ((await backend.get(key)) !== undefined) {
        return json(409, {
          error: `release tag ${release.tag} already exists`,
          code: 'exists',
        });
      }
      const repo = await getRepo(name);
      if (repo === undefined) {
        return json(404, { error: `no repo ${name}` });
      }
      const signedHead = repo.headRecords.current(release.view);
      if (signedHead === undefined) {
        return unsignedView(repo, release.view)
          ? json(428, {
              error: `view ${release.view} requires owner head bootstrap`,
              code: 'bootstrap_required',
            })
          : json(404, { error: `no branch ${release.view}` });
      }
      const heads = [...signedHead.heads];
      const commits = reachableOps(repo.log.ops(), heads).map((op) => op.id);
      if (
        !sameStringSet(release.heads, heads) ||
        !sameStringSet(release.commits, commits)
      ) {
        return json(409, {
          error: `view ${release.view} changed; refresh and retry release`,
          code: 'stale',
        });
      }

      const attestationSummary = emptyAttestationSummary(receivedClaims);
      let prepared: PreparedAttestations = {
        contributions: [],
        reservations: [],
      };
      if (attester === undefined || configuredAttestationRateLimit === 0) {
        attestationSummary.skipped.not_attesting = receivedClaims;
      } else if (claim === undefined) {
        attestationSummary.skipped.ineligible = receivedClaims;
      } else if (
        claim.repo === name &&
        claim.ref === release.id &&
        claim.kind === 'release' &&
        claim.subject === release.signed_by &&
        verifyClaim(claim)
      ) {
        prepared = await prepareAttestations([claim], attestationSummary);
      } else {
        attestationSummary.skipped.ineligible = 1;
      }

      return withRepoRevision(name, async () => {
        try {
          await backend.put(key, encodeRecord(release));
        } catch (error) {
          await releaseAttestationReservations(prepared.reservations);
          throw error;
        }
        if (prepared.contributions.length > 0) {
          try {
            const contribution = prepared.contributions[0];
            if (contribution !== undefined) {
              const finishReputationMutation =
                beginRevision(reputationRevision);
              try {
                await (await reputationLog()).ingest(contribution);
              } finally {
                finishReputationMutation();
              }
            }
          } catch {
            // The release and its host-vouched contribution are one create from
            // the caller's perspective. If the second durable write fails, remove
            // the tag while still holding the repo lock so a clean retry can
            // create and attest it instead of getting a permanent duplicate 409.
            try {
              await backend.delete(key);
            } catch {
              return json(500, {
                error:
                  'release attestation failed and release rollback failed; inspect the stored tag before retrying',
              });
            }
            await releaseAttestationReservations(prepared.reservations);
            return json(500, {
              error: 'release attestation failed; release was rolled back',
            });
          }
        }
        attestationSummary.issued = prepared.contributions.length;
        recordAttestationSummary(attestationSummary);
        return json(201, {
          release: encodeRelease(release),
          attestations: attestationSummary,
        });
      });
    });
  }

  // GET /repos/:name/policy — public read of the repo's active land policy.
  async function getPolicy(name: string): Promise<Response> {
    if ((await readMeta(name)) === undefined) {
      return json(404, { error: `no repo ${name}` });
    }
    try {
      return json(200, { policy: await readRepoPolicy(name) });
    } catch (err) {
      return policyReadFailure(err);
    }
  }

  // POST /repos/:name/policy — owner-selectable repo policy, no restart.
  /** Replaces a repository's signed policy record. */
  async function setPolicy(
    name: string,
    req: Request,
    body: Uint8Array
  ): Promise<Response> {
    const signer = await verifyRequest(
      'POST',
      new URL(req.url).pathname,
      body,
      headers(req),
      Date.parse(now())
    );
    if (signer instanceof Response) return signer;
    const parsed = safeParseJson(body);
    if (parsed === undefined || parsed === null || typeof parsed !== 'object') {
      return json(400, { error: 'invalid JSON body' });
    }
    let next: RepoPolicyRecord;
    try {
      const candidate =
        'policy' in parsed ? (parsed as { policy?: unknown }).policy : parsed;
      next = normalizeRepoPolicy(candidate);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return json(400, { error: msg });
    }
    const meta = await readMeta(name);
    if (meta === undefined) {
      return json(404, { error: `no repo ${name}` });
    }
    if (signer !== meta.owner) {
      return json(403, { error: 'not the repo owner', code: 'not_owner' });
    }
    return withRepoLock(name, async () => {
      const lockedMeta = await readMeta(name);
      if (lockedMeta === undefined) {
        return json(404, { error: `no repo ${name}` });
      }
      if (lockedMeta.owner !== meta.owner) {
        return json(409, {
          error: 'repo changed; retry policy set',
          code: 'stale',
        });
      }
      return withRepoRevision(name, async () => {
        await metaBackend(name).put('meta/policy', encodeRecord(next));
        return json(200, { policy: next });
      });
    });
  }

  // Owner-created branches begin their own signed version-0 history. Delegates
  // may upload operations but cannot create shared authority records.
  /** Creates a signed repository view rooted at an existing frontier. */
  async function createView(
    name: string,
    req: Request,
    body: Uint8Array
  ): Promise<Response> {
    const signer = await verifyRequest(
      'POST',
      new URL(req.url).pathname,
      body,
      headers(req),
      Date.parse(now())
    );
    if (signer instanceof Response) return signer;
    const parsed = safeParseJson(body);
    if (parsed === undefined || parsed === null || typeof parsed !== 'object') {
      return json(400, { error: 'invalid JSON body' });
    }
    const decoded = decodeHead((parsed as { head?: unknown }).head);
    if (decoded instanceof Response) return decoded;
    const view = decoded.view;
    if (view.startsWith(INTERNAL_VIEW_PREFIX)) {
      return json(400, { error: `reserved view name ${view}` });
    }
    return withRepoLock(name, async () => {
      const meta = await readMeta(name);
      if (meta === undefined) {
        return json(404, { error: `no repo ${name}` });
      }
      if (signer !== meta.owner || decoded.owner !== meta.owner) {
        return json(403, {
          error: 'shared view creation requires the repo owner',
          code: 'owner_signature_required',
        });
      }
      const repo = await getRepo(name);
      if (repo === undefined) {
        return json(404, { error: `no repo ${name}` });
      }
      if (
        repo.headRecords.current(view) !== undefined ||
        repo.log.hasView(view)
      ) {
        return json(409, {
          error: `view ${view} already exists`,
          code: 'exists',
        });
      }
      if (
        decoded.repo !== name ||
        decoded.version !== 0 ||
        decoded.previous !== null
      ) {
        return json(400, {
          error: 'new view requires a scoped version-0 head',
        });
      }
      const snapshot = verifyHeadSnapshot(
        decoded,
        reachableOps(repo.log.ops(), decoded.heads)
      );
      if (!snapshot.ok) return headError(400, snapshot);
      return withRepoRevision(name, async () => {
        await repo.headRecords.bootstrap(decoded);
        repo.log.view(view, decoded.heads);
        return json(201, {
          view,
          head: encodeHeadRecord(decoded),
          heads: [...decoded.heads],
        });
      });
    });
  }

  // Legacy migration: the owner selects and signs a genesis head. The old raw
  // pointer is checked only for view existence and is never used as trust input.
  /** Establishes the first signed monotonic head for a repository view. */
  async function bootstrapHead(
    name: string,
    req: Request,
    body: Uint8Array
  ): Promise<Response> {
    const signer = await verifyRequest(
      'POST',
      new URL(req.url).pathname,
      body,
      headers(req),
      Date.parse(now())
    );
    if (signer instanceof Response) return signer;
    const parsed = safeParseJson(body);
    if (parsed === undefined || parsed === null || typeof parsed !== 'object') {
      return json(400, { error: 'invalid JSON body' });
    }
    const decoded = decodeHead((parsed as { head?: unknown }).head);
    if (decoded instanceof Response) return decoded;
    return withRepoLock(name, async () => {
      const meta = await readMeta(name);
      if (meta === undefined) return json(404, { error: `no repo ${name}` });
      if (signer !== meta.owner || decoded.owner !== meta.owner) {
        return json(403, {
          error: 'head bootstrap requires the repo owner',
          code: 'owner_signature_required',
        });
      }
      const repo = await getRepo(name);
      if (repo === undefined) return json(404, { error: `no repo ${name}` });
      if (repo.headRecords.current(decoded.view) !== undefined) {
        return json(409, {
          error: `view ${decoded.view} is already signed`,
          code: 'exists',
        });
      }
      if (!repo.log.hasView(decoded.view)) {
        return json(404, { error: `no legacy view ${decoded.view}` });
      }
      if (
        decoded.repo !== name ||
        decoded.version !== 0 ||
        decoded.previous !== null
      ) {
        return json(400, {
          error: 'bootstrap requires a scoped version-0 head',
        });
      }
      const snapshot = verifyHeadSnapshot(
        decoded,
        reachableOps(repo.log.ops(), decoded.heads)
      );
      if (!snapshot.ok) return headError(400, snapshot);
      return withRepoRevision(name, async () => {
        await repo.headRecords.bootstrap(decoded);
        repo.log.view(decoded.view, decoded.heads);
        return json(200, { head: encodeHeadRecord(decoded) });
      });
    });
  }

  /**
   * Returns one lazy page of a view's reachable chain and bundle records while
   * retaining the captured signed head for complete client verification.
   */
  async function pull(
    name: string,
    view: string,
    url: URL,
    signal: AbortSignal
  ): Promise<Response> {
    const repo = await getRepo(name);
    if (repo === undefined) {
      return json(404, { error: `no repo ${name}` });
    }
    const revisionNow = repoRevisionNow(name);
    const buildRevision = revisionNow();
    const head = repo.headRecords.current(view);
    if (head === undefined) {
      return unsignedView(repo, view)
        ? json(428, {
            error: `view ${view} requires owner head bootstrap`,
            code: 'bootstrap_required',
          })
        : json(404, { error: `no view ${view}` });
    }
    if (buildRevision % 2 !== 0 || revisionNow() !== buildRevision) {
      return paginationErrorResponse(
        new PaginationError('pagination_snapshot_changed')
      );
    }
    let receipt: Receipt | undefined;
    const capturedRepo = repo;
    const capturedHead = head;

    type PullRecord = {
      readonly kind:
        | 'chain'
        | 'ops'
        | 'objects'
        | 'caps'
        | 'prov'
        | 'veto'
        | 'review'
        | 'symop';
      readonly value: string;
    };
    const wire = (value: unknown): string => {
      const bytes = encodeRecord(value);
      return Buffer.from(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength
      ).toString('base64');
    };

    // Traverse only records already assigned to the current page. The server
    // revision binds this generator to the captured snapshot; the client sorts
    // and verifies the complete result after draining every page.
    async function* records(): AsyncGenerator<PullRecord> {
      for (const record of capturedRepo.headRecords.iterateHistory(view)) {
        yield {
          kind: 'chain',
          value: JSON.stringify(encodeHeadRecord(record)),
        };
      }

      const seenObjects = new Set<string>();
      let provLog: Awaited<ReturnType<typeof provenanceFor>> | undefined;
      let vetoLog: Awaited<ReturnType<typeof vetoFor>> | undefined;
      for (const op of capturedRepo.log.reachable(capturedHead.heads)) {
        if (!capturedRepo.log.verify(op.id)) {
          throw new Error('signed snapshot contains an invalid operation');
        }
        yield { kind: 'ops', value: wire(op) };

        const plaintextId = op.payload?.plaintext_id;
        if (plaintextId !== undefined && !seenObjects.has(plaintextId)) {
          seenObjects.add(plaintextId);
          const current = capturedRepo.store.current(plaintextId);
          if (current !== undefined) {
            yield { kind: 'objects', value: wire(current) };
            for (const capability of capturedRepo.store.caps(plaintextId)) {
              yield { kind: 'caps', value: wire(capability) };
            }
          }
        }

        provLog ??= await provenanceFor(name);
        for (const provenance of provLog.iterateForOp(op.id)) {
          yield { kind: 'prov', value: wire(provenance) };
        }
        vetoLog ??= await vetoFor(name);
        for (const veto of vetoLog.iterateForOp(op.id)) {
          yield { kind: 'veto', value: wire(veto) };
        }
      }

      const meta = await readMeta(name);
      if (meta === undefined)
        throw new Error('repository disappeared during pull');
      const reviewLog = await reviewFor(name, meta.owner);
      for (const event of reviewLog.events())
        yield { kind: 'review', value: encodeReviewRecord(event) };
      const symbolLog = await symopFor(name);
      for (const operation of symbolLog.iterateAll()) {
        yield { kind: 'symop', value: wire(operation) };
      }
    }

    try {
      return await paged({
        url,
        prepare:
          servedHeads === undefined
            ? undefined
            : async (_, pending) => {
                receipt = await servedHeads.prepare(
                  receiptBackend(config.backend, name),
                  repo.headRecords,
                  head,
                  signingSignal(signal, pending)
                );
                return receipt.commit;
              },
        binding: `pull:${name}\n${view}`,
        repo: name,
        revisionNow,
        createSource: async () => asyncIteratorPageSource(records()),
        // Chain entries are JSON. Base64 records need two quotes. Allow
        // one comma per entry, including the first in each array.
        itemBytes: ({ kind, value }) =>
          kind === 'chain' ? Buffer.byteLength(value) + 1 : value.length + 3,
        render: (items, nextCursor) => {
          const values = (kind: string): string[] =>
            items
              .filter((item) => item.kind === kind)
              .map((item) => item.value);
          return {
            view,
            head: encodeHeadRecord(head),
            ...(receipt === undefined ? {} : { servedHead: receipt.current }),
            chain: values('chain').map(
              (wire) => JSON.parse(wire) as HeadRecordWire
            ),
            ops: values('ops'),
            objects: values('objects'),
            caps: values('caps'),
            prov: values('prov'),
            veto: values('veto'),
            review: values('review'),
            symop: values('symop'),
            nextCursor,
          };
        },
      });
    } catch (error) {
      if (error instanceof MissingReachableOperationError) {
        return headError(400, {
          ok: false,
          code: 'missing_operation',
          message: 'snapshot omits a signed head or ancestor',
        });
      }
      throw error;
    }
  }

  // Resolve only a verified operation already held by this repository. The
  // first reachable item is the requested op; no caller-supplied path is used.
  function reviewTarget(repo: Repo, id: string): Op | undefined {
    if (!repo.log.verify(id)) return undefined;
    for (const op of repo.log.reachable([id])) return op;
    return undefined;
  }

  function emptyPushResult() {
    return {
      accepted: {
        objects: 0,
        ops: 0,
        caps: 0,
        prov: 0,
        veto: 0,
        symop: 0,
        pending: 0,
      },
      rejected: [] as { kind: string; id: string; reason: string }[],
    };
  }

  /** Authorizes each veto before durable storage, including legacy bundle paths. */
  async function ingestVetoes(
    name: string,
    repo: Repo,
    vetoes: readonly Veto[],
    signer: string
  ) {
    const result = emptyPushResult();
    if (vetoes.length === 0) return result;
    const meta = await readMeta(name);
    if (meta === undefined) throw new Error('repository disappeared');
    const log = await reviewFor(name, meta.owner);
    for (const veto of vetoes) {
      try {
        if (!verifyVeto(veto)) throw new ReviewError('invalid_signature');
        const target = reviewTarget(repo, veto.op);
        if (target === undefined) throw new ReviewError('unknown_target');
        await log.submit(veto, signer, target, Date.parse(now()), reviewLimits);
        result.accepted.veto += 1;
      } catch (error) {
        if (!(error instanceof ReviewError)) throw error;
        result.rejected.push({
          kind: 'veto',
          id: veto?.op ?? '?',
          reason: error.code,
        });
      }
    }
    return result;
  }

  /** Signed review writes share repository serialization with land and revoke. */
  async function reviewWrite(
    name: string,
    action: string,
    req: Request,
    body: Uint8Array
  ): Promise<Response> {
    const signer = await verifyRequest(
      'POST',
      new URL(req.url).pathname,
      body,
      headers(req),
      Date.parse(now())
    );
    if (signer instanceof Response) return signer;
    const parsed = safeParseJson(body);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
      return json(400, { error: 'malformed_review', code: 'malformed_review' });
    const data = parsed as Record<string, unknown>;
    const field =
      action === 'reviewers'
        ? 'capability'
        : action === 'reviewer-revocations'
          ? 'revocation'
          : action === 'veto-withdrawals'
            ? 'withdrawal'
            : 'veto';
    if (Object.keys(data).some((key) => key !== field))
      return json(400, {
        error: 'unexpected_review_payload',
        code: 'unexpected_review_payload',
      });
    let record:
      | ReviewerCapability
      | ReviewRevocation
      | VetoWithdrawal
      | undefined;
    let vetoes: Veto[] = [];
    try {
      if (action === 'vetoes') {
        if (
          !Array.isArray(data.veto) ||
          data.veto.length === 0 ||
          data.veto.some((v) => typeof v !== 'string')
        )
          return json(400, {
            error: 'malformed_review',
            code: 'malformed_review',
          });
        vetoes = decodeBundle({
          ops: [],
          objects: [],
          caps: [],
          veto: data.veto as string[],
        }).veto;
      } else {
        if (typeof data[field] !== 'string')
          return json(400, {
            error: 'malformed_review',
            code: 'malformed_review',
          });
        record = validateDecoded(
          decodeReviewRecord<
            ReviewerCapability | ReviewRevocation | VetoWithdrawal
          >(data[field])
        );
        if (
          record === null ||
          typeof record !== 'object' ||
          Array.isArray(record)
        )
          return json(400, {
            error: 'malformed_review',
            code: 'malformed_review',
          });
      }
    } catch (error) {
      if (error instanceof InputLimitError) return inputLimitResponse(error);
      return json(400, { error: 'malformed_review', code: 'malformed_review' });
    }
    return withRepoLock(name, async () => {
      const meta = await readMeta(name);
      if (meta === undefined)
        return json(404, {
          error: 'repository_not_found',
          code: 'repository_not_found',
        });
      if (
        (action === 'reviewers' || action === 'reviewer-revocations') &&
        signer !== meta.owner
      )
        return json(403, { error: 'not the repo owner', code: 'not_owner' });
      if (
        record !== undefined &&
        ('actor' in record ? record.actor : record.issuer) !== signer
      )
        return json(403, { error: 'signer_mismatch', code: 'signer_mismatch' });
      return quotaMutation(name, meta.owner, false, () =>
        withRepoRevision(name, async () => {
          const log = await reviewFor(name, meta.owner);
          try {
            if (action === 'reviewers') {
              await log.grant(record as ReviewerCapability);
              return json(200, {
                grant: reviewerCapabilityId(record as ReviewerCapability),
              });
            }
            if (action === 'reviewer-revocations') {
              await log.revoke(record as ReviewRevocation);
              return json(200, { revoked: true });
            }
            if (action === 'veto-withdrawals') {
              await log.withdraw(record as VetoWithdrawal);
              return json(200, { withdrawn: true });
            }
            const repo = await getRepo(name);
            if (repo === undefined)
              return json(404, {
                error: 'repository_not_found',
                code: 'repository_not_found',
              });
            return json(200, await ingestVetoes(name, repo, vetoes, signer));
          } catch (error) {
            // Expected authorization failures must not become storage failures
            // or evict caches. Storage exceptions still abort the quota journal.
            if (error instanceof ReviewError)
              return json(403, { error: error.code, code: error.code });
            throw error;
          }
        })
      );
    });
  }

  /** Bounded history includes signed evidence; status is a current server view. */
  async function reviewRead(
    name: string,
    action: string,
    url: URL
  ): Promise<Response> {
    const meta = await readMeta(name);
    if (meta === undefined)
      return json(404, {
        error: 'repository_not_found',
        code: 'repository_not_found',
      });
    const repo = await getRepo(name);
    if (repo === undefined)
      return json(404, {
        error: 'repository_not_found',
        code: 'repository_not_found',
      });
    return paged({
      url,
      binding: `${action}:${name}`,
      repo: name,
      revisionNow: repoRevisionNow(name),
      createSource: async () => {
        const log = await reviewFor(name, meta.owner);
        if (action === 'reviewers')
          return arrayPageSource(
            log.grants().map((capability) => ({
              record: encodeReviewRecord({ kind: 'grant', capability }),
            }))
          );
        return asyncIteratorPageSource(
          (async function* () {
            for (const event of log.events()) {
              const target =
                event.kind === 'veto'
                  ? reviewTarget(repo, event.veto.op)
                  : undefined;
              yield {
                record: encodeReviewRecord(event),
                ...(event.kind === 'veto'
                  ? {
                      id: vetoId(event.veto),
                      status:
                        target === undefined
                          ? 'unauthorized'
                          : log.status(event.veto, target),
                    }
                  : {}),
              };
            }
            const legacy = await vetoFor(name);
            for (const op of repo.log.ops())
              for (const veto of legacy.forOp(op.id)) {
                yield {
                  record: Buffer.from(encodeRecord(veto)).toString('base64'),
                  legacy: true,
                  id: vetoId(veto),
                  status: log.status(veto, op),
                };
              }
          })()
        );
      },
      render: (records, nextCursor) => ({ records, nextCursor }),
    });
  }

  async function ingestBundle(
    name: string,
    repo: Repo,
    bundle: ReturnType<typeof decodeBundle>,
    signer: string,
    acceptPending = false
  ): Promise<{
    accepted: {
      objects: number;
      ops: number;
      caps: number;
      prov: number;
      veto: number;
      symop: number;
      pending: number;
    };
    rejected: { kind: string; id: string; reason: string }[];
  }> {
    const rejected: { kind: string; id: string; reason: string }[] = [];
    let objectsOk = 0;
    let capsOk = 0;
    let opsOk = 0;
    let pendingOk = 0;
    const repoOwner = (await readMeta(name))?.owner;
    const recallOwner = acceptPending ? repoOwner : undefined;
    const consumedPending = new Set<Capability>();
    // Verify each cap at the push boundary before grouping. Caps with invalid
    // or malformed signatures are rejected immediately so they never reach
    // store.ingest; only valid caps are grouped and counted in accepted.caps.
    const capsByPid = new Map<string, Capability[]>();
    const trustedNow = Date.parse(now());
    for (const cap of bundle.caps) {
      let valid = false;
      try {
        valid = verifyCapability(cap);
      } catch {
        valid = false;
      }
      const publicTimestamp =
        cap.grantee === publicDid() ? Date.parse(cap.not_before) : undefined;
      if (
        valid &&
        cap.grantee === publicDid() &&
        publicTimestamp !== undefined &&
        Number.isNaN(publicTimestamp)
      ) {
        rejected.push({
          kind: 'cap',
          id: cap.object ?? '?',
          reason: 'invalid public capability timestamp',
        });
      } else if (
        valid &&
        cap.grantee === publicDid() &&
        publicTimestamp !== undefined &&
        publicTimestamp > trustedNow
      ) {
        rejected.push({
          kind: 'cap',
          id: cap.object ?? '?',
          reason: 'future public capabilities require the reveal route',
        });
      } else if (valid) {
        const list = capsByPid.get(cap.object) ?? [];
        list.push(cap);
        capsByPid.set(cap.object, list);
      } else {
        rejected.push({
          kind: 'cap',
          id: cap.object ?? '?',
          reason: 'invalid capability signature',
        });
      }
    }
    for (const object of bundle.objects) {
      try {
        const pushed = capsByPid.get(object.plaintext_id) ?? [];
        // `store.ingest` is authoritative-replace, and a client only sends the
        // caps ITS store holds — so a pusher with a stale view would silently
        // erase a capability another member was just granted. Union the pushed
        // caps with the ones already served, but ONLY when the ciphertext is
        // unchanged: a new ciphertext means a new content key, and the old caps
        // would unwrap the wrong one, so those must be replaced outright.
        const stored = repo.store.current(object.plaintext_id);
        const sameKey = stored !== undefined && stored.id === object.id;
        let replacements: Capability[] = [];
        if (!sameKey) {
          const existingPending = repo.store.pendingReveals(
            object.plaintext_id
          );
          const existingPublic = repo.store
            .caps(object.plaintext_id)
            .filter(
              (capability) =>
                capability.grantee === publicDid() &&
                capability.granted_by === repoOwner
            );
          const eligiblePending = bundle.pending.filter(
            (capability) =>
              capability.object === object.plaintext_id &&
              capability.granted_by === recallOwner &&
              isValidPublicCapability(capability)
          );
          const protectedReveals = [...existingPending, ...existingPublic];
          if (protectedReveals.length > 0 && !acceptPending) {
            throw new TypeError(
              'ciphertext replacement with a pending reveal requires owner-authorized recall'
            );
          }
          if (
            acceptPending &&
            protectedReveals.some(
              (previous) =>
                ![...pushed, ...eligiblePending].some((replacement) =>
                  replacesPendingReveal(previous, replacement)
                )
            )
          ) {
            throw new TypeError(
              'recall must re-wrap every pending reveal before rotating ciphertext'
            );
          }
          if (acceptPending && eligiblePending.length > 0) {
            replacements = eligiblePending;
            replacements.forEach((capability) =>
              consumedPending.add(capability)
            );
          }
        }
        await quotas.object(async () => {
          if (replacements.length > 0) {
            await repo.store.ingestRecall(object, pushed, replacements);
            pendingOk += replacements.length;
          } else {
            await repo.store.ingest(
              object,
              sameKey
                ? unionCaps(repo.store.caps(object.plaintext_id), pushed)
                : pushed
            );
          }
        });
        objectsOk += 1;
        capsOk += pushed.length;
      } catch (err) {
        if (err instanceof QuotaError) throw err;
        rejected.push({
          kind: 'object',
          id: object.id ?? '?',
          reason: String(err),
        });
      }
    }
    // Pending public capabilities are never accepted on the general push path:
    // serving one early would disclose the key. The owner-only recall path may
    // carry them after rotated objects so a scheduled reveal survives rekeying.
    for (const capability of bundle.pending) {
      if (consumedPending.has(capability)) {
        continue;
      }
      if (!acceptPending) {
        rejected.push({
          kind: 'reveal',
          id: capability.object ?? '?',
          reason: 'pending reveals require an owner-authorized recall',
        });
        continue;
      }
      if (capability.granted_by !== recallOwner) {
        rejected.push({
          kind: 'reveal',
          id: capability.object ?? '?',
          reason: 'reveal was not granted by the repo owner',
        });
        continue;
      }
      try {
        if (await repo.store.ingestReveal(capability)) {
          pendingOk += 1;
        }
      } catch (err) {
        rejected.push({
          kind: 'reveal',
          id: capability.object ?? '?',
          reason: String(err),
        });
      }
    }
    for (const op of bundle.ops) {
      try {
        await repo.log.ingest(op);
        opsOk += 1;
      } catch (err) {
        rejected.push({ kind: 'op', id: op.id ?? '?', reason: String(err) });
      }
    }
    // Ingest the signed "why" (P04): keep-and-label + durable write-through, so
    // a restarted server still serves the reason behind each change. An
    // unverifiable why poisons nothing (it is kept and rendered `unverified`).
    let provOk = 0;
    const provLog = await provenanceFor(name);
    for (const p of bundle.prov) {
      try {
        await provLog.ingest(p);
        provOk += 1;
      } catch (err) {
        rejected.push({ kind: 'prov', id: p.op ?? '?', reason: String(err) });
      }
    }
    // Every route that accepts a bundle uses the same reviewer authorization.
    // Successfully ingested operations may be targeted in this same bundle.
    const vetoResult = await ingestVetoes(name, repo, bundle.veto, signer);
    const vetoOk = vetoResult.accepted.veto;
    rejected.push(...vetoResult.rejected);
    if ((bundle.review?.length ?? 0) > 0) {
      rejected.push({
        kind: 'review',
        id: '?',
        reason: 'review authority requires the reviewer management routes',
      });
    }
    // Ingest the signed semantic-graph ops (P08) the same way, so a restarted
    // server still serves a symbol's rename chain. Keep-and-label — an
    // unverifiable structural claim is kept and rendered unverifiable.
    let symopOk = 0;
    const symopLog = await symopFor(name);
    for (const s of bundle.symop) {
      try {
        await symopLog.ingest(s);
        symopOk += 1;
      } catch (err) {
        rejected.push({
          kind: 'symop',
          id: s.id ?? '?',
          reason: String(err),
        });
      }
    }
    return {
      accepted: {
        objects: objectsOk,
        ops: opsOk,
        caps: capsOk,
        prov: provOk,
        veto: vetoOk,
        symop: symopOk,
        pending: pendingOk,
      },
      rejected,
    };
  }

  // Verify signature + owner, then ingest each object (with its caps) and each
  // op under the repo lock. Per-item failures go to rejected[] — a single bad
  // item does not abort the whole request. Views are never advanced here; only
  // land moves views.
  /** Ingests a signed encrypted bundle without advancing the shared head. */
  async function push(
    name: string,
    req: Request,
    body: Uint8Array
  ): Promise<Response> {
    const signer = await verifyRequest(
      'POST',
      new URL(req.url).pathname,
      body,
      headers(req),
      Date.parse(now())
    );
    if (signer instanceof Response) return signer;
    const meta = await readMeta(name);
    if (meta === undefined) {
      return json(404, { error: `no repo ${name}` });
    }
    const parsed = safeParseJson(body);
    if (parsed === undefined || parsed === null || typeof parsed !== 'object') {
      return json(400, { error: 'invalid JSON body' });
    }
    let bundle: ReturnType<typeof decodeBundle>;
    try {
      bundle = decodeBundle(parsed as Parameters<typeof decodeBundle>[0]);
    } catch (error) {
      if (error instanceof InputLimitError) return inputLimitResponse(error);
      return json(400, { error: 'malformed bundle' });
    }
    return withRepoLock(name, async () => {
      // Owner-or-delegate gate INSIDE the lock: re-check against authoritative
      // shared delegation state so peer revocations and expiry take effect at once.
      if (signer !== meta.owner) {
        let ledger: DelegationLedger;
        try {
          ledger = await ledgerFor(name);
        } catch (error) {
          return ledgerErrorResponse(error);
        }
        const check = await ledger.checkDelegate(signer, {
          now: Date.parse(now()),
        });
        if (!check.allow) {
          if (
            check.code === 'storage_unavailable' ||
            check.code === 'clock_skew' ||
            check.code === 'stale_counter' ||
            check.code === 'corrupt_state'
          ) {
            return json(503, {
              error: check.reason,
              code:
                check.code === 'storage_unavailable'
                  ? 'budget_storage_unavailable'
                  : check.code,
            });
          }
          if (
            check.code === 'revoked' ||
            check.code === 'not_yet_valid' ||
            check.code === 'expired'
          ) {
            return json(403, {
              error: `not authorized to write this repo: ${check.reason}`,
              code: check.code,
            });
          }
          return json(403, { error: 'not authorized to write this repo' });
        }
      }
      return quotaMutation(name, meta.owner, false, async () => {
        await quotas.preflight(bundle.objects);
        const repo = await getRepo(name);
        if (repo === undefined) {
          return json(404, { error: `no repo ${name}` });
        }
        return withRepoRevision(name, async () =>
          json(200, await ingestBundle(name, repo, bundle, signer))
        );
      });
    });
  }

  // Only the owner may advance shared authority. Uploaded operations may still
  // be delegate-authored; all existing policy gates run before the signed record
  // is persisted and projected into the hot log.
  /** Lands signed operations and advances the repository's shared head. */
  async function land(
    name: string,
    req: Request,
    body: Uint8Array
  ): Promise<Response> {
    const signer = await verifyRequest(
      'POST',
      new URL(req.url).pathname,
      body,
      headers(req),
      Date.parse(now())
    );
    if (signer instanceof Response) return signer;
    const meta = await readMeta(name);
    if (meta === undefined) {
      return json(404, { error: `no repo ${name}` });
    }
    const parsed = safeParseJson(body);
    if (parsed === undefined || parsed === null || typeof parsed !== 'object') {
      return json(400, { error: 'invalid JSON body' });
    }
    if (
      Object.hasOwn(parsed, 'spend') ||
      Object.hasOwn(parsed, 'cost') ||
      Object.hasOwn(parsed, 'meter')
    ) {
      return json(400, {
        error:
          'client-reported spend is not accepted without verifiable metering evidence',
        code: 'unverified_spend',
      });
    }
    const {
      fromHeads,
      into,
      contrib,
      head: wire,
    } = parsed as {
      fromHeads: string[];
      into?: string;
      contrib?: string[];
      head?: unknown;
    };
    if (into !== undefined && typeof into !== 'string') {
      return json(400, { error: 'into must be a string' });
    }
    if (
      !Array.isArray(fromHeads) ||
      fromHeads.some((head) => typeof head !== 'string')
    ) {
      return json(400, { error: 'fromHeads must be an array of op ids' });
    }
    const decoded = decodeHead(wire);
    if (decoded instanceof Response) return decoded;
    // Decode any client-pushed reputation claims (P07). A malformed entry is
    // dropped rather than failing the whole land.
    const receivedClaims = Array.isArray(contrib) ? contrib.length : 0;
    if (receivedClaims > limits.maxReputationContributions) {
      return inputLimitResponse(
        new InputLimitError(
          'contribution_limit_exceeded',
          limits.maxReputationContributions
        )
      );
    }
    let malformedClaims = 0;
    const claims: ContributionClaim[] = [];
    if (Array.isArray(contrib)) {
      for (const s of contrib) {
        try {
          claims.push(decodeClaim(s));
        } catch (error) {
          if (error instanceof InputLimitError) {
            return inputLimitResponse(error);
          }
          malformedClaims += 1;
        }
      }
    }
    return withRepoLock(name, async () => {
      // Shared head signatures are owner-only even when every incoming operation
      // was validly authored and uploaded by a delegate.
      if (signer !== meta.owner || decoded.owner !== meta.owner) {
        return json(403, {
          error: 'shared landing requires the repo owner',
          code: 'owner_signature_required',
        });
      }
      // Recovery can invalidate an older snapshot. A cold open performs its
      // own recovery before loading the operations and objects.
      const cached = repoCache.get(name);
      if (cached !== undefined) {
        try {
          await recoverLandEffects(name, cached.headRecords);
        } catch (error) {
          return ledgerErrorResponse(
            error,
            'pending land bookkeeping could not be recovered'
          );
        }
      }
      const repo = await getRepo(name);
      if (repo === undefined) {
        return json(404, { error: `no repo ${name}` });
      }
      // Every head must be an op the server has already ingested; a reference to
      // unknown history means the closure is partial and land would be wrong.
      const known = new Set(repo.log.ops().map((o) => o.id));
      if (fromHeads.some((h) => !known.has(h))) {
        return json(400, {
          error: 'fromHeads references an op the server has not ingested',
          code: 'unknown_heads',
        });
      }
      // Capture the target frontier BEFORE land re-points the view; the
      // incoming closure is the ops reachable from fromHeads but not from here.
      // NOTE: this `?? 'main'` default MUST match Repo.land's own `into` default
      // — they share the same frontier, and a drift would mis-meter delegates.
      const target = into ?? 'main';
      const history = repo.headRecords.history(target);
      const current = history.at(-1);
      if (current === undefined) {
        return unsignedView(repo, target)
          ? json(428, {
              error: `view ${target} requires owner head bootstrap`,
              code: 'bootstrap_required',
            })
          : json(404, { error: `no view ${target}` });
      }
      if (decoded.repo !== name || decoded.view !== target) {
        return json(400, {
          error: 'head record is bound to the wrong repository or view',
          code: decoded.repo !== name ? 'wrong_repo' : 'wrong_view',
        });
      }
      if (decoded.version <= current.version) {
        return headError(409, {
          ok: false,
          code:
            decoded.version === current.version && decoded.id !== current.id
              ? 'fork'
              : 'rollback',
          message:
            decoded.version === current.version && decoded.id !== current.id
              ? 'head record conflicts at the current version'
              : 'head successor is stale',
        });
      }
      if (decoded.version > current.version + 1) {
        return headError(409, {
          ok: false,
          code: 'gap',
          message: 'head successor skips one or more versions',
        });
      }
      const chainVerification = verifyHeadChain([...history, decoded], {
        repo: name,
        view: target,
        owner: meta.owner,
        prefix: history,
      });
      if (!chainVerification.ok) {
        return headError(409, chainVerification);
      }
      const expectedHeads = [
        ...new Set([...current.heads, ...fromHeads]),
      ].sort();
      if (
        decoded.heads.length !== expectedHeads.length ||
        decoded.heads.some((head, index) => head !== expectedHeads[index])
      ) {
        return json(409, {
          error: 'signed successor does not contain the exact merged heads',
          code: 'dropped_heads',
        });
      }
      const snapshot = verifyHeadSnapshot(
        decoded,
        reachableOps(repo.log.ops(), decoded.heads)
      );
      if (!snapshot.ok) return headError(400, snapshot);
      // Only new delegate operations require budget storage. An owner may
      // still advance a signed head on a backend without conditional writes.
      const priorSet = new Set(
        reachableOps(repo.log.ops(), current.heads).map((op) => op.id)
      );
      const incoming = reachableOps(repo.log.ops(), fromHeads).filter(
        (op) => !priorSet.has(op.id)
      );
      const agents = [
        ...new Set(
          incoming
            .map((op) => op.author)
            .filter((author) => author !== meta.owner)
        ),
      ];
      let ledger: DelegationLedger | undefined;
      if (agents.length > 0) {
        try {
          ledger = await ledgerFor(name);
        } catch (error) {
          return ledgerErrorResponse(
            error,
            'delegation budget storage is unavailable'
          );
        }
      }
      repo.log.view(target, current.heads);
      const effectsBackend = rawMetaBackend(name);
      let headSlot: HeadSlot | undefined;
      if (hasConditionalWrites(effectsBackend)) {
        try {
          headSlot = await HeadSlot.open(effectsBackend, decoded);
        } catch (error) {
          return ledgerErrorResponse(error);
        }
        if (headSlot === undefined) {
          repoCache.delete(name);
          platform.forget(name);
          return headError(409, {
            ok: false,
            code: 'fork',
            message: 'signed successor already committed',
          });
        }
      }
      // Ephemeral in-memory source view: reuse a constant name so the view
      // count stays bounded. Safe because withRepoLock serializes land calls
      // per repo — each land overwrites the view before reading it. It lives
      // under the internal prefix so it never surfaces as a branch.
      const src = `${INTERNAL_VIEW_PREFIX}incoming`;
      repo.log.view(src, fromHeads);
      // Review authority is separate from write delegation. Re-evaluate each
      // veto against current grant scope and lifecycle under the land lock.
      const vetoLog = await vetoFor(name);
      const reviewLog = await reviewFor(name, meta.owner);
      const currentVetoes = new VetoLog();
      for (const v of reviewLog.vetoes()) currentVetoes.append(v);
      const provLog = await provenanceFor(name);
      let repoPolicy: RepoPolicyRecord;
      try {
        repoPolicy = await readRepoPolicy(name);
      } catch (err) {
        return policyReadFailure(err);
      }
      // Each gate is tagged with the code a blocked land reports, so a
      // caller can tell a conflict from a veto from a policy rule. The first
      // gate that refuses sets it (`all` stops there).
      const refusal: { code?: LandRefusalCode } = {};
      let budgetRefusal:
        | { code: DelegationDenyCode; checkpoint: BudgetCheckpoint | null }
        | undefined;
      let storageFailure: { code: string; reason: string } | undefined;
      const tagged =
        (code: LandRefusalCode, gate: LandPolicy): LandPolicy =>
        async (p) => {
          const decision = await gate(p);
          if (!decision.allow) refusal.code ??= code;
          return decision;
        };
      const gates: LandPolicy[] = [
        tagged(
          config.policy === undefined ? 'conflict' : 'policy_denied',
          policy
        ),
        ...repoPolicyGates(repoPolicy, provLog).map((gate) =>
          tagged('policy_denied', gate)
        ),
        tagged('delegation_denied', async (p) => {
          if (ledger === undefined) return { allow: true };
          const pre = await ledger.preflightLand({
            headId: decoded.id,
            ops: p.incomingOps,
            exempt: (a) => a === meta.owner,
            now: Date.parse(now()),
          });
          if (!pre.allow) {
            if (
              pre.code === 'storage_unavailable' ||
              pre.code === 'clock_skew' ||
              pre.code === 'stale_counter' ||
              pre.code === 'corrupt_state'
            ) {
              storageFailure = {
                code:
                  pre.code === 'storage_unavailable'
                    ? 'budget_storage_unavailable'
                    : pre.code,
                reason: pre.reason,
              };
            } else {
              budgetRefusal = { code: pre.code, checkpoint: pre.checkpoint };
            }
            return { allow: false, reason: pre.reason };
          }
          return { allow: true };
        }),
        tagged(
          'vetoed',
          blockOnVeto(
            {
              forOp: (id) => [...vetoLog.forOp(id), ...currentVetoes.forOp(id)],
              status: (v) => (verifyVeto(v) ? 'verified' : 'unverified'),
            },
            reviewLog.reviewers(),
            (v, op) => reviewLog.status(v, op) === 'active'
          )
        ),
      ];
      // When configured with a reputation floor, add a durable tier gate: every
      // incoming op's author must clear `minMerges` ATTESTED merges. Self-claimed
      // reputation never counts, so the gate honors only host-vouched history.
      // Loaded lazily, and only when the floor has an actual trust source.
      if (config.minMerges !== undefined && trustedReputationHosts.size > 0) {
        gates.push(
          tagged(
            'policy_denied',
            requireReputationTier(
              await reputationLog(),
              config.minMerges,
              trustedReputationHosts
            )
          )
        );
      }
      // A lost creation reply may still leave a durable journal. Recover that
      // attempt by key, even if the caller never received its version.
      let journal: 'none' | 'creating' | 'written' = 'none';
      // Final atomic budget consumption gate: runs only after every read-only
      // policy, scope, veto and reputation gate allowed, linearizing via `putIf`
      // keyed by `(agent, decoded.id)` before the signed head advances.
      gates.push(
        tagged('delegation_denied', async (p) => {
          if (reservation === undefined) return { allow: true };
          if (ledger === undefined || !hasConditionalWrites(effectsBackend))
            throw new LandEffectsError(
              'land reservations require conditional writes'
            );
          journal = 'creating';
          const held = await writeLandEffects(
            effectsBackend.putIf(effectsKey, encodeRecord(effects), {
              absent: true,
            })
          );
          if (held.status !== 'written')
            throw new LandEffectsError('land reservation conflict');
          journal = 'written';
          const consumed = await ledger.consumeForLand({
            headId: decoded.id,
            ops: p.incomingOps,
            exempt: (a) => a === meta.owner,
            reservation: {
              id: reservation.id,
              isPending: async () =>
                (await effectsBackend.getVersioned(effectsKey))?.version ===
                held.version,
            },
          });
          if (!consumed.allow) {
            if (
              consumed.code === 'storage_unavailable' ||
              consumed.code === 'clock_skew' ||
              consumed.code === 'stale_counter' ||
              consumed.code === 'corrupt_state'
            ) {
              storageFailure = {
                code:
                  consumed.code === 'storage_unavailable'
                    ? 'budget_storage_unavailable'
                    : consumed.code,
                reason: consumed.reason,
              };
            } else {
              budgetRefusal = {
                code: consumed.code,
                checkpoint: consumed.checkpoint,
              };
            }
            return { allow: false, reason: consumed.reason };
          }
          // Recovery needs the earliest deadline for the entire batch,
          // including when the writer crashes during the journal write.
          const checkExpiry = () => {
            const at = Date.parse(now());
            const expired = consumed.snapshots.find(
              ({ limits }) =>
                limits.notAfterMs !== null && at >= limits.notAfterMs
            );
            if (expired === undefined) return undefined;
            budgetRefusal = { code: 'expired', checkpoint: expired.checkpoint };
            return {
              allow: false as const,
              reason: `delegation for agent ${expired.delegationKey} expired at ${expired.expiry.notAfter}`,
            };
          };
          let deadlineMs: number | null = null;
          for (const { limits } of consumed.snapshots) {
            if (
              limits.notAfterMs !== null &&
              (deadlineMs === null || limits.notAfterMs < deadlineMs)
            )
              deadlineMs = limits.notAfterMs;
          }
          let version = held.version;
          const transition = async (phase: LandReservation['phase']) => {
            const written = await writeLandEffects(
              effectsBackend.putIf(
                effectsKey,
                encodeRecord({
                  ...effects,
                  reservation: { ...reservation, phase, deadlineMs },
                }),
                { version }
              )
            );
            if (written.status !== 'written')
              throw new LandEffectsError('publication was taken over');
            version = written.version;
          };
          const beforePublish = checkExpiry();
          if (beforePublish !== undefined) return beforePublish;
          await transition('publishing');
          // No head write has been issued by this caller. If the journal
          // reply was slow, cancel by CAS before returning the refusal.
          const expired = checkExpiry();
          if (expired !== undefined) {
            await transition('cancelled');
            return expired;
          }
          return { allow: true };
        })
      );
      // Prepare secondary effects before committing authority, then durably
      // stage them. Recovery applies only outboxes whose head actually landed.
      const attemptId = agents.length === 0 ? undefined : crypto.randomUUID();
      const attestationSummary = emptyAttestationSummary(receivedClaims);
      let prepared: PreparedAttestations = {
        contributions: [],
        reservations: [],
      };
      if (attester === undefined || configuredAttestationRateLimit === 0) {
        attestationSummary.skipped.not_attesting = receivedClaims;
      } else if (claims.length > 0 || malformedClaims > 0) {
        attestationSummary.skipped.ineligible = malformedClaims;
        const byId = new Map(incoming.map((op) => [op.id, op]));
        const eligible = new Map<string, ContributionClaim>();
        for (const claim of claims) {
          const op = byId.get(claim.ref);
          if (
            op !== undefined &&
            claim.kind === 'merge' &&
            claim.repo === name &&
            claim.subject === op.author &&
            claim.subject !== meta.owner &&
            verifyClaim(claim)
          ) {
            const event = JSON.stringify([
              claim.subject,
              claim.repo,
              claim.kind,
              claim.ref,
            ]);
            if (eligible.has(event)) {
              attestationSummary.skipped.duplicate += 1;
            } else {
              eligible.set(event, claim);
            }
          } else {
            attestationSummary.skipped.ineligible += 1;
          }
        }
        prepared = await prepareAttestations(
          [...eligible.entries()]
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([, claim]) => claim),
          attestationSummary,
          attemptId
        );
      }
      const reservation: LandReservation | undefined =
        attemptId === undefined
          ? undefined
          : {
              id: attemptId,
              phase: 'preparing',
              slotVersion: headSlot?.version ?? null,
              deadlineMs: null,
              startedAt: Date.parse(now()),
              agents,
              successor: decoded,
            };
      const effects: LandEffects = {
        ...(reservation === undefined ? {} : { reservation }),
        repo: name,
        view: target,
        head: decoded.id,
        meters: [],
        contributions: prepared.contributions,
        attestationReservations: prepared.reservations,
      };
      const effectsKey = `meta/land-effects/${decoded.id}${reservation === undefined ? '' : '-' + reservation.id}`;
      const settleFailure = async (outcome: 'unwritten' | 'unknown') => {
        // Until journal creation is acknowledged no head write can start.
        // Free this attempt's slots even if the journal read also fails.
        if (journal !== 'written')
          await releaseAttestationReservations(prepared.reservations);
        if (journal !== 'none')
          await recoverLandEffects(name, repo.headRecords, {
            key: effectsKey,
            outcome,
          });
      };
      return withRepoRevision(name, async () => {
        try {
          if (reservation === undefined) {
            await effectsBackend.put(effectsKey, encodeRecord(effects));
            journal = 'written';
          }
        } catch (error) {
          await releaseAttestationReservations(prepared.reservations);
          return ledgerErrorResponse(error);
        }

        let result: LandResult;
        try {
          result = await repo.land({
            from: src,
            into: target,
            author: PublicIdentity.fromDid(signer),
            policy: all(...gates),
            headRecord: decoded,
            headSlot,
          });
        } catch (error) {
          // A lost reply can mean the head is already durable. Leave the
          // journal intact if the authoritative outcome cannot be read.
          const unwritten =
            error instanceof LandEffectsError ||
            (error instanceof BackendError && error.code === 'unavailable');
          try {
            await settleFailure(unwritten ? 'unwritten' : 'unknown');
          } catch (recoveryError) {
            return ledgerErrorResponse(recoveryError);
          } finally {
            repoCache.delete(name);
            platform.forget(name);
          }
          if (error instanceof LandEffectsError)
            return ledgerErrorResponse(error.cause);
          if (error instanceof HeadVerificationError)
            return headError(409, error.verification);
          throw error;
        }
        if (!result.landed) {
          try {
            await settleFailure('unwritten');
          } catch (error) {
            return ledgerErrorResponse(error);
          }
          if (storageFailure !== undefined) {
            return json(503, {
              error: storageFailure.reason,
              code: storageFailure.code,
            });
          }
        } else {
          await recoverLandEffects(name, repo.headRecords).catch(() => {});
          attestationSummary.issued = prepared.contributions.length;
          recordAttestationSummary(attestationSummary);
        }
        // A blocked land is an answer, not an error (200, landed: false);
        // `code` says why. No gate refusing means nothing was new to land.
        return json(200, {
          ...result,
          ...(result.landed ? { head: encodeHeadRecord(decoded) } : {}),
          ...(result.landed ? { attestations: attestationSummary } : {}),
          ...(result.landed
            ? {}
            : {
                code: refusal.code ?? 'nothing_to_land',
                ...(budgetRefusal === undefined
                  ? {}
                  : {
                      budgetCode: budgetRefusal.code,
                      ...(budgetRefusal.checkpoint === null
                        ? {}
                        : { checkpoint: budgetRefusal.checkpoint }),
                    }),
              }),
        });
      });
    });
  }

  // Owner-signed grant: register + persist a P09 Delegation for the repo. The
  // delegation's operator must be the repo owner too, so an owner cannot launder
  // a third-party-issued grant through their own signed request.
  /** Persists an owner-signed agent delegation for a repository. */
  async function grant(
    name: string,
    req: Request,
    body: Uint8Array
  ): Promise<Response> {
    const signer = await verifyRequest(
      'POST',
      new URL(req.url).pathname,
      body,
      headers(req),
      Date.parse(now())
    );
    if (signer instanceof Response) return signer;
    const meta = await readMeta(name);
    if (meta === undefined) {
      return json(404, { error: `no repo ${name}` });
    }
    if (signer !== meta.owner) {
      return json(403, { error: 'not the repo owner', code: 'not_owner' });
    }
    const parsed = safeParseJson(body);
    if (parsed === undefined || parsed === null || typeof parsed !== 'object') {
      return json(400, { error: 'invalid JSON body' });
    }
    const { delegation } = parsed as { delegation?: string };
    if (typeof delegation !== 'string') {
      return json(400, { error: 'missing delegation' });
    }
    let d: Delegation;
    try {
      d = decodeDelegation(delegation);
    } catch (error) {
      if (error instanceof InputLimitError) return inputLimitResponse(error);
      return json(400, { error: 'malformed delegation' });
    }
    if (d.operator !== meta.owner) {
      return json(403, {
        error: 'delegation operator is not the repo owner',
        code: 'not_owner',
      });
    }
    if (!verifyDelegation(d)) {
      return json(400, { error: 'invalid delegation signature' });
    }
    return withRepoLock(name, async () => {
      let ledger: DelegationLedger;
      try {
        ledger = await ledgerFor(name);
      } catch (error) {
        return ledgerErrorResponse(error);
      }
      return withRepoRevision(name, async () => {
        let granted: Awaited<ReturnType<DelegationLedger['grant']>>;
        try {
          granted = await ledger.grant(d, { now: Date.parse(now()) });
        } catch {
          return json(400, { error: 'invalid delegation' });
        }
        if (!granted.ok) {
          if (granted.code === 'revoked') {
            return json(409, { error: granted.reason, code: 'revoked' });
          }
          if (granted.code === 'conflict') {
            return json(409, { error: granted.reason, code: 'conflict' });
          }
          return json(503, {
            error: granted.reason,
            code:
              granted.code === 'storage_unavailable'
                ? 'budget_storage_unavailable'
                : granted.code,
          });
        }
        return json(200, {
          agent: d.agent,
          paths: [...d.paths],
          maxChanges: d.maxChanges,
          maxSpend: d.maxSpend,
          spendUnit: d.spendUnit ?? SPEND_UNIT,
          maxChangesPerHour: d.maxChangesPerHour ?? null,
          not_before: d.not_before ?? null,
          not_after: d.not_after ?? null,
          rollingWindowMs: d.rollingWindowMs ?? DEFAULT_ROLLING_WINDOW_MS,
          delegationId: granted.delegationId,
        });
      });
    });
  }

  // Owner-signed revoke: quarantine + persist (terminal). A revoked agent stays
  // blocked across reloads.
  /** Persists an owner-signed agent revocation for a repository. */
  async function revoke(
    name: string,
    req: Request,
    body: Uint8Array
  ): Promise<Response> {
    const signer = await verifyRequest(
      'POST',
      new URL(req.url).pathname,
      body,
      headers(req),
      Date.parse(now())
    );
    if (signer instanceof Response) return signer;
    const meta = await readMeta(name);
    if (meta === undefined) {
      return json(404, { error: `no repo ${name}` });
    }
    if (signer !== meta.owner) {
      return json(403, { error: 'not the repo owner', code: 'not_owner' });
    }
    const parsed = safeParseJson(body);
    if (parsed === undefined || parsed === null || typeof parsed !== 'object') {
      return json(400, { error: 'invalid JSON body' });
    }
    const { agent, recall } = parsed as { agent?: string; recall?: Bundle };
    if (typeof agent !== 'string') {
      return json(400, { error: 'missing agent' });
    }
    let recallBundle: ReturnType<typeof decodeBundle> | undefined;
    if (recall !== undefined) {
      try {
        recallBundle = decodeBundle(recall);
      } catch (error) {
        if (error instanceof InputLimitError) return inputLimitResponse(error);
        return json(400, { error: 'malformed recall bundle' });
      }
    }
    return withRepoLock(name, () =>
      quotaMutation(name, meta.owner, false, async () => {
        if (recallBundle !== undefined)
          await quotas.preflight(recallBundle.objects);
        const repo = await getRepo(name);
        if (repo === undefined) {
          return json(404, { error: `no repo ${name}` });
        }
        return withRepoRevision(name, async () => {
          let ledger: DelegationLedger | undefined;
          try {
            if (
              !(await DelegationLedger.usesLegacyMembership(
                rawMetaBackend(name),
                agent
              ))
            )
              ledger = await ledgerFor(name);
          } catch (error) {
            return ledgerErrorResponse(error);
          }
          const recalled =
            recallBundle === undefined
              ? undefined
              : await ingestBundle(name, repo, recallBundle, signer, true);
          if (ledger === undefined) {
            // Commit the legacy tombstone and recalled objects in one batch.
            await metaBackend(name).put(`revoked/${agent}`, encodeRecord(true));
            return json(200, { agent, revoked: true, recalled });
          }
          const revoked = await ledger.revoke(agent, signer, {
            now: Date.parse(now()),
          });
          if (!revoked.ok) {
            const status = revoked.code === 'conflict' ? 409 : 503;
            return json(status, {
              error: revoked.reason,
              code:
                revoked.code === 'storage_unavailable'
                  ? 'budget_storage_unavailable'
                  : revoked.code,
            });
          }
          return json(200, {
            agent,
            revoked: true,
            recalled,
            checkpoint: revoked.checkpoint,
          });
        });
      })
    );
  }

  /** Returns one bounded page of active delegation records for a repository. */
  async function listGrants(name: string, url: URL): Promise<Response> {
    if ((await readMeta(name)) === undefined) {
      return json(404, { error: `no repo ${name}` });
    }
    if (url.searchParams.get('verify') === '1')
      return storedRecords(name, url, 'grant/');
    try {
      return await paged({
        url,
        binding: `grants:${name}`,
        repo: name,
        revisionNow: repoRevisionNow(name),
        createSource: async () => {
          // A cursor owns this scan. Opening a full ledger here would replay
          // unrelated delegates' histories even for a one-record cold page.
          const backend = rawMetaBackend(name);
          const readGrant = DelegationLedger.activeGrantReader(backend);
          return backendPageSource(
            await backend.openScan('grant/'),
            async (key) => {
              const agent = key.slice('grant/'.length);
              if (agent.includes('/')) return undefined;
              const grant = await readGrant(agent);
              return grant === undefined ? undefined : encodeDelegation(grant);
            }
          );
        },
        render: (grants, nextCursor) => ({ grants, nextCursor }),
      });
    } catch (error) {
      return ledgerErrorResponse(error);
    }
  }

  /**
   * Authenticated read/audit endpoint for one delegate's remaining allowance,
   * consumed events, expiry, rejection reason, and authoritative checkpoint
   * without exposing private content.
   */
  async function getGrantBudget(
    name: string,
    agent: string,
    req: Request,
    url: URL
  ): Promise<Response> {
    const nowMs = Date.parse(now());
    const signer = await verifyRequest(
      'GET',
      url.pathname,
      new Uint8Array(0),
      headers(req),
      nowMs
    );
    if (signer instanceof Response) return signer;
    const meta = await readMeta(name);
    if (meta === undefined) {
      return json(404, { error: `no repo ${name}` });
    }
    if (signer !== meta.owner && signer !== agent) {
      return json(403, {
        error: 'not authorized to inspect this delegation budget',
        code: 'forbidden',
      });
    }
    const rawLimit = url.searchParams.get('eventsLimit');
    let eventsLimit: number | undefined;
    if (rawLimit !== null) {
      const parsedLimit = Number(rawLimit);
      if (
        rawLimit.trim() === '' ||
        !Number.isSafeInteger(parsedLimit) ||
        parsedLimit < 1 ||
        parsedLimit > 1_000
      ) {
        return json(400, {
          error: 'eventsLimit must be an integer between 1 and 1000',
        });
      }
      eventsLimit = parsedLimit;
    }
    try {
      const ledger = await ledgerFor(name);
      const report = await ledger.inspectBudget(agent, {
        now: nowMs,
        eventsLimit,
      });
      if (report === undefined) {
        return json(404, {
          error: `no delegation for agent ${agent}`,
          code: 'not_found',
        });
      }
      return json(200, { repo: name, ...report });
    } catch (error) {
      return ledgerErrorResponse(
        error,
        'delegation budget storage is unavailable'
      );
    }
  }

  /** Return the stored proofs for this repository across all subjects and hosts. */
  async function listContributions(name: string, url: URL): Promise<Response> {
    if ((await readMeta(name)) === undefined)
      return json(404, { error: `no repo ${name}` });
    const log = await reputationLog();
    return paged({
      url,
      binding: `contributions:${name}`,
      repo: name,
      revisionNow: () => revisionValue(reputationRevision),
      createSource: async () =>
        asyncIteratorPageSource(
          (async function* () {
            for (const proof of log.iterateRepositoryContributions(name))
              yield encodeContribution(proof);
          })()
        ),
      render: (contributions, nextCursor) => ({ contributions, nextCursor }),
    });
  }

  // Public: a subject's server-wide reputation profile — trusted-attested,
  // valid-but-untrusted, and claimed counts. The tier gate reads the same log
  // with the same destination trust set.
  async function reputationProfile(did: string): Promise<Response> {
    const reps = await reputationLog();
    const profile = reps.profile(did, trustedReputationHosts);
    return json(200, {
      subject: profile.subject,
      attested: profile.attested.length,
      counted: profile.counted.length,
      untrusted: profile.untrusted.length,
      claimed: profile.claimed.length,
      byKind: profile.byKind,
    });
  }

  /**
   * Returns one bounded portable reputation archive page; the destination
   * remains responsible for applying host trust.
   */
  async function reputationExport(did: string, url: URL): Promise<Response> {
    try {
      PublicIdentity.fromDid(did);
    } catch {
      return json(400, { error: 'reputation subject must be a valid did:key' });
    }
    const log = await reputationLog();
    try {
      const request = parsePagination(url, {
        defaultPageSize: limits.defaultPageSize,
        maxPageSize: limits.maxPageSize,
      });
      return paged({
        request: {
          ...request,
          limit: Math.min(request.limit, limits.maxReputationContributions),
        },
        binding: `reputation-export:${did}`,
        revisionNow: () => revisionValue(reputationRevision),
        createSource: async () =>
          asyncIteratorPageSource(
            (async function* () {
              yield* log.iterateArchiveContributions(did);
            })()
          ),
        render: (contributions, nextCursor) => ({
          archive: encodeReputationArchive({
            format: REPUTATION_ARCHIVE_FORMAT,
            subject: did,
            contributions,
          }),
          nextCursor,
        }),
        isWithinLimit: (body) => {
          const archiveJson = (body as { archive: string }).archive;
          return (
            new TextEncoder().encode(archiveJson).length <=
            limits.maxReputationArchiveBytes
          );
        },
      });
    } catch (error) {
      if (error instanceof PaginationError) {
        return paginationErrorResponse(error);
      }
      throw error;
    }
  }

  // Subject-authorized strict import. Every contribution is independently
  // verified by decodeReputationArchive before the one-write durable merge.
  /** Imports a signed reputation archive through an authenticated envelope. */
  async function reputationImport(
    req: Request,
    body: Uint8Array
  ): Promise<Response> {
    const signer = await verifyRequest(
      'POST',
      new URL(req.url).pathname,
      body,
      headers(req),
      Date.parse(now())
    );
    if (signer instanceof Response) return signer;
    const parsed = safeParseJson(body);
    if (parsed === undefined || parsed === null || typeof parsed !== 'object') {
      return json(400, { error: 'invalid JSON body' });
    }
    const archiveJson = (parsed as { archive?: unknown }).archive;
    if (typeof archiveJson !== 'string') {
      return json(400, { error: 'missing reputation archive' });
    }
    let archive: ReputationArchive;
    try {
      archive = decodeReputationArchive(archiveJson, {
        maxBytes: limits.maxReputationArchiveBytes,
        maxContributions: limits.maxReputationContributions,
        maxFieldBytes: limits.maxFieldBytes,
      });
    } catch (error) {
      if (error instanceof ReputationArchiveLimitError) {
        const mapped = new InputLimitError(error.code, error.limit);
        return inputLimitResponse(mapped);
      }
      return json(400, {
        error:
          error instanceof Error ? error.message : 'invalid reputation archive',
      });
    }
    if (signer !== archive.subject) {
      return json(403, { error: 'only the archive subject may import it' });
    }
    const reps = await reputationLog();
    const finishReputationMutation = beginRevision(reputationRevision);
    let result: Awaited<ReturnType<ReputationLog['ingestArchive']>>;
    try {
      result = await reps.ingestArchive(archive);
    } finally {
      finishReputationMutation();
    }
    return json(200, {
      subject: archive.subject,
      ...result,
    });
  }

  const server: Server = {
    /** Promotes every scheduled public capability whose not-before time is due. */
    async revealDue(): Promise<number> {
      let released = 0;
      try {
        // Finish an interrupted quota commit first: its journal may hold
        // pending reveals that are not in the store yet.
        revealScheduleLoad ??= quotas.ready().then(loadRevealSchedule);
        await revealScheduleLoad;
      } catch (error) {
        // Try the scan again on the next tick.
        revealScheduleLoad = undefined;
        config.onError?.(error, { operation: 'reveal' });
        return 0;
      }
      const nowMs = Date.parse(now());
      for (const [name, at] of [...revealSchedule]) {
        if (at > nowMs) continue;
        try {
          const promoted = await withRepoLock(name, async () => {
            const repo = await getRepo(name);
            if (repo === undefined) {
              revealSchedule.delete(name);
              return 0;
            }
            return repo.store.revealDue(now());
          });
          released += promoted;
          if (promoted > 0) {
            bumpRepoRevision(name);
          }
        } catch (error) {
          config.onError?.(error, { operation: 'reveal', repo: name });
        }
      }
      return released;
    },

    async close(): Promise<void> {
      await cursorRegistry.close();
    },

    /** Handles one HTTP request against the configured server. */
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      const path = url.pathname;
      const emptyBody = new Uint8Array();
      /** Loads a matched POST body before invoking authentication or handlers. */
      const withBody = async (
        handler: (body: Uint8Array) => Promise<Response>
      ): Promise<Response> => {
        const body = await readRequestBody(req);
        if (body instanceof Response) return body;
        const parsed = safeParseJson(body);
        if (parsed !== undefined) {
          try {
            validateLogicalText(parsed, limits.maxFieldBytes);
            if (/^\/repos\/.+\/reveals\/pending$/.test(path)) {
              const pendingObjects = (parsed as { objects?: unknown }).objects;
              if (Array.isArray(pendingObjects)) {
                validateLogicalText(pendingObjects, limits.maxFieldBytes);
              }
            }
          } catch (error) {
            if (error instanceof InputLimitError) {
              return inputLimitResponse(error);
            }
            throw error;
          }
        }
        await quotas.ready();
        return handler(body);
      };
      /** Cancels a body before returning the route's stable malformed-path error. */
      const malformedPath = async (): Promise<Response> => {
        await cancelBody(req.body);
        return json(400, { error: 'malformed path' });
      };

      try {
        try {
          for (const segment of path.split('/')) {
            if (segment.length > 0) {
              // Decode every segment here so malformed escapes retain their
              // stable 400 response. Route matchers validate submitted dynamic
              // values without treating fixed words such as "repos" as input.
              decodeURIComponent(segment);
            }
          }
          for (const [key, value] of url.searchParams) {
            validateLogicalText(key, limits.maxFieldBytes);
            validateLogicalText(value, limits.maxFieldBytes, key);
          }
        } catch (error) {
          if (error instanceof InputLimitError)
            return inputLimitResponse(error);
          if (error instanceof URIError) return malformedPath();
          throw error;
        }

        if (req.method !== 'POST') {
          await cancelBody(req.body);
          // Process-local observability remains available during recovery faults.
          if (path === '/metrics' && req.method === 'GET') return metrics();
          // The version probe also stays up while recovery faults block quotas.
          if (path === '/version' && req.method === 'GET') {
            return json(200, {
              version: serverVersion,
              protocol: PROTOCOL_VERSION,
            });
          }
          await quotas.ready();
        }

        if (path === '/repos' && req.method === 'GET') {
          return listRepos(url);
        }
        if (path === '/reputation/import' && req.method === 'POST') {
          return withBody((body) => reputationImport(req, body));
        }
        const repExportMatch = path.match(/^\/reputation\/(.+)\/export$/);
        if (repExportMatch !== null && req.method === 'GET') {
          const did = safeDecode(repExportMatch[1], limits.maxFieldBytes);
          if (did === undefined) return malformedPath();
          return reputationExport(did, url);
        }
        // GET /reputation/:did — the subject's server-wide profile.
        const repMatch = path.match(/^\/reputation\/(.+)$/);
        if (repMatch !== null && req.method === 'GET') {
          const did = safeDecode(repMatch[1], limits.maxFieldBytes);
          if (did === undefined) {
            return malformedPath();
          }
          return reputationProfile(did);
        }
        if (path === '/repos' && req.method === 'POST') {
          return withBody((body) => createRepo(req, body));
        }
        // DELETE /repos/:name — owner-only. (Suffixed routes below are GET/POST,
        // so this bare-name match never steals a push/land/grants path.)
        const deleteMatch = path.match(/^\/repos\/(.+)$/);
        if (deleteMatch !== null && req.method === 'DELETE') {
          const repoName = safeDecode(deleteMatch[1], limits.maxFieldBytes);
          if (repoName === undefined) {
            return malformedPath();
          }
          return deleteRepo(repoName, req, emptyBody);
        }
        // /repos/:name/policy — read or owner-select the active land policy.
        const policyMatch = path.match(/^\/repos\/(.+)\/policy$/);
        if (policyMatch !== null && req.method === 'GET') {
          const repoName = safeDecode(policyMatch[1], limits.maxFieldBytes);
          if (repoName === undefined) {
            return malformedPath();
          }
          return getPolicy(repoName);
        }
        if (policyMatch !== null && req.method === 'POST') {
          const repoName = safeDecode(policyMatch[1], limits.maxFieldBytes);
          if (repoName === undefined) {
            return malformedPath();
          }
          return withBody((body) => setPolicy(repoName, req, body));
        }
        // /repos/:name/releases and /repos/:name/releases/:tag — immutable
        // signed release metadata. Match detail first so it is not a collection.
        const releaseMatch = path.match(/^\/repos\/(.+)\/releases\/([^/]+)$/);
        if (releaseMatch !== null && req.method === 'GET') {
          const repoName = safeDecode(releaseMatch[1], limits.maxFieldBytes);
          const tag = safeDecode(releaseMatch[2], limits.maxFieldBytes);
          if (repoName === undefined || tag === undefined) {
            return malformedPath();
          }
          return getRelease(repoName, tag);
        }
        const releasesMatch = path.match(/^\/repos\/(.+)\/releases$/);
        if (releasesMatch !== null && req.method === 'GET') {
          const repoName = safeDecode(releasesMatch[1], limits.maxFieldBytes);
          if (repoName === undefined) {
            return malformedPath();
          }
          return listReleases(repoName, url);
        }
        if (releasesMatch !== null && req.method === 'POST') {
          const repoName = safeDecode(releasesMatch[1], limits.maxFieldBytes);
          if (repoName === undefined) {
            return malformedPath();
          }
          return withBody((body) => createRelease(repoName, req, body));
        }
        // /repos/:name/views — list the branches, or create one.
        const viewsMatch = path.match(/^\/repos\/(.+)\/views$/);
        if (viewsMatch !== null && req.method === 'GET') {
          const repoName = safeDecode(viewsMatch[1], limits.maxFieldBytes);
          if (repoName === undefined) {
            return malformedPath();
          }
          return readHeads(repoName, () =>
            listViews(repoName, url, req.signal)
          );
        }
        if (viewsMatch !== null && req.method === 'POST') {
          const repoName = safeDecode(viewsMatch[1], limits.maxFieldBytes);
          if (repoName === undefined) {
            return malformedPath();
          }
          return withBody((body) => createView(repoName, req, body));
        }
        // /repos/:name/views/:view  and  /repos/:name/pull
        // Names can contain '/' (e.g. "acme/web"); split on the fixed suffixes.
        const viewMatch = path.match(/^\/repos\/(.+)\/views\/([^/]+)$/);
        if (viewMatch !== null && req.method === 'GET') {
          const repoName = safeDecode(viewMatch[1], limits.maxFieldBytes);
          const viewName = safeDecode(viewMatch[2], limits.maxFieldBytes);
          if (repoName === undefined || viewName === undefined) {
            return malformedPath();
          }
          return readHeads(repoName, () =>
            getView(repoName, viewName, url, req.signal)
          );
        }
        const pullMatch = path.match(/^\/repos\/(.+)\/pull$/);
        if (pullMatch !== null && req.method === 'GET') {
          const repoName = safeDecode(pullMatch[1], limits.maxFieldBytes);
          if (repoName === undefined) {
            return malformedPath();
          }
          const views = url.searchParams.getAll('view');
          if (views.length > 1) {
            return paginationErrorResponse(
              new PaginationError('invalid_pagination')
            );
          }
          return readHeads(repoName, () =>
            pull(repoName, views[0] ?? 'main', url, req.signal)
          );
        }
        const bootstrapHeadMatch = path.match(
          /^\/repos\/(.+)\/heads\/bootstrap$/
        );
        if (bootstrapHeadMatch !== null && req.method === 'POST') {
          const repoName = safeDecode(
            bootstrapHeadMatch[1],
            limits.maxFieldBytes
          );
          if (repoName === undefined) {
            return malformedPath();
          }
          return withBody((body) => bootstrapHead(repoName, req, body));
        }
        // Timed public capabilities: owner schedules one for the current
        // ciphertext, or manually triggers a due reveal for one plaintext id.
        const pendingRevealsMatch = path.match(
          /^\/repos\/(.+)\/reveals\/pending$/
        );
        if (pendingRevealsMatch !== null && req.method === 'POST') {
          const repoName = safeDecode(
            pendingRevealsMatch[1],
            limits.maxFieldBytes
          );
          if (repoName === undefined) {
            return malformedPath();
          }
          return withBody((body) => pendingReveals(repoName, req, body));
        }
        const revealMatch = path.match(/^\/repos\/(.+)\/reveals\/([^/]+)$/);
        if (revealMatch !== null && req.method === 'POST') {
          const repoName = safeDecode(revealMatch[1], limits.maxFieldBytes);
          const plaintextId = safeDecode(revealMatch[2], limits.maxFieldBytes);
          if (repoName === undefined || plaintextId === undefined) {
            return malformedPath();
          }
          return withBody((body) => reveal(repoName, plaintextId, req, body));
        }
        const revealsMatch = path.match(/^\/repos\/(.+)\/reveals$/);
        if (revealsMatch !== null && req.method === 'POST') {
          const repoName = safeDecode(revealsMatch[1], limits.maxFieldBytes);
          if (repoName === undefined) {
            return malformedPath();
          }
          return withBody((body) => scheduleReveal(repoName, req, body));
        }
        // Single-segment actions preserve existing routes for names containing '/'.
        const reviewMatch = path.match(
          /^\/repos\/(.+)\/(reviewers|reviewer-revocations|vetoes|veto-withdrawals)$/
        );
        if (reviewMatch !== null) {
          const repoName = safeDecode(reviewMatch[1], limits.maxFieldBytes);
          if (repoName === undefined) return malformedPath();
          const action = reviewMatch[2];
          if (req.method === 'POST')
            return withBody((body) => reviewWrite(repoName, action, req, body));
          if (
            req.method === 'GET' &&
            (action === 'reviewers' || action === 'vetoes')
          )
            return reviewRead(repoName, action, url);
        }
        // push / land: POST /repos/:name/push and POST /repos/:name/land
        // Match before the generic catch-all; names can contain '/'.
        const pushMatch = path.match(/^\/repos\/(.+)\/push$/);
        if (pushMatch !== null && req.method === 'POST') {
          const repoName = safeDecode(pushMatch[1], limits.maxFieldBytes);
          if (repoName === undefined) {
            return malformedPath();
          }
          return withBody((body) => push(repoName, req, body));
        }
        const landMatch = path.match(/^\/repos\/(.+)\/land$/);
        if (landMatch !== null && req.method === 'POST') {
          const repoName = safeDecode(landMatch[1], limits.maxFieldBytes);
          if (repoName === undefined) {
            return malformedPath();
          }
          return withBody((body) => land(repoName, req, body));
        }
        const contributions = path.match(/^\/repos\/(.+)\/contributions$/);
        if (contributions !== null && req.method === 'GET') {
          const name = safeDecode(contributions[1], limits.maxFieldBytes);
          return name === undefined
            ? malformedPath()
            : listContributions(name, url);
        }
        // grants / budget / revoke: GET /repos/:name/grants/:agent/budget,
        // GET+POST /repos/:name/grants, and POST /repos/:name/revoke
        const grantBudgetMatch = path.match(
          /^\/repos\/(.+)\/grants\/([^/]+)\/budget$/
        );
        if (grantBudgetMatch !== null && req.method === 'GET') {
          const repoName = safeDecode(
            grantBudgetMatch[1],
            limits.maxFieldBytes
          );
          const agentDid = safeDecode(
            grantBudgetMatch[2],
            limits.maxFieldBytes
          );
          if (repoName === undefined || agentDid === undefined) {
            return malformedPath();
          }
          const response = await getGrantBudget(repoName, agentDid, req, url);
          response.headers.set('cache-control', 'no-store');
          return response;
        }
        const grantsMatch = path.match(/^\/repos\/(.+)\/grants$/);
        if (grantsMatch !== null && req.method === 'POST') {
          const repoName = safeDecode(grantsMatch[1], limits.maxFieldBytes);
          if (repoName === undefined) {
            return malformedPath();
          }
          return withBody((body) => grant(repoName, req, body));
        }
        if (grantsMatch !== null && req.method === 'GET') {
          const repoName = safeDecode(grantsMatch[1], limits.maxFieldBytes);
          if (repoName === undefined) {
            return malformedPath();
          }
          return listGrants(repoName, url);
        }
        const revokeMatch = path.match(/^\/repos\/(.+)\/revoke$/);
        if (revokeMatch !== null && req.method === 'POST') {
          const repoName = safeDecode(revokeMatch[1], limits.maxFieldBytes);
          if (repoName === undefined) {
            return malformedPath();
          }
          return withBody((body) => revoke(repoName, req, body));
        }
        await cancelBody(req.body);
        return json(404, { error: 'not found' });
      } catch (error) {
        if (error instanceof InputLimitError) {
          return inputLimitResponse(error);
        }
        throw error;
      }
    },
  };
  /** Adds the protocol and server version headers to every outgoing response. */
  const withWireHeaders = (response: Response): Response => {
    response.headers.set(PROTOCOL_HEADER, String(PROTOCOL_VERSION));
    response.headers.set(SERVER_VERSION_HEADER, serverVersion);
    return response;
  };
  /**
   * Builds the 426 for a request whose x-thaddeus-protocol header is present
   * but not the exact protocol this server speaks. It is sent before routing so
   * a mismatched client gets a clear upgrade message instead of a signature or
   * body error.
   */
  const protocolMismatch = (clientProtocol: string): Response =>
    json(426, {
      error: `protocol mismatch: this server speaks protocol ${PROTOCOL_VERSION} (thaddeus ${serverVersion}) and the client sent ${clientProtocol}. Install a thaddeus CLI that speaks protocol ${PROTOCOL_VERSION}.`,
      serverProtocol: PROTOCOL_VERSION,
      clientProtocol,
    });
  /** Routes one request and turns quota failures into their stable responses. */
  const handleRequest = async (req: Request): Promise<Response> => {
    try {
      return await server.fetch(req);
    } catch (error) {
      if (error instanceof LandEffectsError)
        return ledgerErrorResponse(error.cause);
      if (error instanceof ServedHeadUnavailable) {
        return json(503, { error: 'served head unavailable' });
      }
      if (!(error instanceof QuotaError)) throw error;
      quotas.outcomes[error.code]++;
      const status =
        error.code === 'repository_exists'
          ? 409
          : error.code === 'repository_not_found'
            ? 404
            : error.code === 'quota_storage_unavailable'
              ? 503
              : error.code.endsWith('rate_limited')
                ? 429
                : error.code === 'quota_batch_too_large'
                  ? 413
                  : 403;
      const quota = QUOTA_OF_CODE[error.code];
      return new Response(
        JSON.stringify({
          error: error.code,
          code: error.code,
          ...(quota === undefined
            ? {}
            : { quota, limit: quotas.limits[quota] }),
        }),
        {
          status,
          headers: {
            'content-type': 'application/json',
            'cache-control': 'no-store',
            ...(error.retryAfter === undefined
              ? {}
              : { 'retry-after': String(error.retryAfter) }),
          },
        }
      );
    }
  };
  return {
    ...server,
    async fetch(req: Request): Promise<Response> {
      // Compare synchronously: awaiting before routing would let a streamed
      // body start flowing before the handlers decide whether to read it.
      const clientProtocol = req.headers.get(PROTOCOL_HEADER);
      if (
        clientProtocol !== null &&
        clientProtocol !== String(PROTOCOL_VERSION)
      ) {
        await cancelBody(req.body);
        return withWireHeaders(protocolMismatch(clientProtocol));
      }
      return withWireHeaders(await handleRequest(req));
    },
  };
}
