import {
  type ActorClaim,
  type Authority,
  AuthorityError,
  type Authorization,
  type EvidenceRecord,
  type HolderKey,
  landingRule,
  MAX_EVIDENCE,
  type RequestedBy,
  type ServiceHeadRecord,
  type ServiceSigner,
} from '@thaddeus.run/authority';
import { PublicIdentity } from '@thaddeus.run/identity';
import { type Migrator, repositoryKey } from '@thaddeus.run/migrate';
import {
  address,
  type Backend,
  type ConditionalBackend,
  decodeRecord,
  encodeRecord,
} from '@thaddeus.run/store';
import { whileServedBy } from '@thaddeus.run/workspace';

import { MAX_CI_CHECKS } from '../../runner/ci-policy';
import { type CIService, releaseChecks } from './ci';
import { TrustedError } from './client';

export interface ReleaseArtifact {
  readonly name: string;
  readonly uri: string;
  readonly sha256: string;
  readonly size: number | null;
  readonly mediaType: string | null;
}

/**
 * The canonical release fields that an optional actor signature covers
 * (ADR 0006): the exact tag, published view head, revision, applicable policy,
 * auditable evidence ids, release notes and artifact manifest.
 */
export interface ReleaseContent {
  readonly tenant: string;
  readonly repo: string;
  readonly tag: string;
  readonly view: string;
  readonly version: number;
  readonly head: string;
  readonly revision: string;
  readonly policyVersion: number;
  readonly evidence: readonly string[];
  readonly notes: string | null;
  readonly artifacts: readonly ReleaseArtifact[];
}

/**
 * A service-authorized release stored inside the tenant object. `requestedBy`
 * is the service's attribution from the authorizing credential, never an actor
 * signature; `actorClaims` lists only verified signatures by actors over
 * `ReleaseContent`.
 */
export interface ServiceReleaseRecord extends ReleaseContent {
  readonly v: 1;
  readonly id: string;
  readonly service: string;
  readonly at: number;
  readonly attempt: string;
  readonly requestedBy: RequestedBy;
  readonly actorClaims: readonly ActorClaim[];
  readonly signature: string;
}

export interface CreateReleaseInput {
  readonly tag: string;
  readonly view: string;
  readonly version?: number;
  readonly head: string;
  readonly revision: string;
  readonly policyVersion: number;
  readonly evidence?: readonly string[];
  readonly notes: string | null;
  readonly artifacts: readonly ReleaseArtifact[];
  readonly attempt: string;
  readonly actorClaims?: readonly ActorClaim[];
}

export interface ReleaseCandidate {
  readonly view: string;
  readonly version: number;
  readonly head: string;
  readonly revision: string;
  readonly policyVersion: number;
  readonly requiredChecks: readonly string[];
  readonly requiredApprovals: number;
  readonly approvals: number;
  readonly checks: readonly {
    readonly name: string;
    readonly outcome: 'pass' | 'fail' | 'missing';
    readonly evidenceId: string | null;
  }[];
  readonly evidence: readonly string[];
  readonly vetoed: boolean;
  readonly eligible: boolean;
  readonly reason: string | null;
}

export interface ServiceReleaseSummary {
  readonly id: string;
  readonly service: string;
  readonly at: number;
  readonly view: string;
  readonly version: number;
}

export type StoredReleaseSummary =
  | {
      readonly tag: string;
      readonly state: 'verified';
      readonly release: ServiceReleaseSummary;
    }
  | { readonly tag: string; readonly state: 'unverified' };

export interface StoredReleasePage {
  readonly releases: StoredReleaseSummary[];
  readonly next: string | null;
}

export type StoredReleaseDetail =
  | {
      readonly tag: string;
      readonly state: 'verified';
      readonly release: ServiceReleaseRecord;
      readonly evidence: readonly EvidenceRecord[];
    }
  | { readonly tag: string; readonly state: 'unverified' };

export interface ReleaseService extends Pick<CIService, 'ci'> {
  readonly authority: Authority;
  readonly backend: Backend & ConditionalBackend;
  readonly migrator: Migrator;
  readonly signer: ServiceSigner;
  readonly now: () => number;
}

interface AttemptRecord {
  readonly v: 1;
  readonly attempt: string;
  readonly principal: string;
  readonly tag: string;
  readonly requestHash: string;
}

const RELEASE_DOMAIN = 'thaddeus.hub.release.v1';
const ACTOR_CLAIM_DOMAIN = 'thaddeus.hub.release.actor-claim.v1';
const PREHASH_PREFIX = 'thaddeus.hub.release.prehash.v1\0';
const ATTEMPT_DOMAIN = 'thaddeus.hub.release.attempt.v1\0';
const REQUEST_DOMAIN = 'thaddeus.hub.release.request.v1\0';

const SERVICE_SIGN_MAX = 4096;
const MAX_NOTES = 65_536;
// Clients can echo the full preview. Only verified post-land receipts
// get the extra slots when evaluating the candidate.
const MAX_RELEASE_EVIDENCE = MAX_EVIDENCE + MAX_CI_CHECKS;
const MAX_ARTIFACTS = 64;
const MAX_ACTOR_CLAIMS = 16;
const MAX_LIST_TAGS = 500;
const MAX_EXISTENCE_CHECK = 64;
const HEX64 = /^[0-9a-f]{64}$/;
// oxlint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const encoder = new TextEncoder();

const byCodeUnit = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

function utf8(text: string): Uint8Array {
  return encoder.encode(text);
}

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary)
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

