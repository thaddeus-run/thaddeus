import {
  assertPath,
  assertPattern,
  AuthorityError,
  canonicalGrants,
  type IssueRequest,
  patternCovers,
  type Proof,
} from '@thaddeus.run/authority';
import { PublicIdentity } from '@thaddeus.run/identity';
import {
  CALL_BYTES,
  CALL_FILES,
  type DeliveryPin,
  type DeliveryTarget,
  WORKSPACE_ID,
  WorkspaceError,
  type WorkspaceMember,
} from '@thaddeus.run/workspace';
import { Buffer } from 'node:buffer';

/** Maximum delivery request body size (4 MiB, per THA-119). */
export const DELIVERY_REQUEST_LIMIT = 4 * 1024 * 1024;
/** Maximum delivery response body size (16 MiB, per THA-119). */
export const DELIVERY_RESPONSE_LIMIT = 16 * 1024 * 1024;
/** Default and maximum lifetime for a scoped delivery authorization (5 minutes). */
export const DELIVERY_MAX_TTL_MS = 5 * 60 * 1000;
/** Maximum authorize request body size (64 KiB). */
export const AUTHORIZE_BODY_LIMIT = 64 * 1024;

export type RangeRequest = [row: number, offset: number, length: number];

export interface DeliverySelection {
  readonly tenant: string;
  readonly repo: string;
  readonly paths: readonly string[];
  readonly at: DeliveryTarget;
}

export interface DeliveryObjectRequest extends DeliverySelection {
  readonly at: DeliveryPin;
  readonly id: string;
  readonly want: RangeRequest[];
}

export interface DeliveryAuthorizeWebInput {
  readonly subject: string;
  readonly paths: readonly string[];
  readonly except: readonly string[];
  readonly workspace?: string;
  readonly ttlMs: number;
}

export interface DeliveryAuthorizeMachineInput {
  readonly request: IssueRequest;
  readonly proof: Proof;
  readonly workspace?: string;
}

export interface DeliveryAuthorization {
  readonly token: string;
  readonly expiresAt: number;
  readonly service: string;
  readonly tenant: string;
  readonly repo: string;
  readonly paths: readonly string[];
  readonly except: readonly string[];
}

const TENANT_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const HEX64 = /^[a-f0-9]{64}$/;
const ISSUE_DOMAIN = 'thaddeus.authority.issue.v1';
const utf8 = new TextEncoder();

/**
 * Verifies a member's Ed25519 signature over an `IssueRequest` before checking
 * repository or workspace state, matching `packages/authority/src/proof.ts`.
 */
export function verifyIssueProofSignature(
  request: IssueRequest,
  proof: Proof
): void {
  if (
    !isNonNegInt(proof.timestamp) ||
    typeof proof.nonce !== 'string' ||
    proof.nonce.length === 0 ||
    proof.nonce.length > 128 ||
    typeof proof.signature !== 'string'
  ) {
    throw new AuthorityError('bad_proof', 'the proof is malformed');
  }
  let signature: Uint8Array;
  try {
    signature = decodeBase64Url(proof.signature, 64);
  } catch {
    throw new AuthorityError('bad_proof', 'the proof signature is malformed');
  }
  const body = [
    request.service,
    request.tenant,
    request.principal,
    request.subject,
    request.kind,
    canonicalGrants(request.grants),
    request.ttlMs ?? null,
  ];
  const bytes = utf8.encode(
    `${ISSUE_DOMAIN}\n${JSON.stringify([body, proof.timestamp, proof.nonce])}`
  );
  let valid = false;
  try {
    valid = PublicIdentity.fromDid(request.principal).verify(bytes, signature);
  } catch {
    valid = false;
  }
  if (!valid) {
    throw new AuthorityError(
      'bad_proof',
      'the request was not signed by principal'
    );
  }
}

function malformed(message = 'invalid delivery request'): never {
  throw new WorkspaceError('malformed', message);
}

function isNonNegInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    // oxlint-disable-next-line no-control-regex
    !/[\x00-\x1f\x7f]/.test(value)
  );
}

function hasExactFields(
  value: unknown,
  keys: readonly string[]
): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((k) => Object.hasOwn(value, k))
  );
}

function hasAllowedFields(
  value: unknown,
  required: readonly string[],
  optional: readonly string[]
): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const allowed = new Set([...required, ...optional]);
  const keys = Object.keys(value);
  return (
    required.every((k) => Object.hasOwn(value, k)) &&
    keys.every((k) => allowed.has(k))
  );
}

