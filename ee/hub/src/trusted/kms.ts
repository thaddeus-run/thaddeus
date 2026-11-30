import type { RootKeyProvider, ServiceSigner } from '@thaddeus.run/authority';
import { encodeDidKey } from '@thaddeus.run/identity';
import { AwsClient } from 'aws4fetch';

// The trusted service's two keys on a deployed Worker, held in AWS KMS: an
// Ed25519 key that signs credentials and head records, and a symmetric key
// that wraps every data key and web key. Neither key leaves KMS; the Worker
// sends bytes to sign or wrap and gets the result back.

/** An exact KMS key ARN, single- or multi-Region; the region comes from it. */
const KEY_ARN =
  /^arn:aws:kms:([a-z0-9-]+):\d{12}:key\/(?:[0-9a-f-]{36}|mrk-[0-9a-f]{32})$/;
// KMS signs at most 4096 bytes in RAW mode. Ed25519 has no pre-hashed form
// that verifies as plain Ed25519, so a longer message is refused here.
const MAX_SIGN_BYTES = 4096;
// DER SubjectPublicKeyInfo for an Ed25519 key: this fixed prefix, then the
// 32-byte key.
const ED25519_SPKI_PREFIX = Uint8Array.from([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

export interface KmsCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

/** Sends a request; tests pass a fake in place of fetch. */
export type Fetcher = (request: Request) => Promise<Response>;

/** The region of an exact KMS key ARN, or an error naming the variable. */
export function regionOf(name: string, arn: string): string {
  const region = KEY_ARN.exec(arn)?.[1];
  if (region === undefined) {
    throw new Error(`${name} must be an exact AWS KMS key ARN`);
  }
  return region;
}

/**
 * One region's KMS JSON API, signed with SigV4. Errors carry KMS's own type
 * and message, never the request body.
 */
export class Kms {
  readonly #client: AwsClient;
  readonly #endpoint: string;
  readonly #fetch: Fetcher;

  constructor(credentials: KmsCredentials, region: string, fetcher?: Fetcher) {
    this.#client = new AwsClient({
      accessKeyId: credentials.accessKeyId,
      secretAccessKey: credentials.secretAccessKey,
      region,
      service: 'kms',
    });
    this.#endpoint = `https://kms.${region}.amazonaws.com/`;
    this.#fetch = fetcher ?? ((request) => fetch(request));
  }

  async call<T>(operation: string, body: Record<string, unknown>): Promise<T> {
    const request = await this.#client.sign(this.#endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-amz-json-1.1',
        'x-amz-target': `TrentService.${operation}`,
      },
      body: JSON.stringify(body),
    });
    const response = await this.#fetch(request);
    const text = await response.text();
    if (!response.ok) {
      let detail = text.slice(0, 200);
      try {
        const parsed = JSON.parse(text) as {
          __type?: string;
          message?: string;
          Message?: string;
        };
        detail = `${parsed.__type ?? ''} ${parsed.message ?? parsed.Message ?? ''}`;
      } catch {
        // Not JSON; the start of the body is the best description.
      }
      throw new Error(
        `KMS ${operation} failed with ${response.status}: ${detail.trim()}`
      );
    }
    return JSON.parse(text) as T;
  }
}

/**
 * The service signer for an Ed25519 KMS key. It reads the public key once to
 * derive the service DID, and checks the key's type so a wrong ARN fails at
 * start rather than at the first signature.
 */
export async function kmsServiceSigner(
  kms: Kms,
  keyArn: string
): Promise<ServiceSigner> {
  const key = await kms.call<{
    PublicKey: string;
    KeySpec: string;
    KeyUsage: string;
  }>('GetPublicKey', { KeyId: keyArn });
  if (
    key.KeySpec !== 'ECC_NIST_EDWARDS25519' ||
    key.KeyUsage !== 'SIGN_VERIFY'
  ) {
    throw new Error(
      `the service KMS key is ${key.KeySpec}/${key.KeyUsage}, not an Ed25519 signing key`
    );
  }
  const did = encodeDidKey(ed25519FromSpki(fromBase64(key.PublicKey)));
  return {
    did,
    sign: async (bytes) => {
      if (bytes.length > MAX_SIGN_BYTES) {
        throw new Error(
          `KMS signs at most ${MAX_SIGN_BYTES} bytes; this message has ${bytes.length}`
        );
      }
      const out = await kms.call<{ Signature: string }>('Sign', {
        KeyId: keyArn,
        Message: toBase64(bytes),
        MessageType: 'RAW',
        SigningAlgorithm: 'ED25519_SHA_512',
      });
      const signature = fromBase64(out.Signature);
      if (signature.length !== 64) {
        throw new Error(`KMS returned a ${signature.length}-byte signature`);
      }
      return signature;
    },
  };
}

/**
 * A root key in KMS. Wrapping is KMS Encrypt with the context bound as the
 * encryption context, so a record moved under another context cannot be
 * unwrapped.
 */
export function kmsRootKey(kms: Kms, keyArn: string): RootKeyProvider {
  const context = (bytes: Uint8Array) => ({ ctx: toBase64(bytes) });
  return {
    id: `kms:${keyArn}`,
    wrap: async (key, ctx) => {
      const out = await kms.call<{ CiphertextBlob: string }>('Encrypt', {
        KeyId: keyArn,
        Plaintext: toBase64(key),
        EncryptionContext: context(ctx),
      });
      return fromBase64(out.CiphertextBlob);
    },
    unwrap: async (wrapped, ctx) => {
      const out = await kms.call<{ Plaintext: string }>('Decrypt', {
        KeyId: keyArn,
        CiphertextBlob: toBase64(wrapped),
        EncryptionContext: context(ctx),
      });
      return fromBase64(out.Plaintext);
    },
  };
}

function ed25519FromSpki(spki: Uint8Array): Uint8Array {
  const prefixMatches =
    spki.length === ED25519_SPKI_PREFIX.length + 32 &&
    ED25519_SPKI_PREFIX.every((b, i) => spki[i] === b);
  if (!prefixMatches) {
    throw new Error(
      'the KMS public key is not an Ed25519 SubjectPublicKeyInfo'
    );
  }
  return spki.slice(ED25519_SPKI_PREFIX.length);
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}
