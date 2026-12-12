import { describe, expect, test } from 'bun:test';

import {
  decodeCredential,
  proveAction,
  proveIssue,
  proveRevoke,
  type RevokeRequest,
} from '../src';
import {
  act,
  changePolicy,
  fileBackend,
  grant,
  Identity,
  issue,
  member,
  MINUTE,
  policy,
  refused,
  revoke,
  tempDir,
  TENANT,
  use,
  world,
} from './helpers';

const READ = act('read');
const GRANTS = [grant(['read'])];

async function setup(options: Parameters<typeof world>[0] = {}) {
  const w = await world(options);
  const admin = Identity.create();
  const alice = Identity.create();
  const agent = Identity.create();
  await w.authority.createTenant(
    TENANT,
    policy(
      [admin],
      [member(alice, 'human', GRANTS), member(agent, 'agent', GRANTS)]
    )
  );
  const token = await issue(w, agent, {
    tenant: TENANT,
    kind: 'agent',
    grants: GRANTS,
  });
  return { w, admin, alice, agent, token };
}

describe('replay protection', () => {
  test('proofs are single-use, time-bounded, and bound to holder, token, action, and service', async () => {
    const { w, agent, token } = await setup();
    const proof = proveAction(agent, token, READ, { now: w.clock.now() });
    await w.authority.authorize(token, READ, proof);
    await refused(w.authority.authorize(token, READ, proof), 'replayed');

    const fresh = proveAction(agent, token, READ, { now: w.clock.now() });
    await refused(
      w.authority.authorize(token, act('read', ['src/b.ts']), fresh),
      'bad_proof'
    );
    await refused(
      w.authority.authorize(token, { ...READ, digest: 'POST /other' }, fresh),
      'bad_proof'
    );
    const second = await issue(w, agent, {
      tenant: TENANT,
      kind: 'agent',
      grants: GRANTS,
    });
    await refused(w.authority.authorize(second, READ, fresh), 'bad_proof');
    await refused(use(w, Identity.create(), token, READ), 'bad_proof');

    for (const offset of [-5 * MINUTE - 1, 5 * MINUTE + 1]) {
      const skewed = proveAction(agent, token, READ, {
        now: w.clock.now() + offset,
      });
      await refused(w.authority.authorize(token, READ, skewed), 'stale_proof');
    }

    const req = {
      service: w.authority.did,
      tenant: TENANT,
      principal: agent.did,
      subject: agent.did,
      kind: 'agent' as const,
      grants: GRANTS,
    };
    const issueProof = proveIssue(agent, req, { now: w.clock.now() });
    await w.authority.issue(req, issueProof);
    await refused(w.authority.issue(req, issueProof), 'replayed');

    const otherReq = { ...req, service: Identity.create().did };
    const otherProof = proveIssue(agent, otherReq, { now: w.clock.now() });
    await refused(
      () => w.authority.issue(otherReq, otherProof),
      'wrong_service'
    );
    await refused(
      () =>
        w.authority.issue(
          { ...otherReq, service: w.authority.did },
          otherProof
        ),
      'bad_proof'
    );
  });

  test('strangers spend no nonces or state; refused genuine token uses are audited in their tenant', async () => {
    const { w, agent, token } = await setup({ nonceCapacity: 2 });
    const before = (await w.authority.audit(TENANT)).length;
    const stranger = Identity.create();
    for (let i = 0; i < 3; i++) {
      await refused(
        issue(w, stranger, { tenant: TENANT, kind: 'agent', grants: GRANTS }),
        'not_a_member'
      );
    }
    await refused(
      () => revoke(w, TENANT, stranger, { did: stranger.did }),
      'not_a_member'
    );
    await refused(
      () => changePolicy(w, TENANT, stranger, 0, policy([stranger], [])),
      'not_a_member'
    );
    expect(await w.authority.audit(TENANT)).toHaveLength(before);
    expect(await w.backend.list('authority/revocation/')).toEqual([]);
    await issue(w, agent, { tenant: TENANT, kind: 'agent', grants: GRANTS });

    const now = { now: w.clock.now() };
    const proof = () => proveAction(agent, token, READ, now);
    await refused(
      w.authority.authorize(
        token,
        READ,
        proveAction(Identity.create(), token, READ, now)
      ),
      'bad_proof'
    );
    await refused(
      w.authority.authorize(token, { ...READ, tenant: 'elsewhere' }, proof()),
      'wrong_tenant'
    );
    await refused(
      w.authority.authorize(token, { ...READ, paths: ['../a.ts'] }, proof()),
      'malformed'
    );
    const { id } = decodeCredential(token, w.authority.did);
    const denials = (await w.authority.audit(TENANT)).filter(
      (r) => r.event === 'authorize'
    );
    expect(denials.map((r) => [r.outcome, r.code, r.credential])).toEqual([
      ['deny', 'bad_proof', id],
      ['deny', 'wrong_tenant', id],
      ['deny', 'malformed', id],
    ]);

    const elsewhere = await setup();
    await refused(
      w.authority.authorize(elsewhere.token, READ, proof()),
      'bad_credential'
    );
    expect(
      (await w.authority.audit(TENANT)).filter((r) => r.event === 'authorize')
    ).toHaveLength(3);
  });
});

