import { describe, expect, test } from 'bun:test';

import { type Action, checkActionProof, proveAction } from '../src';
import {
  Identity,
  issue,
  member,
  policy,
  refused,
  use,
  world,
} from './helpers';

// checkActionProof lets a host learn that a caller holds a credential's key
// before the authority sees the request: it checks the holder's signature
// over one action and nothing else, and spends no nonce.
const TENANT = 'acme';
const ACTION: Action = {
  scope: 'read',
  tenant: TENANT,
  repo: 'app',
  paths: ['**'],
  digest: 'request-1',
};

async function acme() {
  const w = await world();
  const alice = Identity.create();
  await w.authority.createTenant(
    TENANT,
    policy(
      [alice],
      [
        member(alice, 'human', [
          { repo: 'app', scopes: ['read'], paths: ['**'] },
        ]),
      ]
    )
  );
  const token = await issue(w, alice, {
    tenant: TENANT,
    kind: 'human',
    grants: [{ repo: 'app', scopes: ['read'], paths: ['**'] }],
  });
  return { w, alice, token };
}

describe('checkActionProof', () => {
  test("passes the holder's own signature over the action", async () => {
    const { w, alice, token } = await acme();
    const proof = proveAction(alice, token, ACTION, { now: w.clock.now() });
    expect(() =>
      checkActionProof(alice.did, token, ACTION, proof)
    ).not.toThrow();
  });

  test('refuses a proof signed by another key', async () => {
    const { w, alice, token } = await acme();
    const proof = proveAction(Identity.create(), token, ACTION, {
      now: w.clock.now(),
    });
    await refused(
      () => checkActionProof(alice.did, token, ACTION, proof),
      'bad_proof'
    );
  });

  test('refuses a proof made for another action or another token', async () => {
    const { w, alice, token } = await acme();
    const proof = proveAction(alice, token, ACTION, { now: w.clock.now() });
    await refused(
      () =>
        checkActionProof(
          alice.did,
          token,
          { ...ACTION, digest: 'request-2' },
          proof
        ),
      'bad_proof'
    );
    const other = await issue(w, alice, {
      tenant: TENANT,
      kind: 'human',
      grants: [{ repo: 'app', scopes: ['read'], paths: ['**'] }],
    });
    await refused(
      () => checkActionProof(alice.did, other, ACTION, proof),
      'bad_proof'
    );
  });

  test('spends no nonce, so the authority still takes the same proof once', async () => {
    const { w, alice, token } = await acme();
    const proof = proveAction(alice, token, ACTION, { now: w.clock.now() });
    checkActionProof(alice.did, token, ACTION, proof);
    const authorization = await w.authority.authorize(token, ACTION, proof);
    expect(authorization.principal).toBe(alice.did);
    await refused(w.authority.authorize(token, ACTION, proof), 'replayed');
    // A use signed afresh still goes through.
    await use(w, alice, token, ACTION);
  });
});