function fromBase64url(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) {
    throw new TrustedError('malformed', 'expected base64url text');
  }
  const b64 = text.replaceAll('-', '+').replaceAll('_', '/');
  const bytes = Uint8Array.from(
    atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)),
    (c) => c.charCodeAt(0)
  );
  if (base64url(bytes) !== text) {
    throw new TrustedError('malformed', 'expected canonical base64url text');
  }
  return bytes;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validName(value: unknown, max = 256): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= max &&
    !CONTROL.test(value)
  );
}

function validTag(value: unknown): value is string {
  if (
    !validName(value) ||
    value.trim() !== value ||
    value === '.' ||
    value === '..'
  ) {
    return false;
  }
  try {
    encodeURIComponent(value);
    return true;
  } catch {
    return false;
  }
}

function parseArtifact(value: unknown): ReleaseArtifact {
  if (!isObject(value)) {
    throw new TrustedError('malformed', 'each artifact must be an object');
  }
  const { name, uri, sha256, size, mediaType } = value;
  if (!validName(name)) {
    throw new TrustedError(
      'malformed',
      'artifact name must be a non-empty string'
    );
  }
  if (!validName(uri, 2048)) {
    throw new TrustedError(
      'malformed',
      'artifact uri must be a non-empty string'
    );
  }
  if (typeof sha256 !== 'string' || !HEX64.test(sha256)) {
    throw new TrustedError(
      'malformed',
      'artifact sha256 must be 64 lowercase hex characters'
    );
  }
  if (
    size !== null &&
    (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0)
  ) {
    throw new TrustedError(
      'malformed',
      'artifact size must be a non-negative integer or null'
    );
  }
  if (mediaType !== null && !validName(mediaType)) {
    throw new TrustedError(
      'malformed',
      'artifact mediaType must be a non-empty string or null'
    );
  }
  return { name, uri, sha256, size, mediaType };
}

function parseActorClaims(value: unknown): ActorClaim[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_ACTOR_CLAIMS) {
    throw new TrustedError(
      'malformed',
      `actorClaims must be an array of at most ${MAX_ACTOR_CLAIMS} claims`
    );
  }
  const seen = new Set<string>();
  return value.map((item): ActorClaim => {
    if (!isObject(item)) {
      throw new TrustedError('malformed', 'each actor claim must be an object');
    }
    const { did, signature } = item;
    if (typeof did !== 'string' || typeof signature !== 'string') {
      throw new TrustedError(
        'malformed',
        'actor claim needs did and signature'
      );
    }
    try {
      PublicIdentity.fromDid(did);
    } catch {
      throw new TrustedError(
        'malformed',
        'actor claim did must be an ed25519 did:key'
      );
    }
    if (seen.has(did)) {
      throw new TrustedError('malformed', `duplicate actor claim for ${did}`);
    }
    seen.add(did);
    if (signature.length !== 86) {
      throw new TrustedError('malformed', 'actor claim signature is malformed');
    }
    fromBase64url(signature);
    return { did, signature };
  });
}

/**
 * Validates and normalizes an untrusted release creation request at the HTTP
 * boundary so neither the Worker nor the tenant object touches raw fields.
 */
export function parseCreateRelease(value: unknown): CreateReleaseInput {
  if (!isObject(value)) {
    throw new TrustedError('malformed', 'release request must be an object');
  }
  const {
    tag,
    view = 'main',
    version,
    head,
    revision,
    policyVersion,
    evidence,
    notes = null,
    artifacts = [],
    attempt,
    actorClaims,
  } = value;
  if (!validTag(tag)) {
    throw new TrustedError(
      'malformed',
      'tag must be 1-256 characters, trimmed, with no control characters, and not . or ..'
    );
  }
  if (!validName(view)) {
    throw new TrustedError('malformed', 'view must be a valid view name');
  }
  if (
    version !== undefined &&
    (typeof version !== 'number' ||
      !Number.isSafeInteger(version) ||
      version < 1)
  ) {
    throw new TrustedError('malformed', 'version must be a positive integer');
  }
  if (typeof head !== 'string' || !HEX64.test(head)) {
    throw new TrustedError(
      'malformed',
      'head must be 64 lowercase hex characters'
    );
  }
  if (!validName(revision)) {
    throw new TrustedError('malformed', 'revision must be a non-empty string');
  }
  if (
    typeof policyVersion !== 'number' ||
    !Number.isSafeInteger(policyVersion) ||
    policyVersion < 0
  ) {
    throw new TrustedError(
      'malformed',
      'policyVersion must be a non-negative integer'
    );
  }
  let parsedEvidence: string[] | undefined;
  if (evidence !== undefined) {
    if (!Array.isArray(evidence) || evidence.length > MAX_RELEASE_EVIDENCE) {
      throw new TrustedError(
        'malformed',
        `evidence must be an array of at most ${MAX_RELEASE_EVIDENCE} ids`
      );
    }
    for (const id of evidence) {
      if (typeof id !== 'string' || !HEX64.test(id)) {
        throw new TrustedError(
          'malformed',
          'each evidence id must be 64 lowercase hex characters'
        );
      }
    }
    parsedEvidence = [...new Set(evidence as string[])].sort(byCodeUnit);
  }
  if (
    notes !== null &&
    (typeof notes !== 'string' ||
      notes.length === 0 ||
      notes.length > MAX_NOTES)
  ) {
    throw new TrustedError(
      'malformed',
      `notes must be null or a non-empty string of at most ${MAX_NOTES} characters`
    );
  }
  if (!Array.isArray(artifacts) || artifacts.length > MAX_ARTIFACTS) {
    throw new TrustedError(
      'malformed',
      `artifacts must be an array of at most ${MAX_ARTIFACTS} entries`
    );
  }
  const parsedArtifacts = artifacts.map(parseArtifact);
  if (!validName(attempt)) {
    throw new TrustedError('malformed', 'attempt must be 1-256 characters');
  }
  const claims = parseActorClaims(actorClaims);
  return {
    tag,
    view,
    ...(version === undefined ? {} : { version }),
    head,
    revision,
    policyVersion,
    ...(parsedEvidence === undefined ? {} : { evidence: parsedEvidence }),
    notes,
    artifacts: parsedArtifacts,
    attempt,
    ...(claims.length === 0 ? {} : { actorClaims: claims }),
  };
}

