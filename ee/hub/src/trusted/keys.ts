import {
  LocalRootKey,
  type RootKeyProvider,
  type ServiceSigner,
} from '@thaddeus.run/authority';
import { Identity } from '@thaddeus.run/identity';

// The trusted service's two secrets: the key it signs credentials and head
// records with, and the root key that wraps every data key and web key.
//
// THA-54 runs under `alchemy dev`, so both come from hex secrets. The AWS KMS
// versions arrive with the deploy in THA-47; until then a KMS variable stops
// the Worker instead of falling back to a local key.
export interface KeyEnv {
  readonly HUB_SERVICE_SEED?: string;
  readonly HUB_ROOT_KEY?: string;
  readonly HUB_SERVICE_KMS_KEY_ARN?: string;
  readonly HUB_ROOT_KMS_KEY_ARN?: string;
}

/** The service signer. Call after identity's ready(). */
export function serviceSigner(env: KeyEnv): ServiceSigner {
  if (
    env.HUB_SERVICE_KMS_KEY_ARN !== undefined &&
    env.HUB_SERVICE_KMS_KEY_ARN !== ''
  ) {
    throw new Error(
      'HUB_SERVICE_KMS_KEY_ARN is set, but KMS signing arrives with THA-47'
    );
  }
  const identity = Identity.fromSeed(
    hex32('HUB_SERVICE_SEED', env.HUB_SERVICE_SEED)
  );
  return { did: identity.did, sign: (bytes) => identity.sign(bytes) };
}

/** The root key provider that wraps data keys and web keys. */
export function rootKey(env: KeyEnv): RootKeyProvider {
  if (
    env.HUB_ROOT_KMS_KEY_ARN !== undefined &&
    env.HUB_ROOT_KMS_KEY_ARN !== ''
  ) {
    throw new Error(
      'HUB_ROOT_KMS_KEY_ARN is set, but the KMS root key arrives with THA-47'
    );
  }
  return LocalRootKey.fromBytes(hex32('HUB_ROOT_KEY', env.HUB_ROOT_KEY));
}

function hex32(name: string, value: string | undefined): Uint8Array {
  if (value === undefined || !/^[0-9a-f]{64}$/.test(value)) {
    throw new Error(`${name} must be 64 lowercase hex characters (32 bytes)`);
  }
  return Uint8Array.from(value.match(/../g) ?? [], (h) =>
    Number.parseInt(h, 16)
  );
}
