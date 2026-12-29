import {
  base64url,
  byCodeUnit,
  digest,
  fromBase64url,
  signedBytes,
  verifyDid,
} from './codec';
import { AuthorityError } from './errors';
import {
  assertName,
  assertPattern,
  assertScope,
  assertTenant,
  canonicalExcept,
  canonicalGrants,
  canonicalSymbols,
  type Grant,
  type PrincipalKind,
  type Scope,
  type SymbolScope,
} from './scope';

// A holder's signature over one request, with the freshness inputs that make
// it single-use: a timestamp inside the skew window and a nonce the authority
// consumes durably.
export interface Proof {
  readonly timestamp: number;
  readonly nonce: string;
  readonly signature: string;
}

// Anything that can sign as a did:key, such as an `Identity` or a browser's
// non-extractable WebCrypto key wrapped to this shape.
export interface HolderKey {
  readonly did: string;
  sign(bytes: Uint8Array): Uint8Array;
}

// One thing a credential is used for. `paths` are the patterns the request
// touches and `except` the patterns it leaves out of them, as a grant does;
// `digest` lets a transport bind the proof to its exact request, such as a
// hash of the HTTP method, path and body.
export interface Action {
  readonly scope: Scope;
  readonly tenant: string;
  readonly repo: string;
  readonly paths: readonly string[];
  readonly except?: readonly string[];
  readonly symbols?: SymbolScope;
  readonly digest?: string;
}

// A member asks the service for a credential for itself or for an agent key.
// `service` is the DID of the service asked, so the signed request cannot be
// replayed at another deployment where the same key is a member.
export interface IssueRequest {
  readonly service: string;
  readonly tenant: string;
  readonly principal: string;
  readonly subject: string;
  readonly kind: PrincipalKind;
  readonly grants: readonly Grant[];
  readonly ttlMs?: number;
}

export type RevokeTarget =
  | { readonly credential: string }
  | { readonly did: string };

export interface RevokeRequest {
  readonly service: string;
  readonly tenant: string;
  readonly actor: string;
  readonly target: RevokeTarget;
}

export const ACTION_DOMAIN = 'thaddeus.authority.action.v1';
export const ISSUE_DOMAIN = 'thaddeus.authority.issue.v1';
export const REVOKE_DOMAIN = 'thaddeus.authority.revoke.v1';
export const POLICY_DOMAIN = 'thaddeus.authority.policy.v1';

/** Validates an action and returns it with its paths in canonical order. */
export function canonicalAction(action: Action): Action {
  if (action === null || typeof action !== 'object') {
    throw new AuthorityError('malformed', 'an action must be an object');
  }
  assertScope(action.scope);
  assertTenant(action.tenant);
  assertName('repo', action.repo);
  if (!Array.isArray(action.paths) || action.paths.length === 0) {
    throw new AuthorityError('malformed', 'an action names at least one path');
  }
  if (action.paths.length > 10_000) {
    throw new AuthorityError('malformed', 'an action names too many paths');
  }
  for (const pattern of action.paths) assertPattern(pattern);
  const except = canonicalExcept(action.except);
  if (action.symbols !== undefined && action.scope === 'execute')
    throw new AuthorityError('malformed', 'execution needs file authority');
  if (
    action.digest !== undefined &&
    (typeof action.digest !== 'string' || action.digest.length > 256)
  ) {
    throw new AuthorityError('malformed', 'digest must be a short string');
  }
  return {
    scope: action.scope,
    tenant: action.tenant,
    repo: action.repo,
    paths: [...new Set(action.paths)].sort(byCodeUnit),
    ...(except.length === 0 ? {} : { except }),
    ...(action.symbols === undefined
      ? {}
      : { symbols: canonicalSymbols(action.symbols) }),
    ...(action.digest === undefined ? {} : { digest: action.digest }),
  };
}

/** Binds an action proof to one credential token without parsing it. */
export function tokenDigest(token: string): string {
  return digest('thaddeus.authority.token.v1', token);
}

// An action that leaves nothing out signs the six fields it always did, so a
// proof from a client that knows no exclusions still verifies. One that
// leaves patterns out signs them as a seventh.
export function actionBody(token: string, action: Action): unknown {
  const a = canonicalAction(action);
  return [
    tokenDigest(token),
    a.scope,
    a.tenant,
    a.repo,
    a.paths,
    a.digest ?? '',
    ...(a.except === undefined ? [] : [a.except]),
    ...(a.symbols === undefined ? [] : [a.symbols]),
  ];
}

