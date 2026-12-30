import {
  type Backend,
  decodeRecord,
  DEFAULT_REPLAY_NONCE_CAPACITY,
  encodeRecord,
  hasConditionalWrites,
  MAX_REPLAY_NONCE_CAPACITY,
  type ReplayNonceBackend,
} from '@thaddeus.run/store';

import {
  assertDid,
  base64url,
  byCodeUnit,
  deepFreeze,
  digest,
  randomId,
  serviceSigningBytes,
} from './codec';
import { AuthorityError, type AuthorityErrorCode } from './errors';
import {
  assertCheckResult,
  assertRecordId,
  type Candidate,
  canonicalCandidate,
  type CheckResult,
  evidenceBytes,
  evidenceId,
  type EvidenceRecord,
  type EvidenceVersion,
  MAX_EVIDENCE,
  MAX_VETO_REASON,
  type UnsignedEvidence,
  verifyEvidenceRecord,
  type VetoRecord,
  type VetoState,
} from './evidence';
import {
  type ActorClaim,
  headBytes,
  type HeadContent,
  headId,
  type RequestedBy,
  type ServiceHeadRecord,
  type ServiceHeadRecordV1,
  type ServiceHeadRecordV2,
  verifyActorClaim,
  verifyHeadRecord,
} from './head';
import { Locks } from './lock';
import {
  canonicalPolicyBody,
  landingRule,
  memberOf,
  type PolicyBody,
  type PolicyChange,
  policyChangeBody,
  type ReviewContext,
  reviewRequirement,
  type ReviewRequirement,
  type TenantPolicy,
} from './policy';
import {
  type Action,
  ACTION_DOMAIN,
  actionBody,
  canonicalAction,
  checkProofSignature,
  deliveryReceiptBytes,
  ISSUE_DOMAIN,
  issueBody,
  type IssueRequest,
  POLICY_DOMAIN,
  type Proof,
  REVOKE_DOMAIN,
  revokeBody,
  type RevokeRequest,
} from './proof';
import { grantLimits, policyAudit, type PolicyAudit } from './roles';
import {
  assertKind,
  assertName,
  assertPath,
  assertScope,
  assertTenant,
  canonicalGrants,
  type Grant,
  grantsCover,
  grantsSubsume,
  patternCovers,
  type PrincipalKind,
  reaches,
  type Scope,
  type SymbolScope,
} from './scope';
import {
  type CredentialClaims,
  decodeCredential,
  decodeTicket,
  encodeCredential,
  encodeTicket,
  type ServiceSigner,
} from './token';

// A proof's timestamp must be within this distance of the authority's clock,
// the same window the shipped server allows for signed requests.
export const PROOF_SKEW_MS: number = 5 * 60 * 1000;

// How far apart two of the service's own processes' clocks may be. A DID
// revocation also revokes credentials issued up to this long after it, so a
// process whose clock runs ahead cannot issue one that slips past it.
export const CLOCK_SKEW_MS = 1000;

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

export interface TtlRule {
  readonly defaultMs: number;
  readonly maxMs: number;
}

// Agents and workers get short-lived credentials; humans get sessions that
// last a working day at most. A host may lower these, never raise them.
export const DEFAULT_TTL: Readonly<Record<PrincipalKind, TtlRule>> = deepFreeze(
  {
    human: { defaultMs: 8 * HOUR, maxMs: 12 * HOUR },
    agent: { defaultMs: 15 * MINUTE, maxMs: HOUR },
    worker: { defaultMs: 15 * MINUTE, maxMs: HOUR },
  }
);

export interface AuthorityOptions {
  // Durable state. The nonce capability makes replay protection survive a
  // restart; MemoryBackend and FileBackend both provide it.
  readonly backend: Backend & ReplayNonceBackend;
  // The service's signing identity for credentials, tickets and head records.
  readonly signer: ServiceSigner;
  readonly now?: () => number;
  readonly ttl?: Partial<Record<PrincipalKind, TtlRule>>;
  readonly proofSkewMs?: number;
  readonly nonceCapacity?: number;
  // How far apart the clocks of the processes sharing this backend may be,
  // at most just under half of `proofSkewMs`. Defaults to CLOCK_SKEW_MS, or
  // that most when it is smaller.
  readonly clockSkewMs?: number;
}

export type AuditEvent =
  | 'tenant.create'
  | 'policy.change'
  | 'credential.issue'
  | 'credential.revoke'
  | 'authorize'
  | 'plaintext.read'
  | 'plaintext.write'
  | 'ticket.queue'
  | 'ticket.redeem'
  | 'worker.secret'
  | 'history.advance'
  | 'history.land'
  | 'evidence.record'
  | 'veto.record'
  | 'veto.withdraw';

// One audit entry. The service writes these itself; they record what it did
// and for whom, and they are never signatures by the people they name.
export interface AuditRecord {
  readonly id: string;
  readonly at: number;
  readonly tenant: string;
  readonly event: AuditEvent;
  readonly outcome: 'allow' | 'deny';
  readonly actor?: string;
  readonly principal?: string;
  readonly subject?: string;
  readonly kind?: PrincipalKind;
  readonly credential?: string;
  readonly scope?: Scope;
  readonly repo?: string;
  readonly paths?: readonly string[];
  // The patterns the request left out of `paths`, when it left any out.
  readonly except?: readonly string[];
  readonly symbols?: SymbolScope;
  readonly code?: AuthorityErrorCode;
  readonly detail?: string;
  // For landings and advances: the gate state the decision was made under.
  readonly gates?: GatePositions;
  readonly policy?: PolicyAudit;
}

/**
 * Where a landing or advance had read the records that can refuse it: the
 * tenant's policy version, how many revocations the tenant's log held, and
 * how many entries the view's veto log held. A gate change written at or
 * after these positions came after the decision.
 */
export interface GatePositions {
  readonly policy: number;
  readonly revocations: number;
  readonly vetoes: number;
}

export interface Issued {
  readonly token: string;
  readonly claims: CredentialClaims;
}

export interface AdvanceInput {
  readonly view: string;
  // The version the caller saw, or null to create the view's first record.
  readonly expectedVersion: number | null;
  readonly revision: string;
  // Every file path the revision changes against the view's current
  // revision, from the host's own diff. Each must be inside the
  // authorization's paths, and the record names them.
  readonly changedPaths: readonly string[];
  readonly actorClaims?: readonly ActorClaim[];
}

/** Current gates for the caller as prospective integrator. A read never reserves an attempt. */
export interface LandingStatus {
  readonly policyVersion: number;
  readonly review?: ReviewRequirement;
  readonly requiredApprovals: number;
  readonly approvals: number;
  /** A qualifying independent human approved this exact candidate. */
  readonly humanApproved: boolean;
  readonly checks: readonly {
    readonly name: string;
    readonly outcome: 'pending' | 'pass' | 'fail';
    readonly run: number;
  }[];
  readonly escalation: 'human_review' | 'attempt_limit' | 'veto' | null;
  readonly evidence: readonly string[];
}

export interface LandInput {
  // A coordinator acts only under the policy that opted into automation.
  readonly expectedPolicyVersion?: number;
  readonly view: string;
  // The caller's identifier for this landing, unique per principal and view.
  // A retry with the same attempt never lands twice: once the attempt has
  // landed, every retry of the same request gets that record back.
  readonly attempt: string;
  // The id of the head record the candidate was built on, or null to create
  // the view's first record. The landing happens only if this is still the
  // view's head.
  readonly base: string | null;
  readonly revision: string;
  // Every file path the revision changes against the base, from the host's
  // own diff. Each must be inside the authorization's paths.
  readonly changedPaths: readonly string[];
  // The ids of the approvals and check results the landing cites. Each must
  // be recorded for this exact candidate under the current policy version.
  readonly evidence?: readonly string[];
  readonly actorClaims?: readonly ActorClaim[];
}

// Where a landing attempt reserved its version. It is written with a
// conditional write before the head record is created, so one attempt can
// only ever be landing at one version.
interface AttemptRecord {
  readonly v: 1;
  readonly attempt: string;
  readonly principal: string;
  readonly version: number;
}

interface VetoCondition {
  readonly base: string | null;
  readonly policyVersion: number;
}

// One stored veto and, once withdrawn, when.
interface VetoEntry {
  readonly veto: VetoRecord;
  withdrawnAt: number | null;
  // Last policy checked for uninterrupted veto authority. Null means lapsed.
  checkedThrough?: number | null;
}

// A view's vetoes as this process has read them: every veto by id, and the
// sequence of the next veto log entry to read.
interface ViewVetoes {
  readonly entries: Map<string, VetoEntry>;
  next: number;
}

// One entry of a view's veto log. The log is the record of vetoes and
// withdrawals; the copies under `authority/veto/` are for older releases.
type VetoLogEntry =
  | {
      readonly v: 1;
      readonly seq: number;
      readonly kind: 'veto';
      readonly veto: VetoRecord;
    }
  | {
      readonly v: 1;
      readonly seq: number;
      readonly kind: 'withdrawn';
      readonly id: string;
      readonly at: number;
      readonly requestedBy: RequestedBy;
    };

// One entry of a tenant's revocation log. Its fields are the ones older
// releases read from any record under `authority/revocation/`, so they see
// these revocations too; `through` is new (see CLOCK_SKEW_MS).
interface RevocationEntry {
  readonly tenant: string;
  readonly seq: number;
  readonly credential?: string;
  readonly did?: string;
  readonly at: number;
  readonly through?: number;
  readonly by: string;
}

// The most entries one append reads past before giving up, and the most
// times a landing starts over because a gate changed under it.
const APPEND_TRIES = 32;
const GATE_ROUNDS = 8;

// The parts of a credential that revocation is matched against.
type Revocable = Pick<
  CredentialClaims,
  'id' | 'tenant' | 'subject' | 'principal' | 'issuedAt'
>;

const ATTEMPT_MAX = 256;
const VETO_ID = /^[0-9a-f]{32}$/;

/** Throws unless `attempt` is a usable landing attempt identifier. */
function assertAttempt(attempt: unknown): asserts attempt is string {
  try {
    assertName('attempt', attempt);
  } catch {
    throw new AuthorityError(
      'malformed',
      `attempt must be 1-${ATTEMPT_MAX} characters with no control characters`
    );
  }
}

// What a landing asked for, as one string: a retry of an attempt must ask
// for exactly the same thing to get the landed record back.
function landingRequest(
  view: string,
  base: string | null,
  revision: string,
  paths: readonly string[],
  evidence: readonly string[]
): string {
  return digest(
    'thaddeus.authority.landing.v1',
    JSON.stringify([view, base, revision, paths, evidence])
  );
}

// Who asked, as a record names it, from the credential that authorized it.
function requestedBy(claims: CredentialClaims): RequestedBy {
  return {
    principal: claims.principal,
    subject: claims.subject,
    kind: claims.kind,
    credential: claims.id,
  };
}

// The credential that recorded evidence or a veto, for revocation checks.
function recorderOf(record: EvidenceRecord | VetoRecord): Revocable {
  return {
    id: record.requestedBy.credential,
    tenant: record.tenant,
    subject: record.requestedBy.subject,
    principal: record.requestedBy.principal,
    issuedAt: record.credentialIssuedAt,
  };
}

// The actor claims for a record, each checked against its exact content and
// copied, so freezing the record leaves the caller's objects alone.
function checkedClaims(
  content: HeadContent,
  given: readonly ActorClaim[] = []
): ActorClaim[] {
  for (const claim of given) {
    if (!verifyActorClaim(content, claim)) {
      throw new AuthorityError(
        'invalid_claim',
        'an actor claim does not sign this exact advancement'
      );
    }
  }
  return given.map(({ did, signature }) => ({ did, signature }));
}

// A retry of an attempt that already landed gets its record back, but only
// for exactly the request that landed.
function retried(
  landed: ServiceHeadRecordV2,
  request: string
): ServiceHeadRecordV2 {
  const asked = landingRequest(
    landed.view,
    landed.previous,
    landed.revision,
    landed.paths,
    landed.evidence
  );
  if (asked !== request) {
    throw new AuthorityError(
      'attempt_reused',
      `attempt ${landed.attempt} already landed ${landed.view} version ${landed.version} with other content`
    );
  }
  return landed;
}

// A pattern excluded in full blocks nothing. A partial exclusion still
// requires authority over the rest of the pattern.
function coversVeto(
  grants: readonly Grant[],
  scope: Scope,
  veto: VetoRecord
): boolean {
  return veto.paths.every(
    (path) =>
      veto.except.some((excluded) => patternCovers(excluded, path)) ||
      grantsCover(grants, veto.repo, scope, path, veto.except)
  );
}

// A retry of a veto whose id is already logged gets that veto back, but
// only when it asks for the same veto: same principal, paths and reason.
function sameVeto(
  stored: VetoRecord,
  claims: CredentialClaims,
  action: Action,
  reason: string
): VetoRecord {
  const same =
    stored.requestedBy.principal === claims.principal &&
    stored.reason === reason &&
    JSON.stringify(stored.paths) === JSON.stringify(action.paths) &&
    JSON.stringify(stored.except) === JSON.stringify(action.except ?? []);
  if (!same) {
    throw new AuthorityError(
      'attempt_reused',
      `veto ${stored.id} was already recorded with other content`
    );
  }
  return stored;
}

interface Internals {
  readonly authority: Authority;
  readonly claims: CredentialClaims;
  readonly token: string;
  // The canonical action the authority checked. Gates read scope, repository
  // and paths from here, never from the public object.
  readonly action: Action;
}

// Authorizations are only real if this module made them. Gates look an
// authorization up here, so a hand-built object with the same fields is
// refused.
const genuine = new WeakMap<Authorization, Internals>();

// A queued action and its audit trail carry the same limits as the proof.
function restrictions(action: Action): Pick<Action, 'except' | 'symbols'> {
  return {
    ...(action.except === undefined ? {} : { except: action.except }),
    ...(action.symbols === undefined ? {} : { symbols: action.symbols }),
  };
}

type AuditBase = Omit<AuditRecord, 'id' | 'at' | 'outcome'>;
type AuditWriter = (record: Omit<AuditRecord, 'id' | 'at'>) => Promise<void>;
const auditors = new WeakMap<Authority, AuditWriter>();

/** @internal Writes one audit record through `authority`, for package gates. */
export function writeAudit(
  authority: Authority,
  record: Omit<AuditRecord, 'id' | 'at'>
): Promise<void> {
  const write = auditors.get(authority);
  if (write === undefined) throw new TypeError('not an authority');
  return write(record);
}

/**
 * Proof that one request passed the authority: a holder used a live
 * credential for `scope` over `paths` in `repo`, less the patterns in
 * `except`. Gates such as key custody and head advancement re-check it at
 * the moment they act.
 */
export class Authorization {
  readonly tenant: string;
  readonly repo: string;
  readonly scope: Scope;
  readonly paths: readonly string[];
  // The patterns the request left out of `paths`. Empty when it left out
  // none.
  readonly except: readonly string[];
  readonly symbols: SymbolScope | undefined;
  readonly principal: string;
  readonly subject: string;
  readonly kind: PrincipalKind;
  readonly credential: string;
  readonly expiresAt: number;
  readonly policyVersion: number;
  // Set when the authorization came from redeeming a queued ticket.
  readonly ticket: string | null;

