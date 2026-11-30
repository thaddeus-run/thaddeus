import {
  decodeDidKey,
  Identity,
  PublicIdentity,
  ready,
} from '@thaddeus.run/identity';
import { beforeAll, describe, expect, test } from 'bun:test';

import {
  type Fetcher,
  Kms,
  kmsRootKey,
  kmsServiceSigner,
  regionOf,
} from '../src/trusted/kms';

// The KMS signer and root key against a fake KMS that speaks the JSON API,
// and, when HUB_KMS_LIVE=1 with real keys and the runtime user's access key in
// the environment, against AWS itself.

const SERVICE_ARN =
  'arn:aws:kms:eu-central-1:123456789012:key/11111111-2222-3333-4444-555555555555';
const ROOT_ARN =
  'arn:aws:kms:eu-central-1:123456789012:key/66666666-7777-8888-9999-000000000000';
const SPKI_PREFIX = [
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
];

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unb64 = (text: string) =>
  Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

interface Call {
  readonly target: string;
  readonly body: Record<string, unknown>;
  readonly signed: boolean;
}

// A KMS that signs with `key` and "encrypts" by remembering each plaintext
// under its encryption context, refusing a decrypt under another context.
function fakeKms(key: Identity, keySpec = 'ECC_NIST_EDWARDS25519') {
  const calls: Call[] = [];
  const sealed = new Map<string, { plaintext: string; ctx: string }>();
  const fetcher: Fetcher = async (request) => {
    const target = (request.headers.get('x-amz-target') ?? '').replace(
      'TrentService.',
      ''
    );
    const body: Record<string, unknown> = await request.json();
    calls.push({
      target,
      body,
      signed: (request.headers.get('authorization') ?? '').startsWith(
        'AWS4-HMAC-SHA256'
      ),
    });
    const ok = (value: unknown) => Response.json(value);
    switch (target) {
      case 'GetPublicKey':
        return ok({
          KeySpec: keySpec,
          KeyUsage: 'SIGN_VERIFY',
          PublicKey: b64(
            Uint8Array.from([...SPKI_PREFIX, ...decodeDidKey(key.did)])
          ),
        });
      case 'Sign':
        return ok({ Signature: b64(key.sign(unb64(String(body.Message)))) });
      case 'Encrypt': {
        const id = crypto.randomUUID();
        sealed.set(id, {
          plaintext: String(body.Plaintext),
          ctx: JSON.stringify(body.EncryptionContext),
        });
        return ok({ CiphertextBlob: btoa(id) });
      }
      case 'Decrypt': {
        const found = sealed.get(atob(String(body.CiphertextBlob)));
        if (found?.ctx !== JSON.stringify(body.EncryptionContext)) {
          return Response.json(
            { __type: 'InvalidCiphertextException', message: '' },
            { status: 400 }
          );
        }
        return ok({ Plaintext: found.plaintext });
      }
      default:
        return Response.json({ __type: 'UnknownOperation' }, { status: 400 });
    }
  };
  const kms = new Kms(
    { accessKeyId: 'AKIATEST', secretAccessKey: 'secret' },
    'eu-central-1',
    fetcher
  );
  return { kms, calls };
}

beforeAll(async () => {
  await ready();
});

