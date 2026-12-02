import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';

import { TENANT_ID } from '../src/server/orgs';
import {
  type CookieJar,
  sessionOf,
  signInByMagicLink,
} from './support/browser';
import { type Dev, randomHex, startDev } from './support/dev';
import {
  createOrg,
  nextTenantId,
  policyOf,
  setMember,
  tenantIdOf,
  userIdOf,
  webDid,
} from './support/hub';
import { call, type Outcome, value } from './support/trusted';

let dev: Dev;
let alice: CookieJar;
let aliceWeb = '';
const org = `acme-${crypto.randomUUID().slice(0, 6)}`;
const readSrc = [{ repo: 'app', scopes: ['read'], paths: ['src/**'] }];

beforeAll(async () => {
  dev = await startDev();
  alice = await signInByMagicLink(dev.base, 'alice@hub.test');
  aliceWeb = await webDid(dev, (await sessionOf(alice))?.user.id ?? '');
}, 300_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

describe('organizations', () => {
  test('a user creates an organization and its tenant names their web key as admin', async () => {
    expect((await createOrg(alice, org)).status).toBe(201);
    const policy = await policyOf(dev, org);
    expect(policy.version).toBe(0);
    expect(policy.admins).toEqual([aliceWeb]);
    const mine = JSON.parse(await (await alice.fetch('/api/orgs')).text()) as {
      org: string;
      admin: boolean;
    }[];
    expect(mine).toContainEqual(expect.objectContaining({ org, admin: true }));
  });

  test('a bad or taken handle is refused', async () => {
    for (const handle of [
      'Acme',
      '-acme',
      'a'.repeat(40),
      'acme_corp',
      'api',
      '',
    ]) {
      expect((await createOrg(alice, handle)).status).toBe(400);
    }
    expect((await createOrg(alice, org)).status).toBe(409);
  });

  test('an admin adds a member and the policy follows, signed by the admin', async () => {
    expect((await setMember(alice, org, 'bob@hub.test', readSrc)).status).toBe(
      204
    );
    const policy = await policyOf(dev, org);
    expect(policy.version).toBe(1);
    expect(policy.changedBy).toBe(aliceWeb);
    // Bob was added before he ever signed in; signing in reaches that user.
    const bob = await signInByMagicLink(dev.base, 'bob@hub.test');
    const bobId = (await sessionOf(bob))?.user.id ?? '';
    expect(bobId).toBe(await userIdOf(dev, 'bob@hub.test'));
    const bobWeb = await webDid(dev, bobId);
    expect(policy.members.find((m) => m.subject === bobWeb)).toMatchObject({
      kind: 'human',
      grants: readSrc,
    });
  });

  test('an email outside the allowlist cannot be added', async () => {
    expect((await setMember(alice, org, 'mallory@evil.test')).status).toBe(400);
  });

  test('a member who is not an admin cannot see or change the members', async () => {
    const bob = await signInByMagicLink(dev.base, 'bob@hub.test');
    const list = await bob.fetch(`/api/orgs/${org}/members`);
    expect(list.status).toBe(404);
    const stranger = await signInByMagicLink(dev.base, 'carol@hub.test');
    const theirs = await stranger.fetch(`/api/orgs/${org}/members`);
    expect(theirs.status).toBe(404);
    expect(await theirs.text()).toBe(await list.text());
    expect((await setMember(bob, org, 'carol@hub.test')).status).toBe(403);
    expect((await bob.fetch(`/${org}/settings/members`)).status).toBe(404);
    expect((await alice.fetch(`/${org}/settings/members`)).status).toBe(200);
  });

  test('the only admin cannot leave or step down', async () => {
    const aliceId = (await sessionOf(alice))?.user.id ?? '';
    expect(
      (
        await alice.fetch(`/api/orgs/${org}/members/${aliceId}/remove`, {
          method: 'POST',
        })
      ).status
    ).toBe(409);
    expect(
      (await setMember(alice, org, 'alice@hub.test', [], false)).status
    ).toBe(409);
  });

  test('removing a member drops their key from the policy', async () => {
    const bobId = await userIdOf(dev, 'bob@hub.test');
    const bobWeb = await webDid(dev, bobId);
    const before = await policyOf(dev, org);
    expect(
      (
        await alice.fetch(`/api/orgs/${org}/members/${bobId}/remove`, {
          method: 'POST',
        })
      ).status
    ).toBe(204);
    const after = await policyOf(dev, org);
    expect(after.version).toBe(before.version + 1);
    expect(after.members.some((m) => m.subject === bobWeb)).toBe(false);
  });

  test('two admins saving at once both land in the policy', async () => {
    expect(
      (await setMember(alice, org, 'carol@hub.test', [], true)).status
    ).toBe(204);
    const carol = await signInByMagicLink(dev.base, 'carol@hub.test');
    const [byAlice, byCarol] = await Promise.all([
      setMember(alice, org, 'dave@hub.test', readSrc),
      setMember(carol, org, 'erin@hub.test', readSrc),
    ]);
    expect([byAlice.status, byCarol.status]).toEqual([204, 204]);
    const policy = await policyOf(dev, org);
    const subjects = policy.members.map((m) => m.subject);
    expect(subjects).toContain(
      await webDid(dev, await userIdOf(dev, 'dave@hub.test'))
    );
    expect(subjects).toContain(
      await webDid(dev, await userIdOf(dev, 'erin@hub.test'))
    );
    expect(policy.admins).toContain(
      await webDid(dev, await userIdOf(dev, 'carol@hub.test'))
    );
  });
  test('two admins demoting each other at once leave one admin', async () => {
    const handle = `duo-${crypto.randomUUID().slice(0, 6)}`;
    expect((await createOrg(alice, handle)).status).toBe(201);
    expect(
      (await setMember(alice, handle, 'carol@hub.test', [], true)).status
    ).toBe(204);
    const carol = await signInByMagicLink(dev.base, 'carol@hub.test');
    const orgId = await tenantIdOf(dev, handle);
    const sql = postgres(dev.postgres.url, { max: 1 });
    try {
      for (let round = 0; round < 3; round++) {
        const [byAlice, byCarol] = await Promise.all([
          setMember(alice, handle, 'carol@hub.test', [], false),
          setMember(carol, handle, 'alice@hub.test', [], false),
        ]);
        const [admins] = await sql<{ n: number }[]>`
          select count(*)::int as n from member where org = ${orgId} and admin`;
        expect(admins?.n).toBe(1);
        // One lands, and the other is refused: last_admin, or not_an_admin
        // when the first finished before the second began.
        const statuses = [byAlice.status, byCarol.status];
        expect(statuses.filter((s) => s === 204)).toHaveLength(1);
        expect([403, 409]).toContain(statuses.find((s) => s !== 204) ?? 0);
        expect((await policyOf(dev, handle)).admins).toHaveLength(1);
        const [survivor, other] =
          byAlice.status === 204
            ? [alice, 'carol@hub.test']
            : [carol, 'alice@hub.test'];
        expect(
          (await setMember(survivor, handle, other, [], true)).status
        ).toBe(204);
      }
    } finally {
      await sql.end();
    }
  });

  test('a create the tenant refuses leaves no rows, and the retry succeeds with a new ID', async () => {
    const handle = `lost-${crypto.randomUUID().slice(0, 6)}`;
    // A tenant object that already holds a tenant, like one an earlier try
    // created before its answer was lost. The next organization gets its ID.
    const taken = `org-${randomHex(18)}`;
    value(
      await call<Outcome>(dev, taken, 'createTenant', {
        admins: [aliceWeb],
        members: [{ subject: aliceWeb, kind: 'human', grants: [] }],
      })
    );
    await nextTenantId(dev, taken);
    const refused = await createOrg(alice, handle);
    expect(refused.status).toBe(500);
    // The refusal names the organization by handle, not by tenant ID, and
    // says to try again, since the handle itself is free.
    expect(JSON.parse(await refused.text())).toEqual({
      error: 'tenant_exists',
      message: `${handle} could not be created; try again`,
    });
    const sql = postgres(dev.postgres.url, { max: 1 });
    try {
      const orgs = await sql`
        select 1 from organization where id = ${taken} or handle = ${handle}`;
      const members = await sql`select 1 from member where org = ${taken}`;
      expect([orgs.length, members.length]).toEqual([0, 0]);
    } finally {
      await sql.end();
    }
    expect((await createOrg(alice, handle)).status).toBe(201);
    const id = await tenantIdOf(dev, handle);
    expect(id).toMatch(TENANT_ID);
    expect(id).not.toBe(taken);
  });

  test('a tenant that fails while being created leaves the handle free', async () => {
    const handle = `fail-${crypto.randomUUID().slice(0, 6)}`;
    const failing = `org-${randomHex(18)}`;
    await fetch(
      `${dev.base}/__test/tenant/${failing}/fail?method=createTenant`,
      { method: 'POST' }
    );
    await nextTenantId(dev, failing);
    expect((await createOrg(alice, handle)).status).toBe(500);
    expect((await createOrg(alice, handle)).status).toBe(201);
  });

  test('a removal that fails partway leaves the member, and a retry finishes it', async () => {
    const daveId = await userIdOf(dev, 'dave@hub.test');
    const daveWeb = await webDid(dev, daveId);
    await fetch(
      `${dev.base}/__test/tenant/${await tenantIdOf(dev, org)}/fail?method=changePolicy`,
      { method: 'POST' }
    );
    const failed = await alice.fetch(
      `/api/orgs/${org}/members/${daveId}/remove`,
      { method: 'POST' }
    );
    expect(failed.status).toBe(500);
    const listed = JSON.parse(
      await (await alice.fetch(`/api/orgs/${org}/members`)).text()
    ) as {
      members: { userId: string }[];
    };
    expect(listed.members.map((m) => m.userId)).toContain(daveId);
    expect(
      (
        await alice.fetch(`/api/orgs/${org}/members/${daveId}/remove`, {
          method: 'POST',
        })
      ).status
    ).toBe(204);
    expect(
      (await policyOf(dev, org)).members.some((m) => m.subject === daveWeb)
    ).toBe(false);
  });

  test('a grant change whose policy update fails is undone, and saving again applies it', async () => {
    const erinWeb = await webDid(dev, await userIdOf(dev, 'erin@hub.test'));
    const narrowed = [{ repo: 'app', scopes: ['read'], paths: ['src/a.ts'] }];
    const grantsOfErin = async () =>
      (
        JSON.parse(
          await (await alice.fetch(`/api/orgs/${org}/members`)).text()
        ) as { members: { email: string; grants: unknown }[] }
      ).members.find((m) => m.email === 'erin@hub.test')?.grants;
    await fetch(
      `${dev.base}/__test/tenant/${await tenantIdOf(dev, org)}/fail?method=changePolicy`,
      { method: 'POST' }
    );
    expect(
      (await setMember(alice, org, 'erin@hub.test', narrowed)).status
    ).toBe(500);
    expect(await grantsOfErin()).toEqual(readSrc);
    expect(
      (await setMember(alice, org, 'erin@hub.test', narrowed)).status
    ).toBe(204);
    expect(await grantsOfErin()).toEqual(narrowed);
    expect(
      (await policyOf(dev, org)).members.find((m) => m.subject === erinWeb)
        ?.grants
    ).toEqual(narrowed);
  });
});