  /** @internal Only `Authority` constructs these. */
  constructor(
    claims: CredentialClaims,
    action: Action,
    policyVersion: number,
    ticket: string | null
  ) {
    this.tenant = claims.tenant;
    this.repo = action.repo;
    this.scope = action.scope;
    this.paths = Object.freeze([...action.paths]);
    this.except = Object.freeze([...(action.except ?? [])]);
    this.symbols = deepFreeze(action.symbols);
    this.principal = claims.principal;
    this.subject = claims.subject;
    this.kind = claims.kind;
    this.credential = claims.id;
    this.expiresAt = claims.expiresAt;
    this.policyVersion = policyVersion;
    this.ticket = ticket;
    // Gates read these fields, so they must not change after the check that
    // produced them, not even through a cast.
    Object.freeze(this);
  }

  /**
   * True when this authorization reaches `path`. Hosts filter listings,
   * search hits, logs and subscription events through this.
   */
  allows(path: string): boolean {
    return this.symbols === undefined && reaches(this.paths, this.except, path);
  }

  /** For the service after resolving the id in its own semantic model. */
  allowsSymbol(path: string, id: string): boolean {
    return (
      reaches(this.paths, this.except, path) &&
      (this.symbols === undefined || this.symbols.ids.includes(id))
    );
  }

  /**
   * True when this authorization is over the whole repository: every path,
   * with nothing left out. Steps that act on a repository as a whole need
   * this.
   */
  get whole(): boolean {
    return (
      this.symbols === undefined &&
      this.paths.includes('**') &&
      this.except.length === 0
    );
  }
}

/** @internal The state behind a genuine authorization, for package gates. */
export function internalsOf(authorization: unknown): Internals {
  const internals =
    authorization instanceof Authorization
      ? genuine.get(authorization)
      : undefined;
  if (internals === undefined) {
    throw new AuthorityError(
      'bad_credential',
      'not an authorization this authority issued'
    );
  }
  return internals;
}

interface StoredPolicy extends TenantPolicy {
  readonly auditId?: string;
  readonly reviewMembers?: TenantPolicy['members'];
  readonly roleMembers?: TenantPolicy['members'];
}

function storedPolicy(policy: TenantPolicy, auditId: string): StoredPolicy {
  // An older authority must not integrate while ignoring a semantic gate.
  if (
    policy.landing?.some((rule) => rule.semanticReview !== undefined) === true
  )
    return { ...policy, auditId, members: [], reviewMembers: policy.members };
  // A reader unaware of roles would miss their exclusions or let a
  // re-grant revive an old credential. Hide members from such readers.
  if (
    policy.teams !== undefined ||
    policy.limits !== undefined ||
    policy.members.some((m) => m.roles !== undefined)
  )
    return { ...policy, auditId, members: [], roleMembers: policy.members };
  // Workers predating symbol grants see no paths to authorize, while
  // keeping exclusions in force.
  return {
    ...policy,
    auditId,
    members: policy.members.map((member) => ({
      ...member,
      grants: member.grants.map((grant) =>
        grant.symbols === undefined
          ? grant
          : { ...grant, paths: [], symbolPaths: grant.paths }
      ),
    })),
  };
}

// Recovery can finish only immutable workspace records. Never accept a
// caller-selected storage key outside the tenant's repository.
function workspaceRecord(tenant: string, key: string, repo?: string): boolean {
  const match =
    /^trusted\/([^/]+)\/([0-9a-f]{64})\/(?:workspace\/[0-9a-f]{32}\/(?:meta|(?:journal|members|checkpoint|proposal)\/\d{12})|bisect\/[0-9a-f]{64})$/.exec(
      key
    );
  return (
    match !== null &&
    match[1] === tenant &&
    (repo === undefined || match[2] === digest('thaddeus.migrate.name', repo))
  );
}

// Backend layout. Tenants are slugs; repositories, views and DIDs are hashed
// so any name fits in a key.
const POLICY_PREFIX = 'authority/policy/';
const REVOCATION_PREFIX = 'authority/revocation/';
const pad = (n: number, width: number): string =>
  String(n).padStart(width, '0');
const policyKey = (tenant: string, version: number): string =>
  `${POLICY_PREFIX}${tenant}/${pad(version, 12)}`;
const nameKey = (name: string): string =>
  digest('thaddeus.authority.name', name);
const viewPath = (tenant: string, repo: string, view: string): string =>
  `${tenant}/${nameKey(repo)}/${nameKey(view)}/`;
const headPrefix = (tenant: string, repo: string, view: string): string =>
  `authority/head/${viewPath(tenant, repo, view)}`;
const vetoPrefix = (tenant: string, repo: string, view: string): string =>
  `authority/veto/${viewPath(tenant, repo, view)}`;
const vetoLogKey = (
  tenant: string,
  repo: string,
  view: string,
  seq: number
): string => `authority/vetolog/${viewPath(tenant, repo, view)}${pad(seq, 12)}`;
const revocationLogKey = (tenant: string, seq: number): string =>
  `${REVOCATION_PREFIX}${tenant}/log/${pad(seq, 12)}`;
const REVOCATION_LOG_KEY = /^([^/]+)\/log\/(\d{12})$/;
const attemptKey = (
  tenant: string,
  repo: string,
  view: string,
  principal: string,
  attempt: string
): string =>
  `authority/attempt/${viewPath(tenant, repo, view)}${digest(
    'thaddeus.authority.attempt',
    JSON.stringify([principal, attempt])
  )}`;
// Consecutive, immutable receipts let a worker retry an old run and let
// land check for its successor in the same publication order as the head.
function checkPrefix(
  { tenant, repo }: { tenant: string; repo: string },
  proposal: string,
  policyVersion: number,
  name: string
): string {
  return `authority/check/${tenant}/${digest(
    'thaddeus.authority.check.v1',
    JSON.stringify([repo, proposal, policyVersion, name])
  )}/`;
}

const evidenceKey = (tenant: string, id: string): string =>
  `authority/evidence/${tenant}/${id}`;

/**
 * The trusted service's authority over one backend. It keeps every tenant's
 * policy, issues holder-bound credentials, checks each use against the policy
 * of that moment, and advances shared history under policy.
 *
 * Several processes may open authorities over one backend whose conditional
 * writes are `shared` (THA-68). Policy versions, revocations, vetoes and head
 * records are sequential logs written with atomic creates; before deciding,
 * an authority reads its tenant's logs forward from what it has cached, so a
 * change another process acknowledged is seen by the next decision. Its
 * caches only save reads. Gate changes and heads compete for the same
 * tenant's next publication slot. Any writer can finish a winning write
 * after a crash, before it takes the next slot.
 */
export class Authority {
  readonly did: string;
  readonly #backend: Backend & ReplayNonceBackend;
  readonly #signer: ServiceSigner;
  readonly #now: () => number;
  readonly #ttl: Readonly<Record<PrincipalKind, TtlRule>>;
  readonly #skew: number;
  readonly #clockSkew: number;
  readonly #capacity: number;
  readonly #instance = randomId().slice(0, 8);
  readonly #policies = new Map<string, TenantPolicy>();
  readonly #revokedCredentials = new Set<string>();
  // `${tenant}\n${did}` to the latest time through which credentials issued
  // to or through that DID are revoked.
  readonly #revokedDids = new Map<string, number>();
  // Per tenant, the sequence of the next revocation log entry to read.
  readonly #revocationNext = new Map<string, number>();
  // Per tenant, the read of its logs that is running and the one queued to
  // start after it, so concurrent callers share reads (see #syncTenant).
  readonly #syncs = new Map<
    string,
    { running: Promise<void>; next?: Promise<void> }
  >();
  readonly #heads = new Map<string, ServiceHeadRecord | null>();
  // Every veto of a view by its id, loaded on first use like the heads.
  readonly #vetoes = new Map<string, ViewVetoes>();
  readonly #locks = new Locks();
  readonly #published = new Map<string, number>();
  #auditSeq = 0;

  private constructor(options: AuthorityOptions) {
    assertDid('signer', options.signer.did);
    if (
      typeof options.backend.consumeNonce !== 'function' ||
      typeof options.backend.putIfAbsent !== 'function'
    ) {
      throw new TypeError(
        'the authority needs a backend with durable replay nonces and atomic create'
      );
    }
    const ttl: Record<PrincipalKind, TtlRule> = { ...DEFAULT_TTL };
    for (const [kind, rule] of Object.entries(options.ttl ?? {})) {
      assertKind(kind);
      const ceiling = DEFAULT_TTL[kind];
      if (
        rule === undefined ||
        !Number.isSafeInteger(rule.maxMs) ||
        !Number.isSafeInteger(rule.defaultMs) ||
        rule.defaultMs < 1 ||
        rule.defaultMs > rule.maxMs ||
        rule.maxMs > ceiling.maxMs
      ) {
        throw new RangeError(
          `${kind} ttl must satisfy 1 <= default <= max <= ${ceiling.maxMs}`
        );
      }
      ttl[kind] = Object.freeze({
        defaultMs: rule.defaultMs,
        maxMs: rule.maxMs,
      });
    }
    const skew = options.proofSkewMs ?? PROOF_SKEW_MS;
    if (!Number.isSafeInteger(skew) || skew < 1 || skew > PROOF_SKEW_MS) {
      throw new RangeError(`proofSkewMs must be 1..${PROOF_SKEW_MS}`);
    }
    // A credential issued after a DID revocation is dated just past it, so
    // up to twice this plus 1 ms ahead of the slowest process's clock, and
    // it must still not count as from the future.
    const maxClockSkew = Math.floor((skew - 1) / 2);
    const clockSkew =
      options.clockSkewMs ?? Math.min(CLOCK_SKEW_MS, maxClockSkew);
    if (
      !Number.isSafeInteger(clockSkew) ||
      clockSkew < 0 ||
      clockSkew > maxClockSkew
    ) {
      throw new RangeError(`clockSkewMs must be 0..${maxClockSkew}`);
    }
    const capacity = options.nonceCapacity ?? DEFAULT_REPLAY_NONCE_CAPACITY;
    if (
      !Number.isSafeInteger(capacity) ||
      capacity < 1 ||
      capacity > MAX_REPLAY_NONCE_CAPACITY
    ) {
      throw new RangeError(
        `nonceCapacity must be 1..${MAX_REPLAY_NONCE_CAPACITY}`
      );
    }
    this.did = options.signer.did;
    this.#backend = options.backend;
    this.#signer = options.signer;
    this.#now = options.now ?? Date.now;
    this.#ttl = ttl;
    this.#skew = skew;
    this.#clockSkew = clockSkew;
    this.#capacity = capacity;
    auditors.set(this, (record) => this.#audit(record));
  }

  /** Opens the authority, loading every tenant's policy and revocations. */
  static async open(options: AuthorityOptions): Promise<Authority> {
    const authority = new Authority(options);
    await authority.#load();
    return authority;
  }

  async #load(): Promise<void> {
    // Only the last publication in a tenant can be unfinished.
    for (const key of await this.#backend.list('authority/publication/')) {
      const [, , tenant, seq] = key.split('/');
      assertTenant(tenant);
      if (!/^\d{12}$/.test(seq))
        throw new AuthorityError(
          'invalid_claim',
          'invalid publication sequence'
        );
      this.#published.set(
        tenant,
        Math.max(this.#published.get(tenant) ?? 0, Number(seq))
      );
    }
    for (const tenant of this.#published.keys())
      await this.#nextPublication(tenant);
    const latest = new Map<string, string>();
    for (const key of await this.#backend.list(POLICY_PREFIX)) {
      const tenant = key.slice(POLICY_PREFIX.length).split('/')[0] ?? '';
      const current = latest.get(tenant);
      if (current === undefined || key > current) latest.set(tenant, key);
    }
    for (const key of latest.values()) {
      const policy = await this.#readPolicy(key);
      if (policy !== undefined) {
        this.#policies.set(policy.tenant, deepFreeze(policy));
      }
    }
    // Revocations from before THA-68 and the log entries since, together.
    // Each tenant's log is then read forward from past its last entry.
    for (const key of await this.#backend.list(REVOCATION_PREFIX)) {
      const record = await this.#read<RevocationEntry>(key);
      if (record === undefined) continue;
      const logged = REVOCATION_LOG_KEY.exec(
        key.slice(REVOCATION_PREFIX.length)
      );
      // A log entry is checked against its key here as it is when read
      // forward, so a process that opens later decides as a running one.
      if (
        logged !== null &&
        (record.tenant !== logged[1] || record.seq !== Number(logged[2]))
      ) {
        throw new AuthorityError(
          'invalid_claim',
          `the revocation stored as ${key} is not that entry`
        );
      }
      this.#applyRevocation(record);
      if (logged !== null) {
        const [, tenant = '', seq = '0'] = logged;
        const next = Number(seq) + 1;
        if (next > (this.#revocationNext.get(tenant) ?? 0)) {
          this.#revocationNext.set(tenant, next);
        }
      }
    }
  }

  // Restore the paths only alongside a validated symbol restriction.
  async #readPolicy(key: string): Promise<TenantPolicy | undefined> {
    const stored = await this.#readStoredPolicy(key);
    if (stored === undefined) return undefined;
    const { auditId: _, ...policy } = stored;
    return policy;
  }

  async #readStoredPolicy(key: string): Promise<StoredPolicy | undefined> {
    const stored = await this.#read<StoredPolicy>(key);
    if (stored === undefined) return undefined;
    const { reviewMembers, roleMembers, ...policy } = stored;
    const members = reviewMembers ?? roleMembers;
    if (members !== undefined)
      return {
        ...policy,
        ...canonicalPolicyBody({ ...policy, members }),
      };
    return {
      ...policy,
      members: policy.members.map((member) => ({
        ...member,
        grants: canonicalGrants(
          member.grants.map((grant) =>
            grant.symbols !== undefined && 'symbolPaths' in grant
              ? { ...grant, paths: grant.symbolPaths }
              : grant
          )
        ),
      })),
    };
  }

