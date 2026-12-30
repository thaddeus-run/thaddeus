import { Identity, ready } from '@thaddeus.run/identity';
import { signOp } from '@thaddeus.run/log';
import { MemoryBackend } from '@thaddeus.run/persist';
import { signRelease } from '@thaddeus.run/platform';
import {
  encodeReputationArchive,
  REPUTATION_ARCHIVE_FORMAT,
  signClaim,
  signContribution,
} from '@thaddeus.run/reputation';
import { encodeRecord, type ExpectedValue } from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';

import { AttestationRateLimiter } from '../src/attestation-rate';
import { encodeBundle, encodeClaim, encodeRelease } from '../src/dto';
import { createServer, type Server } from '../src/server';
import {
  createRepo,
  expectRejects,
  get,
  grantAgent,
  land,
  landBody,
  post,
} from './helpers';

beforeAll(ready);

class FailingAttestationRateBackend extends MemoryBackend {
  override list(prefix: string): Promise<readonly string[]> {
    if (prefix.startsWith('attestation-rate/')) {
      return Promise.reject(new Error('rate storage unavailable'));
    }
    return super.list(prefix);
  }
}

async function setupDelegated(
  srv: Server,
  name: string,
  owner: Identity,
  author: Identity
) {
  expect((await createRepo(srv, name, owner)).status).toBe(201);
  expect((await grantAgent(srv, name, author, owner)).status).toBe(200);
}

const makeOp = (
  path: string,
  author: Identity,
  parents: string[] = [],
  lamport = 0,
  at = '2026-07-14T00:00:00.000Z'
) => signOp({ path, parents, lamport, at, payload: null }, author);

