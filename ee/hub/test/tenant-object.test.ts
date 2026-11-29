import {
  type PolicyBody,
  proveAction,
  proveChangePolicy,
  proveIssue,
  proveRevoke,
} from '@thaddeus.run/authority';
import { Identity, ready } from '@thaddeus.run/identity';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { type Dev, startDev } from './support/dev';
import { call, codeOf, evict, type Outcome, value } from './support/trusted';

// The authority runs inside the tenant object, in workerd. These tests sign
// every request here, with keys the Worker never sees.
let dev: Dev;
let service: string;
const acme = `acme${crypto.randomUUID().slice(0, 6)}`;
const beta = `beta${crypto.randomUUID().slice(0, 6)}`;
let admin: Identity;
let member: Identity;
let stranger: Identity;

const grant = { repo: 'app', scopes: ['read' as const], paths: ['src/**'] };

function body(...members: Identity[]): PolicyBody {
  return {
    admins: [admin.did],
    members: [
      {
        subject: admin.did,
        kind: 'human',
        grants: [{ repo: 'app', scopes: ['read', 'edit'], paths: ['**'] }],
      },
      ...members.map((m) => ({
        subject: m.did,
        kind: 'human' as const,
        grants: [grant],
      })),
    ],
  };
}

async function issueFor(
  who: Identity,
  tenant = acme
): Promise<Outcome<{ token: string }>> {
  const request = {
    service,
    tenant,
    principal: who.did,
    subject: who.did,
    kind: 'human' as const,
    grants: [grant],
  };
  return call(dev, tenant, 'issue', request, proveIssue(who, request));
}

async function use(who: Identity, token: string): Promise<Outcome> {
  const action = {
    scope: 'read' as const,
    tenant: acme,
    repo: 'app',
    paths: ['src/a.ts'],
  };
  return call(dev, acme, 'whoCan', {
    token,
    action,
    proof: proveAction(who, token, action),
  });
}

beforeAll(async () => {
  await ready();
  admin = Identity.create();
  member = Identity.create();
  stranger = Identity.create();
  dev = await startDev();
  service = await call<string>(dev, acme, 'did');
}, 200_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

describe('the tenant object', () => {
  let token = '';

  test('creates a tenant once', async () => {
    const created = value(
      await call<Outcome<{ version: number }>>(
        dev,
        acme,
        'createTenant',
        body(member)
      )
    );
    expect(created.version).toBe(0);
    expect(codeOf(await call(dev, acme, 'createTenant', body(member)))).toBe(
      'tenant_exists'
    );
  });

  test('issues a credential to a member and not to a stranger', async () => {
    token = value(await issueFor(member)).token;
    expect(token.startsWith('thc1.')).toBe(true);
    expect(codeOf(await issueFor(stranger))).toBe('not_a_member');
    expect(codeOf(await use(member, token))).toBe('ok');
  });

  test('takes a policy change from an admin and not from a member', async () => {
    const change = (who: Identity, expectedVersion: number) => ({
      service,
      tenant: acme,
      admin: who.did,
      expectedVersion,
      policy: body(member, stranger),
    });
    const byMember = change(member, 0);
    expect(
      codeOf(
        await call(
          dev,
          acme,
          'changePolicy',
          byMember,
          proveChangePolicy(member, byMember)
        )
      )
    ).toBe('not_an_admin');
    const byAdmin = change(admin, 0);
    const changed = value(
      await call<Outcome<{ version: number; changedBy: string }>>(
        dev,
        acme,
        'changePolicy',
        byAdmin,
        proveChangePolicy(admin, byAdmin)
      )
    );
    expect(changed).toMatchObject({ version: 1, changedBy: admin.did });
  });

  test('a revoked credential is refused on its next use', async () => {
    const request = {
      service,
      tenant: acme,
      actor: admin.did,
      target: { credential: token },
    };
    expect(
      codeOf(
        await call(dev, acme, 'revoke', request, proveRevoke(admin, request))
      )
    ).toBe('ok');
    expect(codeOf(await use(member, token))).toBe('revoked');
  });

  test('a request naming another tenant is refused', async () => {
    const request = {
      service,
      tenant: beta,
      principal: member.did,
      subject: member.did,
      kind: 'human' as const,
      grants: [grant],
    };
    expect(
      codeOf(
        await call(dev, acme, 'issue', request, proveIssue(member, request))
      )
    ).toBe('wrong_tenant');
  });

  test('two tenants do not see each other', async () => {
    expect(value(await call<Outcome<null>>(dev, beta, 'policy'))).toBeNull();
    expect(codeOf(await issueFor(member, beta))).toBe('unknown_tenant');
  });

  test('policy and revocation survive an eviction and a dev restart', async () => {
    await evict(dev, acme);
    expect(
      value(await call<Outcome<{ version: number }>>(dev, acme, 'policy'))
        .version
    ).toBe(1);
    expect(codeOf(await use(member, token))).toBe('revoked');
    await dev.restart();
    expect(
      value(await call<Outcome<{ version: number }>>(dev, acme, 'policy'))
        .version
    ).toBe(1);
    expect(codeOf(await use(member, token))).toBe('revoked');
    expect(await call<string>(dev, acme, 'did')).toBe(service);
    // A fresh credential still works, so the refusal above is the revocation.
    const fresh = value(await issueFor(member)).token;
    expect(codeOf(await use(member, fresh))).toBe('ok');
  }, 200_000);
});
