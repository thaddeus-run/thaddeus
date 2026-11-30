import { blake3 } from '@noble/hashes/blake3';
import { bytesToHex } from '@noble/hashes/utils';
import { PublicIdentity } from '@thaddeus.run/identity';

import { AuthorityError } from './errors';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

/** Orders strings by UTF-16 code unit, the same on every machine and locale. */
export function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function utf8(text: string): Uint8Array {
  return encoder.encode(text);
}

/** Domain-separated bytes for a signature: the tag, a newline, then JSON. */
export function signedBytes(domain: string, value: unknown): Uint8Array {
  return utf8(`${domain}\n${JSON.stringify(value)}`);
}

export function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

/** Decodes strict base64url, refusing anything that does not round-trip. */
export function fromBase64url(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) {
    throw new AuthorityError('malformed', 'expected base64url text');
  }
  const bytes = new Uint8Array(Buffer.from(text, 'base64url'));
  if (base64url(bytes) !== text) {
    throw new AuthorityError('malformed', 'expected canonical base64url text');
  }
  return bytes;
}

export function decodeUtf8(bytes: Uint8Array): string {
  try {
    return decoder.decode(bytes);
  } catch {
    throw new AuthorityError('malformed', 'expected UTF-8 text');
  }
}

/** Hex BLAKE3 of a domain-tagged string, used for ids and backend keys. */
export function digest(domain: string, value: string): string {
  return bytesToHex(blake3(utf8(`${domain}\0${value}`)));
}

/**
 * Freezes a plain record and everything inside it. The authority hands out
 * the policies and head records it decides with, so callers must not be able
 * to edit them in place. Byte arrays cannot be frozen and are left alone.
 */
export function deepFreeze<T>(value: T): T {
  if (
    value !== null &&
    typeof value === 'object' &&
    !ArrayBuffer.isView(value) &&
    !Object.isFrozen(value)
  ) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
}

/** 128 random bits as hex, for credential, ticket and record ids. */
export function randomId(): string {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
}

// Key stores such as AWS KMS sign at most 4096 bytes with plain Ed25519, and
// Ed25519's pre-hashed variant does not verify as plain Ed25519. So a service
// message longer than that is signed as a fixed-size digest of itself, under a
// domain no raw service message starts with. A message of at most 4096 bytes
// is signed unchanged, so everything signed before this rule still verifies.
export const SERVICE_SIGN_MAX = 4096;
const PREHASH_DOMAIN = utf8('thaddeus.authority.prehash.v1\0');

/** The bytes the service signs for `message`: itself, or its digest. */
export function serviceSigningBytes(message: Uint8Array): Uint8Array {
  if (message.length <= SERVICE_SIGN_MAX) return message;
  const digest = blake3(message);
  const out = new Uint8Array(PREHASH_DOMAIN.length + digest.length);
  out.set(PREHASH_DOMAIN);
  out.set(digest, PREHASH_DOMAIN.length);
  return out;
}

/** Verifies an ed25519 signature by a did:key; malformed input is false. */
export function verifyDid(
  did: string,
  bytes: Uint8Array,
  signature: Uint8Array
): boolean {
  try {
    return PublicIdentity.fromDid(did).verify(bytes, signature);
  } catch {
    return false;
  }
}

/** Throws unless `did` decodes as an ed25519 did:key. */
export function assertDid(what: string, did: unknown): asserts did is string {
  if (typeof did !== 'string') {
    throw new AuthorityError('malformed', `${what} must be a did:key`);
  }
  try {
    PublicIdentity.fromDid(did);
  } catch {
    throw new AuthorityError('malformed', `${what} must be an ed25519 did:key`);
  }
}
