import {
  type Action,
  Authority,
  proveAction,
  proveIssue,
} from '@thaddeus.run/authority';
import { Identity, ready } from '@thaddeus.run/identity';
import { MemoryBackend } from '@thaddeus.run/persist';
import { describe, expect, test } from 'bun:test';

import { boundedBody, provenHolder } from '../src/server/signed-request';

// The streamed-upload test in trusted-routes.test.ts goes through Alchemy's
// dev proxy, which can turn the 413 into a 502. This one calls the reader
// directly, so the status and the early stop are both exact.
test('a streamed body over the limit is refused with 413 once the limit is passed', async () => {
  const chunk = new Uint8Array(1024 * 1024);
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= 200) {
        controller.close();
        return;
      }
      sent += 1;
      controller.enqueue(chunk);
    },
  });
  const request = new Request('http://hub.test/put', {
    method: 'POST',
    body,
    duplex: 'half',
  } as RequestInit);
  const refused = await boundedBody(request, 16 * 1024 * 1024).then(
    () => null,
    (error: unknown) => error as { status?: number; code?: string }
  );
  expect(refused).toMatchObject({ status: 413, code: 'too_large' });
  expect(sent).toBeLessThan(20);
});

// provenHolder is how the Worker learns, before the tenant object sees a
// signed request, that its caller holds the key the credential names: only
// then is the request charged to that key's user or checked against a
// transfer limit. A token alone is not a secret and must prove nothing.
describe('provenHolder', () => {
  const MINUTE = 60_000;
  const START = Date.UTC(2026, 11, 4, 9, 0, 0);
  const TENANT = 'acme';
  const action: Action = {
    scope: 'edit',
    tenant: TENANT,
    repo: 'app',
    paths: ['**'],
    digest: 'request-1',
  };

  // A service and Alice, a member of TENANT, with a credential the service
  // issued her at `issuedAt` for `ttlMs`.
  async function credential(issuedAt = START, ttlMs = 15 * MINUTE) {
    await ready();
    const service = Identity.create();
    const alice = Identity.create();
    let now = issuedAt;
    const authority = await Authority.open({
      backend: new MemoryBackend(),
      signer: service,
      now: () => now,
    });
    const grants = [{ repo: 'app', scopes: ['edit' as const], paths: ['**'] }];
    await authority.createTenant(TENANT, {
      admins: [alice.did],
      members: [{ subject: alice.did, kind: 'human', grants }],
    });
    const request = {
      service: service.did,
      tenant: TENANT,
      principal: alice.did,
      subject: alice.did,
      kind: 'human' as const,
      grants,
      ttlMs,
    };
    const { token } = await authority.issue(
      request,
      proveIssue(alice, request, { now })
    );
    now = START;
    return { service: service.did, alice, token };
  }

  test("answers the claims for the holder's own proof over this action", async () => {
    const { service, alice, token } = await credential();
    const proof = proveAction(alice, token, action, { now: START });
    const claims = provenHolder(
      { token, action, proof },
      service,
      TENANT,
      START
    );
    expect(claims?.principal).toBe(alice.did);
  });

  test('a token with a proof by another key proves nothing', async () => {
    const { service, token } = await credential();
    const proof = proveAction(Identity.create(), token, action, { now: START });
    expect(
      provenHolder({ token, action, proof }, service, TENANT, START)
    ).toBeNull();
  });

  test('a proof made for another request proves nothing', async () => {
    const { service, alice, token } = await credential();
    const proof = proveAction(
      alice,
      token,
      { ...action, digest: 'request-2' },
      { now: START }
    );
    expect(
      provenHolder({ token, action, proof }, service, TENANT, START)
    ).toBeNull();
  });

  test('an expired token names nobody', async () => {
    const expired = await credential(START - 20 * MINUTE, 15 * MINUTE);
    expect(
      provenHolder(
        {
          token: expired.token,
          action,
          proof: proveAction(expired.alice, expired.token, action, {
            now: START,
          }),
        },
        expired.service,
        TENANT,
        START
      )
    ).toBeNull();
  });

  // As with a proof dated ahead: the tenant object reads the token's start
  // on a later clock, so the Worker leaves that refusal to it.
  test('a token dated ahead of the clock still names its holder', async () => {
    const early = await credential(START + 60 * MINUTE);
    expect(
      provenHolder(
        {
          token: early.token,
          action,
          proof: proveAction(early.alice, early.token, action, { now: START }),
        },
        early.service,
        TENANT,
        START
      )?.principal
    ).toBe(early.alice.did);
  });

  test('a token for another tenant or from another service names nobody', async () => {
    const { service, alice, token } = await credential();
    const proof = proveAction(alice, token, action, { now: START });
    expect(
      provenHolder({ token, action, proof }, service, 'other', START)
    ).toBeNull();
    expect(
      provenHolder(
        { token, action, proof },
        Identity.create().did,
        TENANT,
        START
      )
    ).toBeNull();
  });

  test('a proof made outside the proof window names nobody', async () => {
    const { service, alice, token } = await credential();
    const proof = proveAction(alice, token, action, {
      now: START - 6 * MINUTE,
    });
    expect(
      provenHolder({ token, action, proof }, service, TENANT, START)
    ).toBeNull();
  });

  // The tenant object runs the same window check later, with a later clock.
  // A proof the Worker refused as too far ahead could then pass there, and
  // the step would run charged to nobody. So only a proof that is too old is
  // refused here; one dated ahead names its holder, and the tenant object
  // refuses it as stale if it is still ahead by then.
  test('a proof dated ahead of the clock still names its holder', async () => {
    const { service, alice, token } = await credential();
    const proof = proveAction(alice, token, action, {
      now: START + 5 * MINUTE + 1,
    });
    expect(
      provenHolder({ token, action, proof }, service, TENANT, START)?.principal
    ).toBe(alice.did);
  });

  test('a token that is not a credential names nobody', async () => {
    const { service, alice } = await credential();
    const proof = proveAction(alice, 'thc1.x.y', action, { now: START });
    expect(
      provenHolder({ token: 'thc1.x.y', action, proof }, service, TENANT, START)
    ).toBeNull();
  });
});