function contentTuple(content: ReleaseContent): unknown[] {
  return [
    content.tenant,
    content.repo,
    content.tag,
    content.view,
    content.version,
    content.head,
    content.revision,
    content.policyVersion,
    [...content.evidence].sort(byCodeUnit),
    content.notes,
    content.artifacts.map((a) => [
      a.name,
      a.uri,
      a.sha256,
      a.size,
      a.mediaType,
    ]),
  ];
}

/** Domain-separated canonical bytes an actor optionally signs for a release. */
export function releaseActorClaimBytes(content: ReleaseContent): Uint8Array {
  return utf8(
    `${ACTOR_CLAIM_DOMAIN}\n${JSON.stringify(contentTuple(content))}`
  );
}

/** Signs the exact release content with an actor key (optional signature). */
export function signReleaseActorClaim(
  actor: HolderKey,
  content: ReleaseContent
): ActorClaim {
  return {
    did: actor.did,
    signature: base64url(actor.sign(releaseActorClaimBytes(content))),
  };
}

/** True when `claim` is a valid Ed25519 signature by `claim.did` over `content`. */
export function verifyReleaseActorClaim(
  content: ReleaseContent,
  claim: ActorClaim
): boolean {
  if (
    !isObject(claim) ||
    typeof claim.did !== 'string' ||
    typeof claim.signature !== 'string' ||
    claim.signature.length !== 86
  ) {
    return false;
  }
  try {
    return PublicIdentity.fromDid(claim.did).verify(
      releaseActorClaimBytes(content),
      fromBase64url(claim.signature)
    );
  } catch {
    return false;
  }
}

type UnsignedServiceRelease = Omit<ServiceReleaseRecord, 'id' | 'signature'>;

// AWS KMS Ed25519 rejects raw messages over 4096 bytes. Hash longer release
// payloads under a distinct prefix so large notes or manifests sign cleanly.
function signingPayload(bytes: Uint8Array): Uint8Array {
  if (bytes.byteLength <= SERVICE_SIGN_MAX) return bytes;
  return utf8(`${PREHASH_PREFIX}${address(bytes)}`);
}

function serviceReleaseBytes(record: UnsignedServiceRelease): Uint8Array {
  return utf8(
    `${RELEASE_DOMAIN}\n${JSON.stringify([
      record.v,
      record.service,
      record.at,
      contentTuple(record),
      [
        record.requestedBy.principal,
        record.requestedBy.subject,
        record.requestedBy.kind,
        record.requestedBy.credential,
      ],
      record.actorClaims.map((c) => [c.did, c.signature]),
      record.attempt,
    ])}`
  );
}

/**
 * Verifies a stored or portable service release record: field structure,
 * content id, service Ed25519 signature, optional tenant/repo/tag binding, and
 * every optional actor claim. Fail-closed on any malformed or tampered data.
 */
export function verifyServiceRelease(
  value: unknown,
  service: string,
  expected?: {
    readonly tenant: string;
    readonly repo: string;
    readonly tag: string;
  }
): value is ServiceReleaseRecord {
  try {
    if (!isObject(value)) return false;
    const record = value as Partial<ServiceReleaseRecord>;
    if (
      record.v !== 1 ||
      record.service !== service ||
      typeof record.id !== 'string' ||
      !HEX64.test(record.id) ||
      typeof record.signature !== 'string' ||
      record.signature.length !== 86 ||
      typeof record.at !== 'number' ||
      !Number.isSafeInteger(record.at) ||
      !validName(record.tenant) ||
      !validName(record.repo) ||
      !validTag(record.tag) ||
      !validName(record.view) ||
      typeof record.version !== 'number' ||
      !Number.isSafeInteger(record.version) ||
      record.version < 1 ||
      typeof record.head !== 'string' ||
      !HEX64.test(record.head) ||
      !validName(record.revision) ||
      typeof record.policyVersion !== 'number' ||
      !Number.isSafeInteger(record.policyVersion) ||
      record.policyVersion < 0 ||
      !Array.isArray(record.evidence) ||
      record.evidence.length > MAX_RELEASE_EVIDENCE ||
      record.evidence.some((id) => typeof id !== 'string' || !HEX64.test(id)) ||
      (record.notes !== null &&
        (typeof record.notes !== 'string' ||
          record.notes.length === 0 ||
          record.notes.length > MAX_NOTES)) ||
      !Array.isArray(record.artifacts) ||
      record.artifacts.length > MAX_ARTIFACTS ||
      !validName(record.attempt) ||
      !isObject(record.requestedBy) ||
      !Array.isArray(record.actorClaims) ||
      record.actorClaims.length > MAX_ACTOR_CLAIMS
    ) {
      return false;
    }
    if (
      expected !== undefined &&
      (record.tenant !== expected.tenant ||
        record.repo !== expected.repo ||
        record.tag !== expected.tag)
    ) {
      return false;
    }
    const { principal, subject, kind, credential } =
      record.requestedBy as Partial<RequestedBy>;
    if (
      typeof principal !== 'string' ||
      typeof subject !== 'string' ||
      (kind !== 'human' && kind !== 'agent' && kind !== 'worker') ||
      typeof credential !== 'string' ||
      credential.length === 0
    ) {
      return false;
    }
    const artifacts = record.artifacts.map(parseArtifact);
    const claims = parseActorClaims(record.actorClaims);
    const evidence = [...record.evidence];
    const sorted = [...new Set(evidence)].sort(byCodeUnit);
    if (
      sorted.length !== evidence.length ||
      sorted.some((id, i) => id !== evidence[i])
    ) {
      return false;
    }
    const unsigned: UnsignedServiceRelease = {
      v: 1,
      tenant: record.tenant,
      repo: record.repo,
      tag: record.tag,
      view: record.view,
      version: record.version,
      head: record.head,
      revision: record.revision,
      policyVersion: record.policyVersion,
      evidence,
      notes: record.notes,
      artifacts,
      service: record.service,
      at: record.at,
      attempt: record.attempt,
      requestedBy: { principal, subject, kind, credential },
      actorClaims: claims,
    };
    const bytes = serviceReleaseBytes(unsigned);
    if (address(bytes) !== record.id) return false;
    const sig = fromBase64url(record.signature);
    if (!PublicIdentity.fromDid(service).verify(signingPayload(bytes), sig)) {
      return false;
    }
    return claims.every((claim) => verifyReleaseActorClaim(unsigned, claim));
  } catch {
    return false;
  }
}

