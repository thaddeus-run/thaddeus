import { MemoryBackend } from '@thaddeus.run/persist';
import { decodeRecord } from '@thaddeus.run/store';
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  Authority,
  describeAttribution,
  type ServiceHeadRecord,
  type ServiceHeadRecordV1,
  verifyHeadRecord,
} from '../src';
import { Clock, Identity, issue, refused, use } from './helpers';
import { landingWorld, TENANT } from './landing-helpers';

// A tenant and a two-record head chain that the authority wrote at commit
// dff5e57, before format 2 existed: `advance` from a null base and again with
// an agent's actor claim, under seeded identities. It is checked in so later
// code is held to bytes it did not write itself.
const fixture = JSON.parse(
  readFileSync(join(import.meta.dir, 'fixtures', 'v1-chain.json'), 'utf8')
) as {
  now: number;
  seeds: Record<'service' | 'admin' | 'worker' | 'agent', number>;
  heads: [string, string];
  records: Record<string, string>;
};
const seeded = (n: number) => Identity.fromSeed(new Uint8Array(32).fill(n));

async function openFixture() {
  const backend = new MemoryBackend();
  for (const [key, bytes] of Object.entries(fixture.records)) {
    await backend.put(key, new Uint8Array(Buffer.from(bytes, 'base64')));
  }
  const clock = new Clock(fixture.now);
  const service = seeded(fixture.seeds.service);
  const authority = await Authority.open({
    backend,
    signer: service,
    now: clock.now,
  });
  return { backend, clock, service, authority };
}

async function storedHead(
  backend: MemoryBackend,
  key: string
): Promise<ServiceHeadRecord> {
  return decodeRecord(
    (await backend.get(key)) as Uint8Array
  ) as ServiceHeadRecord;
}

describe('history written before format 2', () => {
  test('still verifies, reads as format 1, and a landing continues it', async () => {
    const { backend, clock, service, authority } = await openFixture();
    const tip = await authority.head(TENANT, 'app', 'main');
    expect(tip?.v).toBe(1);
    expect(tip?.id).toBe(fixture.heads[1]);
    expect((await authority.headAt(TENANT, 'app', 'main', 0))?.id).toBe(
      fixture.heads[0]
    );
    verifyHeadRecord(tip as ServiceHeadRecord, service.did);
    // The actor claim it carried still verifies as that actor's.
    expect(describeAttribution(tip as ServiceHeadRecord).signedBy).toEqual([
      seeded(fixture.seeds.agent).did,
    ]);

    const worker = seeded(fixture.seeds.worker);
    const w = { authority, clock } as Parameters<typeof issue>[0];
    const grants = [
      { repo: 'app', scopes: ['integrate' as const], paths: ['**'] },
    ];
    const token = await issue(w, worker, {
      tenant: TENANT,
      kind: 'worker',
      grants,
    });
    const record = await authority.land(
      await use(w, worker, token, {
        scope: 'integrate',
        tenant: TENANT,
        repo: 'app',
        paths: ['**'],
      }),
      {
        view: 'main',
        attempt: 'after-v1',
        base: fixture.heads[1],
        revision: 'rev-3',
        changedPaths: ['src/c.ts'],
      }
    );
    expect(record).toMatchObject({
      v: 2,
      version: 2,
      previous: fixture.heads[1],
    });
    // Nothing written before was touched.
    for (const [key, bytes] of Object.entries(fixture.records)) {
      expect(
        Buffer.from((await backend.get(key)) as Uint8Array).toString('base64')
      ).toBe(bytes);
    }
    // A fresh authority reads the mixed chain back.
    const reopened = await Authority.open({
      backend,
      signer: service,
      now: clock.now,
    });
    expect((await reopened.head(TENANT, 'app', 'main'))?.id).toBe(record.id);
    expect((await reopened.headAt(TENANT, 'app', 'main', 1))?.v).toBe(1);
  });

  test('a format 1 record cannot be read as carrying format 2 fields', async () => {
    const { backend, service } = await openFixture();
    const key = Object.keys(fixture.records).find((k) =>
      k.endsWith('/000000000001')
    ) as string;
    const v1 = (await storedHead(backend, key)) as ServiceHeadRecordV1;
    verifyHeadRecord(v1, service.did);
    await refused(
      () =>
        verifyHeadRecord(
          { ...v1, attempt: 'forged', evidence: [] } as ServiceHeadRecord,
          service.did
        ),
      'invalid_claim'
    );
    await refused(
      () =>
        verifyHeadRecord(
          { ...v1, v: 2, attempt: 'forged', evidence: [] } as ServiceHeadRecord,
          service.did
        ),
      'invalid_claim'
    );
  });

  test('the format 2 signature covers the attempt and the evidence', async () => {
    const l = await landingWorld({ rules: [] });
    const record = await l.land({ attempt: 'signed' });
    verifyHeadRecord(record, l.w.authority.did);
    await refused(
      () =>
        verifyHeadRecord({ ...record, attempt: 'other' }, l.w.authority.did),
      'invalid_claim'
    );
    await refused(
      () =>
        verifyHeadRecord(
          { ...record, evidence: ['ab'.repeat(32)] },
          l.w.authority.did
        ),
      'invalid_claim'
    );
  });
});
