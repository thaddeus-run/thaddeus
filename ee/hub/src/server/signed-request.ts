import {
  type Action,
  checkActionProof,
  type CredentialClaims,
  decodeCredential,
  type Proof,
  PROOF_SKEW_MS,
} from '@thaddeus.run/authority';
import { PublicIdentity, ready } from '@thaddeus.run/identity';

import { HubError } from './errors';
import { noteReceived } from './usage';

// How a machine signs a request to the trusted routes. It never sends a
// bearer secret: the credential token travels with a single-use proof from
// the machine's own key, and the proof's action carries a digest of the exact
// request, so a proof made for one request cannot be replayed on another.
//
// packages/cli/src/hub-client.ts computes the same bytes; change both
// together.
export const REQUEST_DOMAIN = 'thaddeus.hub.request.v1';
// The signature over a prepare request, which comes before any credential.
export const PREPARE_DOMAIN = 'thaddeus.hub.prepare.v1';
// The signature over a resolve request, which also comes before any
// credential.
export const RESOLVE_DOMAIN = 'thaddeus.hub.resolve.v1';
// The signature over a storage check or recount, which `moonx
// hub:usage-check` sends from an admin's linked key (scripts/usage-check.ts).
export const USAGE_CHECK_DOMAIN = 'thaddeus.hub.usage-check.v1';
export const TOKEN_HEADER = 'x-thaddeus-token';
export const PROOF_HEADER = 'x-thaddeus-proof';
export const SIGNATURE_HEADER = 'x-thaddeus-signature';

const encoder = new TextEncoder();

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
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
  const b64 = text.replaceAll('-', '+').replaceAll('_', '/');
  return Uint8Array.from(
    atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)),
    (c) => c.charCodeAt(0)
  );
}

/**
 * The digest a signed request's action must carry: SHA-256 over the domain,
 * the method, the path with its query, and the hex SHA-256 of the body, as
 * base64url.
 */
export async function requestDigest(
  method: string,
  path: string,
  body: Uint8Array
): Promise<string> {
  const bodyHash = hex(await crypto.subtle.digest('SHA-256', body.slice()));
  const text = `${REQUEST_DOMAIN}\0${method.toUpperCase()}\0${path}\0${bodyHash}`;
  return base64url(
    new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)))
  );
}

/** The credential token and proof a signed request carries in its headers. */
export function signedHeaders(request: Request): {
  token: string;
  proof: Proof;
} {
  const token = request.headers.get(TOKEN_HEADER);
  const proofText = request.headers.get(PROOF_HEADER);
  if (token === null || proofText === null) {
    throw new HubError(401, 'unsigned', 'this route needs a signed request');
  }
  try {
    const proof = JSON.parse(
      new TextDecoder().decode(fromBase64url(proofText))
    ) as Proof;
    return { token, proof };
  } catch {
    throw new HubError(
      400,
      'malformed',
      'the proof header is not base64url JSON'
    );
  }
}

/**
 * The claims of a signed request's credential when its caller shows it
 * holds the credential's key, and null otherwise. The token must be signed
 * by `service`, be for `tenant` and not be expired at `now`, and its subject
 * must have signed the proof over exactly `action`, no longer ago than the
 * proof window.
 *
 * This check must never refuse what the tenant object would accept, or a
 * step could run charged to nobody. The tenant object checks the same times
 * later, on a later clock. So a proof or a token dated ahead of `now` passes
 * here: by the time the tenant object looks, it may be inside the window,
 * and if it is not, the tenant object refuses it as stale.
 *
 * The Worker uses this to decide who pays for a request, and whether a
 * transfer limit may refuse it, before the tenant object sees it. A token
 * is not a secret, so it names a payer only with its key's signature. This
 * spends no nonce and knows nothing of revocation: a replayed request or a
 * revoked credential passes here, and the tenant object refuses it when it
 * authorizes. Call `ready()` from @thaddeus.run/identity first.
 */
export function provenHolder(
  signed: { token: string; action: Action; proof: Proof },
  service: string,
  tenant: string,
  now: number = Date.now()
): CredentialClaims | null {
  let claims: CredentialClaims;
  try {
    claims = decodeCredential(signed.token, service);
  } catch {
    return null;
  }
  if (claims.tenant !== tenant) return null;
  if (now >= claims.expiresAt) return null;
  const at = (signed.proof as { timestamp?: unknown } | null)?.timestamp;
  if (typeof at !== 'number' || now - at > PROOF_SKEW_MS) return null;
  try {
    checkActionProof(claims.subject, signed.token, signed.action, signed.proof);
  } catch {
    return null;
  }
  return claims;
}

/**
 * Checks a domain-tagged signature by a did:key over a request body, for the
 * requests that come before the signer holds a credential.
 */
export async function verifyBodySignature(
  domain: string,
  did: string,
  body: Uint8Array,
  signature: string | null
): Promise<boolean> {
  if (signature === null) return false;
  await ready();
  try {
    const signed = new Uint8Array([...encoder.encode(`${domain}\0`), ...body]);
    return PublicIdentity.fromDid(did).verify(signed, fromBase64url(signature));
  } catch {
    return false;
  }
}

/**
 * Reads a request body, refusing one larger than `limit` bytes with 413.
 * The bytes read, a refused body's too, count as the request's transfer.
 */
export async function boundedBody(
  request: Request,
  limit: number
): Promise<Uint8Array<ArrayBuffer>> {
  const tooLarge = () =>
    new HubError(413, 'too_large', `the body is over ${limit} bytes`);
  if (Number(request.headers.get('content-length') ?? '0') > limit) {
    throw tooLarge();
  }
  // Count while reading, so a body without an honest Content-Length is cut
  // off at the limit instead of being read whole first.
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  if (reader !== undefined) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        noteReceived(size);
        await reader.cancel();
        throw tooLarge();
      }
      chunks.push(value);
    }
  }
  noteReceived(size);
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}