function tagPrefix(tenant: string, repo: string): string {
  return `trusted/${tenant}/${repositoryKey(repo)}/release/tag/`;
}

function tagKey(tenant: string, repo: string, tag: string): string {
  return `${tagPrefix(tenant, repo)}${encodeURIComponent(tag)}`;
}

function attemptKey(
  tenant: string,
  repo: string,
  principal: string,
  attempt: string
): string {
  const id = address(
    utf8(`${ATTEMPT_DOMAIN}${JSON.stringify([principal, attempt])}`)
  );
  return `trusted/${tenant}/${repositoryKey(repo)}/release/attempt/${id}`;
}

function requestDigest(input: CreateReleaseInput): string {
  return address(
    utf8(
      `${REQUEST_DOMAIN}${JSON.stringify([
        input.tag,
        input.view,
        input.version ?? null,
        input.head,
        input.revision,
        input.policyVersion,
        input.evidence === undefined
          ? null
          : [...input.evidence].sort(byCodeUnit),
        input.notes,
        input.artifacts.map((a) => [
          a.name,
          a.uri,
          a.sha256,
          a.size,
          a.mediaType,
        ]),
        (input.actorClaims ?? []).map((c) => [c.did, c.signature]),
      ])}`
    )
  );
}

function matchesStored(
  stored: ServiceReleaseRecord,
  input: CreateReleaseInput
): boolean {
  const claims = input.actorClaims ?? [];
  return (
    stored.tag === input.tag &&
    stored.view === input.view &&
    (input.version === undefined || stored.version === input.version) &&
    stored.head === input.head &&
    stored.revision === input.revision &&
    stored.policyVersion === input.policyVersion &&
    stored.notes === input.notes &&
    JSON.stringify(stored.artifacts) === JSON.stringify(input.artifacts) &&
    JSON.stringify(stored.actorClaims) === JSON.stringify(claims) &&
    (input.evidence === undefined ||
      input.evidence.every((id) => stored.evidence.includes(id)))
  );
}

function tryDecode(bytes: Uint8Array): unknown {
  try {
    return decodeRecord(bytes);
  } catch {
    throw new TrustedError(
      'invalid_record',
      'Stored release record is invalid'
    );
  }
}

function isAttemptRecord(
  value: unknown,
  attempt: string,
  principal: string
): value is AttemptRecord {
  return (
    isObject(value) &&
    value.v === 1 &&
    value.attempt === attempt &&
    value.principal === principal &&
    typeof value.tag === 'string' &&
    validTag(value.tag) &&
    typeof value.requestHash === 'string' &&
    HEX64.test(value.requestHash)
  );
}

function samePaths(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((p, i) => p === b[i]);
}

async function requireServed(
  migrator: Migrator,
  tenant: string,
  repo: string
): Promise<void> {
  if ((await migrator.served(tenant, repo)) === null) {
    throw new TrustedError('wrong_state', 'Repository is not served');
  }
}

interface VerifiedTarget {
  readonly policyVersion: number;
  readonly head: ServiceHeadRecord;
  readonly records: readonly EvidenceRecord[];
  readonly evidenceIds: readonly string[];
}