/**
 * Decodes canonical unpadded RFC 4648 base64url bytes, rejecting padding,
 * non-canonical trailing bits and unexpected byte lengths.
 */
function decodeBase64Url(value: string, length?: number): Uint8Array {
  const bytes = Buffer.from(value, 'base64url');
  if (
    (length !== undefined && bytes.length !== length) ||
    bytes.toString('base64url') !== value
  )
    malformed('invalid base64url');
  return Uint8Array.from(bytes);
}

/**
 * Strict UTF-8 JSON parser per THA-119: rejects duplicate object keys,
 * unpaired surrogates and numbers outside the nonnegative safe integer range.
 */
export function parseStrictJson(bytes: Uint8Array): unknown {
  try {
    const source = new TextDecoder('utf-8', {
      fatal: true,
      ignoreBOM: true,
    }).decode(bytes);
    let members = 0;
    let quoted = false;
    for (let i = 0; i < source.length; i++) {
      if (source[i] === '"') quoted = !quoted;
      else if (quoted && source[i] === '\\') i++;
      else if (!quoted && source[i] === ':') members++;
    }
    const result: unknown = JSON.parse(
      source,
      (key: string, value: unknown) => {
        if (
          /[\uD800-\uDFFF]/u.test(key) ||
          (typeof value === 'string' && /[\uD800-\uDFFF]/u.test(value)) ||
          (typeof value === 'number' && !isNonNegInt(value))
        ) {
          malformed();
        }
        if (
          typeof value === 'object' &&
          value !== null &&
          !Array.isArray(value)
        ) {
          members -= Object.keys(value).length;
        }
        return value;
      }
    );
    if (members !== 0) malformed();
    return result;
  } catch {
    malformed();
  }
}

/** Parses and strictly validates the `x-thaddeus-proof` delivery header. */
export function parseDeliveryProofHeader(header: string): Proof {
  try {
    const value = parseStrictJson(decodeBase64Url(header));
    if (
      !hasExactFields(value, ['timestamp', 'nonce', 'signature']) ||
      !isNonNegInt(value.timestamp) ||
      typeof value.nonce !== 'string' ||
      value.nonce.length === 0 ||
      value.nonce.length > 128 ||
      typeof value.signature !== 'string'
    ) {
      throw new AuthorityError('bad_proof', 'bad proof');
    }
    decodeBase64Url(value.signature, 64);
    return {
      timestamp: value.timestamp,
      nonce: value.nonce,
      signature: value.signature,
    };
  } catch {
    throw new AuthorityError('bad_proof', 'bad proof');
  }
}

function parsePin(value: unknown, discovery: false): DeliveryPin;
function parsePin(value: unknown, discovery: boolean): DeliveryTarget;
function parsePin(value: unknown, discovery: boolean): DeliveryTarget {
  if (!Array.isArray(value)) malformed();
  const [kind, source, seq, entry, members]: unknown[] = value;
  if (kind === 'view' || kind === 'latest') {
    if (value.length !== 3 || !isName(source)) malformed();
    if (discovery && kind === 'latest' && seq === null) {
      return [kind, source, null];
    }
    if (!isNonNegInt(seq)) malformed();
    return [kind, source, seq];
  }
  if (
    typeof source !== 'string' ||
    !WORKSPACE_ID.test(source) ||
    !isNonNegInt(seq)
  ) {
    malformed();
  }
  if (kind === 'checkpoint' && discovery && value.length === 3 && seq > 0) {
    return [kind, source, seq];
  }
  if (value.length !== 5 || !isNonNegInt(members)) malformed();
  if (
    kind === 'checkpoint' &&
    seq > 0 &&
    typeof entry === 'string' &&
    HEX64.test(entry)
  ) {
    return [kind, source, seq, entry, members];
  }
  if (kind === 'workspace') {
    if (seq === 0 && entry === null) return [kind, source, seq, null, members];
    if (seq > 0 && typeof entry === 'string' && HEX64.test(entry)) {
      return [kind, source, seq, entry, members];
    }
  }
  malformed();
}

