import { Identity } from '@thaddeus.run/identity';
import {
  address,
  decodeRecord,
  decrypt,
  encodeRecord,
  encrypt,
  type EncryptedObject,
} from '@thaddeus.run/store';

import type { receiveArtifacts } from './output';
import type { Execution } from './start';
import type { Workload } from './workload';

export type Job = Execution & {
  readonly identity: Workload['identity'];
  readonly runtime: string;
  readonly files: readonly Uint8Array[];
};
export type Delivery = {
  readonly id: string;
  readonly until: number;
  readonly reserve?: string;
  readonly job?: Job;
};
export type Result = Awaited<ReturnType<typeof receiveArtifacts>> & {
  readonly passed: boolean;
  readonly interrupted: boolean;
};
export type Progress =
  | { readonly id: string; readonly granted: boolean }
  | { readonly id: string; readonly busy: true }
  | {
      readonly id: string;
      readonly log: string;
      readonly truncated: boolean;
      readonly result?: Result;
    };

// The local port may be reused after a runner stops. Authenticate and
// encrypt in both directions, including the attempt ID and lease deadline.
export function channel(secret: string) {
  if (!/^[a-f0-9]{64}$/.test(secret))
    throw new Error('Expected a 32-byte HUB_CHECK_KEY');
  const runner = Identity.fromSeed(
    new Uint8Array(Buffer.from(secret, 'hex'))
  ).did;
  const key = new Uint8Array(
    Buffer.from(
      address(encodeRecord(['thaddeus.dev.check.channel.v1', secret])),
      'hex'
    )
  );
  return {
    runner,
    seal(message: Delivery | Progress) {
      return new Uint8Array(encodeRecord(encrypt(encodeRecord(message), key)));
    },
    async open(input: Request | Response) {
      const data = new Uint8Array(await input.arrayBuffer());
      const box = decodeRecord(data) as EncryptedObject;
      if (
        !(box?.nonce instanceof Uint8Array) ||
        !(box.ciphertext instanceof Uint8Array)
      )
        throw new Error('Invalid runner message');
      return decodeRecord(decrypt(box, key)) as Delivery | Progress;
    },
  };
}