describe('attestation rate limiter, security, and portable reputation', () => {
  test('AttestationRateLimiter enforces opaque keys, durable hourly ceiling, expiry, concurrency, release, and corrupt fail-closed', async () => {
    const b20 = new MemoryBackend();
    const l20 = new AttestationRateLimiter(b20, 20);
    for (let i = 0; i < 20; i += 1) {
      expect(
        (await l20.reserve('did:key:sensitive-subject', `event-${i}`, 1_000))
          .status
      ).toBe('reserved');
    }
    expect(
      (await l20.reserve('did:key:sensitive-subject', 'event-20', 1_000)).status
    ).toBe('rate_limited');
    const keys = await b20.list('attestation-rate/v1/');
    expect(keys).toHaveLength(20);
    expect(keys.join('\n')).not.toContain('sensitive-subject');
    expect(keys.join('\n')).not.toContain('event-');

    const backend = new MemoryBackend();
    const first = new AttestationRateLimiter(backend, 1);
    const race = await Promise.all([
      first.reserve('subject', 'one', 1_000),
      first.reserve('subject', 'two', 1_000),
    ]);
    expect(race.filter((r) => r.status === 'reserved')).toHaveLength(1);
    expect(race.filter((r) => r.status === 'rate_limited')).toHaveLength(1);

    const [subKey] = await backend.list('attestation-rate/v1/');
    const reopened = new AttestationRateLimiter(backend, 1);
    expect((await reopened.reserve('subject', 'three', 2_000)).status).toBe(
      'rate_limited'
    );
    expect((await reopened.reserve('other', 'three', 2_000)).status).toBe(
      'reserved'
    );
    expect(
      await reopened.reserve('subject', 'boundary', 1_000 + 60 * 60 * 1_000)
    ).toMatchObject({ status: 'reserved', cleaned: 1 });

    const reserved = await reopened.reserve(
      'release-sub',
      'a',
      1_000 + 60 * 60 * 1_000
    );
    if (reserved.status !== 'reserved') throw new Error('expected reservation');
    await reopened.release(reserved.key);
    expect(
      (await reopened.reserve('release-sub', 'b', 1_001 + 60 * 60 * 1_000))
        .status
    ).toBe('reserved');

    const prefix = subKey?.split('/').slice(0, 3).join('/');
    await backend.put(
      `${prefix}/corrupt`,
      encodeRecord({ issuedAt: 'not-a-number' })
    );
    const err = await expectRejects(
      reopened.reserve('subject', 'corrupt-check', 2_000 + 60 * 60 * 1_000)
    );
    expect(err.message).toContain('stored attestation rate record is invalid');
  });

  test('validates attestation config, allows minMerges without trust source, and disables issuance at limit 0', async () => {
    const host = Identity.create();
    expect(() =>
      createServer({
        backend: new MemoryBackend(),
        host,
        attester: {
          did: host.did,
          sign: () => Promise.resolve(new Uint8Array()),
        },
      })
    ).toThrow('cannot both be set');
    expect(() =>
      createServer({ backend: new MemoryBackend(), attestationRateLimit: 21 })
    ).toThrow('between 0 and 20');
    expect(() =>
      createServer({
        backend: new MemoryBackend(),
        trustedReputationHosts: ['not-a-did'],
      })
    ).toThrow('invalid trusted reputation host DID');
    expect(() =>
      createServer({
        backend: new MemoryBackend(),
        trustedReputationHosts: [host.did, host.did],
        minMerges: 1,
      })
    ).not.toThrow();

    const owner = Identity.create();
    const author = Identity.create();
    const noTrust = createServer({
      backend: new MemoryBackend(),
      minMerges: 1,
    });
    await setupDelegated(noTrust, 'no-trust', owner, author);
    const op1 = makeOp('available.ts', author);
    await post(
      noTrust,
      '/repos/no-trust/push',
      encodeBundle([op1], [], []),
      author
    );
    expect(
      await (
        await post(
          noTrust,
          '/repos/no-trust/land',
          await landBody(noTrust.fetch, 'no-trust', [op1.id], owner),
          owner
        )
      ).json()
    ).toMatchObject({ landed: true });

    const disabled = createServer({
      backend: new MemoryBackend(),
      host: Identity.create(),
      attestationRateLimit: 0,
    });
    const metrics = await (await get(disabled, '/metrics')).text();
    expect(metrics).toContain('thaddeus_attestation_enabled 0');
    expect(metrics).toContain('thaddeus_attestation_rate_limit 0');

    await setupDelegated(disabled, 'disabled', owner, author);
    const op2 = makeOp('disabled.ts', author);
    await post(
      disabled,
      '/repos/disabled/push',
      encodeBundle([op2], [], []),
      author
    );
    const claim = signClaim(
      { repo: 'disabled', ref: op2.id, kind: 'merge', at: op2.at },
      author
    );
    expect(
      await (
        await post(
          disabled,
          '/repos/disabled/land',
          await landBody(disabled.fetch, 'disabled', [op2.id], owner, 'main', {
            contrib: [encodeClaim(claim)],
          }),
          owner
        )
      ).json()
    ).toMatchObject({
      landed: true,
      attestations: {
        received: 1,
        issued: 0,
        skipped: { not_attesting: 1, rate_limited: 0 },
      },
    });
  });

  test('owner self-merge is ineligible for attestation', async () => {
    const owner = Identity.create();
    const srv = createServer({
      backend: new MemoryBackend(),
      host: Identity.create(),
    });
    await createRepo(srv, 'owned', owner);
    const op = makeOp('README.md', owner);
    await post(srv, '/repos/owned/push', encodeBundle([op], [], []), owner);
    const claim = signClaim(
      { repo: 'owned', ref: op.id, kind: 'merge', at: op.at },
      owner
    );
    const res = await post(
      srv,
      '/repos/owned/land',
      await landBody(srv.fetch, 'owned', [op.id], owner, 'main', {
        contrib: [encodeClaim(claim)],
      }),
      owner
    );
    expect(await res.json()).toMatchObject({
      landed: true,
      attestations: { received: 1, issued: 0, skipped: { ineligible: 1 } },
    });
    const profile = (await (
      await get(srv, `/reputation/${encodeURIComponent(owner.did)}`)
    ).json()) as { counted: number };
    expect(profile.counted).toBe(0);
  });

  test('binds repo/kind/ref/subject/sig, deduplicates claims, and shares rate limit across merge and release', async () => {
    const owner = Identity.create();
    const author = Identity.create();
    const tick = Date.now();
    class InterruptedJournal extends MemoryBackend {
      fault: 'write' | 'readback' | 'reply' | undefined = 'write';
      override async getVersioned(key: string) {
        if (this.fault === 'readback' && key.includes('/land-effects/')) {
          this.fault = 'reply';
          throw new Error('journal readback unavailable');
        }
        return super.getVersioned(key);
      }
      override async putIf(
        key: string,
        bytes: Uint8Array,
        expected: ExpectedValue
      ) {
        if (this.fault === 'write' && key.includes('/land-effects/')) {
          this.fault = 'readback';
          throw new Error('journal write unavailable');
        }
        const result = await super.putIf(key, bytes, expected);
        if (this.fault === 'reply' && key.includes('/land-effects/')) {
          this.fault = undefined;
          throw new Error('lost journal reply');
        }
        return result;
      }
    }
    const backend = new InterruptedJournal();
    let interrupted = true;
    const srv = createServer({
      backend,
      now: () => new Date(tick).toISOString(),
      host: Identity.create(),
      attestationRateLimit: 1,
      policy: () => {
        if (interrupted) throw new Error('policy unavailable');
        return { allow: true };
      },
    });
    await setupDelegated(srv, 'delegated', owner, author);
    const first = makeOp('one.ts', author);
    const second = makeOp(
      'two.ts',
      author,
      [first.id],
      1,
      '2026-07-14T00:00:01.000Z'
    );
    await post(
      srv,
      '/repos/delegated/push',
      encodeBundle([first, second], [], []),
      author
    );

    const c1 = signClaim(
      { repo: 'delegated', ref: first.id, kind: 'merge', at: first.at },
      author
    );
    const c2 = signClaim(
      { repo: 'delegated', ref: second.id, kind: 'merge', at: second.at },
      author
    );
    const badClaims = [
      signClaim(
        { repo: 'other', ref: first.id, kind: 'merge', at: first.at },
        author
      ),
      signClaim(
        { repo: 'delegated', ref: first.id, kind: 'review', at: first.at },
        author
      ),
      signClaim(
        {
          repo: 'delegated',
          ref: 'not-an-incoming-op',
          kind: 'merge',
          at: first.at,
        },
        author
      ),
      signClaim(
        { repo: 'delegated', ref: first.id, kind: 'merge', at: first.at },
        owner
      ),
      { ...c1, subj_sig: new Uint8Array(64) },
    ];
    const contrib = [c1, c1, c2, ...badClaims].map(encodeClaim);
    const submit = () =>
      land(srv, 'delegated', [second.id], owner, { contrib });
    expect((await expectRejects(submit())).message).toBe('policy unavailable');
    interrupted = false;
    expect((await submit()).status).toBe(503); // write and readback fail
    expect((await submit()).status).toBe(503); // write commits, reply lost
    const landRes = await submit();
    expect(await landRes.json()).toMatchObject({
      landed: true,
      attestations: {
        received: 8,
        issued: 1,
        skipped: { duplicate: 1, ineligible: 5, rate_limited: 1 },
      },
    });
    expect(
      await (
        await get(srv, `/reputation/${encodeURIComponent(author.did)}`)
      ).json()
    ).toMatchObject({ attested: 1, counted: 1 });

    // Recover past the grace period. A cancelled attempt must not release
    // the successful same-tick retry's slot before the next release request.
    const cold = createServer({
      backend,
      now: () => new Date(tick + 61_000).toISOString(),
    });
    expect((await get(cold, '/repos/delegated/views/main')).status).toBe(200);
    expect(
      (
        await post(
          srv,
          '/repos/delegated/policy',
          {
            policy: {
              version: 1,
              release: { creators: 'delegates', allow: [] },
            },
          },
          owner
        )
      ).status
    ).toBe(200);
    const release = signRelease(
      {
        repo: 'delegated',
        tag: 'shared-limit',
        view: 'main',
        at: '2026-07-14T00:00:02.000Z',
        heads: [second.id],
        commits: [first.id, second.id],
        notes: null,
        artifacts: [],
      },
      author
    );
    const relClaim = signClaim(
      { repo: 'delegated', ref: release.id, kind: 'release', at: release.at },
      author
    );
    const relRes = await post(
      srv,
      '/repos/delegated/releases',
      { release: encodeRelease(release), claim: encodeClaim(relClaim) },
      author
    );
    expect(relRes.status).toBe(201);
    expect(await relRes.json()).toMatchObject({
      attestations: {
        received: 1,
        issued: 0,
        skipped: { rate_limited: 1 },
      },
    });
  });

  test('limiter storage outage and async signer outage fail closed on proofs without blocking land', async () => {
    const owner = Identity.create();
    const author = Identity.create();
    const host = Identity.create();

    const rateErrors: string[] = [];
    const rateOutage = createServer({
      backend: new FailingAttestationRateBackend(),
      host,
      onError: (_e, ctx) => rateErrors.push(ctx.operation),
    });
    await setupDelegated(rateOutage, 'rate-outage', owner, author);
    const op1 = makeOp('limited.ts', author);
    await post(
      rateOutage,
      '/repos/rate-outage/push',
      encodeBundle([op1], [], []),
      author
    );
    const c1 = signClaim(
      { repo: 'rate-outage', ref: op1.id, kind: 'merge', at: op1.at },
      author
    );
    const res1 = await post(
      rateOutage,
      '/repos/rate-outage/land',
      await landBody(rateOutage.fetch, 'rate-outage', [op1.id], owner, 'main', {
        contrib: [encodeClaim(c1)],
      }),
      owner
    );
    expect(res1.status).toBe(200);
    expect(await res1.json()).toMatchObject({
      landed: true,
      attestations: {
        received: 1,
        issued: 0,
        skipped: { limiter_unavailable: 1 },
      },
    });
    expect(rateErrors).toContain('attestation-rate-store');

    const signErrors: string[] = [];
    let signerCalls = 0;
    const signOutage = createServer({
      backend: new MemoryBackend(),
      attester: {
        did: host.did,
        sign: () => {
          signerCalls += 1;
          return Promise.reject(new Error('KMS throttled'));
        },
      },
      onError: (_e, ctx) => signErrors.push(ctx.operation),
    });
    await setupDelegated(signOutage, 'sign-outage', owner, author);
    const a = makeOp('a.ts', author);
    const b = makeOp('b.ts', author, [a.id], 1, '2026-07-14T00:00:01.000Z');
    await post(
      signOutage,
      '/repos/sign-outage/push',
      encodeBundle([a, b], [], []),
      author
    );
    const res2 = await post(
      signOutage,
      '/repos/sign-outage/land',
      await landBody(signOutage.fetch, 'sign-outage', [b.id], owner, 'main', {
        contrib: [
          encodeClaim(
            signClaim(
              { repo: 'sign-outage', ref: a.id, kind: 'merge', at: a.at },
              author
            )
          ),
          encodeClaim(
            signClaim(
              { repo: 'sign-outage', ref: b.id, kind: 'merge', at: b.at },
              author
            )
          ),
        ],
      }),
      owner
    );
    expect(await res2.json()).toMatchObject({
      landed: true,
      attestations: {
        received: 2,
        issued: 0,
        skipped: { signer_unavailable: 2 },
      },
    });
    expect(signerCalls).toBe(1);
    expect(signErrors).toContain('attestation-sign');
    expect(await (await get(signOutage, '/metrics')).text()).toContain(
      'thaddeus_attestation_outcomes_total{outcome="signer_unavailable"} 2'
    );
  });

  test('portable reputation import/export requires auth, rejects bad batches atomically, and trusts local host', async () => {
    const subject = Identity.create();
    const host = Identity.create();
    const contribution = signContribution(
      { repo: 'r', ref: 'op', kind: 'merge', at: '2026-07-11T00:00:00Z' },
      subject,
      host
    );
    const archive = encodeReputationArchive({
      format: REPUTATION_ARCHIVE_FORMAT,
      subject: subject.did,
      contributions: [contribution],
    });
    const srv = createServer({ backend: new MemoryBackend(), host });

    expect(
      (
        await srv.fetch(
          new Request('http://t/reputation/import', {
            method: 'POST',
            body: JSON.stringify({ archive }),
          })
        )
      ).status
    ).toBe(401);

    const wire = JSON.parse(archive) as {
      contributions: { host_sig: string }[];
    };
    wire.contributions[0].host_sig = Buffer.from(new Uint8Array(64)).toString(
      'base64'
    );
    expect(
      (
        await post(
          srv,
          '/reputation/import',
          { archive: JSON.stringify(wire) },
          subject
        )
      ).status
    ).toBe(400);
    expect(
      await (
        await get(srv, `/reputation/${encodeURIComponent(subject.did)}`)
      ).json()
    ).toMatchObject({ untrusted: 0 });

    expect(
      (await post(srv, '/reputation/import', { archive }, subject)).status
    ).toBe(200);
    expect(
      await (
        await get(srv, `/reputation/${encodeURIComponent(subject.did)}`)
      ).json()
    ).toMatchObject({ attested: 1, untrusted: 0 });
    const exported = (await (
      await get(srv, `/reputation/${encodeURIComponent(subject.did)}/export`)
    ).json()) as { archive: string };
    expect(exported.archive).toContain(REPUTATION_ARCHIVE_FORMAT);
  });
});