export function issueBody(request: IssueRequest): unknown {
  return [
    request.service,
    request.tenant,
    request.principal,
    request.subject,
    request.kind,
    canonicalGrants(request.grants),
    request.ttlMs ?? null,
  ];
}

export function revokeBody(request: RevokeRequest): unknown {
  // A request that names nothing to revoke is refused as any other bad
  // input is. It arrives before its signature is checked, so anyone can
  // send one.
  const named = request.target as unknown as {
    credential?: unknown;
    did?: unknown;
  } | null;
  if (
    named === null ||
    typeof named !== 'object' ||
    typeof ('credential' in named ? named.credential : named.did) !== 'string'
  ) {
    throw new AuthorityError(
      'malformed',
      'a revocation names a credential or a did:key'
    );
  }
  const target =
    'credential' in request.target
      ? { credential: tokenDigest(request.target.credential) }
      : { did: request.target.did };
  return [request.service, request.tenant, request.actor, target];
}

function signProof(
  key: HolderKey,
  domain: string,
  body: unknown,
  options: { readonly now?: number; readonly nonce?: string } = {}
): Proof {
  const timestamp = options.now ?? Date.now();
  const nonce = options.nonce ?? crypto.randomUUID();
  const sig = key.sign(signedBytes(domain, [body, timestamp, nonce]));
  return { timestamp, nonce, signature: base64url(sig) };
}

/** A holder signs one use of its credential. */
export function proveAction(
  holder: HolderKey,
  token: string,
  action: Action,
  options?: { readonly now?: number; readonly nonce?: string }
): Proof {
  return signProof(holder, ACTION_DOMAIN, actionBody(token, action), options);
}

/** A member signs its request for a credential. */
export function proveIssue(
  principal: HolderKey,
  request: IssueRequest,
  options?: { readonly now?: number; readonly nonce?: string }
): Proof {
  return signProof(principal, ISSUE_DOMAIN, issueBody(request), options);
}

/** An admin, principal or holder signs a revocation. */
export function proveRevoke(
  actor: HolderKey,
  request: RevokeRequest,
  options?: { readonly now?: number; readonly nonce?: string }
): Proof {
  return signProof(actor, REVOKE_DOMAIN, revokeBody(request), options);
}

/** Signs any domain-tagged body; the policy change helper builds on this. */
export function proveBody(
  key: HolderKey,
  domain: string,
  body: unknown,
  options?: { readonly now?: number; readonly nonce?: string }
): Proof {
  return signProof(key, domain, body, options);
}

/**
 * Throws `bad_proof` unless `subject` signed this use of `token` for exactly
 * `action`, as `authorize` checks the holder's signature. It checks the
 * signature and nothing else: not the proof's age, not its nonce, and not
 * whether the credential is the service's, live or unrevoked. A host calls
 * it to learn that a caller holds a credential's key before the authority
 * sees the request, without spending the nonce.
 */
export function checkActionProof(
  subject: string,
  token: string,
  action: Action,
  proof: Proof
): void {
  checkProofSignature(subject, ACTION_DOMAIN, actionBody(token, action), proof);
}

/** Throws `bad_proof` unless `did` signed `body` with this proof's inputs. */
export function checkProofSignature(
  did: string,
  domain: string,
  body: unknown,
  proof: Proof
): void {
  if (
    proof === null ||
    typeof proof !== 'object' ||
    !Number.isSafeInteger(proof.timestamp) ||
    typeof proof.nonce !== 'string' ||
    proof.nonce.length === 0 ||
    proof.nonce.length > 128 ||
    typeof proof.signature !== 'string'
  ) {
    throw new AuthorityError('bad_proof', 'the proof is malformed');
  }
  let signature: Uint8Array;
  try {
    signature = fromBase64url(proof.signature);
  } catch {
    throw new AuthorityError('bad_proof', 'the proof signature is malformed');
  }
  const bytes = signedBytes(domain, [body, proof.timestamp, proof.nonce]);
  if (!verifyDid(did, bytes, signature)) {
    throw new AuthorityError(
      'bad_proof',
      `the request was not signed by ${did}`
    );
  }
}

/** A delivery receipt binds one manifest to one freshly signed request. */
export function deliveryReceiptBytes(
  id: string,
  digest: string,
  nonce: string
): Uint8Array {
  return signedBytes('thaddeus.delivery.receipt.v1', [id, digest, nonce]);
}
