import { proveAction } from '@thaddeus.run/authority';
import { Identity, ready } from '@thaddeus.run/identity';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';

import {
  base64url,
  HubClient,
  HubRefusal,
  requestDigest,
} from '../../../packages/cli/src/hub-client';
import { type CookieJar, signInByMagicLink } from './support/browser';
import { type Dev, startDev } from './support/dev';
import { createOrg, setMember, userIdOf } from './support/hub';
import {
  type Keyless,
  readSource,
  sourceRepo,
  transferTo,
} from './support/source';

let dev: Dev;
let alice: CookieJar;
let aliceKey: Identity;
let source: Keyless;
const org = `acme-${crypto.randomUUID().slice(0, 6)}`;

async function link(email: string, key: Identity): Promise<void> {
  const res = await fetch(`${dev.base}/__test/link-key`, {
    method: 'POST',
    body: JSON.stringify({ userId: await userIdOf(dev, email), did: key.did }),
  });
  expect(res.status).toBe(200);
}

async function refusedWith(work: Promise<unknown>): Promise<string> {
  try {
    await work;
    return 'ok';
  } catch (error) {
    if (error instanceof HubRefusal) return `${error.status} ${error.code}`;
    throw error;
  }
}

beforeAll(async () => {
  await ready();
  dev = await startDev();
  alice = await signInByMagicLink(dev.base, 'alice@hub.test');
  expect((await createOrg(alice, org)).status).toBe(201);
  aliceKey = Identity.create();
  await link('alice@hub.test', aliceKey);
  source = await sourceRepo(aliceKey, 'acme/web', [
    { 'src/a.ts': 'export const a = 1;\n', 'README.md': '# web\n' },
    { 'src/a.ts': 'export const a = 2;\n', 'secret/key.txt': 'hunter2\n' },
  ]);
}, 300_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

describe('signed migration routes', () => {
  test('a linked admin key moves a repository in, step by step', async () => {
    const hub = new HubClient(dev.base, aliceKey);
    const service = await hub.prepare(org, 'web', {
      server: source.url,
      repo: 'acme/web',
    });
    expect(service.startsWith('did:key:z')).toBe(true);
    const token = await hub.issue(org, 'web', service);
    const migration = hub.migration(org, 'web', token, service);
    const read = await readSource(source, aliceKey, 'acme/web');
    const consent = read.consent(aliceKey, {
      service,
      tenant: org,
      repo: 'web',
    });
    const progress = await migration.begin(consent, read.evidence);
    expect(progress.missing).toBeGreaterThan(0);
    const sent = await transferTo(read, aliceKey, migration, consent);
    expect(sent.remaining).toBe(0);
    expect(await migration.missing()).toEqual([]);
    const report = await migration.verify();
    expect(report.target).toEqual({ service, tenant: org, repo: 'web' });
    await migration.cutover(await read.latest());
    expect((await migration.status())?.state).toBe('cutover');
    const sql = postgres(dev.postgres.url, { max: 1 });
    try {
      const [row] = await sql<
        { source_server: string; cutover_at: Date | null }[]
      >`
        select source_server, cutover_at from repository where org = ${org} and name = 'web'`;
      expect(row?.source_server).toBe(source.url);
      expect(row?.cutover_at).not.toBeNull();
    } finally {
      await sql.end();
    }
    const listed = JSON.parse(
      await (await alice.fetch('/api/orgs')).text()
    ) as {
      org: string;
      repositories: { name: string }[];
    }[];
    expect(
      listed.find((o) => o.org === org)?.repositories.map((r) => r.name)
    ).toEqual(['web']);
  });

  test('a begin body over 32 MiB is accepted', async () => {
    // Real evidence padded past what Workers RPC passes as one value; the
    // migrator ignores the extra field. Passed whole, it fails with a 500.
    const hub = new HubClient(dev.base, aliceKey, (request) =>
      fetch(request, { keepalive: false })
    );
    const service = await hub.prepare(org, 'huge', {
      server: source.url,
      repo: 'acme/web',
    });
    const token = await hub.issue(org, 'huge', service);
    const read = await readSource(source, aliceKey, 'acme/web');
    const consent = read.consent(aliceKey, {
      service,
      tenant: org,
      repo: 'huge',
    });
    const padded = {
      ...read.evidence,
      padding: 'x'.repeat(33 * 1024 * 1024),
    } as typeof read.evidence;
    expect(
      await refusedWith(
        hub.migration(org, 'huge', token, service).begin(consent, padded)
      )
    ).toBe('ok');
  });

  test('a key that is not linked gets nothing', async () => {
    const hub = new HubClient(dev.base, Identity.create());
    expect(
      await refusedWith(
        hub.prepare(org, 'other', { server: source.url, repo: 'acme/web' })
      )
    ).toBe('403 not_linked');
    const service = await new HubClient(dev.base, aliceKey).prepare(
      org,
      'web2',
      {
        server: source.url,
        repo: 'acme/web',
      }
    );
    expect(await refusedWith(hub.issue(org, 'web2', service))).toBe(
      '403 not_a_member'
    );
  });

  test('a proof made for another request, or used twice, is refused', async () => {
    const hub = new HubClient(dev.base, aliceKey);
    const service = await hub
      .prepare(org, 'web', { server: source.url, repo: 'acme/web' })
      .catch(() => '');
    // web is cut over, so prepare refuses; take the service DID from web2.
    const did =
      service !== ''
        ? service
        : await hub.prepare(org, 'web2', {
            server: source.url,
            repo: 'acme/web',
          });
    const token = await hub.issue(org, 'web', did);
    const path = `/api/trusted/${org}/web/migrate/status`;
    const send = async (
      digestPath: string,
      body: Uint8Array,
      proof?: string
    ) => {
      const action = {
        scope: 'read' as const,
        tenant: org,
        repo: 'web',
        paths: ['**'],
        digest: await requestDigest('POST', digestPath, body),
      };
      const signed =
        proof ??
        base64url(
          new TextEncoder().encode(
            JSON.stringify(proveAction(aliceKey, token, action))
          )
        );
      const res = await fetch(`${dev.base}${path}`, {
        method: 'POST',
        headers: { 'x-thaddeus-token': token, 'x-thaddeus-proof': signed },
        body: new Uint8Array(),
      });
      return { status: res.status, body: await res.text(), proof: signed };
    };
    expect(
      (await send(`/api/trusted/${org}/web/migrate/verify`, new Uint8Array()))
        .status
    ).toBe(403);
    expect((await send(path, new Uint8Array([1, 2, 3]))).status).toBe(403);
    const ok = await send(path, new Uint8Array());
    expect(ok.status).toBe(200);
    const again = await send(path, new Uint8Array(), ok.proof);
    expect(again.status).toBe(403);
    expect(again.body).toContain('replayed');
  });

  test('a member who is not an admin cannot start a migration', async () => {
    expect(
      (
        await setMember(alice, org, 'bob@hub.test', [
          { repo: 'web', scopes: ['read'], paths: ['**'] },
        ])
      ).status
    ).toBe(204);
    const bobKey = Identity.create();
    await link('bob@hub.test', bobKey);
    expect(
      await refusedWith(
        new HubClient(dev.base, bobKey).prepare(org, 'mine', {
          server: source.url,
          repo: 'acme/web',
        })
      )
    ).toBe('403 not_an_admin');
  });

  test("another admin's key cannot begin with a consent the owner signed", async () => {
    expect(
      (await setMember(alice, org, 'carol@hub.test', [], true)).status
    ).toBe(204);
    const carolKey = Identity.create();
    await link('carol@hub.test', carolKey);
    const carol = new HubClient(dev.base, carolKey);
    const service = await carol.prepare(org, 'web3', {
      server: source.url,
      repo: 'acme/web',
    });
    const token = await carol.issue(org, 'web3', service);
    const read = await readSource(source, aliceKey, 'acme/web');
    const consent = read.consent(aliceKey, {
      service,
      tenant: org,
      repo: 'web3',
    });
    expect(
      await refusedWith(
        carol
          .migration(org, 'web3', token, service)
          .begin(consent, read.evidence)
      )
    ).toBe('403 not_owner');
  });

  test('a file over 16 MiB is refused with 413', async () => {
    // The hub answers before reading the whole body and the connection
    // closes, so this client keeps its own connections out of the pool the
    // later tests reuse.
    const hub = new HubClient(dev.base, aliceKey, (request) =>
      fetch(request, { keepalive: false })
    );
    const service = await hub.prepare(org, 'web2', {
      server: source.url,
      repo: 'acme/web',
    });
    const token = await hub.issue(org, 'web2', service);
    const migration = hub.migration(org, 'web2', token, service);
    expect(
      await refusedWith(
        migration.put({
          path: 'big.bin',
          contentId: 'x',
          bytes: new Uint8Array(16 * 1024 * 1024 + 1),
        })
      )
    ).toBe('413 too_large');
  });

  test('rollback withdraws the repository from the dashboard', async () => {
    const hub = new HubClient(dev.base, aliceKey);
    const service = await hub.prepare(org, 'web2', {
      server: source.url,
      repo: 'acme/web',
    });
    const token = await hub.issue(org, 'web', service);
    await hub.migration(org, 'web', token, service).rollback();
    const listed = JSON.parse(
      await (await alice.fetch('/api/orgs')).text()
    ) as {
      org: string;
      repositories: { name: string }[];
    }[];
    expect(listed.find((o) => o.org === org)?.repositories).toEqual([]);
    const sql = postgres(dev.postgres.url, { max: 1 });
    try {
      const [row] = await sql<{ withdrawn_at: Date | null }[]>`
        select withdrawn_at from repository where org = ${org} and name = 'web'`;
      expect(row?.withdrawn_at).not.toBeNull();
    } finally {
      await sql.end();
    }
  });

  test('a rollback the hub failed to record can be run again', async () => {
    // As if the tenant rolled back but the hub's own write failed after.
    const sql = postgres(dev.postgres.url, { max: 1 });
    try {
      await sql`update repository set withdrawn_at = null where org = ${org} and name = 'web'`;
      const hub = new HubClient(dev.base, aliceKey);
      const service = await hub.prepare(org, 'web2', {
        server: source.url,
        repo: 'acme/web',
      });
      const token = await hub.issue(org, 'web', service);
      expect(
        await refusedWith(hub.migration(org, 'web', token, service).rollback())
      ).toBe('ok');
      const [row] = await sql<{ withdrawn_at: Date | null }[]>`
        select withdrawn_at from repository where org = ${org} and name = 'web'`;
      expect(row?.withdrawn_at).not.toBeNull();
    } finally {
      await sql.end();
    }
  });

  test('a withdrawn name takes back only the source it came from', async () => {
    // The tenant keeps web's signed history after the rollback above, and
    // another source's history would never extend it.
    const hub = new HubClient(dev.base, aliceKey);
    expect(
      await refusedWith(
        hub.prepare(org, 'web', { server: 'http://other.test', repo: 'x/y' })
      )
    ).toBe('409 withdrawn');
    expect(
      await refusedWith(
        hub.prepare(org, 'web', { server: source.url, repo: 'acme/web' })
      )
    ).toBe('ok');
  });
});

test('a name that is no organization is a 404 before any tenant object', async () => {
  const hub = new HubClient(dev.base, aliceKey);
  expect(await refusedWith(hub.issue('no-such-org', 'web', 'did:key:zX'))).toBe(
    '404 not_found'
  );
  expect(
    await refusedWith(
      hub.migration('no-such-org', 'web', 'thc1.x', 'did:key:zX').status()
    )
  ).toBe('404 not_found');
});

test('an import in progress keeps its source until it is rolled back', async () => {
  const hub = new HubClient(dev.base, aliceKey);
  await hub.prepare(org, 'pend', { server: source.url, repo: 'acme/web' });
  expect(
    await refusedWith(
      hub.prepare(org, 'pend', { server: 'http://other.test', repo: 'x/y' })
    )
  ).toBe('409 pending');
  expect(
    await refusedWith(
      hub.prepare(org, 'pend', { server: source.url, repo: 'acme/web' })
    )
  ).toBe('ok');
});

test('of two machines naming different sources at once, one gets the repository', async () => {
  const other = Identity.create();
  await link('alice@hub.test', other);
  const sql = postgres(dev.postgres.url, { max: 1 });
  try {
    for (const name of ['race1', 'race2', 'race3']) {
      const [mine, theirs] = await Promise.all([
        refusedWith(
          new HubClient(dev.base, aliceKey).prepare(org, name, {
            server: source.url,
            repo: 'acme/web',
          })
        ),
        refusedWith(
          new HubClient(dev.base, other).prepare(org, name, {
            server: 'http://other.test',
            repo: 'x/y',
          })
        ),
      ]);
      expect([mine, theirs].sort()).toEqual(['409 pending', 'ok']);
      const [row] = await sql<{ source_server: string }[]>`
        select source_server from repository where org = ${org} and name = ${name}`;
      expect(row?.source_server).toBe(
        mine === 'ok' ? source.url : 'http://other.test'
      );
    }
  } finally {
    await sql.end();
  }
});

test('one admin preparing two repositories at once keeps both grants', async () => {
  const sql = postgres(dev.postgres.url, { max: 1 });
  try {
    for (const round of [1, 2, 3]) {
      const names = [`pair${round}a`, `pair${round}b`];
      await Promise.all(
        names.map((name) =>
          new HubClient(dev.base, aliceKey).prepare(org, name, {
            server: source.url,
            repo: 'acme/web',
          })
        )
      );
      const [row] = await sql<{ grants: { repo: string }[] }[]>`
        select m.grants from member m join "user" u on u.id = m.user_id
        where m.org = ${org} and u.email = 'alice@hub.test'`;
      expect(row?.grants.map((g) => g.repo)).toEqual(
        expect.arrayContaining(names)
      );
    }
  } finally {
    await sql.end();
  }
});

test('a body over the limit is cut off while it streams in', async () => {
  // Up to 200 MiB with no Content-Length. The hub must stop reading at the
  // 16 MiB limit and answer, not read everything first.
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
  const res = await fetch(
    `${dev.base}/api/trusted/${org}/web/migrate/put?path=a&content=b`,
    {
      method: 'POST',
      body,
      keepalive: false,
    }
  );
  // The hub answers 413 and closes the upload. Alchemy's dev proxy is still
  // writing the body then, and sometimes answers 502 itself ("Worker request
  // failed: write EPIPE"), so either status passes here; what matters is
  // that reading stopped. test/signed-request.test.ts pins the 413.
  expect([413, 502]).toContain(res.status);
  expect(sent).toBeLessThan(100);
});