/** Parses and validates a `/delivery/v1/manifest` or `/delivery/v1/objects` body. */
export function parseDeliveryBody(
  value: unknown,
  objects: boolean
): DeliverySelection | DeliveryObjectRequest {
  if (
    !hasExactFields(value, [
      'tenant',
      'repo',
      'at',
      'paths',
      ...(objects ? ['id', 'want'] : []),
    ])
  ) {
    malformed();
  }
  const { tenant, repo, paths, at, id, want } = value;
  if (
    typeof tenant !== 'string' ||
    !TENANT_PATTERN.test(tenant) ||
    !isName(repo) ||
    !Array.isArray(paths) ||
    paths.length === 0 ||
    paths.length > CALL_FILES
  ) {
    malformed();
  }
  let last = '';
  const checkedPaths: string[] = [];
  for (const path of paths) {
    if (typeof path !== 'string') malformed();
    try {
      assertPath(path);
    } catch {
      malformed();
    }
    if (path <= last) malformed();
    last = path;
    checkedPaths.push(path);
  }
  if (!objects) {
    return { tenant, repo, paths: checkedPaths, at: parsePin(at, true) };
  }
  if (
    typeof id !== 'string' ||
    !HEX64.test(id) ||
    !Array.isArray(want) ||
    want.length === 0 ||
    want.length > CALL_FILES
  ) {
    malformed();
  }
  let prior = -1;
  let left = CALL_BYTES;
  const ranges = want.map((range: unknown): RangeRequest => {
    if (!Array.isArray(range) || range.length !== 3) malformed();
    const [row, offset, length]: unknown[] = range;
    if (
      !isNonNegInt(row) ||
      row <= prior ||
      row >= checkedPaths.length ||
      !isNonNegInt(offset) ||
      !isNonNegInt(length) ||
      length === 0
    ) {
      malformed();
    }
    if (length > left) {
      throw new WorkspaceError(
        'too_large',
        'delivery batch exceeds byte limit'
      );
    }
    left -= length;
    prior = row;
    return [row, offset, length];
  });
  return {
    tenant,
    repo,
    paths: checkedPaths,
    at: parsePin(at, false),
    id,
    want: ranges,
  };
}

function parsePatterns(value: unknown, allowEmpty: boolean): string[] {
  if (!Array.isArray(value)) malformed('patterns must be a list');
  if ((!allowEmpty && value.length === 0) || value.length > CALL_FILES) {
    malformed('invalid pattern count');
  }
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') malformed('pattern must be a string');
    try {
      assertPattern(entry);
    } catch {
      malformed('invalid path pattern');
    }
    out.push(entry);
  }
  return [...new Set(out)].sort();
}

function parseDid(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) {
    malformed('invalid subject did');
  }
  try {
    PublicIdentity.fromDid(value);
  } catch {
    malformed('invalid subject did');
  }
  return value;
}

function parseShortTtl(value: unknown, required: boolean): number {
  if (value === undefined) {
    if (required) malformed('ttlMs is required');
    return DELIVERY_MAX_TTL_MS;
  }
  if (!isNonNegInt(value) || value < 1 || value > DELIVERY_MAX_TTL_MS) {
    malformed(`ttlMs must be between 1 and ${DELIVERY_MAX_TTL_MS}`);
  }
  return value;
}

function parseOptionalWorkspace(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !WORKSPACE_ID.test(value)) {
    malformed('invalid workspace id');
  }
  return value;
}

/** Parses `POST /api/delivery/:org/:repo/authorize` body from a web session. */
export function parseDeliveryAuthorizeWeb(
  value: unknown
): DeliveryAuthorizeWebInput {
  if (
    !hasAllowedFields(
      value,
      ['subject', 'paths'],
      ['except', 'workspace', 'ttlMs']
    )
  ) {
    malformed();
  }
  const subject = parseDid(value.subject);
  const paths = parsePatterns(value.paths, false);
  const except =
    value.except === undefined ? [] : parsePatterns(value.except, true);
  if (except.includes('**')) malformed('cannot exclude the whole repository');
  const workspace = parseOptionalWorkspace(value.workspace);
  const ttlMs = parseShortTtl(value.ttlMs, false);
  return {
    subject,
    paths,
    except,
    ...(workspace === undefined ? {} : { workspace }),
    ttlMs,
  };
}