  async #read<T>(key: string): Promise<T | undefined> {
    const bytes = await this.#backend.get(key);
    return bytes === undefined ? undefined : (decodeRecord(bytes) as T);
  }

  // Runs `work` with the tenant held exclusively in this process: every
  // landing, advance, veto and redemption already running finishes first,
  // and those that arrive later wait. Revocations, policy changes and tenant
  // creation use it.
  #exclusive<T>(tenant: string, work: () => Promise<T>): Promise<T> {
    return this.#locks.exclusive(tenant, work);
  }

  // Runs `work` with the tenant held shared, and with one view of one
  // repository held exclusively when `view` is given. Landings on different
  // views of a tenant run at the same time; one view's landings, advances,
  // vetoes and withdrawals take turns. The tenant is taken first, in the
  // same tick as the call, so a revocation or policy change called after a
  // landing waits for it, and one called before refuses it.
  #shared<T>(
    tenant: string,
    view: { readonly repo: string; readonly view: string } | null,
    work: () => Promise<T>
  ): Promise<T> {
    return this.#locks.shared(tenant, () =>
      view === null
        ? work()
        : this.#locks.mutex(viewPath(tenant, view.repo, view.view), work)
    );
  }

  /**
   * Reads what other processes wrote for a tenant since this authority last
   * looked: newer policy versions and revocations. Finish any interrupted
   * publication before reading the logs, including a revoke whose writer
   * stopped after winning its slot.
   *
   * Concurrent callers share a read, but only one that started after they
   * called, so none of them accepts an answer older than its own call.
   */
  #syncTenant(tenant: string): Promise<void> {
    const entry = this.#syncs.get(tenant);
    if (entry === undefined) {
      const running = this.#readTenant(tenant);
      const started = { running };
      this.#syncs.set(tenant, started);
      const settle = () => this.#syncDone(tenant, started);
      void running.then(settle, settle);
      return running;
    }
    entry.next ??= entry.running
      .then(
        () => undefined,
        () => undefined
      )
      .then(() => this.#readTenant(tenant));
    return entry.next;
  }

  // Promotes the queued read once the running one settles.
  #syncDone(
    tenant: string,
    entry: { running: Promise<void>; next?: Promise<void> }
  ): void {
    if (this.#syncs.get(tenant) !== entry) return;
    const next = entry.next;
    if (next === undefined) {
      this.#syncs.delete(tenant);
      return;
    }
    const promoted = { running: next };
    this.#syncs.set(tenant, promoted);
    const settle = () => this.#syncDone(tenant, promoted);
    void next.then(settle, settle);
  }

  async #readTenant(tenant: string): Promise<void> {
    await this.#nextPublication(tenant);
    await Promise.all([
      this.#readPolicies(tenant),
      this.#readRevocations(tenant),
    ]);
  }

  // Reads the tenant's policy versions forward from the newest one cached.
  async #readPolicies(tenant: string): Promise<void> {
    let version = this.#policies.get(tenant)?.version ?? -1;
    for (;;) {
      const next = await this.#readPolicy(policyKey(tenant, version + 1));
      if (next === undefined) return;
      if (next.tenant !== tenant || next.version !== version + 1) {
        throw new AuthorityError(
          'invalid_claim',
          `the policy stored as ${tenant} version ${version + 1} is not that version`
        );
      }
      this.#notePolicy(next);
      version += 1;
    }
  }

  // Caches a policy version unless a newer one is cached already.
  #notePolicy(policy: TenantPolicy): void {
    const cached = this.#policies.get(policy.tenant);
    if (cached === undefined || cached.version < policy.version) {
      this.#policies.set(policy.tenant, deepFreeze(policy));
    }
  }

  // Reads the tenant's revocation log forward from the next entry unread.
  async #readRevocations(tenant: string): Promise<void> {
    for (;;) {
      const seq = this.#revocationNext.get(tenant) ?? 0;
      const entry = await this.#read<RevocationEntry>(
        revocationLogKey(tenant, seq)
      );
      if (entry === undefined) return;
      if (entry.tenant !== tenant || entry.seq !== seq) {
        throw new AuthorityError(
          'invalid_claim',
          `the revocation stored as ${tenant} ${seq} is not that entry`
        );
      }
      this.#applyRevocation(entry);
      if (seq + 1 > (this.#revocationNext.get(tenant) ?? 0)) {
        this.#revocationNext.set(tenant, seq + 1);
      }
    }
  }

  #applyRevocation(record: RevocationEntry): void {
    if (record.credential !== undefined) {
      this.#revokedCredentials.add(record.credential);
    } else if (record.did !== undefined) {
      this.#noteDidRevocation(
        record.tenant,
        record.did,
        record.through ?? record.at
      );
    }
  }

  // Appends one revocation at the end of the tenant's log. Of two processes
  // appending at once, each create either wins its sequence or reads the
  // entry that won it and tries the next.
  async #appendRevocation(
    tenant: string,
    fields: Omit<RevocationEntry, 'tenant' | 'seq'>,
    holdsCredential = false
  ): Promise<void> {
    // A holder may always revoke its own credential. Every other
    // revocation depends on the policy in force at publication.
    const recheck = async () => {
      if (holdsCredential) return;
      await this.#syncTenant(tenant);
      const policy = this.policy(tenant);
      if (
        !policy.admins.includes(fields.by) &&
        !(fields.did === fields.by && memberOf(policy, fields.by) !== undefined)
      )
        throw new AuthorityError(
          'not_an_admin',
          `${fields.by} may not revoke ${fields.did ?? 'this credential'}`
        );
    };
    for (let tries = 0; tries < APPEND_TRIES; tries++) {
      const seq = this.#revocationNext.get(tenant) ?? 0;
      const entry: RevocationEntry = { tenant, seq, ...fields };
      const won = await this.#publish(
        tenant,
        revocationLogKey(tenant, seq),
        entry,
        recheck
      );
      const stored =
        won === true
          ? entry
          : await this.#read<RevocationEntry>(revocationLogKey(tenant, seq));
      if (stored === undefined) continue;
      this.#applyRevocation(stored);
      if (seq + 1 > (this.#revocationNext.get(tenant) ?? 0)) {
        this.#revocationNext.set(tenant, seq + 1);
      }
      if (won === true) return;
    }
    throw new AuthorityError(
      'conflict',
      `${tenant}'s revocation log kept moving; retry`
    );
  }

  // The tenant's policy, reading the tenant's logs first when this
  // authority has not seen the tenant yet.
  async #knownPolicy(tenant: string): Promise<TenantPolicy> {
    if (!this.#policies.has(tenant)) await this.#syncTenant(tenant);
    return this.policy(tenant);
  }

  // Runs a check against what this authority has cached. If it refuses,
  // reads what other processes wrote and runs it once more, so a cache that
  // is merely behind never refuses a caller the backend would allow. Used
  // for the cheap checks that run before a request spends its nonce.
  async #cachedOrFresh<T>(tenant: string, check: () => T): Promise<T> {
    try {
      return check();
    } catch (error) {
      if (!(error instanceof AuthorityError)) throw error;
      await this.#syncTenant(tenant);
      return check();
    }
  }

  /**
   * Reads what other processes wrote for `tenant` (policy versions and
   * revocations) and returns its current policy.
   */
  async refresh(tenant: string): Promise<TenantPolicy> {
    assertTenant(tenant);
    await this.#syncTenant(tenant);
    return this.policy(tenant);
  }

  /**
   * Like `check`, after reading what other processes wrote for the tenant,
   * so a revocation or policy change any process acknowledged before this
   * call refuses it. Gates that act across processes call this.
   */
  async recheck(authorization: Authorization): Promise<void> {
    const internals = internalsOf(authorization);
    await this.#syncTenant(internals.claims.tenant);
    this.check(authorization);
  }

  /**
   * The workspace service supplies its immutable record and the checks
   * that depend on workspace state. Repeat them after every lost slot so
   * a change in membership or authority cannot pass a stale decision.
   * A false confirmation sends the caller back to rebuild the record.
   */
  async publishWorkspace(
    edit: Authorization,
    {
      backend,
      key,
      value,
      confirm,
    }: {
      readonly backend: Backend;
      readonly key: string;
      readonly value: unknown;
      readonly confirm: () => Promise<boolean>;
    }
  ): Promise<boolean> {
    const { claims, action, authority } = internalsOf(edit);
    if (
      authority !== this ||
      backend !== this.#backend ||
      action.scope !== 'edit' ||
      !workspaceRecord(claims.tenant, key, action.repo)
    )
      throw new AuthorityError('scope_denied', 'invalid workspace publication');
    const result = await this.#publish(claims.tenant, key, value, async () => {
      await this.recheck(edit);
      if (!(await confirm())) return true;
      this.check(edit);
      return false;
    });
    return result === true;
  }

  /**
   * Runs `work` under the tenant's shared lock and the view's mutex after
   * rechecking `authorization`, so concurrent revocations and policy changes
   * wait for it (or refuse it if they arrived first) and landings or vetoes on
   * the same view take turns with it.
   */
  whileAuthorized<T>(
    authorization: Authorization,
    view: string,
    work: () => Promise<T>
  ): Promise<T> {
    const internals = internalsOf(authorization);
    if (internals.authority !== this) {
      throw new AuthorityError(
        'bad_credential',
        'the authorization came from another authority'
      );
    }
    assertName('view', view);
    return this.#shared(
      internals.claims.tenant,
      { repo: internals.action.repo, view },
      async () => {
        await this.recheck(authorization);
        return work();
      }
    );
  }

  /** Sign only a request-bound delivery receipt, without exposing the service key. */
  async signDeliveryReceipt(
    read: Authorization,
    id: string,
    nonce: string
  ): Promise<string> {
    this.check(read);
    const { action } = internalsOf(read);
    if (
      action.scope !== 'read' ||
      action.symbols !== undefined ||
      action.digest === undefined
    )
      throw new AuthorityError(
        'scope_denied',
        'delivery needs a signed file read'
      );
    return base64url(
      await this.#signer.sign(deliveryReceiptBytes(id, action.digest, nonce))
    );
  }

  /** The tenant's current policy. It is frozen; change it with changePolicy. */
  policy(tenant: string): TenantPolicy {
    const policy = this.#policies.get(tenant);
    if (policy === undefined) {
      throw new AuthorityError('unknown_tenant', `no tenant named ${tenant}`);
    }
    return policy;
  }

  /**
   * Creates a tenant with its first policy. Who may create tenants is the
   * host's decision (sign-up, provisioning), so this takes no proof.
   */
  createTenant(tenant: string, body: PolicyBody): Promise<TenantPolicy> {
    assertTenant(tenant);
    const canonical = canonicalPolicyBody(body);
    return this.#exclusive(tenant, async () => {
      const policy: TenantPolicy = deepFreeze({
        tenant,
        version: 0,
        ...canonical,
        changedBy: null,
        changedAt: this.#now(),
      });
      // The create decides, so a tenant another process created is refused
      // here even when this authority has not seen it.
      if (
        this.#policies.has(tenant) ||
        !(await this.#create(
          policyKey(tenant, 0),
          storedPolicy(policy, this.#auditId(policy.changedAt))
        ))
      ) {
        throw new AuthorityError('tenant_exists', `${tenant} already exists`);
      }
      this.#notePolicy(policy);
      return policy;
    });
  }

  /**
   * Replaces a tenant's policy. The change names the version it was written
   * against; if another change landed first, this one fails with `conflict`
   * and the admin re-reads and decides again. Every outstanding credential is
   * held to the new policy from the moment this resolves, on every process
   * over the backend.
   *
   * A retry of a change whose answer was lost gets the version it wrote: if
   * the version after `expectedVersion` holds exactly this change by this
   * admin, that version is returned instead of `conflict`.
   */
  changePolicy(request: PolicyChange, proof: Proof): Promise<TenantPolicy> {
    // Capture the signed actor, tenant and expected version before waiting
    // for the tenant lock. The caller retains its request object.
    const change = { ...request };
    this.#assertService(change.service);
    const body = policyChangeBody(change);
    assertDid('admin', change.admin);
    checkProofSignature(change.admin, POLICY_DOMAIN, body, proof);
    const wanted = canonicalPolicyBody(change.policy);
    return this.#exclusive(change.tenant, async () => {
      try {
        await this.#cachedOrFresh(change.tenant, () =>
          this.#assertKnown(this.policy(change.tenant), change.admin)
        );
      } catch (error) {
        // An admin whose change removed them can still retry it and get the
        // version it wrote; the proof was checked above.
        if (
          !(error instanceof AuthorityError) ||
          (await this.#sameChange(change, wanted)) === null
        ) {
          throw error;
        }
      }
      return this.#audited(
        {
          tenant: change.tenant,
          event: 'policy.change',
          actor: change.admin,
        },
        async () => {
          await Promise.all([
            this.#consumeProof(change.admin, proof),
            this.#syncTenant(change.tenant),
          ]);
          const landed = await this.#sameChange(change, wanted);
          if (landed !== null) return landed;
          const current = this.policy(change.tenant);
          if (!current.admins.includes(change.admin)) {
            throw new AuthorityError(
              'not_an_admin',
              `${change.admin} does not administer ${change.tenant}`
            );
          }
          if (change.expectedVersion !== current.version) {
            throw new AuthorityError(
              'conflict',
              `policy is at version ${current.version}, not ${change.expectedVersion}`
            );
          }
          const changedAt = this.#now();
          const limits = grantLimits(
            current,
            wanted,
            changedAt,
            DEFAULT_TTL.human.maxMs + 2 * PROOF_SKEW_MS
          );
          const next: TenantPolicy = deepFreeze({
            tenant: change.tenant,
            version: current.version + 1,
            ...wanted,
            changedBy: change.admin,
            changedAt,
            ...(limits.length > 0 ? { limits } : {}),
          });
          if (
            (await this.#publish(
              change.tenant,
              policyKey(change.tenant, next.version),
              storedPolicy(next, this.#auditId(next.changedAt))
            )) === false
          ) {
            // We may have finished this very change after a lost answer.
            await this.#syncTenant(change.tenant);
            const recovered = await this.#sameChange(change, wanted);
            if (recovered !== null) return recovered;
            throw new AuthorityError(
              'conflict',
              `another change already wrote policy version ${next.version}`
            );
          }
          this.#notePolicy(next);
          return next;
        },
        undefined,
        undefined,
        'deny-only'
      );
    });
  }

  // The version right after `expectedVersion` when it holds exactly this
  // change by this admin, as an earlier try whose answer was lost wrote it;
  // otherwise null.
  async #sameChange(
    change: PolicyChange,
    wanted: PolicyBody
  ): Promise<TenantPolicy | null> {
    if (!Number.isSafeInteger(change.expectedVersion)) return null;
    const current = this.policy(change.tenant);
    if (current.version <= change.expectedVersion) return null;
    const stored = await this.#readPolicy(
      policyKey(change.tenant, change.expectedVersion + 1)
    );
    if (stored === undefined || stored.changedBy !== change.admin) return null;
    const body = canonicalPolicyBody(stored);
    return JSON.stringify(body) === JSON.stringify(wanted)
      ? deepFreeze(stored)
      : null;
  }

  /**
   * Issues a credential. The principal must be a policy member and sign the
   * request. It may ask for itself, with its own kind, or for an agent key it
   * runs. Either way the grants must fit inside the principal's policy grants,
   * and the lifetime inside the subject kind's ceiling.
   */
  async issue(request: IssueRequest, proof: Proof): Promise<Issued> {
    this.#assertService(request.service);
    assertTenant(request.tenant);
    assertDid('principal', request.principal);
    assertDid('subject', request.subject);
    assertKind(request.kind);
    const grants = canonicalGrants(request.grants);
    checkProofSignature(
      request.principal,
      ISSUE_DOMAIN,
      issueBody(request),
      proof
    );
    await this.#cachedOrFresh(request.tenant, () =>
      this.#assertKnown(this.policy(request.tenant), request.principal)
    );
    return this.#audited(
      {
        tenant: request.tenant,
        event: 'credential.issue',
        actor: request.principal,
        principal: request.principal,
        subject: request.subject,
        kind: request.kind,
      },
      async () => {
        await Promise.all([
          this.#consumeProof(request.principal, proof),
          this.#syncTenant(request.tenant),
        ]);
        const policy = this.policy(request.tenant);
        const member = memberOf(policy, request.principal);
        if (member === undefined) {
          throw new AuthorityError(
            'not_a_member',
            `${request.principal} holds nothing in ${request.tenant}`
          );
        }
        if (request.subject === request.principal) {
          if (request.kind !== member.kind) {
            throw new AuthorityError(
              'policy_denied',
              `${request.principal} is a ${member.kind}, not a ${request.kind}`
            );
          }
        } else if (request.kind !== 'agent') {
          throw new AuthorityError(
            'policy_denied',
            'a member can issue credentials for other keys only as agent sessions'
          );
        }
        if (grants.length === 0 || !grantsSubsume(member.grants, grants)) {
          throw new AuthorityError(
            'policy_denied',
            'the requested grants exceed what the policy gives the principal'
          );
        }
        const rule = this.#ttl[request.kind];
        const ttl = request.ttlMs ?? rule.defaultMs;
        if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > rule.maxMs) {
          throw new AuthorityError(
            'malformed',
            `a ${request.kind} credential lives at most ${rule.maxMs} ms`
          );
        }
        // A credential issued after a DID revocation this authority has read
        // is dated past it, so the revocation does not catch it.
        let issuedAt = this.#now();
        for (const did of [request.subject, request.principal]) {
          const through = this.#revokedDids.get(`${request.tenant}\n${did}`);
          if (through !== undefined && through >= issuedAt) {
            issuedAt = through + 1;
          }
        }
        const claims: CredentialClaims = {
          // Older readers discard unknown grant fields. They must refuse
          // this credential instead of treating it as file authority.
          v: grants.some((g) => g.symbols !== undefined) ? 2 : 1,
          id: randomId(),
          issuer: this.did,
          tenant: request.tenant,
          principal: request.principal,
          subject: request.subject,
          kind: request.kind,
          grants,
          issuedAt,
          expiresAt: issuedAt + ttl,
          policyVersion: policy.version,
        };
        return { token: await encodeCredential(claims, this.#signer), claims };
      },
      (issued) => `credential ${issued.claims.id}`,
      (issued) => ({ credential: issued.claims.id })
    );
  }

  /**
   * Revokes one credential, or every credential issued so far to or through a
   * DID. Admins may revoke anything in the tenant. A credential's principal or
   * holder may revoke that credential, and a member may revoke its own DID.
   * To stop new credentials too, remove the member from the policy.
   */
  revoke(request: RevokeRequest, proof: Proof): Promise<void> {
    this.#assertService(request.service);
    assertTenant(request.tenant);
    assertDid('actor', request.actor);
    checkProofSignature(
      request.actor,
      REVOKE_DOMAIN,
      revokeBody(request),
      proof
    );
    const claims =
      'credential' in request.target
        ? decodeCredential(request.target.credential, this.did)
        : undefined;
    const holds =
      claims !== undefined &&
      (request.actor === claims.principal || request.actor === claims.subject);
    return this.#exclusive(request.tenant, async () => {
      if (!holds) {
        await this.#cachedOrFresh(request.tenant, () =>
          this.#assertKnown(this.policy(request.tenant), request.actor)
        );
      } else {
        await this.#knownPolicy(request.tenant);
      }
      await this.#audited(
        {
          tenant: request.tenant,
          event: 'credential.revoke',
          actor: request.actor,
        },
        async () => {
          await Promise.all([
            this.#consumeProof(request.actor, proof),
            this.#syncTenant(request.tenant),
          ]);
          const at = this.#now();
          if (claims !== undefined) {
            if (claims.tenant !== request.tenant) {
              throw new AuthorityError(
                'wrong_tenant',
                'the credential belongs to another tenant'
              );
            }
            await this.#appendRevocation(
              request.tenant,
              {
                credential: claims.id,
                at,
                by: request.actor,
              },
              holds
            );
            return `credential ${claims.id}`;
          }
          const { did } = request.target as { readonly did: string };
          assertDid('revoked did', did);
          // `through` reaches past this process's clock by the most another
          // process's clock may run ahead, and past every earlier DID
          // revocation in the tenant, since a credential issued after one of
          // those is dated just past it. So a credential issued anywhere
          // before now is caught, whatever this process's clock reads.
          await this.#appendRevocation(request.tenant, {
            did,
            at,
            through: Math.max(
              at + this.#clockSkew,
              this.#latestDidRevocation(request.tenant) + 1
            ),
            by: request.actor,
          });
          return `every credential to or through ${did}`;
        },
        (detail) => detail
      );
    });
  }

  // Throws unless the request is for this service. Signed requests name the
  // service, so one made for another deployment cannot be replayed here.
  #assertService(service: string): void {
    if (service !== this.did) {
      throw new AuthorityError(
        'wrong_service',
        `the request is for ${String(service)}, not ${this.did}`
      );
    }
  }

  // Throws unless `did` is an admin or member of the tenant. A key the tenant
  // does not know is refused here, before it spends a nonce or writes to the
  // tenant's audit, so strangers cannot fill either. The host's request log
  // and rate limits cover them.
  #assertKnown(policy: TenantPolicy, did: string): void {
    if (!policy.admins.includes(did) && memberOf(policy, did) === undefined) {
      throw new AuthorityError(
        'not_a_member',
        `${did} holds nothing in ${policy.tenant}`
      );
    }
  }

  // The latest time through which any DID revocation in the tenant reaches,
  // or -1 when there is none. `issue` dates no credential later than one
  // past it unless its own clock reads later.
  #latestDidRevocation(tenant: string): number {
    let latest = -1;
    const prefix = `${tenant}\n`;
    for (const [key, through] of this.#revokedDids) {
      if (key.startsWith(prefix) && through > latest) latest = through;
    }
    return latest;
  }

  // Notes that credentials issued to or through `did` up to `through` are
  // revoked, keeping the latest such time.
  #noteDidRevocation(tenant: string, did: string, through: number): void {
    const key = `${tenant}\n${did}`;
    this.#revokedDids.set(
      key,
      Math.max(through, this.#revokedDids.get(key) ?? 0)
    );
  }

  /**
   * Authorizes one use of a credential. The token must be this service's, the
   * proof must be the holder's signature over this exact action with a fresh
   * timestamp and an unused nonce, and the action must fit both the
   * credential's grants and the principal's grants in the current policy.
   *
   * Once the token proves to be this service's, every refusal is audited in
   * its tenant, including a bad proof or a malformed action. A token that is
   * not this service's names no tenant worth trusting, so it is refused
   * without an audit record.
   */
  async authorize(
    token: string,
    action: Action,
    proof: Proof
  ): Promise<Authorization> {
    const claims = decodeCredential(token, this.did);
    let canonical: Action | undefined;
    return this.#audited(
      () => ({
        tenant: claims.tenant,
        event: 'authorize',
        ...this.#who(claims),
        ...(canonical === undefined
          ? {}
          : {
              scope: canonical.scope,
              repo: canonical.repo,
              paths: canonical.paths,
              ...restrictions(canonical),
            }),
      }),
      async () => {
        const checked = canonicalAction(action);
        canonical = checked;
        if (checked.tenant !== claims.tenant) {
          throw new AuthorityError(
            'wrong_tenant',
            `the credential is for ${claims.tenant}, not ${checked.tenant}`
          );
        }
        checkProofSignature(
          claims.subject,
          ACTION_DOMAIN,
          actionBody(token, checked),
          proof
        );
        await this.#cachedOrFresh(claims.tenant, () =>
          this.#validate(claims, checked)
        );
        // Read what other processes wrote while the nonce is consumed: the
        // policy may have changed, or the credential been revoked, since the
        // check above.
        await Promise.all([
          this.#consumeProof(claims.subject, proof),
          this.#syncTenant(claims.tenant),
        ]);
        const policyVersion = this.#validate(claims, checked);
        const authorization = new Authorization(
          claims,
          checked,
          policyVersion,
          null
        );
        genuine.set(authorization, {
          authority: this,
          claims,
          token,
          action: checked,
        });
        return authorization;
      },
      undefined,
      undefined,
      'deny-only'
    );
  }

  /**
   * Throws unless `authorization` still holds right now: the credential is
   * live and unrevoked and the current policy still grants the action. Gates
   * call this when they act; hosts call it before each subscription event.
   *
   * It answers from what this authority last read. A change another process
   * made since is seen after `recheck`, `refresh` or any other call that
   * reads the tenant.
   */
  check(authorization: Authorization): void {
    const internals = internalsOf(authorization);
    if (internals.authority !== this) {
      throw new AuthorityError(
        'bad_credential',
        'the authorization came from another authority'
      );
    }
    this.#validate(internals.claims, internals.action);
  }

  // Throws unless the credential is live, unrevoked and covers the action in
  // both its own grants and the current policy. Returns the policy version.
  #validate(claims: CredentialClaims, action: Action): number {
    const policy = this.policy(claims.tenant);
    const now = this.#now();
    if (claims.issuedAt > now + this.#skew) {
      throw new AuthorityError(
        'not_yet_valid',
        'the credential is from the future'
      );
    }
    if (now >= claims.expiresAt) {
      throw new AuthorityError('expired', 'the credential has expired');
    }
    if (this.#isRevoked(claims)) {
      throw new AuthorityError('revoked', 'the credential has been revoked');
    }
    const except = action.except ?? [];
    for (const pattern of action.paths) {
      if (
        !grantsCover(
          claims.grants,
          action.repo,
          action.scope,
          pattern,
          except,
          action.symbols
        )
      ) {
        throw new AuthorityError(
          'scope_denied',
          `the credential does not grant ${action.scope} on ${action.repo}:${pattern}`
        );
      }
    }
    const member = memberOf(policy, claims.principal);
    const limits = (policy.limits ?? []).filter(
      (limit) =>
        limit.subject === claims.principal &&
        claims.policyVersion < limit.version
    );
    for (const pattern of action.paths) {
      const covered = (grants: readonly Grant[]) =>
        grantsCover(
          grants,
          action.repo,
          action.scope,
          pattern,
          except,
          action.symbols
        );
      if (
        member === undefined ||
        !covered(member.grants) ||
        limits.some((limit) => !covered(limit.grants))
      ) {
        throw new AuthorityError(
          'policy_denied',
          `policy version ${policy.version} does not grant ${action.scope} on ${action.repo}:${pattern} to ${claims.principal}`
        );
      }
    }
    return policy.version;
  }

  #isRevoked(claims: Revocable): boolean {
    if (this.#revokedCredentials.has(claims.id)) return true;
    for (const did of [claims.subject, claims.principal]) {
      const at = this.#revokedDids.get(`${claims.tenant}\n${did}`);
      if (at !== undefined && at >= claims.issuedAt) return true;
    }
    return false;
  }

  // Throws unless the proof's timestamp is inside the skew window and its
  // nonce has never been used by `did`, consuming it durably.
  async #consumeProof(did: string, proof: Proof): Promise<void> {
    const now = this.#now();
    if (Math.abs(now - proof.timestamp) > this.#skew) {
      throw new AuthorityError(
        'stale_proof',
        'the proof timestamp is outside the allowed window'
      );
    }
    const result = await this.#backend.consumeNonce({
      key: digest(
        'thaddeus.authority.nonce.v1',
        JSON.stringify([did, proof.nonce])
      ),
      expiresAt: proof.timestamp + this.#skew,
      now,
      capacity: this.#capacity,
    });
    if (result.status === 'replayed') {
      throw new AuthorityError('replayed', 'this proof was already used');
    }
    if (result.status === 'capacity') {
      throw new AuthorityError(
        'replay_capacity',
        'too many recent requests; retry later'
      );
    }
  }

  /**
   * Turns an authorization into a ticket a queue can hold. The ticket carries
   * the credential, so redeeming it later re-checks expiry, revocation and the
   * policy of that later moment, and it can be redeemed once.
   */
  async queue(authorization: Authorization): Promise<string> {
    const { claims, token, action } = internalsOf(authorization);
    await this.recheck(authorization);
    const id = randomId();
    const ticket = await encodeTicket(
      {
        v: action.symbols === undefined ? 1 : 2,
        id,
        credential: token,
        scope: action.scope,
        repo: action.repo,
        paths: action.paths,
        ...restrictions(action),
        queuedAt: this.#now(),
      },
      this.#signer
    );
    await this.#audit({
      tenant: claims.tenant,
      event: 'ticket.queue',
      outcome: 'allow',
      ...this.#who(claims),
      scope: action.scope,
      repo: action.repo,
      paths: action.paths,
      ...restrictions(action),
      detail: `ticket ${id}`,
    });
    await this.recheck(authorization);
    return ticket;
  }

  /**
   * Redeems a queued ticket when its work starts. Refused if the credential
   * expired or was revoked while the work waited, if the policy no longer
   * grants it, or if the ticket was already redeemed, including before a
   * restart.
   */
  async redeem(ticket: string): Promise<Authorization> {
    const claims = decodeTicket(ticket, this.did);
    const credential = decodeCredential(claims.credential, this.did);
    assertScope(claims.scope);
    const action = canonicalAction({
      scope: claims.scope,
      tenant: credential.tenant,
      repo: claims.repo,
      paths: claims.paths,
      ...(claims.except === undefined ? {} : { except: claims.except }),
      ...(claims.symbols === undefined ? {} : { symbols: claims.symbols }),
    });
    const redeemed = await this.#shared(credential.tenant, null, () =>
      this.#audited(
        {
          tenant: credential.tenant,
          event: 'ticket.redeem',
          ...this.#who(credential),
          scope: action.scope,
          repo: action.repo,
          paths: action.paths,
          ...restrictions(action),
        },
        async () => {
          await this.#syncTenant(credential.tenant);
          let policyVersion = this.#validate(credential, action);
          const fresh = await this.#publish(
            credential.tenant,
            `authority/ticket/${credential.tenant}/${claims.id}`,
            { tenant: credential.tenant, ticket: claims.id, at: this.#now() },
            async () => {
              await this.#syncTenant(credential.tenant);
              policyVersion = this.#validate(credential, action);
            }
          );
          if (fresh !== true) {
            throw new AuthorityError(
              'ticket_used',
              `ticket ${claims.id} was already redeemed`
            );
          }
          const authorization = new Authorization(
            credential,
            action,
            policyVersion,
            claims.id
          );
          genuine.set(authorization, {
            authority: this,
            claims: credential,
            token: claims.credential,
            action,
          });
          return authorization;
        },
        () => `ticket ${claims.id}`
      )
    );
    await this.recheck(redeemed);
    return redeemed;
  }

  /**
   * Release one host-selected execution input to an isolated worker. The
   * host binds the input and destination to this job and starts the handoff
   * in deliver, with no deferred lookup. Neither ticket nor audit holds bytes.
   */
  async deliverSecret(
    job: Authorization,
    worker: Authorization,
    {
      path,
      load,
      deliver,
    }: {
      readonly path: string;
      readonly load: () => Promise<Uint8Array>;
      readonly deliver: (secret: Uint8Array) => void | Promise<void>;
    }
  ): Promise<void> {
    const { claims, action, authority } = internalsOf(job);
    const recipient = internalsOf(worker);
    if (authority !== this || recipient.authority !== this) {
      throw new AuthorityError(
        'bad_credential',
        'the authorization came from another authority'
      );
    }
    const { tenant, repo } = action;
    assertPath(path);
    if (
      job.ticket === null ||
      recipient.claims.kind !== 'worker' ||
      worker.tenant !== tenant ||
      worker.repo !== repo ||
      ![action, recipient.action].every(
        (a) =>
          a.scope === 'execute' &&
          a.symbols === undefined &&
          reaches(a.paths, a.except ?? [], path)
      )
    )
      throw new AuthorityError(
        'scope_denied',
        'the job and worker must both cover this execution path'
      );

    const check = async () => {
      await this.#syncTenant(tenant);
      this.check(job);
      this.check(worker);
    };
    const audit: AuditBase = {
      tenant,
      repo,
      event: 'worker.secret',
      ...this.#who(claims),
      scope: 'execute',
      paths: [path],
      detail: `ticket ${job.ticket}, worker credential ${worker.credential}`,
    };
    // Keep host callbacks outside the audit wrapper. Their errors can
    // contain input bytes or other details that must not enter the log.
    await this.#audited(audit, check, undefined, undefined, 'deny-only');
    const secret = await load();
    await this.#audited(
      audit,
      async () => {
        // Order permission to hand off with revocations. Recovery can finish
        // the audit but cannot replay delivery. Recheck after the audit I/O.
        const at = this.#now();
        const id = this.#auditId(at);
        if (
          (await this.#publish(
            tenant,
            `authority/audit/${tenant}/${id}`,
            { ...audit, at, id, outcome: 'allow' },
            check
          )) !== true
        )
          throw new AuthorityError(
            'conflict',
            'secret handoff was not authorized'
          );
        await check();
      },
      undefined,
      undefined,
      'deny-only'
    );
    await deliver(secret);
  }

  /**
   * The newest service head record for a view, or null before the first.
   * The record is frozen. It reads past this authority's cached head, so a
   * record another process wrote before this call is returned.
   */
  async head(
    tenant: string,
    repo: string,
    view: string
  ): Promise<ServiceHeadRecord | null> {
    assertTenant(tenant);
    assertName('repo', repo);
    assertName('view', view);
    return this.#currentHead(tenant, repo, view);
  }

  // The cached head of a view, or the newest record listed when nothing is
  // cached. It may be behind; #currentHead reads past it.
  async #cachedHead(
    tenant: string,
    repo: string,
    view: string
  ): Promise<ServiceHeadRecord | null> {
    const prefix = headPrefix(tenant, repo, view);
    const cached = this.#heads.get(prefix);
    if (cached !== undefined) return cached;
    const keys = await this.#backend.list(prefix);
    const newest = [...keys].sort(byCodeUnit).at(-1);
    const record =
      newest === undefined
        ? null
        : ((await this.#read<ServiceHeadRecord>(newest)) ?? null);
    if (record !== null) {
      verifyHeadRecord(record, this.did);
      // The signature covers the content, not where it is stored, so a
      // genuine record copied under another view's key must not pass as
      // that view's head.
      if (
        record.tenant !== tenant ||
        record.repo !== repo ||
        record.view !== view ||
        `${prefix}${pad(record.version, 12)}` !== newest
      ) {
        throw new AuthorityError(
          'invalid_claim',
          'the head record is stored under another view or version'
        );
      }
      deepFreeze(record);
    }
    // An advancement may have cached a newer record while this one loaded.
    if (!this.#heads.has(prefix)) this.#heads.set(prefix, record);
    return this.#heads.get(prefix) ?? null;
  }

  /**
   * The service head record for one version of a view, or null when the view
   * has no record at that version. It is checked the same way as `head`, so a
   * record moved under another view or version is refused. The record is
   * frozen.
   */
  async headAt(
    tenant: string,
    repo: string,
    view: string,
    version: number
  ): Promise<ServiceHeadRecord | null> {
    assertTenant(tenant);
    assertName('repo', repo);
    assertName('view', view);
    if (!Number.isSafeInteger(version) || version < 0) {
      throw new RangeError('a head version is a non-negative integer');
    }
    const record = await this.#read<ServiceHeadRecord>(
      `${headPrefix(tenant, repo, view)}${pad(version, 12)}`
    );
    if (record === undefined) return null;
    verifyHeadRecord(record, this.did);
    if (
      record.tenant !== tenant ||
      record.repo !== repo ||
      record.view !== view ||
      record.version !== version
    ) {
      throw new AuthorityError(
        'invalid_claim',
        'the head record is stored under another view or version'
      );
    }
    deepFreeze(record);
    return record;
  }

  /**
   * Advances a view's shared history under an `integrate` authorization and
   * writes a format 1 record, byte for byte as before format 2 existed. The
   * policy check and the version check happen inside the tenant's lock, so a
   * policy change or revocation either lands first and refuses this, or lands
   * after a record that names the policy version it was authorized under.
   * Every changed path must be inside the authorization, and the record names
   * them. The record says who requested it; only `actorClaims` are signatures.
   *
   * It passes the same gate as `land`: a standing veto refuses it, and so does
   * a landing rule it cannot meet, since it cites no evidence. New landings
   * use `land`, which also makes retries safe.
   */
  advance(
    authorization: Authorization,
    input: AdvanceInput
  ): Promise<ServiceHeadRecordV1> {
    const { claims, action } = internalsOf(authorization);
    if (action.scope !== 'integrate' || action.symbols !== undefined) {
      throw new AuthorityError(
        'scope_denied',
        'advancing shared history needs an integrate authorization'
      );
    }
    const { view, revision, expectedVersion } = input;
    assertName('view', view);
    assertName('revision', revision);
    if (
      expectedVersion !== null &&
      (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0)
    ) {
      throw new AuthorityError(
        'malformed',
        'expectedVersion must be null or a version number'
      );
    }
    if (!Array.isArray(input.changedPaths)) {
      throw new AuthorityError(
        'malformed',
        'changedPaths must list the paths the revision changes'
      );
    }
    for (const path of input.changedPaths) assertPath(path);
    const changed = [...new Set(input.changedPaths)].sort(byCodeUnit);
    const { tenant } = claims;
    const { repo } = action;
    return this.#shared(tenant, { repo, view }, () =>
      this.#audited(
        {
          tenant,
          event: 'history.advance',
          ...this.#who(claims),
          scope: 'integrate',
          repo,
          paths: changed,
        },
        async () => {
          for (const path of changed) {
            if (!reaches(action.paths, action.except ?? [], path)) {
              throw new AuthorityError(
                'scope_denied',
                `${path} changed but is outside the authorized paths`
              );
            }
          }
          for (let round = 1; ; round++) {
            // The gates and the head are read at the same time.
            const [, vetoes, tip] = await Promise.all([
              this.#syncTenant(tenant),
              this.#syncVetoes(tenant, repo, view),
              this.#currentHead(
                tenant,
                repo,
                view,
                (head) => (head?.version ?? null) === expectedVersion
              ),
            ]);
            // What this round decides under, taken before anything awaits.
            const policy = this.policy(tenant);
            const gates = this.#gatePositions(tenant, vetoes);
            this.check(authorization);
            const current = tip?.version ?? null;
            if (expectedVersion !== current) {
              throw new AuthorityError(
                'stale_head',
                `${view} is at version ${current ?? 'none'}, not ${expectedVersion ?? 'none'}`
              );
            }
            await this.#assertNotVetoed(policy, vetoes, changed);
            const content = {
              tenant,
              repo,
              view,
              version: current === null ? 0 : current + 1,
              previous: tip?.id ?? null,
              revision,
              paths: changed,
            };
            await this.#assertRules(policy, content, [], claims);
            const actorClaims = checkedClaims(content, input.actorClaims);
            const unsigned = {
              v: 1 as const,
              ...content,
              service: this.did,
              at: this.#now(),
              policyVersion: policy.version,
              requestedBy: requestedBy(claims),
              actorClaims,
            };
            const signature = await this.#signer.sign(
              serviceSigningBytes(headBytes(unsigned))
            );
            const record: ServiceHeadRecordV1 = deepFreeze({
              ...unsigned,
              id: headId(unsigned),
              signature: base64url(signature),
            });
            const prefix = headPrefix(tenant, repo, view);
            const published = await this.#publish(
              tenant,
              `${prefix}${pad(record.version, 12)}`,
              record,
              () => this.#gatesMoved(tenant, repo, record.view, gates, round)
            );
            if (published === 'retry') continue;
            if (!published) {
              this.#heads.delete(prefix);
              throw new AuthorityError(
                'stale_head',
                `another advancement already wrote version ${record.version}`
              );
            }
            this.#noteHead(prefix, record);
            return { record, gates };
          }
        },
        ({ record }) =>
          `${record.view} version ${record.version} at ${record.revision}`,
        ({ gates }) => ({ gates })
      ).then(({ record }) => record)
    );
  }

  /**
   * Lands a candidate on a view under an `integrate` authorization and
   * writes a format 2 record. It is a compare-and-swap on the view: the
   * landing happens only if `base` is still the view's head, and of two
   * landings from one base exactly one wins, even from two authorities over
   * one backend. Losers get `stale_head`, rebuild on the new head and record
   * their evidence again.
   *
   * Inside the tenant's lock it checks, in order: the authorization against
   * the current policy; whether this attempt already landed, returning that
   * record to a retry of the same request; the base; standing vetoes; that
   * every cited approval and check is for this exact candidate and policy
   * version, and that its recorder is not revoked; and the view's landing
   * rule. Then it reserves the next version for the attempt with a
   * conditional write and creates the record there.
   */
  land(
    authorization: Authorization,
    input: LandInput,
    workspace?: Backend,
    context?: ReviewContext & {
      readonly confirmMembership?: () => Promise<void>;
    }
  ): Promise<ServiceHeadRecordV2> {
    const { claims, action } = internalsOf(authorization);
    if (
      action.scope !== 'integrate' ||
      (action.symbols !== undefined && workspace !== this.#backend)
    ) {
      throw new AuthorityError(
        'scope_denied',
        'landing on shared history needs an integrate authorization'
      );
    }
    const backend = this.#backend;
    if (!hasConditionalWrites(backend)) {
      throw new TypeError('landing needs a backend with conditional writes');
    }
    assertName('view', input.view);
    assertAttempt(input.attempt);
    if (input.base !== null) assertRecordId('base', input.base);
    assertName('revision', input.revision);
    // A landing changes something, as the evidence for one names what.
    if (!Array.isArray(input.changedPaths) || input.changedPaths.length === 0) {
      throw new AuthorityError(
        'malformed',
        'changedPaths must list the paths the revision changes'
      );
    }
    for (const path of input.changedPaths) assertPath(path);
    const cited = input.evidence ?? [];
    if (!Array.isArray(cited) || cited.length > MAX_EVIDENCE) {
      throw new AuthorityError(
        'malformed',
        `evidence must list at most ${MAX_EVIDENCE} ids`
      );
    }
    for (const id of cited) assertRecordId('an evidence id', id);
    const changed = [...new Set(input.changedPaths)].sort(byCodeUnit);
    const evidence = [...new Set(cited)].sort(byCodeUnit);
    const { view, attempt, base, revision, expectedPolicyVersion } = input;
    const request = landingRequest(view, base, revision, changed, evidence);
    const { tenant } = claims;
    const { repo } = action;
    const key = attemptKey(tenant, repo, view, claims.principal, attempt);
    return this.#shared(tenant, { repo, view }, () =>
      this.#audited(
        {
          tenant,
          event: 'history.land',
          ...this.#who(claims),
          ...restrictions(action),
          scope: 'integrate',
          repo,
          paths: changed,
        },
        async () => {
          for (const path of changed) {
            if (!reaches(action.paths, action.except ?? [], path)) {
              throw new AuthorityError(
                'scope_denied',
                `${path} changed but is outside the authorized paths`
              );
            }
          }
          // Recheck before reserving an attempt, then fence the final
          // decision against every concurrent gate change in #publish.
          for (let round = 1; ; round++) {
            // The gates are read while the reservation and then the head
            // are; those two keep their order.
            const [, vetoes, { reserved, tip }] = await Promise.all([
              this.#syncTenant(tenant),
              this.#syncVetoes(tenant, repo, view),
              (async () => {
                const found = await backend.getVersioned(key);
                // Always read past the cached head: a record this authority
                // never saw, such as one whose answer was lost or one
                // another authority wrote, may be this attempt's landing,
                // and a stale cache that matched the base would skip
                // looking for it.
                const head = await this.#currentHead(tenant, repo, view);
                return { reserved: found, tip: head };
              })(),
            ]);
            // What this round decides under, taken before anything else
            // awaits. Another call in this process may read the tenant
            // while this round reads evidence; whatever it applies moves a
            // position, so the read below sees it and the round starts over.
            const policy = this.policy(tenant);
            const gates = this.#gatePositions(tenant, vetoes);
            this.check(authorization);
            const reservation =
              reserved === undefined
                ? undefined
                : (decodeRecord(reserved.bytes) as AttemptRecord);
            // A reservation at or below the head has either landed this
            // attempt or lost its version to another landing.
            const landedAt = (
              found: AttemptRecord | undefined
            ): Promise<ServiceHeadRecordV2 | null> =>
              found !== undefined &&
              tip !== null &&
              found.version <= tip.version
                ? this.#landedAs(
                    tenant,
                    repo,
                    view,
                    found.version,
                    attempt,
                    claims.principal
                  )
                : Promise.resolve(null);
            let landed = await landedAt(reservation);
            // The head moved past the base. Another try of this attempt may
            // have landed between the two reads above, so read the
            // reservation again before refusing. This only reads; the write
            // below stays conditional on the first read, so a reservation
            // never moves to a lower version.
            if (landed === null && (tip?.id ?? null) !== base) {
              const again = await backend.getVersioned(key);
              landed = await landedAt(
                again === undefined
                  ? undefined
                  : (decodeRecord(again.bytes) as AttemptRecord)
              );
            }
            if (landed !== null) {
              await this.recheck(authorization);
              return { record: retried(landed, request), gates };
            }
            if ((tip?.id ?? null) !== base) {
              throw new AuthorityError(
                'stale_head',
                `${view} is at ${tip === null ? 'no version' : `version ${tip.version} (${tip.id})`}, not ${base ?? 'empty'}`
              );
            }
            if (
              expectedPolicyVersion !== undefined &&
              policy.version !== expectedPolicyVersion
            )
              throw new AuthorityError(
                'stale_result',
                'the landing policy changed'
              );
            await this.#assertNotVetoed(policy, vetoes, changed);
            const content: HeadContent = {
              tenant,
              repo,
              view,
              version: tip === null ? 0 : tip.version + 1,
              previous: base,
              revision,
              paths: changed,
            };
            const records = await this.#citedEvidence(
              policy,
              content,
              evidence,
              attempt
            );
            await this.#assertRules(
              policy,
              content,
              records,
              claims,
              attempt,
              workspace === this.#backend ? context : undefined
            );
            const unsigned = {
              v: 2 as const,
              ...content,
              service: this.did,
              at: this.#now(),
              policyVersion: policy.version,
              requestedBy: requestedBy(claims),
              actorClaims: checkedClaims(content, input.actorClaims),
              attempt,
              evidence,
            };
            const signature = await this.#signer.sign(
              serviceSigningBytes(headBytes(unsigned))
            );
            const record: ServiceHeadRecordV2 = deepFreeze({
              ...unsigned,
              id: headId(unsigned),
              signature: base64url(signature),
            });
            if (await this.#gatesMoved(tenant, repo, view, gates, round)) {
              continue;
            }
            const reservedNow = await backend.putIf(
              key,
              encodeRecord({
                v: 1,
                attempt,
                principal: claims.principal,
                version: record.version,
              } satisfies AttemptRecord),
              reserved === undefined
                ? { absent: true }
                : { version: reserved.version }
            );
            if (reservedNow.status === 'conflict') {
              throw new AuthorityError(
                'conflict',
                `another try of attempt ${attempt} is landing on ${view}; retry it`
              );
            }
            const prefix = headPrefix(tenant, repo, view);
            const published = await this.#publish(
              tenant,
              `${prefix}${pad(record.version, 12)}`,
              record,
              async () => {
                if (await this.#gatesMoved(tenant, repo, view, gates, round))
                  return true;
                await this.#assertCurrentChecks(records, attempt);
                if (workspace === this.#backend)
                  await context?.confirmMembership?.();
                this.check(authorization);
                return false;
              }
            );
            if (published === 'retry') continue;
            if (!published) {
              this.#heads.delete(prefix);
              // Another try of this same attempt may have won the version.
              const landed = await this.#landedAs(
                tenant,
                repo,
                view,
                record.version,
                attempt,
                claims.principal
              );
              if (landed !== null) {
                await this.recheck(authorization);
                return { record: retried(landed, request), gates };
              }
              throw new AuthorityError(
                'stale_head',
                `another landing already wrote ${view} version ${record.version}`
              );
            }
            this.#noteHead(prefix, record);
            return { record, gates };
          }
        },
        ({ record }) =>
          `${record.view} version ${record.version} at ${record.revision}, attempt ${record.attempt}`,
        ({ gates }) => ({ gates })
      ).then(({ record }) => record)
    );
  }

  // Where this authority has read the gates that can refuse a landing on a
  // view: the tenant's policy version, its revocation log and the view's
  // veto log.
  #gatePositions(tenant: string, vetoes: ViewVetoes): GatePositions {
    return {
      policy: this.policy(tenant).version,
      revocations: this.#revocationNext.get(tenant) ?? 0,
      vetoes: vetoes.next,
    };
  }

  // Reads the gates again just before a landing or advance writes. True when
  // another process changed one since `before`, so the caller decides again;
  // after GATE_ROUNDS rounds it refuses with `conflict` instead.
  async #gatesMoved(
    tenant: string,
    repo: string,
    view: string,
    before: GatePositions,
    round: number
  ): Promise<boolean> {
    const [, vetoes] = await Promise.all([
      this.#syncTenant(tenant),
      this.#syncVetoes(tenant, repo, view),
    ]);
    const after = this.#gatePositions(tenant, vetoes);
    if (
      after.policy === before.policy &&
      after.revocations === before.revocations &&
      after.vetoes === before.vetoes
    ) {
      return false;
    }
    if (round >= GATE_ROUNDS) {
      throw new AuthorityError(
        'conflict',
        `the policy, revocations or vetoes of ${view} kept changing while it landed; retry`
      );
    }
    return true;
  }

  // Caches a view's head unless a newer one is cached already.
  #noteHead(prefix: string, record: ServiceHeadRecord | null): void {
    const cached = this.#heads.get(prefix);
    if (
      cached === undefined ||
      cached === null ||
      (record !== null && record.version > cached.version)
    ) {
      this.#heads.set(prefix, record);
    }
  }

  // The newest record of a view. Unless `current` accepts the cached record,
  // reads past it for records this authority has not seen, such as those
  // another authority over the same backend wrote, so a stale cache never
  // refuses a caller who names the real head.
  async #currentHead(
    tenant: string,
    repo: string,
    view: string,
    current?: (head: ServiceHeadRecord | null) => boolean
  ): Promise<ServiceHeadRecord | null> {
    let tip = await this.#cachedHead(tenant, repo, view);
    if (current?.(tip) === true) return tip;
    for (;;) {
      const next = await this.headAt(
        tenant,
        repo,
        view,
        tip === null ? 0 : tip.version + 1
      );
      if (next === null) break;
      tip = next;
    }
    this.#noteHead(headPrefix(tenant, repo, view), tip);
    return tip;
  }

  // The record at `version` when it is this principal's landing of
  // `attempt`, or null.
  async #landedAs(
    tenant: string,
    repo: string,
    view: string,
    version: number,
    attempt: string,
    principal: string
  ): Promise<ServiceHeadRecordV2 | null> {
    const record = await this.headAt(tenant, repo, view, version);
    return record !== null &&
      record.v === 2 &&
      record.attempt === attempt &&
      record.requestedBy.principal === principal
      ? record
      : null;
  }

  /**
   * Records a reviewer's approval of one candidate under an `approve`
   * authorization that reaches every path the candidate changes. The record
   * is bound to the candidate's view, base, revision and paths and to the
   * current policy version; a landing counts it only while all of those
   * still hold.
   */
  approve(
    authorization: Authorization,
    candidate: Candidate,
    workspace?: { backend: Backend; proposal: string }
  ): Promise<EvidenceRecord> {
    // Only the trusted workspace service holds the backing store and can
    // verify a checkpoint's journal. A path-only candidate proves no ids.
    if (
      authorization.symbols !== undefined &&
      workspace?.backend !== this.#backend
    )
      throw new AuthorityError(
        'scope_denied',
        'symbol review needs a verified workspace checkpoint'
      );
    return this.#recordEvidence(
      authorization,
      authorization.scope === 'review' ? 'review' : 'approve',
      candidate,
      null,
      workspace?.proposal
    );
  }

  /**
   * Records the result of a check run on one candidate under an `execute`
   * authorization that reaches every path the candidate changes. Bound like
   * an approval. Only a `pass` satisfies a landing rule, and a landing that
   * cites a `fail` is refused. A workspace job numbers each run and
   * supersedes any previous run of that check on the proposal.
   */
  async recordCheck(
    authorization: Authorization,
    candidate: Candidate,
    result: CheckResult,
    job?: {
      readonly backend: Backend;
      readonly proposal: string;
      readonly policyVersion: number;
      readonly run: number;
      readonly storing: () => Promise<void>;
    }
  ): Promise<EvidenceRecord> {
    assertCheckResult(result);
    const check = { name: result.name, outcome: result.outcome };
    if (job === undefined)
      return this.#recordEvidence(authorization, 'execute', candidate, check);
    const { proposal, policyVersion, run } = job;
    const { tenant, repo } = authorization;
    if (authorization.scope !== 'execute' || job.backend !== this.#backend)
      throw new AuthorityError(
        'scope_denied',
        'a numbered check needs execute on a verified workspace checkpoint'
      );
    assertAttempt(proposal);
    if (!Number.isSafeInteger(run) || run < 1)
      throw new AuthorityError('malformed', 'a check run starts at one');
    await this.recheck(authorization);
    const policy = this.policy(tenant);
    if (policy.version !== policyVersion)
      throw new AuthorityError('stale_result', 'the check policy changed');
    if (
      landingRule(policy, repo, candidate.view)?.checks.includes(check.name) !==
      true
    )
      throw new AuthorityError(
        'malformed',
        'the landing policy does not require this check'
      );
    const prefix = checkPrefix(
      authorization,
      proposal,
      policyVersion,
      check.name
    );
    const key = prefix + run;
    const receipt = async () => {
      const id = await this.#read<string>(key);
      if (id === undefined) return;
      const prior = await this.evidence(tenant, id);
      if (
        prior === null ||
        prior.proposal !== proposal ||
        prior.policyVersion !== policyVersion ||
        prior.check?.name !== check.name ||
        prior.check.run !== run
      )
        throw new AuthorityError(
          'invalid_claim',
          'missing or mismatched check receipt'
        );
      if (
        prior.requestedBy.subject !== authorization.subject ||
        prior.requestedBy.principal !== authorization.principal ||
        prior.check.outcome !== check.outcome
      )
        throw new AuthorityError(
          'retry_reused',
          'this run already recorded another result'
        );
      return prior;
    };
    const prior = await receipt();
    if (prior !== undefined) {
      await this.recheck(authorization);
      return prior;
    }
    if (run > 1 && (await this.#read<string>(prefix + (run - 1))) === undefined)
      throw new AuthorityError(
        'stale_result',
        'send the next consecutive check run'
      );
    await job.storing();
    const record = await this.#recordEvidence(
      authorization,
      'execute',
      candidate,
      { ...check, run },
      proposal
    );
    const won = await this.#publish(tenant, key, record.id, async () => {
      await this.recheck(authorization);
      if (
        this.policy(tenant).version !== policyVersion ||
        ((await this.#currentHead(tenant, repo, record.view))?.id ?? null) !==
          record.base
      )
        throw new AuthorityError(
          'stale_result',
          'the check policy or base changed'
        );
    });
    if (won === true) return record;
    const winner = await receipt();
    if (winner === undefined)
      throw new AuthorityError('invalid_claim', 'missing check receipt');
    await this.recheck(authorization);
    return winner;
  }

  // Check again inside the publication slot, after committed landing retries.
  // A concurrent run either wins this slot or observes the new head.
  async #assertCurrentChecks(
    records: readonly EvidenceRecord[],
    attempt: string
  ) {
    for (const record of records) {
      if (record.check === null) continue;
      const prefix = checkPrefix(
        record,
        attempt,
        record.policyVersion,
        record.check.name
      );
      const run = record.check.run ?? 0;
      if (
        (run > 0 && (await this.#read<string>(prefix + run)) !== record.id) ||
        (await this.#read<string>(prefix + (run + 1))) !== undefined
      )
        throw new AuthorityError('stale_evidence', 'cite the latest check run');
    }
  }

  // Find the last consecutive receipt without scanning the history. Doubling
  // then bisecting takes at most two probes per bit of a safe integer.
  async #latestCheck(prefix: string) {
    let run = 0;
    let id: string | undefined;
    let upper = 1;
    for (;;) {
      const next = await this.#read<string>(prefix + upper);
      if (next === undefined) break;
      id = next;
      run = upper;
      upper *= 2;
    }
    while (upper - run > 1) {
      const mid = run + Math.floor((upper - run) / 2);
      const found = await this.#read<string>(prefix + mid);
      if (found === undefined) upper = mid;
      else {
        run = mid;
        id = found;
      }
    }
    return { run, id };
  }

  // Signs and stores one approval or check result. It takes no lock: a
  // landing re-checks everything about the record when it cites it.
  async #recordEvidence(
    authorization: Authorization,
    scope: 'approve' | 'review' | 'execute',
    candidate: Candidate,
    check: EvidenceRecord['check'],
    proposal?: string
  ): Promise<EvidenceRecord> {
    const { claims, action } = internalsOf(authorization);
    const kind = check === null ? 'approval' : 'check';
    if (action.scope !== scope) {
      throw new AuthorityError(
        'scope_denied',
        `recording ${kind === 'approval' ? 'an approval' : 'a check'} needs a ${scope} authorization`
      );
    }
    let version: EvidenceVersion = { v: 1 };
    if (proposal !== undefined || action.symbols !== undefined) {
      assertAttempt(proposal);
      version = { v: 2, symbols: action.symbols ?? null, proposal };
    }
    const c = canonicalCandidate(candidate);
    const { tenant } = claims;
    const { repo } = action;
    return this.#audited(
      {
        tenant,
        event: 'evidence.record',
        ...this.#who(claims),
        ...restrictions(action),
        scope,
        repo,
        paths: c.paths,
      },
      async () => {
        for (const path of c.paths) {
          if (!reaches(action.paths, action.except ?? [], path)) {
            throw new AuthorityError(
              'scope_denied',
              `${path} changed but is outside the authorized paths`
            );
          }
        }
        await this.recheck(authorization);
        const unsigned: UnsignedEvidence = {
          ...version,
          kind,
          tenant,
          repo,
          view: c.view,
          base: c.base,
          revision: c.revision,
          paths: c.paths,
          check,
          policyVersion: this.policy(tenant).version,
          service: this.did,
          at: this.#now(),
          requestedBy: requestedBy(claims),
          credentialIssuedAt: claims.issuedAt,
        };
        const signature = await this.#signer.sign(
          serviceSigningBytes(evidenceBytes(unsigned))
        );
        const record: EvidenceRecord = deepFreeze({
          ...unsigned,
          id: evidenceId(unsigned),
          signature: base64url(signature),
        });
        // The key is the hash of the content, so a record already there is
        // this same record.
        if (
          (await this.#publish(
            tenant,
            evidenceKey(tenant, record.id),
            record,
            () => this.recheck(authorization)
          )) !== true
        )
          await this.recheck(authorization);
        return record;
      },
      (record) =>
        `${record.check === null ? 'approval' : `check ${record.check.name} ${record.check.outcome}`} ${record.id} for ${record.view} at ${record.revision}`
    );
  }

  /**
   * One approval or check result by id, verified and frozen, or null when
   * the tenant has no evidence with that id.
   */
  async evidence(tenant: string, id: string): Promise<EvidenceRecord | null> {
    assertTenant(tenant);
    assertRecordId('an evidence id', id);
    const record = await this.#read<EvidenceRecord>(evidenceKey(tenant, id));
    if (record === undefined) return null;
    verifyEvidenceRecord(record, this.did);
    if (record.id !== id || record.tenant !== tenant) {
      throw new AuthorityError(
        'invalid_claim',
        'the evidence record is stored under another id or tenant'
      );
    }
    return deepFreeze(record);
  }

  /** True while the credential and keys that recorded `record` are not revoked. */
  async evidenceActive(record: EvidenceRecord): Promise<boolean> {
    assertTenant(record.tenant);
    await this.#syncTenant(record.tenant);
    return !this.#isRevoked(recorderOf(record));
  }

  // The cited evidence, each checked against the candidate about to land.
  // A record for another view, base, revision, set of paths or policy
  // version, or by a since-revoked credential, refuses the landing, so a
  // landing never names evidence that does not hold for it.
  async #citedEvidence(
    policy: TenantPolicy,
    content: HeadContent,
    ids: readonly string[],
    attempt: string,
    preview = false
  ): Promise<EvidenceRecord[]> {
    const records: EvidenceRecord[] = [];
    for (const id of ids) {
      const record = await this.evidence(content.tenant, id);
      if (record === null) {
        throw new AuthorityError(
          'invalid_claim',
          `${content.tenant} has no evidence ${id}`
        );
      }
      const stale = (why: string): never => {
        throw new AuthorityError('stale_evidence', `evidence ${id} ${why}`);
      };
      if (record.repo !== content.repo || record.view !== content.view) {
        stale(`is for ${record.repo} ${record.view}`);
      }
      if (record.base !== content.previous) {
        stale(
          `was recorded on base ${record.base ?? 'empty'}, but the view is at ${content.previous ?? 'empty'}; record it again for the new base`
        );
      }
      if (
        record.revision !== content.revision ||
        record.paths.length !== content.paths.length ||
        record.paths.some((path, i) => path !== content.paths[i])
      ) {
        stale('is for another revision or set of changed paths');
      }
      if (record.v === 2 && record.proposal !== attempt)
        stale('is for another proposal');
      if (record.policyVersion !== policy.version) {
        stale(
          `was recorded under policy version ${record.policyVersion}, and the policy is at version ${policy.version}; record it again`
        );
      }
      if (this.#isRevoked(recorderOf(record))) {
        if (preview) continue;
        stale('was recorded with a credential that has since been revoked');
      }
      records.push(record);
    }
    return records;
  }

  // One budget per base, shared by every agent. Each slot is immutable.
  // A retry can add evidence without spending again, but changing content
  // under the same attempt id cannot reuse a slot.
  async #attemptAvailable(
    content: HeadContent,
    attempt: string,
    limit: number,
    spend: boolean
  ): Promise<boolean> {
    const { tenant, repo, view, previous, revision, paths } = content;
    const prefix = `authority/resolution/${viewPath(tenant, repo, view)}${previous ?? 'initial'}/`;
    const id = digest(
      'thaddeus.authority.resolution.v1',
      JSON.stringify([attempt, revision, paths])
    );
    for (let slot = 0; slot < limit; slot++) {
      const key = prefix + slot;
      if (spend && (await this.#create(key, id))) return true;
      const used = await this.#read<string>(key);
      if (used === id || (!spend && used === undefined)) return true;
    }
    return false;
  }

  /** Explain a proposal against its recorded policy, even after the view moves. */
  async reviewAt(
    tenant: string,
    repo: string,
    view: string,
    version: number,
    context?: ReviewContext
  ): Promise<ReviewRequirement | undefined> {
    const current = this.policy(tenant);
    const policy =
      current.version === version
        ? current
        : await this.#readPolicy(policyKey(tenant, version));
    if (policy === undefined)
      throw new AuthorityError('invalid_claim', 'missing review policy');
    return reviewRequirement(policy, landingRule(policy, repo, view), context);
  }

  /** Evaluate indexed workspace evidence under the same gates as land, without spending budget. */
  async landingStatus(
    authorization: Authorization,
    candidate: Candidate & {
      readonly id: string;
      readonly baseVersion: number;
    },
    ids: readonly string[],
    workspace?: { backend: Backend; context: ReviewContext }
  ): Promise<LandingStatus> {
    const { tenant, repo } = authorization;
    const { view, base, revision, paths } = canonicalCandidate(candidate);
    if (
      authorization.scope !== 'read' ||
      !paths.every((path) => authorization.allows(path))
    )
      throw new AuthorityError(
        'scope_denied',
        'review needs read access to every changed path'
      );
    // Each principal can have a human and a delegated approval. Leave
    // room for the integrator, whose own approvals do not count.
    if (ids.length > 2 * (MAX_EVIDENCE + 1))
      throw new AuthorityError('malformed', 'too many review records');
    await this.recheck(authorization);
    const vetoes = await this.#syncVetoes(tenant, repo, view);
    const policy = this.policy(tenant);
    const content = {
      tenant,
      repo,
      view,
      previous: base,
      revision,
      paths,
      version: candidate.baseVersion + 1,
    };
    const runs = await Promise.all(
      (landingRule(policy, repo, view)?.checks ?? []).map((name) =>
        this.#latestCheck(
          checkPrefix(content, candidate.id, policy.version, name)
        )
      )
    );
    const records = await this.#citedEvidence(
      policy,
      content,
      [...ids, ...runs.flatMap(({ id }) => (id === undefined ? [] : [id]))],
      candidate.id,
      true
    );
    const status = await this.#requirements(
      policy,
      content,
      records,
      authorization,
      candidate.id,
      false,
      workspace?.backend === this.#backend ? workspace.context : undefined,
      runs
    );
    return (await this.#blockingVeto(policy, vetoes, paths)) === undefined
      ? status
      : { ...status, escalation: 'veto' };
  }

  // A human can satisfy both gates. Choose that approval first so a ready
  // candidate always fits in a single evidence list, even at the policy limit.
  async #requirements(
    policy: TenantPolicy,
    content: HeadContent,
    records: readonly EvidenceRecord[],
    actor: Pick<CredentialClaims, 'principal' | 'subject'>,
    attempt: string | undefined,
    spend: boolean,
    context?: ReviewContext,
    runs?: readonly { run: number; id: string | undefined }[]
  ): Promise<LandingStatus> {
    const { repo, view, paths } = content;
    const rule = landingRule(policy, repo, view);
    const review = reviewRequirement(policy, rule, context);
    const approvals = records.filter(
      (record) =>
        record.kind === 'approval' &&
        record.requestedBy.principal !== actor.principal &&
        record.requestedBy.subject !== actor.subject &&
        (review === undefined ||
          review.requirement === 'auto' ||
          context === undefined ||
          context.authors?.includes(record.requestedBy.principal) === false)
    );
    const human = approvals.find(
      ({ requestedBy }) =>
        requestedBy.kind === 'human' &&
        requestedBy.subject === requestedBy.principal &&
        (review?.requirement !== 'human' ||
          review.reviewers.includes(requestedBy.principal)) &&
        memberOf(policy, requestedBy.principal)?.kind === 'human'
    );
    const automation = rule?.automation;
    let escalation: LandingStatus['escalation'] = null;
    if (review?.requirement === 'human' && human === undefined)
      escalation = 'human_review';
    else if (automation !== undefined && human === undefined) {
      if (
        attempt === undefined ||
        !paths.every((path) =>
          reaches(automation.paths, automation.except ?? [], path)
        )
      )
        escalation = 'human_review';
      else if (
        !(await this.#attemptAvailable(
          content,
          attempt,
          automation.maxAttempts,
          spend
        ))
      )
        escalation = 'attempt_limit';
    }
    const distinct = new Map<string, string>();
    if (human !== undefined)
      distinct.set(human.requestedBy.principal, human.id);
    for (const approval of approvals) {
      const { principal } = approval.requestedBy;
      if (!distinct.has(principal)) distinct.set(principal, approval.id);
    }
    const requiredApprovals = Math.max(
      rule?.approvals ?? 0,
      review === undefined || review.requirement === 'auto' ? 0 : 1
    );
    const eligible = [...distinct.values()];
    const evidence = eligible.slice(
      0,
      Math.max(
        requiredApprovals,
        automation !== undefined && human !== undefined ? 1 : 0
      )
    );
    const checks = (rule?.checks ?? []).map((name, i) => {
      // A caller can include an older check among the supplied evidence.
      // Only the latest receipt can answer for the run shown in a preview.
      const match = records.find(
        (record) =>
          record.check?.name === name &&
          (runs === undefined || record.id === runs[i].id)
      );
      if (match?.check?.outcome === 'pass') evidence.push(match.id);
      return {
        name,
        outcome: match?.check?.outcome ?? ('pending' as const),
        run: runs?.[i].run ?? 0,
      };
    });
    return {
      policyVersion: policy.version,
      ...(review === undefined ? {} : { review }),
      requiredApprovals,
      approvals: eligible.length,
      humanApproved: human !== undefined,
      checks,
      escalation,
      evidence,
    };
  }

  // Attempted candidates spend budget even if checks fail.
  async #assertRules(
    policy: TenantPolicy,
    content: HeadContent,
    records: readonly EvidenceRecord[],
    claims: CredentialClaims,
    attempt?: string,
    context?: ReviewContext
  ): Promise<void> {
    const { repo, view } = content;
    const status = await this.#requirements(
      policy,
      content,
      records,
      claims,
      attempt,
      true,
      context
    );
    if (
      status.review?.classification === 'unavailable' &&
      status.review.reason === 'authorship'
    )
      throw new AuthorityError(
        'requirements_unmet',
        'create a fresh checkpoint for each source to establish review independence'
      );
    if (status.escalation === 'human_review')
      throw new AuthorityError(
        'requirements_unmet',
        status.review?.requirement === 'human'
          ? `${view} needs human approval from a semantic reviewer`
          : `${view} needs human approval outside its automated paths or without a landing attempt`
      );
    if (status.escalation === 'attempt_limit')
      throw new AuthorityError(
        'requirements_unmet',
        `${view} needs human approval, automated attempt limit reached (${landingRule(policy, repo, view)?.automation?.maxAttempts} per base)`
      );
    for (const record of records) {
      if (record.check?.outcome === 'fail') {
        throw new AuthorityError(
          'requirements_unmet',
          `check ${record.check.name} failed on this candidate`
        );
      }
    }
    if (status.approvals < status.requiredApprovals)
      throw new AuthorityError(
        'requirements_unmet',
        `${view} needs approvals from ${status.requiredApprovals} principals besides the one landing, and this landing has ${status.approvals}`
      );
    for (const check of status.checks) {
      if (check.outcome !== 'pass')
        throw new AuthorityError(
          'requirements_unmet',
          `${view} needs a passing ${check.name} check`
        );
    }
  }

  /**
   * Records a standing veto on a view under a `veto` authorization. It
   * covers the authorization's paths, less its `except`, and refuses every
   * landing that changes a path it reaches until the reviewer withdraws it.
   * In one process it runs between landings on the view, so it either lands
   * before a landing and refuses it, or after one and leaves that landing in
   * place. Across processes the publication slot decides the order.
   *
   * `attempt` makes a retry safe: the veto's id is derived from the
   * principal and the attempt, so a retry whose first answer was lost gets
   * the same veto back instead of recording a second one. Without it each
   * call records a new veto.
   * Pass `expected` when the decision depends on a reviewed head and policy.
   * They must still be current when a new veto is published.
   */
  veto(
    authorization: Authorization,
    input: {
      readonly view: string;
      readonly reason: string;
      readonly attempt?: string;
      readonly expected?: VetoCondition;
    }
  ): Promise<VetoRecord> {
    const { claims, action } = internalsOf(authorization);
    if (action.scope !== 'veto' || action.symbols !== undefined) {
      throw new AuthorityError(
        'scope_denied',
        'a veto needs a veto authorization'
      );
    }
    assertName('view', input.view);
    if (
      typeof input.reason !== 'string' ||
      input.reason.length === 0 ||
      input.reason.length > MAX_VETO_REASON
    ) {
      throw new AuthorityError(
        'malformed',
        `a veto gives a reason of 1-${MAX_VETO_REASON} characters`
      );
    }
    if (input.attempt !== undefined) assertAttempt(input.attempt);
    const { tenant } = claims;
    const { repo } = action;
    const id =
      input.attempt === undefined
        ? randomId()
        : digest(
            'thaddeus.authority.veto.v1',
            JSON.stringify([claims.principal, repo, input.view, input.attempt])
          ).slice(0, 32);
    return this.#shared(tenant, { repo, view: input.view }, () =>
      this.#audited(
        {
          tenant,
          event: 'veto.record',
          ...this.#who(claims),
          scope: 'veto',
          repo,
          paths: action.paths,
          ...restrictions(action),
        },
        async () => {
          await this.recheck(authorization);
          const vetoes = await this.#syncVetoes(tenant, repo, input.view);
          // The copy older releases read. A retry whose first try logged the
          // veto and lost its answer writes it here; one already there is
          // this veto.
          const copy = (veto: VetoRecord) =>
            this.#create(
              `${vetoPrefix(tenant, repo, input.view)}${veto.id}`,
              veto
            ).then(() => veto);
          const existing = vetoes.entries.get(id)?.veto;
          if (existing !== undefined) {
            return copy(sameVeto(existing, claims, action, input.reason));
          }
          const veto: VetoRecord = deepFreeze({
            v: 1,
            scope: 'veto',
            id,
            tenant,
            repo,
            view: input.view,
            paths: [...action.paths],
            except: [...(action.except ?? [])],
            reason: input.reason,
            policyVersion: this.policy(tenant).version,
            at: this.#now(),
            requestedBy: requestedBy(claims),
            credentialIssuedAt: claims.issuedAt,
          });
          const stored = await this.#appendVeto(
            authorization,
            input.view,
            { kind: 'veto', veto },
            input.expected
          );
          // Another try of the same attempt got there first.
          if (stored.kind === 'veto' && stored.veto !== veto) {
            return copy(sameVeto(stored.veto, claims, action, input.reason));
          }
          return copy(veto);
        },
        (veto) => `veto ${veto.id} on ${veto.view}`
      )
    );
  }

  /**
   * Withdraws a veto. Only the principal who recorded it may, under a live
   * `veto` authorization covering the whole veto. An admin lifts someone
   * else's veto by revoking their credential or removing their veto grant.
   * Withdrawing a veto already withdrawn keeps the first time.
   */
  withdrawVeto(
    authorization: Authorization,
    input: { readonly view: string; readonly veto: string }
  ): Promise<void> {
    const { claims, action } = internalsOf(authorization);
    if (action.scope !== 'veto' || action.symbols !== undefined) {
      throw new AuthorityError(
        'scope_denied',
        'withdrawing a veto needs a veto authorization'
      );
    }
    assertName('view', input.view);
    if (typeof input.veto !== 'string' || !VETO_ID.test(input.veto)) {
      throw new AuthorityError('malformed', 'a veto id is 32 hex digits');
    }
    const { tenant } = claims;
    const { repo } = action;
    return this.#shared(tenant, { repo, view: input.view }, () =>
      this.#audited(
        {
          tenant,
          event: 'veto.withdraw',
          ...this.#who(claims),
          scope: 'veto',
          repo,
          paths: action.paths,
          ...restrictions(action),
        },
        async () => {
          await this.recheck(authorization);
          const vetoes = await this.#syncVetoes(tenant, repo, input.view);
          const entry = vetoes.entries.get(input.veto);
          if (entry === undefined) {
            throw new AuthorityError(
              'malformed',
              `${input.view} has no veto ${input.veto}`
            );
          }
          if (entry.veto.requestedBy.principal !== claims.principal) {
            throw new AuthorityError(
              'policy_denied',
              `only ${entry.veto.requestedBy.principal} may withdraw veto ${input.veto}`
            );
          }
          const grants = [{ ...action, scopes: [action.scope] }];
          if (!coversVeto(grants, 'veto', entry.veto))
            throw new AuthorityError(
              'scope_denied',
              'withdrawal must cover every path of the veto'
            );
          const at = this.#now();
          if (entry.withdrawnAt === null) {
            await this.#appendVeto(authorization, input.view, {
              kind: 'withdrawn',
              id: input.veto,
              at,
              requestedBy: requestedBy(claims),
            });
          }
          // The copy older releases read, with the time the log kept. A
          // retry whose first try lost its answer writes it here too.
          await this.#create(
            `${vetoPrefix(tenant, repo, input.view)}${input.veto}/withdrawn`,
            {
              v: 1,
              id: input.veto,
              at: entry.withdrawnAt ?? at,
              requestedBy: requestedBy(claims),
            }
          );
          return `veto ${input.veto} on ${input.view}`;
        },
        (detail) => detail
      ).then(() => undefined)
    );
  }

  /** Every veto of a view, oldest first, with what it does right now. */
  async vetoes(
    tenant: string,
    repo: string,
    view: string
  ): Promise<VetoState[]> {
    assertTenant(tenant);
    assertName('repo', repo);
    assertName('view', view);
    // Read the policy after the vetoes, so every status is judged against
    // the policy and revocations of the same moment.
    const loaded = await this.#syncVetoes(tenant, repo, view);
    await this.#syncTenant(tenant);
    const policy = this.policy(tenant);
    const states = await Promise.all(
      [...loaded.entries.values()].map((entry) =>
        this.#vetoState(policy, entry)
      )
    );
    return states.sort((a, b) =>
      a.veto.at === b.veto.at
        ? byCodeUnit(a.veto.id, b.veto.id)
        : a.veto.at - b.veto.at
    );
  }

  // A view's vetoes and withdrawals, read forward from what this authority
  // has cached. The first read of a view also loads the vetoes recorded
  // before THA-68, which have no log entries, from their own keys.
  async #syncVetoes(
    tenant: string,
    repo: string,
    view: string
  ): Promise<ViewVetoes> {
    const prefix = vetoPrefix(tenant, repo, view);
    let state = this.#vetoes.get(prefix);
    if (state === undefined) {
      const loaded: ViewVetoes = { entries: new Map(), next: 0 };
      // A veto's key sorts before its withdrawal's.
      const keys = [...(await this.#backend.list(prefix))].sort(byCodeUnit);
      for (const key of keys) {
        const [id = '', marker] = key.slice(prefix.length).split('/');
        if (marker === undefined) {
          const veto = await this.#read<VetoRecord>(key);
          if (
            veto !== undefined &&
            veto.id === id &&
            veto.tenant === tenant &&
            veto.repo === repo &&
            veto.view === view
          ) {
            loaded.entries.set(id, {
              veto: deepFreeze(veto),
              withdrawnAt: null,
            });
          }
        } else if (marker === 'withdrawn') {
          const entry = loaded.entries.get(id);
          const withdrawal = await this.#read<{ at: number }>(key);
          if (entry !== undefined && withdrawal !== undefined) {
            entry.withdrawnAt = withdrawal.at;
          }
        }
      }
      if (!this.#vetoes.has(prefix)) this.#vetoes.set(prefix, loaded);
      state = this.#vetoes.get(prefix) ?? loaded;
    }
    for (;;) {
      const seq = state.next;
      const entry = await this.#read<VetoLogEntry>(
        vetoLogKey(tenant, repo, view, seq)
      );
      if (entry === undefined) return state;
      this.#applyVeto(state, entry, tenant, repo, view, seq);
    }
  }

  // Applies one veto log entry, once, and moves past it.
  #applyVeto(
    state: ViewVetoes,
    entry: VetoLogEntry,
    tenant: string,
    repo: string,
    view: string,
    seq: number
  ): void {
    if (entry.v !== 1 || entry.seq !== seq) {
      throw new AuthorityError(
        'invalid_claim',
        `the veto log entry stored as ${view} ${seq} is not that entry`
      );
    }
    if (entry.kind === 'veto') {
      const { veto } = entry;
      if (veto.tenant !== tenant || veto.repo !== repo || veto.view !== view) {
        throw new AuthorityError(
          'invalid_claim',
          `the veto log of ${view} holds a veto for another view`
        );
      }
      if (!state.entries.has(veto.id)) {
        state.entries.set(veto.id, {
          veto: deepFreeze(veto),
          withdrawnAt: null,
        });
      }
    } else {
      const found = state.entries.get(entry.id);
      if (found !== undefined && found.withdrawnAt === null) {
        found.withdrawnAt = entry.at;
      }
    }
    if (seq + 1 > state.next) state.next = seq + 1;
  }

  // Appends one entry to a view's veto log and returns the entry stored for
  // it. A veto whose id another try already logged returns that entry
  // instead of logging it twice.
  async #appendVeto(
    authorization: Authorization,
    view: string,
    fields:
      | { readonly kind: 'veto'; readonly veto: VetoRecord }
      | {
          readonly kind: 'withdrawn';
          readonly id: string;
          readonly at: number;
          readonly requestedBy: RequestedBy;
        },
    expected?: VetoCondition
  ): Promise<VetoLogEntry> {
    const { tenant, repo } = authorization;
    const state = await this.#syncVetoes(tenant, repo, view);
    for (let tries = 0; tries < APPEND_TRIES; tries++) {
      if (fields.kind === 'veto') {
        const found = state.entries.get(fields.veto.id);
        if (found !== undefined) {
          return { v: 1, seq: -1, kind: 'veto', veto: found.veto };
        }
      } else {
        const found = state.entries.get(fields.id);
        if (found !== undefined && found.withdrawnAt !== null) {
          return {
            v: 1,
            seq: -1,
            kind: 'withdrawn',
            id: fields.id,
            at: found.withdrawnAt,
            requestedBy: fields.requestedBy,
          };
        }
      }
      const seq = state.next;
      const entry: VetoLogEntry = { v: 1, seq, ...fields };
      const key = vetoLogKey(tenant, repo, view, seq);
      if (
        (await this.#publish(tenant, key, entry, async () => {
          await this.recheck(authorization);
          if (
            expected !== undefined &&
            (this.policy(tenant).version !== expected.policyVersion ||
              ((await this.#currentHead(tenant, repo, view))?.id ?? null) !==
                expected.base)
          )
            throw new AuthorityError(
              'stale_result',
              'the veto policy or base changed'
            );
        })) === true
      ) {
        this.#applyVeto(state, entry, tenant, repo, view, seq);
        return entry;
      }
      const stored = await this.#read<VetoLogEntry>(key);
      if (stored !== undefined) {
        this.#applyVeto(state, stored, tenant, repo, view, seq);
      }
    }
    throw new AuthorityError(
      'conflict',
      `the veto log of ${view} kept moving; retry`
    );
  }

  // A veto outlives its credential, but losing authority permanently
  // lapses it. A peer can miss both a downgrade and a re-grant between
  // reads, so check each intervening policy once, even after restart.
  async #vetoState(policy: TenantPolicy, entry: VetoEntry): Promise<VetoState> {
    const { veto, withdrawnAt, checkedThrough = veto.policyVersion } = entry;
    if (withdrawnAt !== null) return { veto, status: 'withdrawn', withdrawnAt };
    const covers = (version: TenantPolicy) => {
      const member = memberOf(version, veto.requestedBy.principal);
      return (
        member !== undefined &&
        coversVeto(member.grants, veto.scope ?? 'review', veto)
      );
    };
    let holds =
      checkedThrough !== null &&
      !this.#isRevoked(recorderOf(veto)) &&
      covers(policy);
    for (
      let v = (checkedThrough ?? policy.version) + 1;
      holds && v < policy.version;
      v++
    ) {
      const past = await this.#readPolicy(policyKey(policy.tenant, v));
      if (past?.version !== v || past.tenant !== policy.tenant)
        throw new AuthorityError(
          'invalid_claim',
          'missing policy in veto history'
        );
      holds = covers(past);
    }
    // A concurrent veto log read can run ahead of this policy snapshot.
    // An earlier policy says nothing about a veto recorded later.
    if (policy.version >= veto.policyVersion && entry.checkedThrough !== null)
      entry.checkedThrough = holds
        ? Math.max(entry.checkedThrough ?? 0, policy.version)
        : null;
    return { veto, status: holds ? 'standing' : 'lapsed', withdrawnAt: null };
  }

  // Throws `vetoed` when a standing veto reaches a path the landing changes.
  async #assertNotVetoed(
    policy: TenantPolicy,
    vetoes: ViewVetoes,
    changed: readonly string[]
  ): Promise<void> {
    const block = await this.#blockingVeto(policy, vetoes, changed);
    if (block !== undefined) {
      const { veto, hit } = block;
      throw new AuthorityError(
        'vetoed',
        `veto ${veto.id} by ${veto.requestedBy.subject} stands over ${hit}: ${veto.reason}`
      );
    }
  }

  async #blockingVeto(
    policy: TenantPolicy,
    vetoes: ViewVetoes,
    changed: readonly string[]
  ) {
    for (const entry of vetoes.entries.values()) {
      const { veto } = entry;
      const hit = changed.find((path) =>
        reaches(veto.paths, veto.except, path)
      );
      if (
        hit !== undefined &&
        (await this.#vetoState(policy, entry)).status === 'standing'
      )
        return { veto, hit };
    }
    return undefined;
  }

  /** Every audit record for a tenant, oldest first. */
  async audit(tenant: string): Promise<AuditRecord[]> {
    assertTenant(tenant);
    await this.#nextPublication(tenant);
    const keys = [
      ...(await this.#backend.list(`authority/audit/${tenant}/`)),
    ].sort(byCodeUnit);
    const records: AuditRecord[] = [];
    for (const key of keys) {
      const record = await this.#read<AuditRecord>(key);
      if (record !== undefined) records.push(record);
    }
    // A successful change and its audit share one immutable policy row.
    // A crash after publication or a retry cannot lose or duplicate it.
    // Older versions have a separate audit entry and no auditId.
    let previous: TenantPolicy | undefined;
    for (const key of [
      ...(await this.#backend.list(`${POLICY_PREFIX}${tenant}/`)),
    ].sort(byCodeUnit)) {
      const policy = await this.#readStoredPolicy(key);
      if (policy === undefined) continue;
      if (policy.auditId !== undefined) {
        records.push({
          id: policy.auditId,
          at: policy.changedAt,
          tenant,
          outcome: 'allow',
          policy: policyAudit(previous, policy),
          event: policy.changedBy === null ? 'tenant.create' : 'policy.change',
          ...(policy.changedBy === null
            ? { detail: `admins ${policy.admins.join(', ')}` }
            : { actor: policy.changedBy, detail: `version ${policy.version}` }),
        });
      }
      previous = policy;
    }
    return records.sort((a, b) => byCodeUnit(a.id, b.id));
  }

  #auditId(at: number): string {
    return `${pad(at, 15)}-${this.#instance}-${pad(this.#auditSeq++, 12)}`;
  }

  async #audit(record: Omit<AuditRecord, 'id' | 'at'>): Promise<void> {
    const at = this.#now();
    const id = this.#auditId(at);
    const full: AuditRecord = { id, at, ...record };
    await this.#backend.put(
      `authority/audit/${record.tenant}/${id}`,
      encodeRecord(full)
    );
  }

  // Runs `work` and audits its outcome. Refusals are always recorded; a
  // success is recorded unless `mode` is 'deny-only'. `base` may be a
  // function when `work` learns some of the record's fields as it runs.
  async #audited<T>(
    base: AuditBase | (() => AuditBase),
    work: () => Promise<T>,
    detail?: (value: T) => string,
    extra?: (value: T) => Partial<AuditRecord>,
    mode: 'all' | 'deny-only' = 'all'
  ): Promise<T> {
    const describe = typeof base === 'function' ? base : () => base;
    let value: T;
    try {
      value = await work();
    } catch (error) {
      if (error instanceof AuthorityError) {
        await this.#audit({
          ...describe(),
          outcome: 'deny',
          code: error.code,
          detail: error.message,
        });
      }
      throw error;
    }
    if (mode === 'all') {
      await this.#audit({
        ...describe(),
        ...extra?.(value),
        outcome: 'allow',
        ...(detail === undefined ? {} : { detail: detail(value) }),
      });
    }
    return value;
  }

  #who(claims: CredentialClaims): Partial<AuditRecord> {
    return {
      actor: claims.subject,
      principal: claims.principal,
      subject: claims.subject,
      kind: claims.kind,
      credential: claims.id,
    };
  }

  // The slot stays occupied forever. Drop its recovery copy once the
  // record is visible, so a later loss of history stays detectable.
  async #finishPublication(
    tenant: string,
    seq: number,
    slot: string,
    entry: { key: string; value: unknown } | null
  ): Promise<void> {
    if (entry !== null) {
      const [root, kind, owner] = entry.key.split('/');
      if (
        !workspaceRecord(tenant, entry.key) &&
        (root !== 'authority' ||
          owner !== tenant ||
          ![
            'head',
            'policy',
            'vetolog',
            'revocation',
            'check',
            'ticket',
            'audit',
            'evidence',
          ].includes(kind))
      ) {
        throw new AuthorityError(
          'invalid_claim',
          'invalid authority publication'
        );
      }
      await this.#create(entry.key, entry.value);
      await this.#backend.put(slot, encodeRecord(null));
    }
    this.#published.set(
      tenant,
      Math.max(seq + 1, this.#published.get(tenant) ?? 0)
    );
  }

  // No writer takes the next slot until the winning record is visible at
  // its normal key. A peer can finish the write if the writer dies.
  async #nextPublication(
    tenant: string
  ): Promise<{ slot: string; seq: number }> {
    for (;;) {
      const seq = this.#published.get(tenant) ?? 0;
      const slot = `authority/publication/${tenant}/${pad(seq, 12)}`;
      const entry = await this.#read<{ key: string; value: unknown } | null>(
        slot
      );
      if (entry === undefined) return { slot, seq };
      await this.#finishPublication(tenant, seq, slot, entry);
    }
  }

  // Queue same-process writers on the tenant publication slot so bursts across
  // unrelated workspaces do not burn APPEND_TRIES against each other. Read the
  // next empty slot BEFORE checking the gates. A gate writer racing that check
  // must win this same slot, forcing a fresh decision. Signing and evidence
  // reads stay independent across repositories.
  #publish(
    tenant: string,
    key: string,
    value: unknown,
    recheck?: () => Promise<boolean | void>
  ): Promise<boolean | 'retry'> {
    return this.#locks.mutex(`publish:${tenant}`, async () => {
      for (let tries = 0; tries < APPEND_TRIES; tries++) {
        const { slot, seq } = await this.#nextPublication(tenant);
        if ((await this.#backend.get(key)) !== undefined) return false;
        if ((await recheck?.()) === true) return 'retry';
        if (await this.#create(slot, { key, value })) {
          await this.#finishPublication(tenant, seq, slot, { key, value });
          return true;
        }
      }
      throw new AuthorityError(
        'conflict',
        'concurrent authority changes, retry'
      );
    });
  }

  // Creates `key` only if it is absent, so concurrent writers of a versioned
  // record cannot both succeed. The constructor checked putIfAbsent exists.
  #create(key: string, value: unknown): Promise<boolean> {
    return (
      this.#backend.putIfAbsent?.(key, encodeRecord(value)) ??
      Promise.resolve(false)
    );
  }
}