// The message a promise rejects with, or 'ok' when it does not.
async function failure(work: unknown): Promise<string> {
  try {
    await work;
    return 'ok';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

describe('KMS service signer', () => {
  test('derives the DID from the public key and signs plain Ed25519', async () => {
    const key = Identity.create();
    const { kms, calls } = fakeKms(key);
    const signer = await kmsServiceSigner(kms, SERVICE_ARN);
    expect(signer.did).toBe(key.did);
    const message = new TextEncoder().encode(
      'thaddeus.authority.credential.v1\nbody'
    );
    const signature = await signer.sign(message);
    expect(PublicIdentity.fromDid(signer.did).verify(message, signature)).toBe(
      true
    );
    expect(calls.map((c) => c.target)).toEqual(['GetPublicKey', 'Sign']);
    expect(calls.every((c) => c.signed)).toBe(true);
    expect(calls[1]?.body).toMatchObject({
      KeyId: SERVICE_ARN,
      MessageType: 'RAW',
      SigningAlgorithm: 'ED25519_SHA_512',
    });
  });

  test('refuses a key that is not an Ed25519 signing key', async () => {
    const { kms } = fakeKms(Identity.create(), 'ECC_NIST_P256');
    expect(await failure(kmsServiceSigner(kms, SERVICE_ARN))).toMatch(
      /not an Ed25519 signing key/
    );
  });

  test('refuses a message over 4096 bytes without calling KMS', async () => {
    const { kms, calls } = fakeKms(Identity.create());
    const signer = await kmsServiceSigner(kms, SERVICE_ARN);
    expect(await failure(signer.sign(new Uint8Array(4097)))).toMatch(
      /at most 4096/
    );
    expect(calls.map((c) => c.target)).toEqual(['GetPublicKey']);
  });
});

describe('KMS root key', () => {
  test('wraps under its context and unwraps only under the same one', async () => {
    const { kms, calls } = fakeKms(Identity.create());
    const root = kmsRootKey(kms, ROOT_ARN);
    expect(root.id).toBe(`kms:${ROOT_ARN}`);
    const key = crypto.getRandomValues(new Uint8Array(32));
    const context = new TextEncoder().encode('thaddeus.hub.web-key.v1\0user-1');
    const wrapped = await root.wrap(key, context);
    expect(await root.unwrap(wrapped, context)).toEqual(key);
    expect(calls[0]?.body).toMatchObject({
      KeyId: ROOT_ARN,
      EncryptionContext: { ctx: b64(context) },
    });
    expect(
      await failure(
        root.unwrap(wrapped, new TextEncoder().encode('another context'))
      )
    ).toMatch(/KMS Decrypt failed with 400: InvalidCiphertextException/);
  });

  test('takes the region from an exact key ARN and nothing else', () => {
    expect(regionOf('HUB_ROOT_KMS_KEY_ARN', ROOT_ARN)).toBe('eu-central-1');
    expect(
      regionOf(
        'HUB_ROOT_KMS_KEY_ARN',
        'arn:aws:kms:us-east-1:123456789012:key/mrk-1234abcd12ab34cd56ef1234567890ab'
      )
    ).toBe('us-east-1');
    expect(() =>
      regionOf('HUB_ROOT_KMS_KEY_ARN', 'alias/thadhub-root')
    ).toThrow(/HUB_ROOT_KMS_KEY_ARN must be an exact AWS KMS key ARN/);
  });
});

// Real AWS, run by hand with the deploy's environment loaded.
const live = process.env.HUB_KMS_LIVE === '1';
describe.if(live)('KMS against AWS', () => {
  const kms = () =>
    new Kms(
      {
        accessKeyId: process.env.HUB_AWS_ACCESS_KEY_ID ?? '',
        secretAccessKey: process.env.HUB_AWS_SECRET_ACCESS_KEY ?? '',
      },
      regionOf(
        'HUB_SERVICE_KMS_KEY_ARN',
        process.env.HUB_SERVICE_KMS_KEY_ARN ?? ''
      )
    );

  test('the service key signs and the signature verifies against its DID', async () => {
    const signer = await kmsServiceSigner(
      kms(),
      process.env.HUB_SERVICE_KMS_KEY_ARN ?? ''
    );
    const message = new TextEncoder().encode('thadhub live check');
    const signature = await signer.sign(message);
    expect(PublicIdentity.fromDid(signer.did).verify(message, signature)).toBe(
      true
    );
    console.log(`service DID ${signer.did}`);
  });

  test('the root key wraps and unwraps under one context only', async () => {
    const root = kmsRootKey(kms(), process.env.HUB_ROOT_KMS_KEY_ARN ?? '');
    const key = crypto.getRandomValues(new Uint8Array(32));
    const context = new TextEncoder().encode('thadhub live check');
    const wrapped = await root.wrap(key, context);
    expect(await root.unwrap(wrapped, context)).toEqual(key);
    expect(
      await failure(root.unwrap(wrapped, new TextEncoder().encode('other')))
    ).toMatch(/InvalidCiphertextException/);
  });
});