/** Parses `POST /api/trusted/:org/:repo/delivery/authorize` body. */
export function parseDeliveryAuthorizeMachine(
  value: unknown
): DeliveryAuthorizeMachineInput {
  if (!hasAllowedFields(value, ['request', 'proof'], ['workspace'])) {
    malformed();
  }
  const workspace = parseOptionalWorkspace(value.workspace);
  const { request, proof } = value;
  if (
    !hasExactFields(request, [
      'service',
      'tenant',
      'principal',
      'subject',
      'kind',
      'grants',
      'ttlMs',
    ]) ||
    typeof request.service !== 'string' ||
    typeof request.tenant !== 'string'
  ) {
    malformed('invalid issue request');
  }
  if (
    !hasExactFields(proof, ['timestamp', 'nonce', 'signature']) ||
    !isNonNegInt(proof.timestamp) ||
    typeof proof.nonce !== 'string' ||
    proof.nonce.length === 0 ||
    proof.nonce.length > 128 ||
    typeof proof.signature !== 'string'
  ) {
    malformed('invalid issue proof');
  }
  decodeBase64Url(proof.signature, 64);
  const { kind } = request;
  if (kind !== 'human' && kind !== 'agent')
    throw new AuthorityError('scope_denied', 'invalid delivery holder kind');
  return {
    request: {
      service: request.service,
      tenant: request.tenant,
      principal: parseDid(request.principal),
      subject: parseDid(request.subject),
      kind,
      grants: canonicalGrants(request.grants),
      ttlMs: parseShortTtl(request.ttlMs, true),
    },
    proof: {
      timestamp: proof.timestamp,
      nonce: proof.nonce,
      signature: proof.signature,
    },
    ...(workspace === undefined ? {} : { workspace }),
  };
}

/**
 * Validates that an issue request is strictly a short-lived, read-only,
 * file-scoped delivery grant for `(service, tenant, repo)`.
 */
export function validateDeliveryIssueRequest(
  request: IssueRequest,
  expected: {
    readonly service: string;
    readonly tenant: string;
    readonly repo: string;
  }
): {
  readonly paths: readonly string[];
  readonly except: readonly string[];
  readonly ttlMs: number;
} {
  if (
    request.service !== expected.service ||
    request.tenant !== expected.tenant
  ) {
    throw new AuthorityError('wrong_tenant', 'request targets another tenant');
  }
  parseDid(request.principal);
  const subject = parseDid(request.subject);
  if (subject === expected.service) {
    throw new AuthorityError(
      'scope_denied',
      'cannot authorize delivery for the service key'
    );
  }
  if (request.kind !== 'human' && request.kind !== 'agent') {
    throw new AuthorityError(
      'scope_denied',
      'delivery authorization requires human or agent kind'
    );
  }
  if (request.subject !== request.principal && request.kind !== 'agent') {
    throw new AuthorityError(
      'scope_denied',
      'delegated delivery authorization requires agent kind'
    );
  }
  const ttlMs = parseShortTtl(request.ttlMs, true);
  let grants;
  try {
    grants = canonicalGrants(request.grants);
  } catch {
    malformed('invalid grants');
  }
  if (grants.length !== 1) {
    throw new AuthorityError(
      'scope_denied',
      'delivery authorization covers one repository'
    );
  }
  const [grant] = grants;
  if (
    grant.repo !== expected.repo ||
    grant.symbols !== undefined ||
    grant.scopes.length !== 1 ||
    grant.scopes[0] !== 'read'
  ) {
    throw new AuthorityError(
      'scope_denied',
      'delivery authorization is read-only for the named repository'
    );
  }
  if (
    grant.paths.length === 0 ||
    grant.paths.length > CALL_FILES ||
    (grant.except?.length ?? 0) > CALL_FILES
  ) {
    malformed('invalid grant path count');
  }
  return {
    paths: grant.paths,
    except: grant.except ?? [],
    ttlMs,
  };
}

// As in Authority.issue, an exclusion on any read grant wins over all
// matching grants unless the request itself leaves that pattern out.
export function coversDeliveryPaths(
  allowed: readonly string[],
  excluded: readonly string[],
  paths: readonly string[],
  except: readonly string[]
): boolean {
  return paths.every(
    (path) =>
      allowed.some((outer) => patternCovers(outer, path)) &&
      excluded.every(
        (ex) =>
          !(patternCovers(path, ex) || patternCovers(ex, path)) ||
          except.some((left) => patternCovers(left, ex))
      )
  );
}

/**
 * Ensures a shared workspace member's read grant covers the requested delivery
 * path patterns and respects every member exclusion.
 */
export function assertWorkspaceMemberCovers(
  member: WorkspaceMember,
  paths: readonly string[],
  except: readonly string[]
): void {
  if (
    !member.scopes.includes('read') ||
    !coversDeliveryPaths(member.paths, member.except ?? [], paths, except)
  ) {
    throw new WorkspaceError(
      'scope_denied',
      'workspace membership does not allow the requested read'
    );
  }
}
