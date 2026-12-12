import type {
  DescribeKeyCommandOutput,
  GetPublicKeyCommandOutput,
  SignCommandOutput,
} from '@aws-sdk/client-kms';
import { ready } from '@thaddeus.run/identity';
import { FileBackend } from '@thaddeus.run/persist';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createAwsKmsAttestationSigner,
  type KmsOperations,
} from '../src/aws-kms';
import { run } from '../src/run';
import { openS3Backend, parseS3Url } from '../src/s3-store';

const ARN =
  'arn:aws:kms:eu-west-1:123456789012:key/11111111-2222-3333-4444-555555555555';
const tmp = mkdtempSync(join(tmpdir(), 'thaddeus-cloud-infra-'));
const enc = (text: string): Uint8Array => new TextEncoder().encode(text);

beforeAll(async () => {
  await ready();
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function kmsFixture() {
  const pair = generateKeyPairSync('ed25519');
  const describe = {
    $metadata: {},
    KeyMetadata: {
      KeyId: '11111111-2222-3333-4444-555555555555',
      Arn: ARN,
      KeyManager: 'CUSTOMER',
      Origin: 'AWS_KMS',
      Enabled: true,
      KeyState: 'Enabled',
      KeyUsage: 'SIGN_VERIFY',
      KeySpec: 'ECC_NIST_EDWARDS25519',
    },
  } satisfies DescribeKeyCommandOutput;
  const publicResult: GetPublicKeyCommandOutput = {
    $metadata: {},
    KeyUsage: 'SIGN_VERIFY',
    KeySpec: 'ECC_NIST_EDWARDS25519',
    SigningAlgorithms: ['ED25519_SHA_512'],
    PublicKey: new Uint8Array(
      pair.publicKey.export({ format: 'der', type: 'spki' })
    ),
  };
  const operations: KmsOperations = {
    describeKey: () => Promise.resolve(describe),
    getPublicKey: () => Promise.resolve(publicResult),
    sign: (_keyId, message) =>
      Promise.resolve({
        $metadata: {},
        Signature: new Uint8Array(
          sign(null, Buffer.from(message), pair.privateKey)
        ),
      } satisfies SignCommandOutput),
  };
  return { operations, describe, publicResult };
}

async function cli(argv: string[]) {
  const out: string[] = [];
  const code = await run(argv, {
    cwd: tmp,
    home: tmp,
    out: (l) => out.push(l),
    err: () => {},
  });
  return { code, out };
}

let storeCount = 0;
async function makeStore(records: Record<string, string>): Promise<string> {
  const dir = join(tmp, `st-${storeCount++}`);
  mkdirSync(dir);
  const b = new FileBackend(dir);
  for (const [k, v] of Object.entries(records)) await b.put(k, enc(v));
  return dir;
}

describe('AWS KMS attestation signer', () => {
  const failMsg = (p: Promise<unknown>): Promise<string> =>
    p.then(
      () => {
        throw new Error('expected rejection');
      },
      (err: unknown) => (err instanceof Error ? err.message : String(err))
    );

  test('validates Ed25519 key, verifies local signatures, and requires exact key ARN', async () => {
    const { operations } = kmsFixture();
    const signer = await createAwsKmsAttestationSigner(ARN, operations);
    expect(signer.did).toStartWith('did:key:');
    expect(await signer.sign(enc('canonical contribution'))).toHaveLength(64);
    expect(
      await failMsg(createAwsKmsAttestationSigner('alias/thaddeus', operations))
    ).toContain('exact AWS KMS key ARN');
  });

  test('rejects unsafe metadata, bad algorithms/keys/signatures, and propagates KMS errors', async () => {
    for (const mutate of [
      (v: DescribeKeyCommandOutput) => (v.KeyMetadata!.KeyManager = 'AWS'),
      (v: DescribeKeyCommandOutput) => (v.KeyMetadata!.Origin = 'EXTERNAL'),
      (v: DescribeKeyCommandOutput) => (v.KeyMetadata!.Enabled = false),
      (v: DescribeKeyCommandOutput) => (v.KeyMetadata!.KeyState = 'Disabled'),
      (v: DescribeKeyCommandOutput) =>
        (v.KeyMetadata!.KeyUsage = 'ENCRYPT_DECRYPT'),
      (v: DescribeKeyCommandOutput) =>
        (v.KeyMetadata!.KeySpec = 'ECC_NIST_P256'),
    ]) {
      const f = kmsFixture();
      mutate(f.describe);
      expect(
        await failMsg(createAwsKmsAttestationSigner(ARN, f.operations))
      ).toContain('enabled AWS-origin customer Ed25519 SIGN_VERIFY key');
    }

    const badAlg = kmsFixture();
    badAlg.publicResult.SigningAlgorithms = ['ECDSA_SHA_256'];
    expect(
      await failMsg(createAwsKmsAttestationSigner(ARN, badAlg.operations))
    ).toContain('does not support Ed25519');

    const badPub = kmsFixture();
    badPub.publicResult.PublicKey = new Uint8Array([1, 2, 3]);
    expect(
      await failMsg(createAwsKmsAttestationSigner(ARN, badPub.operations))
    ).toContain('malformed Ed25519 public key');

    const badSig = kmsFixture();
    badSig.operations.sign = () =>
      Promise.resolve({ $metadata: {}, Signature: new Uint8Array(64) });
    const badSigner = await createAwsKmsAttestationSigner(
      ARN,
      badSig.operations
    );
    expect(await failMsg(badSigner.sign(new Uint8Array([1])))).toContain(
      'invalid Ed25519 signature'
    );

    const offline = kmsFixture();
    offline.operations.describeKey = () => Promise.reject(new Error('offline'));
    expect(
      await failMsg(createAwsKmsAttestationSigner(ARN, offline.operations))
    ).toContain('offline');

    const throttled = kmsFixture();
    throttled.operations.sign = () => Promise.reject(new Error('throttled'));
    const tSigner = await createAwsKmsAttestationSigner(
      ARN,
      throttled.operations
    );
    expect(await failMsg(tSigner.sign(new Uint8Array([1])))).toContain(
      'throttled'
    );
  });
});

describe('S3 store config and store utilities', () => {
  test('parses s3:// URLs, resolves flag/env precedence, and validates serve --s3 options', async () => {
    expect(parseS3Url('s3://bucket')).toEqual({ bucket: 'bucket', prefix: '' });
    expect(parseS3Url('s3://bucket/a/b/')).toEqual({
      bucket: 'bucket',
      prefix: 'a/b/',
    });
    expect(() => parseS3Url('https://bucket/a')).toThrow(TypeError);

    expect(
      openS3Backend(
        's3://my-bucket/p',
        {},
        {
          AWS_REGION: 'eu-west-1',
          AWS_ENDPOINT_URL_S3: 'http://127.0.0.1:9000',
        }
      ).location
    ).toBe('s3://my-bucket/p/');
    expect(
      openS3Backend(
        's3://my-bucket',
        { region: 'auto', endpoint: 'https://a.r2.cloudflarestorage.com' },
        { AWS_REGION: 'eu-west-1' }
      ).location
    ).toBe('s3://my-bucket/');

    expect(
      await cli(['serve', '--data', join(tmp, 'd'), '--s3', 's3://b-1/p'])
    ).toEqual({ code: 2, out: ['use either --data or --s3, not both'] });
    expect(await cli(['serve', '--s3-region', 'eu-west-1'])).toEqual({
      code: 2,
      out: ['--s3-endpoint, --s3-region and --s3-path-style need --s3'],
    });
    expect((await cli(['serve', '--s3', 'http://bucket/x'])).code).toBe(2);
    expect((await cli(['serve', '--s3', 's3://Bad_Bucket/x'])).code).toBe(2);

    const prevId = process.env.AWS_ACCESS_KEY_ID;
    const prevSec = process.env.AWS_SECRET_ACCESS_KEY;
    process.env.AWS_ACCESS_KEY_ID = 'AKIDTEST';
    process.env.AWS_SECRET_ACCESS_KEY = 'secret';
    try {
      const unreachable = await cli([
        'serve',
        '--port',
        '0',
        '--s3',
        's3://some-bucket/p/',
        '--s3-endpoint',
        'http://127.0.0.1:1',
      ]);
      expect(unreachable.code).toBe(1);
      expect(unreachable.out[0]).toStartWith(
        'cannot reach s3://some-bucket/p/: '
      );
    } finally {
      if (prevId === undefined) delete process.env.AWS_ACCESS_KEY_ID;
      else process.env.AWS_ACCESS_KEY_ID = prevId;
      if (prevSec === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = prevSec;
    }
  });

  test('store-copy copies into an empty directory and refuses a populated destination', async () => {
    expect((await cli(['store-copy', '--from', tmp])).code).toBe(2);
    const from = await makeStore({
      'repo/acme/web/meta/repo': 'meta',
      'repo/acme/web/obj/1': 'object',
    });
    const to = join(tmp, 'copy-to');
    const res = await cli(['store-copy', '--from', from, '--to', to]);
    expect(res.code).toBe(0);
    expect(await new FileBackend(to).get('repo/acme/web/obj/1')).toEqual(
      enc('object')
    );
    const again = await cli(['store-copy', '--from', from, '--to', to]);
    expect(again.code).toBe(1);
    expect(again.out[0]).toContain('already holds keys');
  });

  test('store-inventory and store-verify check digests, report/truncate diffs, and reject corrupt inventories', async () => {
    expect((await cli(['store-inventory'])).code).toBe(2);
    expect((await cli(['store-verify', '--store', tmp])).code).toBe(2);
    expect(
      (await cli(['store-inventory', '--store', join(tmp, 'missing')])).code
    ).toBe(2);

    const records = { 'repo/a/obj/1': 'one', 'repo/a/meta/repo': 'meta' };
    const live = await makeStore(records);
    const invFile = join(tmp, 'backup.inventory.json');
    const inv = await cli([
      'store-inventory',
      '--store',
      live,
      '--out',
      invFile,
    ]);
    expect(inv.code).toBe(0);
    expect(
      (await cli(['store-inventory', '--store', live, '--out', invFile])).out[0]
    ).toContain('EEXIST');

    const restored = await makeStore(records);
    const verified = await cli([
      'store-verify',
      '--store',
      restored,
      '--against',
      invFile,
    ]);
    expect(verified.code).toBe(0);
    expect(verified.out[0]).toContain('match:');

    const expected = await makeStore({
      same: 's',
      gone: 'g',
      edited: 'before',
    });
    const actual = await makeStore({ same: 's', edited: 'after!', new: 'n' });
    const diff = await cli([
      'store-verify',
      '--store',
      actual,
      '--against',
      expected,
    ]);
    expect(diff.code).toBe(1);
    expect(diff.out.slice(1)).toEqual([
      '  missing "gone"',
      '  extra "new"',
      '  changed "edited"',
    ]);

    const many: Record<string, string> = {};
    for (let i = 0; i < 25; i++) many[`k/${i}`] = `${i}`;
    const trunc = await cli([
      'store-verify',
      '--store',
      await makeStore({}),
      '--against',
      await makeStore(many),
    ]);
    expect(trunc.code).toBe(1);
    expect(trunc.out.at(-1)).toBe('  ... and 5 more missing');

    const badInv = join(tmp, 'bad.inventory.json');
    writeFileSync(
      badInv,
      JSON.stringify({
        format: 'thaddeus-store-inventory/1',
        keys: 2,
        bytes: 0,
        digest: '0'.repeat(64),
        entries: [],
      })
    );
    const corrupt = await cli([
      'store-verify',
      '--store',
      await makeStore({}),
      '--against',
      badInv,
    ]);
    expect(corrupt.code).toBe(1);
    expect(corrupt.out[0]).toContain('does not add up');
  });
});
