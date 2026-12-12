import { describe, expect, test } from 'bun:test';

import {
  Authority,
  checkActionProof,
  decodeCredential,
  DEFAULT_TTL,
  proveAction,
  proveIssue,
} from '../src';
import {
  act,
  grant,
  HOUR,
  Identity,
  issue,
  kmsSigner,
  member,
  MINUTE,
  policy,
  refused,
  TENANT,
  use,
  world,
} from './helpers';

async function acme() {
  const w = await world();
  const admin = Identity.create();
  const alice = Identity.create();
  const agent = Identity.create();
  const worker = Identity.create();
  await w.authority.createTenant(
    TENANT,
    policy(
      [admin],
      [
        member(alice, 'human', [grant(['read', 'edit', 'review'])]),
        member(agent, 'agent', [grant(['read', 'edit'], ['src/**'])]),
        member(worker, 'worker', [grant(['read', 'execute', 'integrate'])]),
      ]
    )
  );
  return { w, admin, alice, agent, worker };
}

describe('scoped credentials and action proofs', () => {
  test('large credential through a 4096-byte KMS signer is signed as a digest and verifies', async () => {
    const { signer, lengths } = kmsSigner();
    const w = await world({ signer });
    const admin = Identity.create();
    const grants = Array.from({ length: 60 }, (_, i) =>
      grant(
        ['edit', 'execute', 'integrate', 'read', 'review'],
        ['**'],
        `repository-${i}`
      )
    );
    await w.authority.createTenant(
      TENANT,
      policy([admin], [member(admin, 'human', grants)])
    );
    const token = await issue(w, admin, {
      tenant: TENANT,
      kind: 'human',
      grants,
    });
    expect(token.length).toBeGreaterThan(4096);
    expect(decodeCredential(token, w.authority.did).grants).toHaveLength(60);
    expect(Math.max(...lengths)).toBeLessThanOrEqual(4096);
  });

  test('holder-bound credentials enforce policy bounds and scope separation', async () => {
    const { w, agent, worker } = await acme();
    const token = await issue(w, agent, {
      tenant: TENANT,
      kind: 'agent',
      grants: [grant(['read'], ['src/lib/**'])],
    });
    const claims = decodeCredential(token, w.authority.did);
    expect(claims).toMatchObject({
      subject: agent.did,
      principal: agent.did,
      kind: 'agent',
      policyVersion: 0,
    });
    expect(claims.expiresAt - claims.issuedAt).toBe(15 * MINUTE);

    const auth = await use(w, agent, token, act('read', ['src/lib/a.ts']));
    expect(auth.allows('src/lib/a.ts')).toBe(true);
    expect(auth.allows('src/lib/deep/b.ts')).toBe(false);

    for (const grants of [
      [grant(['integrate'], ['src/**'])],
      [grant(['read'], ['docs/**'])],
      [grant(['read'], ['**'])],
      [grant(['read'], ['src/**'], 'other')],
    ]) {
      await refused(
        issue(w, agent, { tenant: TENANT, kind: 'agent', grants }),
        'policy_denied'
      );
    }

    const editor = await issue(w, agent, {
      tenant: TENANT,
      kind: 'agent',
      grants: [grant(['edit'], ['src/**'])],
    });
    await refused(use(w, agent, editor, act('read')), 'scope_denied');

    const reader = await issue(w, worker, {
      tenant: TENANT,
      kind: 'worker',
      grants: [grant(['read'])],
    });
    for (const scope of ['edit', 'execute', 'review', 'integrate'] as const) {
      await refused(use(w, worker, reader, act(scope)), 'scope_denied');
    }
  });

  test('path restrictions reject out-of-scope, wildcard, and escaping paths', async () => {
    const { w, agent } = await acme();
    const token = await issue(w, agent, {
      tenant: TENANT,
      kind: 'agent',
      grants: [grant(['read'], ['src/**'])],
    });
    for (const paths of [
      ['docs/a.md'],
      ['**'],
      ['src'],
      ['src/a.ts', 'README'],
    ]) {
      await refused(use(w, agent, token, act('read', paths)), 'scope_denied');
    }
    await refused(
      () => use(w, agent, token, act('read', ['src/../secrets'])),
      'malformed'
    );
  });

  test('lifetimes enforce per-kind ceilings and exact expiry boundary', async () => {
    const { w, agent, alice } = await acme();
    const g = [grant(['read'], ['src/**'])];
    await refused(
      issue(w, agent, {
        tenant: TENANT,
        kind: 'agent',
        grants: g,
        ttlMs: 2 * HOUR,
      }),
      'malformed'
    );
    const agentTok = await issue(w, agent, {
      tenant: TENANT,
      kind: 'agent',
      grants: g,
      ttlMs: HOUR,
    });
    expect(decodeCredential(agentTok, w.authority.did).expiresAt).toBe(
      w.clock.now() + HOUR
    );
    const humanTok = await issue(w, alice, {
      tenant: TENANT,
      kind: 'human',
      grants: g,
      ttlMs: 12 * HOUR,
    });
    expect(decodeCredential(humanTok, w.authority.did).expiresAt).toBe(
      w.clock.now() + 12 * HOUR
    );
    await refused(
      issue(w, alice, {
        tenant: TENANT,
        kind: 'human',
        grants: g,
        ttlMs: 13 * HOUR,
      }),
      'malformed'
    );

    const shortTok = await issue(w, agent, {
      tenant: TENANT,
      kind: 'agent',
      grants: g,
    });
    w.clock.advance(15 * MINUTE - 1);
    await use(w, agent, shortTok, act('read'));
    w.clock.advance(1);
    await refused(use(w, agent, shortTok, act('read')), 'expired');
  });

  test('delegated agent sessions bind to holder key and reject kind escalation or widening', async () => {
    const { w, alice, agent } = await acme();
    const helper = Identity.create();
    const token = await issue(w, alice, {
      tenant: TENANT,
      subject: helper.did,
      kind: 'agent',
      grants: [grant(['edit'], ['docs/**'])],
    });
    const claims = decodeCredential(token, w.authority.did);
    expect([claims.principal, claims.subject]).toEqual([alice.did, helper.did]);
    const auth = await use(w, helper, token, act('edit', ['docs/guide.md']));
    expect([auth.principal, auth.kind]).toEqual([alice.did, 'agent']);

    await refused(
      use(w, alice, token, act('edit', ['docs/guide.md'])),
      'bad_proof'
    );
    for (const kind of ['human', 'worker'] as const) {
      await refused(
        issue(w, alice, {
          tenant: TENANT,
          subject: helper.did,
          kind,
          grants: [grant(['read'])],
        }),
        'policy_denied'
      );
    }
    await refused(
      issue(w, alice, {
        tenant: TENANT,
        subject: helper.did,
        kind: 'agent',
        grants: [grant(['integrate'])],
      }),
      'policy_denied'
    );
    await refused(
      issue(w, agent, {
        tenant: TENANT,
        kind: 'human',
        grants: [grant(['read'], ['src/**'])],
      }),
      'policy_denied'
    );
  });

  test('strangers, forged requests, tampered tokens, and foreign services are refused and audited', async () => {
    const { w, agent } = await acme();
    const stranger = Identity.create();
    const g = [grant(['read'], ['src/**'])];
    await refused(
      issue(w, stranger, { tenant: TENANT, kind: 'agent', grants: g }),
      'not_a_member'
    );

    const forgedReq = {
      service: w.authority.did,
      tenant: TENANT,
      principal: agent.did,
      subject: stranger.did,
      kind: 'agent' as const,
      grants: g,
    };
    await refused(
      w.authority.issue(
        forgedReq,
        proveIssue(stranger, forgedReq, { now: w.clock.now() })
      ),
      'bad_proof'
    );

    const token = await issue(w, agent, {
      tenant: TENANT,
      kind: 'agent',
      grants: g,
    });
    await refused(
      issue(w, agent, {
        tenant: TENANT,
        kind: 'agent',
        grants: [grant(['integrate'], ['src/**'])],
      }),
      'policy_denied'
    );
    const issues = (await w.authority.audit(TENANT)).filter(
      (r) => r.event === 'credential.issue'
    );
    expect(issues.map((r) => [r.outcome, r.subject, r.code])).toEqual([
      ['allow', agent.did, undefined],
      ['deny', agent.did, 'policy_denied'],
    ]);
    expect(issues[0]?.credential).toMatch(/^[0-9a-f]{32}$/);

    const [prefix, body, sig] = token.split('.');
    const claims = JSON.parse(Buffer.from(body ?? '', 'base64url').toString());
    claims.grants[0].paths = ['**'];
    const forged = `${prefix}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${sig}`;
    await refused(
      use(w, agent, forged, act('read', ['secrets'])),
      'bad_credential'
    );

    const other = await Authority.open({
      backend: w.backend,
      signer: Identity.create(),
      now: w.clock.now,
    });
    await refused(
      other.authorize(token, act('read'), {
        timestamp: w.clock.now(),
        nonce: 'n',
        signature: 'AA',
      }),
      'bad_credential'
    );
  });

  test('returned policies and DEFAULT_TTL ceilings are frozen against mutation', async () => {
    const { w, agent } = await acme();
    const current = w.authority.policy(TENANT);
    const g = current.members.find((m) => m.subject === agent.did)?.grants[0];
    if (g === undefined) throw new Error('expected agent grant');
    expect(() => {
      (g.paths as string[]).push('**');
    }).toThrow(TypeError);
    expect(() => {
      (current.admins as string[]).push(agent.did);
    }).toThrow(TypeError);
    expect(() => {
      (DEFAULT_TTL.agent as { maxMs: number }).maxMs = 1000 * HOUR;
    }).toThrow(TypeError);
    await refused(
      issue(w, agent, {
        tenant: TENANT,
        kind: 'agent',
        grants: [grant(['read'])],
      }),
      'policy_denied'
    );
  });

  test('checkActionProof verifies holder, action, and token binding without spending nonces', async () => {
    const { w, alice } = await acme();
    const action = { ...act('read', ['**']), digest: 'request-1' };
    const token = await issue(w, alice, {
      tenant: TENANT,
      kind: 'human',
      grants: [grant(['read'])],
    });
    const other = await issue(w, alice, {
      tenant: TENANT,
      kind: 'human',
      grants: [grant(['read'])],
    });
    const proof = proveAction(alice, token, action, { now: w.clock.now() });
    expect(() =>
      checkActionProof(alice.did, token, action, proof)
    ).not.toThrow();

    await refused(
      () =>
        checkActionProof(
          alice.did,
          token,
          action,
          proveAction(Identity.create(), token, action, { now: w.clock.now() })
        ),
      'bad_proof'
    );
    await refused(
      () =>
        checkActionProof(
          alice.did,
          token,
          { ...action, digest: 'request-2' },
          proof
        ),
      'bad_proof'
    );
    await refused(
      () => checkActionProof(alice.did, other, action, proof),
      'bad_proof'
    );

    const auth = await w.authority.authorize(token, action, proof);
    expect(auth.principal).toBe(alice.did);
    await refused(w.authority.authorize(token, action, proof), 'replayed');
    await use(w, alice, token, action);
  });
});
