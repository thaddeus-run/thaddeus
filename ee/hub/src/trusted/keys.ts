import {
  LocalRootKey,
  type RootKeyProvider,
  type ServiceSigner,
} from '@thaddeus.run/authority';
import { Identity } from '@thaddeus.run/identity';

import { Kms, kmsRootKey, kmsServiceSigner, regionOf } from './kms';

// The trusted service's two secrets: the key it signs credentials and head
// records with, and the root key that wraps every data key and web key.
//
// A deployed Worker keeps both in AWS KMS (kms.ts): it names them by ARN and
// calls KMS with the restricted runtime user's access key. `alchemy dev` and
// the tests use hex secrets instead.
export interface KeyEnv {
  readonly HUB_SERVICE_SEED?: string;
  readonly HUB_ROOT_KEY?: string;
  readonly HUB_SERVICE_KMS_KEY_ARN?: string;
  readonly HUB_ROOT_KMS_KEY_ARN?: string;
  readonly HUB_AWS_ACCESS_KEY_ID?: string;
  readonly HUB_AWS_SECRET_ACCESS_KEY?: string;
}

// KMS signers built in this isolate, by key ARN. Each one read its public key
// from KMS once; a failed read is dropped so the next call tries again.
const kmsSigners = new Map<string, Promise<ServiceSigner>>();

/** The service signer. Call after identity's ready(). */
export function serviceSigner(env: KeyEnv): Promise<ServiceSigner> {
  const arn = env.HUB_SERVICE_KMS_KEY_ARN;
  if (arn !== undefined && arn !== '') {
    let pending = kmsSigners.get(arn);
    if (pending === undefined) {
      pending = kmsServiceSigner(
        kmsFor(env, 'HUB_SERVICE_KMS_KEY_ARN', arn),
        arn
      );
      kmsSigners.set(arn, pending);
      pending.catch(() => kmsSigners.delete(arn));
    }
    return pending;
  }
  const identity = Identity.fromSeed(
    hex32('HUB_SERVICE_SEED', env.HUB_SERVICE_SEED)
  );
  return Promise.resolve({
    did: identity.did,
    sign: (bytes) => identity.sign(bytes),
  });
}

/** The root key provider that wraps data keys and web keys. */
export function rootKey(env: KeyEnv): RootKeyProvider {
  const arn = env.HUB_ROOT_KMS_KEY_ARN;
  if (arn !== undefined && arn !== '') {
    return kmsRootKey(kmsFor(env, 'HUB_ROOT_KMS_KEY_ARN', arn), arn);
  }
  return LocalRootKey.fromBytes(hex32('HUB_ROOT_KEY', env.HUB_ROOT_KEY));
}

function kmsFor(env: KeyEnv, name: string, arn: string): Kms {
  const accessKeyId = env.HUB_AWS_ACCESS_KEY_ID;
  const secretAccessKey = env.HUB_AWS_SECRET_ACCESS_KEY;
  if (
    accessKeyId === undefined ||
    accessKeyId === '' ||
    secretAccessKey === undefined ||
    secretAccessKey === ''
  ) {
    throw new Error(
      `${name} is set, so HUB_AWS_ACCESS_KEY_ID and HUB_AWS_SECRET_ACCESS_KEY must be too`
    );
  }
  return new Kms({ accessKeyId, secretAccessKey }, regionOf(name, arn));
}

function hex32(name: string, value: string | undefined): Uint8Array {
  if (value === undefined || !/^[0-9a-f]{64}$/.test(value)) {
    throw new Error(`${name} must be 64 lowercase hex characters (32 bytes)`);
  }
  return Uint8Array.from(value.match(/../g) ?? [], (h) =>
    Number.parseInt(h, 16)
  );
}