// Checks every evidence record bound to `head` against the active policy,
// standing vetoes, and revocation state. Used on both creation and preview.
async function evaluateTarget(
  service: Pick<ReleaseService, 'authority' | 'backend' | 'ci' | 'now'>,
  tenant: string,
  repo: string,
  view: string,
  head: ServiceHeadRecord,
  extraEvidence: readonly string[] | undefined,
  strict: boolean
): Promise<{
  readonly candidate: ReleaseCandidate;
  readonly records: readonly EvidenceRecord[];
}> {
  const { authority } = service;
  const post = await releaseChecks(service, head);
  const policy = authority.policy(tenant);
  const vetoes = await authority.vetoes(tenant, repo, view);
  const vetoed = vetoes.some((v) => v.status === 'standing');
  const rule = landingRule(policy, repo, view);
  const requiredChecks = [...(rule?.checks ?? []), ...post.map((c) => c.name)];
  const requiredApprovals = rule?.approvals ?? 0;

  const headEvidence = head.v === 2 ? head.evidence : [];
  const headEvidenceSet = new Set(headEvidence);
  const postIds = post.flatMap((c) => (c.id ? [c.id] : []));
  const cited = [
    ...new Set([...headEvidence, ...postIds, ...(extraEvidence ?? [])]),
  ].sort(byCodeUnit);
  if (cited.length > MAX_EVIDENCE + postIds.length) {
    throw new AuthorityError(
      'malformed',
      `evidence must list at most ${MAX_EVIDENCE} ids besides required post-land checks`
    );
  }

  const records: EvidenceRecord[] = [];
  let previewReason: string | null = null;
  for (const id of cited) {
    let rec: EvidenceRecord | null;
    try {
      rec = await authority.evidence(tenant, id);
    } catch {
      if (strict) {
        throw new AuthorityError('invalid_claim', `evidence ${id} is invalid`);
      }
      previewReason ??= 'Cited evidence is invalid.';
      continue;
    }
    if (rec === null) {
      if (strict) {
        throw new AuthorityError('invalid_claim', `missing evidence ${id}`);
      }
      previewReason ??= 'Cited evidence is missing.';
      continue;
    }
    const stale = (why: string): void => {
      if (strict) {
        throw new AuthorityError('stale_evidence', `evidence ${id} ${why}`);
      }
      previewReason ??= `Evidence ${id.slice(0, 12)} ${why}.`;
    };
    if (
      rec.repo !== repo ||
      rec.view !== view ||
      rec.base !== head.previous ||
      rec.revision !== head.revision ||
      !samePaths(rec.paths, head.paths)
    ) {
      stale('does not match this exact revision');
      continue;
    }
    if (rec.v === 2 && (head.v !== 2 || rec.proposal !== head.attempt)) {
      stale('is for another proposal');
      continue;
    }
    const expectedPolicy = headEvidenceSet.has(id)
      ? head.policyVersion
      : policy.version;
    if (rec.policyVersion !== expectedPolicy) {
      stale(`was recorded under policy version ${rec.policyVersion}`);
      continue;
    }
    if (!(await authority.evidenceActive(rec))) {
      stale('was recorded with a credential that has since been revoked');
      continue;
    }
    records.push(rec);
  }

  const failedCheck = records.find(
    (r) => r.kind === 'check' && r.check?.outcome !== 'pass'
  );
  const passingChecks = records.filter(
    (r) => r.kind === 'check' && r.check?.outcome === 'pass'
  );
  const approvalPrincipals = new Set(
    records
      .filter((r) => r.kind === 'approval')
      .map((r) => r.requestedBy.principal)
  );

  const checkNames = [
    ...new Set([
      ...requiredChecks,
      ...records.flatMap((r) => (r.check === null ? [] : [r.check.name])),
    ]),
  ].sort(byCodeUnit);
  const checks = checkNames.map((name) => {
    const expected = post.find((c) => c.name === name);
    const match = records.find(
      (r) =>
        r.check?.name === name &&
        (expected === undefined || expected.id === r.id)
    );
    return {
      name,
      outcome: match?.check?.outcome ?? ('missing' as const),
      evidenceId: match?.id ?? null,
    };
  });

  const missingCheck =
    post.find((c) => !c.id)?.name ??
    requiredChecks.find(
      (name) => !passingChecks.some((r) => r.check?.name === name)
    );
  const needsSemanticReviewer =
    rule?.semanticReview !== undefined &&
    head.v === 1 &&
    !records.some(
      (r) =>
        r.kind === 'approval' &&
        r.requestedBy.kind === 'human' &&
        r.requestedBy.subject === r.requestedBy.principal &&
        rule.semanticReview?.reviewers.includes(r.requestedBy.principal) ===
          true
    );

  let reason: string | null = previewReason;
  if (vetoed) {
    reason = `A standing veto blocks releases on ${view}.`;
  } else if (failedCheck?.check != null) {
    reason = `Check ${failedCheck.check.name} failed on this revision.`;
  } else if (missingCheck !== undefined) {
    reason = `${view} needs a passing ${missingCheck} check under policy ${policy.version}.`;
  } else if (passingChecks.length === 0) {
    reason = `${view} version ${head.version} has no passing test evidence for this revision.`;
  } else if (approvalPrincipals.size < requiredApprovals) {
    reason = `${view} needs ${requiredApprovals} approvals under policy ${policy.version}.`;
  } else if (needsSemanticReviewer) {
    reason = `${view} needs human approval from a semantic reviewer under policy ${policy.version}.`;
  }

  if (strict) {
    if (vetoed) {
      throw new AuthorityError(
        'vetoed',
        `a standing veto blocks releases on ${view}`
      );
    }
    if (failedCheck?.check != null) {
      throw new AuthorityError(
        'requirements_unmet',
        `check ${failedCheck.check.name} failed on this revision`
      );
    }
    if (missingCheck !== undefined) {
      throw new AuthorityError(
        'requirements_unmet',
        `${view} needs a passing ${missingCheck} check`
      );
    }
    if (passingChecks.length === 0) {
      throw new AuthorityError(
        'requirements_unmet',
        `${view} version ${head.version} has no passing test evidence for this revision`
      );
    }
    if (approvalPrincipals.size < requiredApprovals) {
      throw new AuthorityError(
        'requirements_unmet',
        `${view} needs ${requiredApprovals} approvals, and this revision has ${approvalPrincipals.size}`
      );
    }
    if (needsSemanticReviewer) {
      throw new AuthorityError(
        'requirements_unmet',
        `${view} needs human approval from a semantic reviewer`
      );
    }
  }

  return {
    records,
    candidate: {
      view,
      version: head.version,
      head: head.id,
      revision: head.revision,
      policyVersion: policy.version,
      requiredChecks,
      requiredApprovals,
      approvals: approvalPrincipals.size,
      checks,
      evidence: records.map((r) => r.id),
      vetoed,
      eligible: reason === null,
      reason,
    },
  };
}

