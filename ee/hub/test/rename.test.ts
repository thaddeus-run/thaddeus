import { Identity, ready } from '@thaddeus.run/identity';
import { PATCH_FILES } from '@thaddeus.run/migrate';
import { encodeRecord } from '@thaddeus.run/store';
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from 'bun:test';
import postgres from 'postgres';

import {
  HubClient,
  HubRefusal,
  PREPARE_DOMAIN,
  RESOLVE_DOMAIN,
  signBody,
} from '../../../packages/cli/src/hub-client';
import { CookieJar, sessionOf, signInByMagicLink } from './support/browser';
import { type Dev, randomHex, startDev } from './support/dev';
import {
  createOrg,
  linkKeyByHook,
  seedOrg,
  setMember,
  tenantIdOf,
  userIdOf,
  webDid,
} from './support/hub';
import { migrateRepo } from './support/migrate';
import {
  evidenceRecords,
  readSource,
  sourceRepo,
  transferTo,
} from './support/source';
import { call, type Outcome, value } from './support/trusted';

// An admin renames an organization's handle. Its tenant ID, and with it
// everything the trusted service keeps, stays where it was. The old handle
// stays with the organization for good and sends its members to the new one;
// to anyone else it is a handle that never existed.

setDefaultTimeout(120_000);

let dev: Dev;
let alice: CookieJar;
let bob: CookieJar;
let carol: CookieJar;
// Signed in, and a member of no organization.
let dave: CookieJar;
let aliceKey: Identity;
let bobKey: Identity;
// Organization A, Alice's: its tenant ID, and the handle it has now.
let orgId = '';
let current = '';
// A's first handle, and the one Alice renames it to.
const first = `acme-${randomHex(6)}`;
const second = `renamed-${randomHex(6)}`;
// Organization B, Bob's.
const bobOrg = `globex-${randomHex(6)}`;
// A handle no organization ever had.
const never = `never-${randomHex(6)}`;
const readAll = [{ repo: 'web', scopes: ['read'], paths: ['**'] }];
const NOT_FOUND = '{"error":"not_found"}';
const BAD_HANDLE =
  'a handle is 1 to 39 lowercase letters, digits or dashes, starting with a letter or digit';
const UPDATE_CLI =
  'this organization needs a newer thaddeus CLI; update the CLI and run the command again';

// Over the 32 KiB a tenant object keeps in its own rows, so its sealed
// content goes to R2. Random hex, so no compression brings it under that.
const big = randomHex(48 * 1024);
// A file whose path holds A's first handle as a segment of its own and two
// characters a URL must encode, as the URL path names it.
const oddPath = `src/${first}/a%20b%25.ts`;
const odd = "export const odd = 'a b%';\n";
// The time in a page's router state, which differs on every request.
const pageTime = (body: string) => body.replaceAll(/\bu:\d+/g, 'u:<time>');

// The reads a browser makes of A's repository `web`, under `handle`.
const reads = (handle: string) => [
  `/api/tree/${handle}/web`,
  `/api/versions/${handle}/web`,
  `/api/changes/${handle}/web/2?part=0`,
  `/api/raw/${handle}/web/src/a.ts`,
];

// The pages that show A's repository and members, under `handle`.
const pages = (handle: string) => [
  `/${handle}/web/tree/src/a.ts`,
  `/${handle}/web/changes`,
  `/${handle}/web/changes/2`,
  `/${handle}/web/settings`,
  `/${handle}/settings/members`,
  `/${handle}/settings/general`,
];

const under = (path: string, from: string, to: string) =>
  path.replace(`/${from}/`, `/${to}/`);

async function rename(
  jar: CookieJar,
  handle: string,
  next: string
): Promise<Response> {
  return jar.json(`/api/orgs/${handle}/rename`, { handle: next });
}

// What a caller can tell a response by: its status, its body bytes and
// every header but the date.
async function seen(res: Response) {
  return {
    status: res.status,
    body: Buffer.from(await res.arrayBuffer()).toString('base64'),
    headers: [...res.headers]
      .filter(([name]) => name !== 'date')
      .sort(([a], [b]) => a.localeCompare(b)),
  };
}

// The status and body of each path, read by `jar`.
async function bodies(jar: CookieJar, paths: string[]) {
  const out: [string, number, string][] = [];
  for (const path of paths) {
    const res = await jar.fetch(path);
    out.push([path, res.status, await res.text()]);
  }
  return out;
}

// A refusal's `error` code, or the whole body when it is not JSON.
async function errorOf(res: Response): Promise<string> {
  const body = await res.text();
  try {
    return (JSON.parse(body) as { error: string }).error;
  } catch {
    return body;
  }
}