describe('revocation and live policy updates', () => {
  test('credential and DID revocations take immediate effect, cascade to delegations, and allow re-issue', async () => {
    const { w, admin, alice, agent, token } = await setup();
    const sibling = await issue(w, agent, {
      tenant: TENANT,
      kind: 'agent',
      grants: GRANTS,
    });
    await revoke(w, TENANT, agent, { credential: token });
    await refused(use(w, agent, token, READ), 'revoked');
    await use(w, agent, sibling, READ);

    await revoke(w, TENANT, admin, { did: agent.did });
    await refused(use(w, agent, sibling, READ), 'revoked');
    w.clock.advance(1);
    const after = await issue(w, agent, {
      tenant: TENANT,
      kind: 'agent',
      grants: GRANTS,
    });
    await use(w, agent, after, READ);

    const helper = Identity.create();
    const session = await issue(w, alice, {
      tenant: TENANT,
      subject: helper.did,
      kind: 'agent',
      grants: GRANTS,
    });
    await use(w, helper, session, READ);
    await revoke(w, TENANT, admin, { did: alice.did });
    await refused(use(w, helper, session, READ), 'revoked');
  });

  test('revocation authorization and malformed target checks enforce access control and audit denials', async () => {
    const { w, alice, agent, token } = await setup();
    await refused(
      revoke(w, TENANT, alice, { credential: token }),
      'not_an_admin'
    );
    await refused(revoke(w, TENANT, alice, { did: agent.did }), 'not_an_admin');
    await use(w, agent, token, READ);
    expect(
      (await w.authority.audit(TENANT))
        .filter((r) => r.event === 'credential.revoke')
        .map((r) => r.outcome)
    ).toEqual(['deny', 'deny']);

    const stranger = Identity.create();
    const proof = proveRevoke(alice, {
      service: w.authority.did,
      tenant: TENANT,
      actor: alice.did,
      target: { did: alice.did },
    });
    for (const target of [undefined, null, 'x', {}, { credential: 7 }]) {
      const request = {
        service: w.authority.did,
        tenant: TENANT,
        actor: stranger.did,
        target,
      } as unknown as RevokeRequest;
      await refused(
        Promise.resolve().then(() => w.authority.revoke(request, proof)),
        'malformed'
      );
    }
  });

  test('policy removal and narrowing constrain live credentials immediately', async () => {
    const { w, admin, alice, agent, token } = await setup();
    await use(w, agent, token, READ);
    await changePolicy(
      w,
      TENANT,
      admin,
      0,
      policy(
        [admin],
        [
          member(alice, 'human', GRANTS),
          member(agent, 'agent', [grant(['read'], ['docs/**'])]),
        ]
      )
    );
    await refused(use(w, agent, token, READ), 'policy_denied');
    await use(w, agent, token, act('read', ['docs/a.md']));

    await changePolicy(
      w,
      TENANT,
      admin,
      1,
      policy([admin], [member(alice, 'human', GRANTS)])
    );
    await refused(
      use(w, agent, token, act('read', ['docs/a.md'])),
      'policy_denied'
    );
  });

  test('spent proofs and revocations survive a FileBackend restart', async () => {
    const { dir, cleanup } = tempDir();
    try {
      const { w, admin, alice, agent, token } = await setup({
        backend: fileBackend(dir),
      });
      const kept = await issue(w, alice, {
        tenant: TENANT,
        kind: 'human',
        grants: GRANTS,
      });
      const usedProof = proveAction(alice, kept, READ, { now: w.clock.now() });
      await w.authority.authorize(kept, READ, usedProof);
      await revoke(w, TENANT, admin, { credential: token });
      w.clock.advance(MINUTE);

      const restarted = await w.reopen(fileBackend(dir));
      await refused(
        restarted.authority.authorize(kept, READ, usedProof),
        'replayed'
      );
      await refused(use(restarted, agent, token, READ), 'revoked');
      await use(restarted, alice, kept, READ);
    } finally {
      cleanup();
    }
  });
});