/**
 * Computes what the Releases page shows to an integrator before creating a
 * release: the current view head, revision, applicable policy version, and
 * whether verified test evidence satisfies the policy.
 */
export async function inspectReleaseCandidate(
  service: Pick<
    ReleaseService,
    'authority' | 'migrator' | 'backend' | 'ci' | 'now'
  >,
  auth: Authorization,
  view: string
): Promise<ReleaseCandidate | null> {
  if (auth.scope !== 'integrate' || !auth.whole) {
    throw new AuthorityError(
      'scope_denied',
      'Creating a release requires full integrate access'
    );
  }
  if (!validName(view)) {
    throw new TrustedError('malformed', 'view must be a valid view name');
  }
  const { tenant, repo } = auth;
  await service.authority.recheck(auth);
  await requireServed(service.migrator, tenant, repo);
  const head = await service.authority.head(tenant, repo, view);
  if (head === null || head.version === 0) return null;
  const { candidate } = await evaluateTarget(
    service,
    tenant,
    repo,
    view,
    head,
    undefined,
    false
  );
  return candidate;
}

/**
 * Lists a bounded page of service-authorized releases stored for `repo`,
 * verifying each record's signature and actor claims and returning compact
 * list metadata (omitting notes, manifest, evidence, and signatures). Damaged
 * records stay visible as `unverified`. Pass `next` as `after` to continue.
 */
export async function listServiceReleases(
  service: Pick<ReleaseService, 'authority' | 'backend' | 'migrator'>,
  auth: Authorization,
  options?: { readonly after?: string; readonly limit?: number }
): Promise<StoredReleasePage> {
  if (auth.scope !== 'read' || !auth.whole) {
    throw new AuthorityError(
      'scope_denied',
      'Releases require full read access'
    );
  }
  const after = options?.after;
  if (after !== undefined && !validTag(after)) {
    throw new TrustedError('malformed', 'after cursor is invalid');
  }
  const limit = options?.limit ?? MAX_LIST_TAGS;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST_TAGS) {
    throw new TrustedError(
      'malformed',
      `limit must be an integer between 1 and ${MAX_LIST_TAGS}`
    );
  }
  const { tenant, repo } = auth;
  await requireServed(service.migrator, tenant, repo);
  const prefix = tagPrefix(tenant, repo);
  const afterKey = after === undefined ? null : tagKey(tenant, repo, after);
  const allEntries: { readonly key: string; readonly tag: string }[] = [];
  for (const key of await service.backend.list(prefix)) {
    if (!key.startsWith(prefix)) continue;
    const encoded = key.slice(prefix.length);
    let tag: string;
    try {
      tag = decodeURIComponent(encoded);
    } catch {
      continue;
    }
    if (!validTag(tag) || encodeURIComponent(tag) !== encoded) continue;
    if (afterKey !== null && byCodeUnit(key, afterKey) <= 0) continue;
    allEntries.push({ key, tag });
  }
  allEntries.sort((a, b) => byCodeUnit(a.key, b.key));
  const page = allEntries.slice(0, limit);
  const next = allEntries.length > limit ? (page.at(-1)?.tag ?? null) : null;
  const verified: Extract<StoredReleaseSummary, { state: 'verified' }>[] = [];
  const damaged: Extract<StoredReleaseSummary, { state: 'unverified' }>[] = [];
  for (const { key, tag } of page) {
    const bytes = await service.backend.get(key);
    if (bytes === undefined) continue;
    let decoded: unknown;
    try {
      decoded = decodeRecord(bytes);
    } catch {
      damaged.push({ tag, state: 'unverified' });
      continue;
    }
    if (
      verifyServiceRelease(decoded, service.authority.did, {
        tenant,
        repo,
        tag,
      })
    ) {
      verified.push({
        tag,
        state: 'verified',
        release: {
          id: decoded.id,
          service: decoded.service,
          at: decoded.at,
          view: decoded.view,
          version: decoded.version,
        },
      });
    } else {
      damaged.push({ tag, state: 'unverified' });
    }
  }
  verified.sort((a, b) =>
    b.release.at !== a.release.at
      ? b.release.at - a.release.at
      : byCodeUnit(a.tag, b.tag)
  );
  damaged.sort((a, b) => byCodeUnit(a.tag, b.tag));
  return { releases: [...verified, ...damaged], next };
}

/**
 * Returns the subset of `tags` present in the tenant's service release store
 * (verified or unverified) so source continuation pages apply the same
 * service-tag precedence as the initial list and detail lookup.
 */