async function withSql<T>(run: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(dev.postgres.url, { max: 1 });
  try {
    return await run(sql);
  } finally {
    await sql.end();
  }
}

// A's row and the handles it retired.
async function stateOfA() {
  return withSql(async (sql) => ({
    org: [
      ...(await sql`select id, handle, name from organization where id = ${orgId}`),
    ],
    retired: (
      await sql<{ handle: string }[]>`
        select handle from retired_handle where org = ${orgId} order by handle`
    ).map((r) => r.handle),
  }));
}

// Posts `body` as JSON signed by `signer` under `domain`, as a CLI signs a
// resolve or prepare request. A fresh connection each time: a route that
// refuses before it reads the body would leave the next request on a reused
// connection broken under alchemy dev.
async function signedPost(
  path: string,
  domain: string,
  body: unknown,
  signer: Identity
) {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  const res = await fetch(`${dev.base}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-thaddeus-signature': signBody(signer, domain, bytes),
    },
    body: bytes,
    keepalive: false,
  });
  return seen(res);
}

// An ASCII body as `seen` records it.
const text = (body: string) => btoa(body);

// One backend operation inside the tenant object named `name`.
async function probe<T>(
  name: string,
  body: Record<string, unknown>
): Promise<T> {
  const res = await fetch(`${dev.base}/__test/backend/${name}`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  const out = await res.json<{ ok: boolean; result?: T; error?: string }>();
  if (!out.ok) throw new Error(`probe ${String(body.op)}: ${out.error}`);
  return out.result as T;
}

beforeAll(async () => {
  await ready();
  dev = await startDev();
  alice = await signInByMagicLink(dev.base, 'alice@hub.test');
  expect((await createOrg(alice, first)).status).toBe(201);
  orgId = await tenantIdOf(dev, first);
  current = first;
  aliceKey = Identity.create();
  await linkKeyByHook(dev, 'alice@hub.test', aliceKey.did);
  await migrateRepo(dev, aliceKey, first, 'web', [
    { 'src/a.ts': "export const a = 'one';\n", 'blob.txt': big },
    { 'src/a.ts': "export const a = 'two';\n", 'blob.txt': big },
  ]);
  expect(
    (await setMember(alice, first, 'carol@hub.test', readAll)).status
  ).toBe(204);
  carol = await signInByMagicLink(dev.base, 'carol@hub.test');
  bob = await signInByMagicLink(dev.base, 'bob@hub.test');
  expect((await createOrg(bob, bobOrg)).status).toBe(201);
  bobKey = Identity.create();
  await linkKeyByHook(dev, 'bob@hub.test', bobKey.did);
  dave = await signInByMagicLink(dev.base, 'dave@hub.test');
}, 300_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

describe('before the rename', () => {
  test("a second organization gets the shared 404 for A's files", async () => {
    for (const path of [
      `/api/tree/${first}/web`,
      `/api/raw/${first}/web/src/a.ts`,
    ]) {
      expect(await bodies(bob, [path])).toEqual([[path, 404, NOT_FOUND]]);
    }
  });

  test('a refused rename leaves the organization, its retired handles and its reads as they were', async () => {
    const before = await stateOfA();
    const readsBefore = await bodies(alice, reads(first));
    expect(readsBefore.map(([, status]) => status)).toEqual([
      200, 200, 200, 200,
    ]);
    const stillTheSame = async () => {
      expect(await stateOfA()).toEqual(before);
      expect(await bodies(alice, reads(first))).toEqual(readsBefore);
    };

    // Bob is no member of A: the shared 404.
    let res = await rename(bob, first, `x-${randomHex(4)}`);
    expect([res.status, await res.text()]).toEqual([404, NOT_FOUND]);
    await stillTheSame();

    // Carol is a member, not an admin.
    res = await rename(carol, first, `x-${randomHex(4)}`);
    expect([res.status, await errorOf(res)]).toEqual([403, 'not_an_admin']);
    await stillTheSame();

    for (const bad of ['Upper', '-dash', 'a'.repeat(40), 'a b', '', 'api']) {
      res = await rename(alice, first, bad);
      expect([bad, res.status, JSON.parse(await res.text())]).toEqual([
        bad,
        400,
        { error: 'bad_handle', message: BAD_HANDLE },
      ]);
      await stillTheSame();
    }

    res = await rename(alice, first, bobOrg);
    expect([res.status, await errorOf(res)]).toEqual([409, 'handle_taken']);
    await stillTheSame();

    // Without a body: the 401 comes before the route reads one, and under
    // alchemy dev an unread body breaks the next request on the connection.
    res = await new CookieJar(dev.base).fetch(`/api/orgs/${first}/rename`, {
      method: 'POST',
    });
    expect(res.status).toBe(401);
    await stillTheSame();
  });

  test('renaming to the handle it has answers it and writes nothing', async () => {
    const before = await stateOfA();
    const res = await rename(alice, first, first);
    expect([res.status, JSON.parse(await res.text())]).toEqual([
      200,
      { handle: first },
    ]);
    expect(await stateOfA()).toEqual(before);
  });
});

describe('after the rename', () => {
  test('everything reads the same under the new handle, and nothing in the trusted service changed', async () => {
    const before = await bodies(alice, reads(first));
    const carolBefore = await bodies(carol, [`/api/raw/${first}/web/src/a.ts`]);
    expect(carolBefore[0]?.[1]).toBe(200);
    const sessionId = (await sessionOf(alice))?.session.id ?? '';
    const credential = () =>
      withSql(
        (sql) => sql`
          select token, expires_at from session_credential
          where session_id = ${sessionId} and org = ${orgId}`
      ).then((rows) => [...rows]);
    const credentialBefore = await credential();
    expect(credentialBefore.length).toBe(1);

    const res = await rename(alice, first, second);
    expect([res.status, JSON.parse(await res.text())]).toEqual([
      200,
      { handle: second },
    ]);
    current = second;

    const after = await bodies(alice, reads(second));
    expect(after.map(([, status, body]) => [status, body])).toEqual(
      before.map(([, status, body]) => [status, body])
    );
    expect(await credential()).toEqual(credentialBefore);
    expect(await tenantIdOf(dev, second)).toBe(orgId);
    expect(await stateOfA()).toEqual({
      org: [{ id: orgId, handle: second, name: first }],
      retired: [first],
    });

    // Neither handle is anywhere in the tenant object or R2.
    const found = await probe<{
      rows: number;
      objects: number;
      hits: unknown[];
    }>(orgId, {
      op: 'find',
      needles: [btoa(second), btoa(first)],
    });
    expect(found.rows).toBeGreaterThan(10);
    expect(found.objects).toBeGreaterThan(0);
    expect(found.hits).toEqual([]);

    const listed = JSON.parse(
      await (await alice.fetch('/api/orgs')).text()
    ) as { org: string }[];
    expect(listed.map((o) => o.org)).toEqual([second]);

    // Carol's session, from before the rename, reads under the new handle.
    expect(
      (await bodies(carol, [`/api/raw/${second}/web/src/a.ts`]))[0]?.slice(1)
    ).toEqual(carolBefore[0]?.slice(1));
  });

  test('the old handle sends a member to the same address under the new one', async () => {
    for (const path of reads(first)) {
      const res = await alice.fetch(path);
      await res.arrayBuffer();
      expect([path, res.status, res.headers.get('location')]).toEqual([
        path,
        308,
        under(path, first, second),
      ]);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      const followed = await alice.fetch(res.headers.get('location') ?? '');
      const direct = await alice.fetch(under(path, first, second));
      expect(followed.status).toBe(200);
      expect(Buffer.from(await followed.arrayBuffer())).toEqual(
        Buffer.from(await direct.arrayBuffer())
      );
    }
    const head = await alice.fetch(`/api/raw/${first}/web/src/a.ts`, {
      method: 'HEAD',
    });
    expect([head.status, head.headers.get('location')]).toEqual([
      308,
      `/api/raw/${second}/web/src/a.ts`,
    ]);
  });

  test('a path that holds the old handle and encoded characters keeps them in the redirect', async () => {
    // In a repository of its own, moved in after the check above that no
    // handle is stored: a path that holds one is stored with the file.
    await migrateRepo(dev, aliceKey, second, 'odd', [
      { [decodeURIComponent(oddPath)]: odd },
    ]);
    // Only the handle segment changes. The old handle later in the path and
    // the encoded characters stay as the browser sent them.
    for (const [path, location] of [
      [`/api/raw/${first}/odd/${oddPath}`, `/api/raw/${second}/odd/${oddPath}`],
      [`/${first}/odd/tree/${oddPath}`, `/${second}/odd/tree/${oddPath}`],
    ] as const) {
      const res = await alice.fetch(path, { headers: { accept: 'text/html' } });
      await res.arrayBuffer();
      expect([path, res.status, res.headers.get('location')]).toEqual([
        path,
        308,
        location,
      ]);
    }
    const raw = await alice.follow(`/api/raw/${first}/odd/${oddPath}`);
    expect([raw.status, await raw.text()]).toEqual([200, odd]);
    const page = await alice.follow(`/${first}/odd/tree/${oddPath}`, {
      headers: { accept: 'text/html' },
    });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('export const odd');
  });

  test('a page under the old handle redirects a member on a full page load', async () => {
    for (const path of pages(first)) {
      const res = await alice.fetch(path, { headers: { accept: 'text/html' } });
      await res.arrayBuffer();
      expect([path, res.status, res.headers.get('location')]).toEqual([
        path,
        308,
        under(path, first, second),
      ]);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    }
    const landed = await alice.follow(`/${first}/web/tree/src/a.ts`, {
      headers: { accept: 'text/html' },
    });
    expect(landed.status).toBe(200);
    expect(await landed.text()).toContain('two');
  });

  test('to everyone else the old handle is a handle that never existed', async () => {
    const signedOut = new CookieJar(dev.base);
    for (const [who, jar] of [
      ['bob', bob],
      ['dave', dave],
      ['signed out', signedOut],
    ] as const) {
      for (const path of reads(first)) {
        const old = await seen(await jar.fetch(path));
        const none = await seen(await jar.fetch(under(path, first, never)));
        expect([who, path, old]).toEqual([who, path, none]);
        expect([who, path, old.status]).toEqual([
          who,
          path,
          who === 'signed out' ? 401 : 404,
        ]);
        if (who !== 'signed out') expect(old.body).toBe(text(NOT_FOUND));
      }
      // A page names its own URL and the time it was made, so the bodies
      // match once each handle and the time are replaced.
      for (const path of pages(first)) {
        const old = await jar.fetch(path, { headers: { accept: 'text/html' } });
        const none = await jar.fetch(under(path, first, never), {
          headers: { accept: 'text/html' },
        });
        expect([who, path, old.status, old.headers.get('location')]).toEqual([
          who,
          path,
          none.status,
          none.headers.get('location'),
        ]);
        expect(old.status).not.toBe(308);
        const oldBody = await old.text();
        expect(oldBody).not.toContain(second);
        expect([
          who,
          path,
          pageTime(oldBody.replaceAll(first, '<handle>')),
        ]).toEqual([
          who,
          path,
          pageTime((await none.text()).replaceAll(never, '<handle>')),
        ]);
      }
    }
  });

  test('change parts and versioned raw reads follow the rename and show no tenant ID', async () => {
    const tenantId = /org-[0-9a-f]{36}/;
    const partPath = (handle: string) => `/api/changes/${handle}/web/2?part=0`;
    const pagePath = (handle: string) => `/api/changes/${handle}/web/2`;
    const rawPath = (handle: string) => `/api/raw/${handle}/web/src/a.ts?at=1`;
    expect(orgId).toMatch(/^org-[0-9a-f]{36}$/);
    expect(current).toBe(second);

    // The member: the old handle is a 308 to the same path under the new
    // one with the query string kept, and the new handle answers.
    for (const path of [partPath(first), rawPath(first)]) {
      const res = await alice.fetch(path);
      await res.arrayBuffer();
      expect([path, res.status, res.headers.get('location')]).toEqual([
        path,
        308,
        under(path, first, second),
      ]);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    }

    const part = await alice.fetch(partPath(second));
    const partText = await part.text();
    expect(part.status).toBe(200);
    expect(part.headers.get('content-type')).toContain('application/x-ndjson');
    const lines = partText
      .split('\n')
      .filter((line) => line !== '')
      .map(
        (line) =>
          JSON.parse(line) as {
            path: string;
            kind: string;
            binary: boolean;
            patch: string | null;
          }
      );
    expect(lines.map((l) => [l.path, l.kind, l.binary])).toEqual([
      ['src/a.ts', 'modified', false],
    ]);
    expect(lines[0]?.patch).toContain("'one'");
    expect(lines[0]?.patch).toContain("'two'");

    const raw = await alice.fetch(rawPath(second));
    expect([raw.status, await raw.text()]).toEqual([
      200,
      "export const a = 'one';\n",
    ]);
    const head = await alice.fetch(`/api/raw/${second}/web/src/a.ts?at=2`);
    expect([head.status, await head.text()]).toEqual([
      200,
      "export const a = 'two';\n",
    ]);

    // The page data carries the part ranges, and neither it nor a part
    // names the tenant.
    const page = await alice.fetch(pagePath(second));
    const pageText = await page.text();
    expect(page.status).toBe(200);
    expect(JSON.parse(pageText)).toEqual({
      version: 2,
      files: [{ path: 'src/a.ts', kind: 'modified' }],
      hidden: 0,
      parts: [{ start: 0, count: 1 }],
      lines: { additions: 1, deletions: 1, lines: 2 },
    });
    for (const body of [pageText, partText]) {
      expect(body).not.toMatch(tenantId);
      expect(body).not.toContain(orgId);
    }

    // A signed-in non-member: the old handle, the new one and a handle
    // that never existed are one answer.
    for (const [who, jar] of [
      ['bob', bob],
      ['dave', dave],
    ] as const) {
      for (const urlOf of [partPath, pagePath, rawPath]) {
        const old = await seen(await jar.fetch(urlOf(first)));
        const now = await seen(await jar.fetch(urlOf(second)));
        const none = await seen(await jar.fetch(urlOf(never)));
        expect([who, urlOf(first), old.status, old.body]).toEqual([
          who,
          urlOf(first),
          404,
          text(NOT_FOUND),
        ]);
        expect([who, urlOf(first), now]).toEqual([who, urlOf(first), old]);
        expect([who, urlOf(first), none]).toEqual([who, urlOf(first), old]);
      }
    }
  });

  test('a write to the old handle gets the shared 404', async () => {
    const before = await stateOfA();
    let res = await setMember(alice, first, 'erin@hub.test', readAll);
    expect([res.status, await res.text()]).toEqual([404, NOT_FOUND]);
    res = await rename(alice, first, `x-${randomHex(4)}`);
    expect([res.status, await res.text()]).toEqual([404, NOT_FOUND]);
    expect(await stateOfA()).toEqual(before);
    const erin = await withSql(
      (sql) => sql`
        select 1 from member join "user" on "user".id = member.user_id
        where member.org = ${orgId} and "user".email = 'erin@hub.test'`
    );
    expect(erin.length).toBe(0);
  });

  test("a second organization gets the shared 404 for A's files under both handles", async () => {
    for (const handle of [first, second]) {
      for (const path of [
        `/api/tree/${handle}/web`,
        `/api/raw/${handle}/web/src/a.ts`,
      ]) {
        expect(await bodies(bob, [path])).toEqual([[path, 404, NOT_FOUND]]);
      }
    }
  });
});

describe('a retired handle', () => {
  test('stays with its organization, which may take it back', async () => {
    let res = await rename(bob, bobOrg, first);
    expect([res.status, await errorOf(res)]).toEqual([409, 'handle_taken']);
    res = await createOrg(bob, first);
    expect([res.status, await errorOf(res)]).toEqual([409, 'handle_taken']);

    res = await rename(alice, second, first);
    expect([res.status, JSON.parse(await res.text())]).toEqual([
      200,
      { handle: first },
    ]);
    current = first;
    expect(await stateOfA()).toEqual({
      org: [{ id: orgId, handle: first, name: first }],
      retired: [second],
    });
    const back = await alice.fetch(`/api/tree/${second}/web`);
    expect([back.status, back.headers.get('location')]).toEqual([
      308,
      `/api/tree/${first}/web`,
    ]);
    expect(
      (await bodies(alice, [`/api/raw/${first}/web/src/a.ts`]))[0]?.slice(1)
    ).toEqual([200, "export const a = 'two';\n"]);
  });

  test('of a rename and a create of one handle at once, exactly one gets it', async () => {
    const wins = { rename: 0, create: 0 };
    for (let i = 0; i < 20; i++) {
      const next = `race-${randomHex(6)}`;
      const [renamed, created] = await Promise.all([
        rename(alice, current, next),
        createOrg(bob, next),
      ]);
      if (renamed.status === 200) {
        await renamed.arrayBuffer();
        expect([next, created.status, await errorOf(created)]).toEqual([
          next,
          409,
          'handle_taken',
        ]);
        current = next;
        wins.rename++;
      } else {
        expect([next, renamed.status, await errorOf(renamed)]).toEqual([
          next,
          409,
          'handle_taken',
        ]);
        await created.arrayBuffer();
        expect([next, created.status]).toEqual([next, 201]);
        wins.create++;
      }
      const both = await withSql(
        (sql) => sql`
          select organization.handle from organization
          join retired_handle on retired_handle.handle = organization.handle`
      );
      expect([next, [...both]]).toEqual([next, []]);
    }
    console.log(
      `[rename race] the rename won ${wins.rename}, the create won ${wins.create}`
    );
    expect(await tenantIdOf(dev, current)).toBe(orgId);
  });

  test('a create of the handle an organization is leaving at that moment is refused', async () => {
    // The create either meets the handle still current, or waits on the
    // rename's index entry and then reads the handle it retired.
    for (let i = 0; i < 20; i++) {
      const leaving = current;
      const next = `move-${randomHex(6)}`;
      const [renamed, created] = await Promise.all([
        rename(alice, leaving, next),
        createOrg(bob, leaving),
      ]);
      await renamed.arrayBuffer();
      expect([
        leaving,
        renamed.status,
        created.status,
        await errorOf(created),
      ]).toEqual([leaving, 200, 409, 'handle_taken']);
      current = next;
      const both = await withSql(
        (sql) => sql`
          select organization.handle from organization
          join retired_handle on retired_handle.handle = organization.handle`
      );
      expect([leaving, [...both]]).toEqual([leaving, []]);
    }
    expect(await tenantIdOf(dev, current)).toBe(orgId);
  });

  test('a rename to the handle an organization is leaving at that moment is refused', async () => {
    // Bob's rename either meets the handle still current, or waits on
    // Alice's write to it and then reads the handle she retired.
    for (let i = 0; i < 20; i++) {
      const leaving = current;
      const next = `away-${randomHex(6)}`;
      const [renamed, taken] = await Promise.all([
        rename(alice, leaving, next),
        rename(bob, bobOrg, leaving),
      ]);
      await renamed.arrayBuffer();
      expect([
        leaving,
        renamed.status,
        taken.status,
        await errorOf(taken),
      ]).toEqual([leaving, 200, 409, 'handle_taken']);
      current = next;
      const both = await withSql(
        (sql) => sql`
          select organization.handle from organization
          join retired_handle on retired_handle.handle = organization.handle`
      );
      expect([leaving, [...both]]).toEqual([leaving, []]);
    }
    expect(await tenantIdOf(dev, current)).toBe(orgId);
    expect(await tenantIdOf(dev, bobOrg)).not.toBe(orgId);
  });

  test('of two organizations swapping handles at once, both are refused and nothing changes', async () => {
    // Each wants the handle the other has. When both writes reach the unique
    // index together, Postgres ends one of them as a deadlock.
    const bobId = await tenantIdOf(dev, bobOrg);
    for (let i = 0; i < 20; i++) {
      const [mine, theirs] = await Promise.all([
        rename(alice, current, bobOrg),
        rename(bob, bobOrg, current),
      ]);
      expect([
        i,
        mine.status,
        await errorOf(mine),
        theirs.status,
        await errorOf(theirs),
      ]).toEqual([i, 409, 'handle_taken', 409, 'handle_taken']);
    }
    expect(await tenantIdOf(dev, current)).toBe(orgId);
    expect(await tenantIdOf(dev, bobOrg)).toBe(bobId);
  });
});

describe('machine routes', () => {
  const ask = (handle: string, key: Identity) =>
    signedPost(
      `/api/trusted/${handle}/resolve`,
      RESOLVE_DOMAIN,
      { did: key.did, org: handle, at: Date.now() },
      key
    );

  test('resolve follows a retired handle for a member, and for no one else', async () => {
    expect(await new HubClient(dev.base, aliceKey).resolve(second)).toEqual({
      tenant: orgId,
      handle: current,
    });
    const old = await ask(second, bobKey);
    expect([old.status, old.body]).toEqual([404, text(NOT_FOUND)]);
    expect(old).toEqual(await ask(never, bobKey));
  });

  test('a second repository moves in under the current handle', async () => {
    await migrateRepo(dev, aliceKey, current, 'api', [
      { 'src/api.ts': "export const api = 'one';\n" },
    ]);
    expect(
      (await bodies(alice, [`/api/raw/${current}/api/src/api.ts`]))[0]?.slice(1)
    ).toEqual([200, "export const api = 'one';\n"]);
  });

  test('a repository named settings keeps its short address', async () => {
    await migrateRepo(dev, aliceKey, current, 'settings', [
      { 'README.md': 'settings\n' },
    ]);
    expect(
      (
        await setMember(alice, current, 'carol@hub.test', [
          ...readAll,
          { repo: 'settings', scopes: ['read'], paths: ['**'] },
        ])
      ).status
    ).toBe(204);
    // As before the organization had a settings page: the repository's
    // address opens its files.
    const res = await carol.fetch(`/${current}/settings`, {
      headers: { accept: 'text/html' },
    });
    await res.arrayBuffer();
    expect([res.status, res.headers.get('location')]).toEqual([
      307,
      `/${current}/settings/tree`,
    ]);
    const tree = await carol.follow(`/${current}/settings`, {
      headers: { accept: 'text/html' },
    });
    expect(tree.status).toBe(200);
    expect(await tree.text()).toContain('README.md');
  });

  test('a migration that is running when the handle changes fails at its next step, and runs again under the new handle', async () => {
    const leaving = current;
    const next = `moved-${randomHex(6)}`;
    const name = 'src/moving';
    const source = await sourceRepo(aliceKey, name, [
      {
        'src/m1.ts': 'export const m = 1;\n',
        'src/m2.ts': 'export const m = 2;\n',
        'src/m3.ts': 'export const m = 3;\n',
      },
    ]);
    // The body of the hub's last answer, to compare a refusal byte for byte.
    let last = '';
    const hub = new HubClient(dev.base, aliceKey, async (request) => {
      const res = await fetch(request);
      last = await res.clone().text();
      return res;
    });
    const read = await readSource(source, aliceKey, name);

    const { tenant, handle } = await hub.resolve(leaving);
    const target = { org: handle, tenant, repo: 'moving' };
    const service = await hub.prepare(target, {
      server: source.url,
      repo: name,
    });
    const migration = hub.migration(
      target,
      await hub.issue(target, service),
      service
    );
    const consent = read.consent(aliceKey, { service, tenant, repo: 'moving' });
    await migration.open(consent);
    await migration.evidence(evidenceRecords(read.evidence));
    const begun = await migration.finish();
    expect(begun.missing).toBe(begun.files);
    expect(
      await transferTo(read, aliceKey, migration, consent, { limit: 1 })
    ).toEqual({ stored: 1, present: 0, remaining: begun.files - 1 });

    const res = await rename(alice, leaving, next);
    expect(res.status).toBe(200);
    await res.arrayBuffer();
    current = next;

    // The next step names the old handle, which only resolve follows.
    const refused = await migration.missing().then(
      () => null,
      (error: unknown) => error
    );
    if (!(refused instanceof HubRefusal)) throw refused;
    expect([refused.status, last]).toEqual([404, NOT_FOUND]);

    // Run again, as `thaddeus hub migrate` does: resolve the handle typed,
    // then every step under the one it answers.
    expect(await hub.resolve(leaving)).toEqual({ tenant, handle: next });
    const again = { org: next, tenant, repo: 'moving' };
    const service2 = await hub.prepare(again, {
      server: source.url,
      repo: name,
    });
    const rerun = hub.migration(
      again,
      await hub.issue(again, service2),
      service2
    );
    const consent2 = read.consent(aliceKey, {
      service: service2,
      tenant,
      repo: 'moving',
    });
    await rerun.open(consent2);
    await rerun.evidence(evidenceRecords(read.evidence));
    const resumed = await rerun.finish();
    expect(resumed.files - resumed.missing).toBe(1);
    await transferTo(read, aliceKey, rerun, consent2);
    while (!(await rerun.patches(PATCH_FILES)).done);
    await rerun.verify();
    await rerun.cutover(await read.latest());
    expect(
      (await bodies(alice, [`/api/raw/${next}/moving/src/m2.ts`]))[0]?.slice(1)
    ).toEqual([200, 'export const m = 2;\n']);
  });

  test('prepare under a retired handle gets the shared 404', async () => {
    const prepare = (handle: string) =>
      signedPost(
        `/api/trusted/${handle}/more/migrate/prepare`,
        PREPARE_DOMAIN,
        {
          did: aliceKey.did,
          org: handle,
          tenant: orgId,
          repo: 'more',
          source: { server: dev.base, repo: 'src/more' },
          at: Date.now(),
        },
        aliceKey
      );
    const old = await prepare(second);
    expect([old.status, old.body]).toEqual([404, text(NOT_FOUND)]);
    expect(old).toEqual(await prepare(never));
  });

  test('a linked key of a non-member sending an old-shape prepare gets the shared 404, not 426', async () => {
    const res = await signedPost(
      `/api/trusted/${current}/bobs/migrate/prepare`,
      PREPARE_DOMAIN,
      {
        did: bobKey.did,
        org: current,
        repo: 'bobs',
        source: { server: dev.base, repo: 'src/bobs' },
        at: Date.now(),
      },
      bobKey
    );
    expect([res.status, res.body]).toEqual([404, text(NOT_FOUND)]);
    const rows = await withSql(
      (sql) =>
        sql`select 1 from repository where org = ${orgId} and name = 'bobs'`
    );
    expect(rows.length).toBe(0);
  });
});

describe('an organization made before tenant IDs', () => {
  // Its tenant ID is the handle it had then, which it leaves behind.
  const legacy = `old-${randomHex(6)}`;
  const renamed = `new-${randomHex(6)}`;

  test('renames, keeps its tenant object, and tells an old CLI to update', async () => {
    await seedOrg(dev, {
      id: legacy,
      handle: legacy,
      adminEmail: 'alice@hub.test',
    });
    await migrateRepo(dev, aliceKey, legacy, 'web', [
      { 'src/a.ts': "export const a = 'legacy';\n" },
    ]);
    const res = await rename(alice, legacy, renamed);
    expect([res.status, JSON.parse(await res.text())]).toEqual([
      200,
      { handle: renamed },
    ]);
    expect(
      (await bodies(alice, [`/api/raw/${renamed}/web/src/a.ts`]))[0]?.slice(1)
    ).toEqual([200, "export const a = 'legacy';\n"]);
    const moved = await alice.fetch(`/api/raw/${legacy}/web/src/a.ts`);
    expect([moved.status, moved.headers.get('location')]).toEqual([
      308,
      `/api/raw/${renamed}/web/src/a.ts`,
    ]);

    // The object is still the one the old handle names.
    expect(await tenantIdOf(dev, renamed)).toBe(legacy);
    const aliceWeb = await webDid(dev, await userIdOf(dev, 'alice@hub.test'));
    const policy = value(
      await call<Outcome<{ admins: string[] } | null>>(dev, legacy, 'policy')
    );
    expect(policy?.admins).toContain(aliceWeb);
    expect(value(await call<Outcome>(dev, renamed, 'policy'))).toBeNull();

    // A CLI from before tenant IDs signs the handle as the tenant, and the
    // handle is no longer the ID.
    const prepared = await signedPost(
      `/api/trusted/${renamed}/web2/migrate/prepare`,
      PREPARE_DOMAIN,
      {
        did: aliceKey.did,
        org: renamed,
        repo: 'web2',
        source: { server: dev.base, repo: 'src/web2' },
        at: Date.now(),
      },
      aliceKey
    );
    expect([
      prepared.status,
      JSON.parse(Buffer.from(prepared.body, 'base64').toString()),
    ]).toEqual([426, { error: 'update_cli', message: UPDATE_CLI }]);
  });

  test('a refusal never shows anyone else its old handle', async () => {
    // Anyone, with no key: the tenant object checks the tenant before any
    // proof, and its refusal names the tenant it serves.
    const anonymous = await fetch(`${dev.base}/api/trusted/${renamed}/issue`, {
      method: 'POST',
      body: new Uint8Array(
        encodeRecord({ request: { tenant: 'x' }, proof: {} })
      ),
      keepalive: false,
    });
    const anonymousBody = await anonymous.text();
    expect([anonymous.status, JSON.parse(anonymousBody)]).toEqual([
      403,
      {
        error: 'wrong_tenant',
        message: `this object serves ${renamed}, not another organization`,
      },
    ]);
    expect(anonymousBody).not.toContain(legacy);

    // Bob's linked key, asking with the tenant the organization has.
    const service = await call<string>(dev, legacy, 'did');
    const refused = await new HubClient(dev.base, bobKey)
      .issue({ org: renamed, tenant: legacy, repo: 'web' }, service)
      .then(
        () => null,
        (error: unknown) => error
      );
    if (!(refused instanceof HubRefusal)) throw refused;
    expect([refused.status, refused.code, refused.message]).toEqual([
      403,
      'not_a_member',
      `${bobKey.did} holds nothing in ${renamed}`,
    ]);
    expect(refused.message).not.toContain(legacy);

    // Bob's CLI from before tenant IDs: he is no member, so the shared 404
    // comes before the 426 that would tell him the organization exists.
    const prepared = await signedPost(
      `/api/trusted/${renamed}/bobs/migrate/prepare`,
      PREPARE_DOMAIN,
      {
        did: bobKey.did,
        org: renamed,
        repo: 'bobs',
        source: { server: dev.base, repo: 'src/bobs' },
        at: Date.now(),
      },
      bobKey
    );
    expect([prepared.status, prepared.body]).toEqual([404, text(NOT_FOUND)]);
  });
});

describe('after a restart', () => {
  test('reads under the current handle and the redirect from a retired one still work', async () => {
    await dev.restart();
    expect(
      (await bodies(alice, [`/api/raw/${current}/web/src/a.ts`]))[0]?.slice(1)
    ).toEqual([200, "export const a = 'two';\n"]);
    const tree = await alice.fetch(`/api/tree/${current}/web`);
    expect(tree.status).toBe(200);
    await tree.arrayBuffer();
    const moved = await alice.fetch(`/api/raw/${second}/web/src/a.ts`);
    expect([moved.status, moved.headers.get('location')]).toEqual([
      308,
      `/api/raw/${current}/web/src/a.ts`,
    ]);
    expect(moved.headers.get('cache-control')).toBe('private, no-store');
  }, 300_000);
});