export async function existingServiceReleaseTags(
  service: Pick<ReleaseService, 'backend' | 'migrator'>,
  auth: Authorization,
  tags: readonly string[]
): Promise<string[]> {
  if (auth.scope !== 'read' || !auth.whole) {
    throw new AuthorityError(
      'scope_denied',
      'Releases require full read access'
    );
  }
  if (!Array.isArray(tags) || tags.length > MAX_EXISTENCE_CHECK) {
    throw new TrustedError(
      'malformed',
      `tags must be an array of at most ${MAX_EXISTENCE_CHECK} entries`
    );
  }
  const { tenant, repo } = auth;
  await requireServed(service.migrator, tenant, repo);
  const present: string[] = [];
  for (const tag of new Set(tags)) {
    if (!validTag(tag)) continue;
    if ((await service.backend.get(tagKey(tenant, repo, tag))) !== undefined) {
      present.push(tag);
    }
  }
  return present;
}

/**
 * Loads and verifies one service-authorized release and every auditable
 * evidence record it cites, or returns null when no service release has `tag`.
 * Returns `{ tag, state: 'unverified' }` when stored bytes or evidence fail
 * verification.
 */
export async function getServiceRelease(
  service: Pick<ReleaseService, 'authority' | 'backend' | 'migrator'>,
  auth: Authorization,
  tag: string
): Promise<StoredReleaseDetail | null> {
  if (auth.scope !== 'read' || !auth.whole) {
    throw new AuthorityError(
      'scope_denied',
      'Releases require full read access'
    );
  }
  if (!validTag(tag)) return null;
  const { tenant, repo } = auth;
  await requireServed(service.migrator, tenant, repo);
  const bytes = await service.backend.get(tagKey(tenant, repo, tag));
  if (bytes === undefined) return null;
  let decoded: unknown;
  try {
    decoded = decodeRecord(bytes);
  } catch {
    return { tag, state: 'unverified' };
  }
  if (
    !verifyServiceRelease(decoded, service.authority.did, { tenant, repo, tag })
  ) {
    return { tag, state: 'unverified' };
  }
  const evidence: EvidenceRecord[] = [];
  for (const id of decoded.evidence) {
    try {
      const rec = await service.authority.evidence(tenant, id);
      if (
        rec === null ||
        rec.repo !== repo ||
        rec.view !== decoded.view ||
        rec.revision !== decoded.revision
      ) {
        return { tag, state: 'unverified' };
      }
      evidence.push(rec);
    } catch {
      return { tag, state: 'unverified' };
    }
  }
  return { tag, state: 'verified', release: decoded, evidence };
}

/**
 * Creates a policy-authorized, service-signed release bound to an exact tested
 * revision and applicable policy. Enforces idempotency per
 * `(tenant, repo, principal, attempt)` so retries return the original release
 * without creating duplicates and reused attempts with altered inputs fail with
 * `attempt_reused`.
 */
export async function createServiceRelease(
  service: ReleaseService,
  auth: Authorization,
  rawInput: unknown,
  storing?: () => Promise<void>
): Promise<{
  readonly release: ServiceReleaseRecord;
  readonly created: boolean;
}> {
  if (auth.scope !== 'integrate' || !auth.whole) {
    throw new AuthorityError(
      'scope_denied',
      'Creating a release requires full integrate access'
    );
  }
  const input = parseCreateRelease(rawInput);
  const { tenant, repo } = auth;
  const { authority, backend, migrator, signer } = service;
  await requireServed(migrator, tenant, repo);

  const reqHash = requestDigest(input);
  const aKey = attemptKey(tenant, repo, auth.principal, input.attempt);
  const tKey = tagKey(tenant, repo, input.tag);

  const readPriorAttempt = async (): Promise<{
    readonly release: ServiceReleaseRecord;
    readonly created: false;
  } | null> => {
    const priorAttemptBytes = await backend.get(aKey);
    if (priorAttemptBytes === undefined) return null;
    const prior = tryDecode(priorAttemptBytes);
    if (!isAttemptRecord(prior, input.attempt, auth.principal)) {
      throw new TrustedError(
        'invalid_record',
        'Stored release record is invalid'
      );
    }
    if (prior.requestHash !== reqHash) {
      throw new AuthorityError(
        'attempt_reused',
        `attempt ${input.attempt} already created release ${prior.tag} with other content`
      );
    }
    const storedBytes = await backend.get(tagKey(tenant, repo, prior.tag));
    if (storedBytes === undefined) {
      // A previous attempt reserved the attempt index and crashed before
      // storing the tag record. Proceed with the same request to complete it.
      return null;
    }
    const stored = tryDecode(storedBytes);
    if (
      !verifyServiceRelease(stored, authority.did, {
        tenant,
        repo,
        tag: prior.tag,
      })
    ) {
      throw new TrustedError(
        'invalid_record',
        'Stored release record is invalid'
      );
    }
    if (
      stored.attempt !== input.attempt ||
      stored.requestedBy.principal !== auth.principal
    ) {
      throw new TrustedError(
        'exists',
        `release tag ${prior.tag} already exists`
      );
    }
    return { release: stored, created: false };
  };

  // Check idempotency before staleness, policy, or storage gates so a retry of
  // an already-committed attempt returns the original record cleanly.
  const priorCommitted = await readPriorAttempt();
  if (priorCommitted !== null) return priorCommitted;

  // Heal a crash between writing the tag record and writing its attempt index.
  const checkExistingTag = async (): Promise<{
    readonly release: ServiceReleaseRecord;
    readonly created: false;
  } | null> => {
    const existingBytes = await backend.get(tKey);
    if (existingBytes === undefined) return null;
    const existing = tryDecode(existingBytes);
    if (
      !verifyServiceRelease(existing, authority.did, {
        tenant,
        repo,
        tag: input.tag,
      })
    ) {
      throw new TrustedError(
        'invalid_record',
        'Stored release record is invalid'
      );
    }
    if (
      existing.attempt === input.attempt &&
      existing.requestedBy.principal === auth.principal
    ) {
      if (!matchesStored(existing, input)) {
        throw new AuthorityError(
          'attempt_reused',
          `attempt ${input.attempt} already created release ${existing.tag} with other content`
        );
      }
      await backend.putIf(
        aKey,
        encodeRecord({
          v: 1,
          attempt: input.attempt,
          principal: auth.principal,
          tag: existing.tag,
          requestHash: reqHash,
        } satisfies AttemptRecord),
        { absent: true }
      );
      return { release: existing, created: false };
    }
    throw new TrustedError('exists', `release tag ${input.tag} already exists`);
  };

  const healed = await checkExistingTag();
  if (healed !== null) return healed;

  await storing?.();

  const validateGates = async (): Promise<VerifiedTarget> => {
    await authority.recheck(auth);
    const policy = authority.policy(tenant);
    if (policy.version !== input.policyVersion) {
      throw new AuthorityError(
        'stale_result',
        `release policy is at version ${policy.version}, not ${input.policyVersion}`
      );
    }
    const head = await authority.head(tenant, repo, input.view);
    if (head === null || head.version === 0) {
      throw new TrustedError(
        'wrong_state',
        `${input.view} has no published revision to release`
      );
    }
    if (
      head.id !== input.head ||
      head.revision !== input.revision ||
      (input.version !== undefined && head.version !== input.version)
    ) {
      throw new AuthorityError(
        'stale_head',
        `${input.view} is at version ${head.version} (${head.id}), not ${input.head}`
      );
    }
    const { records, candidate } = await evaluateTarget(
      service,
      tenant,
      repo,
      input.view,
      head,
      input.evidence,
      true
    );
    return {
      policyVersion: policy.version,
      head,
      records,
      evidenceIds: candidate.evidence,
    };
  };

  const target = await validateGates();
  const content: ReleaseContent = {
    tenant,
    repo,
    tag: input.tag,
    view: input.view,
    version: target.head.version,
    head: target.head.id,
    revision: target.head.revision,
    policyVersion: target.policyVersion,
    evidence: target.evidenceIds,
    notes: input.notes,
    artifacts: input.artifacts,
  };
  const claims = (input.actorClaims ?? []).map(({ did, signature }) => {
    if (!verifyReleaseActorClaim(content, { did, signature })) {
      throw new AuthorityError(
        'invalid_claim',
        'an actor claim does not sign this exact release'
      );
    }
    return { did, signature };
  });

  const unsigned: UnsignedServiceRelease = {
    v: 1,
    ...content,
    service: signer.did,
    at: service.now(),
    attempt: input.attempt,
    requestedBy: {
      principal: auth.principal,
      subject: auth.subject,
      kind: auth.kind,
      credential: auth.credential,
    },
    actorClaims: claims,
  };
  const bytes = serviceReleaseBytes(unsigned);
  const signature = base64url(await signer.sign(signingPayload(bytes)));
  const record: ServiceReleaseRecord = {
    ...unsigned,
    id: address(bytes),
    signature,
  };
  if (
    !verifyServiceRelease(record, authority.did, {
      tenant,
      repo,
      tag: input.tag,
    })
  ) {
    throw new AuthorityError(
      'invalid_claim',
      'service release signature failed'
    );
  }

  const served = await migrator.served(tenant, repo);
  if (served === null) {
    throw new TrustedError('wrong_state', 'Repository is not served');
  }
  const committed = await whileServedBy(migrator)(tenant, repo, served, () =>
    authority.whileAuthorized(auth, input.view, async () => {
      const prior = await readPriorAttempt();
      if (prior !== null) return prior;
      // Re-verify gates under the authority's shared tenant lock and view
      // mutex so a revocation, policy change, landing, or veto cannot
      // interleave between validation and the tag write.
      const rechecked = await validateGates();
      if (
        rechecked.head.id !== record.head ||
        rechecked.policyVersion !== record.policyVersion ||
        JSON.stringify(rechecked.evidenceIds) !==
          JSON.stringify(record.evidence)
      ) {
        throw new AuthorityError(
          'stale_result',
          'release inputs changed while signing; refresh and try again'
        );
      }
      // Reserve the attempt index before writing the tag so concurrent calls
      // reusing one attempt for two different tags cannot both write a tag.
      const reserved = await backend.putIf(
        aKey,
        encodeRecord({
          v: 1,
          attempt: input.attempt,
          principal: auth.principal,
          tag: record.tag,
          requestHash: reqHash,
        } satisfies AttemptRecord),
        { absent: true }
      );
      if (reserved.status === 'conflict') {
        const won = await readPriorAttempt();
        if (won !== null) return won;
      }
      const wrote = await backend.putIf(tKey, encodeRecord(record), {
        absent: true,
      });
      if (wrote.status === 'conflict') {
        if (reserved.status === 'written') await backend.delete(aKey);
        const won = await checkExistingTag();
        if (won !== null) return won;
        throw new TrustedError(
          'exists',
          `release tag ${input.tag} already exists`
        );
      }
      return { release: record, created: true };
    })
  );
  if (committed === null) {
    throw new TrustedError('wrong_state', 'Repository is not served');
  }
  return committed;
}
