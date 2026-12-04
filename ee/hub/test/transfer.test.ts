import { Identity, ready } from '@thaddeus.run/identity';
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { connect } from 'node:net';

import { duration } from '../src/lib/bytes';
import { type CookieJar, signInByMagicLink } from './support/browser';
import { type Dev, startDev } from './support/dev';
import {
  createOrg,
  linkKeyByHook,
  setMember,
  tenantIdOf,
  userIdOf,
} from './support/hub';
import { migrateRepo } from './support/migrate';
import {
  files,
  forgedStep as forgedStepIn,
  meter as meterIn,
  migrationOf as migrationIn,
  rowOf,
  rowsOf,
  setLimit as setLimitIn,
  settled,
  setUserLimit as setUserLimitIn,
} from './support/usage';

// Transfer, counted at the Worker into one meter per organization and one
// per user. Alice is an admin of `org` and Bob a member with read on `app`.
// `pub` is a public repository of `org`. Carol is signed in and belongs to
// no organization. Dave has an organization of his own, `beta`, that none
// of this touches. `owner` is Alice's linked key, which runs every
// migration here.
let dev: Dev;
let owner: Identity;
let ownerDid: string;
let alice: CookieJar;
let bob: CookieJar;
let carol: CookieJar;
let aliceId: string;
let bobId: string;
let carolId: string;
let orgId: string;
let otherOrgId: string;
const org = `acme-${crypto.randomUUID().slice(0, 6)}`;
const beta = `beta-${crypto.randomUUID().slice(0, 6)}`;
// Large enough that a reader can stop partway through it.
const BIG = files(1, 4 * 1024 * 1024)['f0.txt'] ?? '';

// A test waits for its bytes to reach the meters after each response.
setDefaultTimeout(60_000);

beforeAll(async () => {
  await ready();
  dev = await startDev();
  alice = await signInByMagicLink(dev.base, 'alice@hub.test');
  expect((await createOrg(alice, org)).status).toBe(201);
  owner = Identity.create();
  ownerDid = owner.did;
  await linkKeyByHook(dev, 'alice@hub.test', owner.did);
  await migrateRepo(dev, owner, org, 'app', [
    { 'big.txt': BIG, 'small.txt': 'small\n' },
  ]);
  await migrateRepo(dev, owner, org, 'pub', [{ 'a.txt': 'public text\n' }]);
  // A fresh connection: under alchemy dev, a POST whose body is never read
  // leaves the connection unusable for the next request.
  const shown = await alice.json(
    `/api/orgs/${org}/repos/pub/visibility`,
    { public: true },
    { keepalive: false }
  );
  expect(shown.status).toBe(204);
  expect(
    (
      await setMember(alice, org, 'bob@hub.test', [
        { repo: 'app', scopes: ['read'], paths: ['**'] },
      ])
    ).status
  ).toBe(204);
  bob = await signInByMagicLink(dev.base, 'bob@hub.test');
  carol = await signInByMagicLink(dev.base, 'carol@hub.test');
  const dave = await signInByMagicLink(dev.base, 'dave@hub.test');
  expect((await createOrg(dave, beta)).status).toBe(201);
  aliceId = await userIdOf(dev, 'alice@hub.test');
  bobId = await userIdOf(dev, 'bob@hub.test');
  carolId = await userIdOf(dev, 'carol@hub.test');
  orgId = await tenantIdOf(dev, org);
  otherOrgId = await tenantIdOf(dev, beta);
}, 400_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

const meter = (name: string, method: string, ...args: unknown[]) =>
  meterIn(dev, name, method, ...args);
const orgMeter = () => meter(`org|${orgId}`, 'report');
const userMeter = (userId: string) => meter(`user|${userId}`, 'report');
const setLimit = (handle: string, limits: { transfer?: number | null }) =>
  setLimitIn(dev, handle, limits);
const setUserLimit = (userId: string, bytes: number | null) =>
  setUserLimitIn(dev, userId, bytes);
const migrationOf = (key: Identity, handle: string, repo: string) =>
  migrationIn(dev, key, handle, repo);

test("a member's download is on their row in the organization and on their own meter", async () => {
  const res = await alice.fetch(`/api/raw/${org}/app/big.txt`);
  expect(res.status).toBe(200);
  const bytes = (await res.arrayBuffer()).byteLength;
  expect(bytes).toBe(BIG.length);
  const row = await settled(() => rowOf(orgMeter(), `user:${aliceId}`, 'raw'));
  expect(row).toMatchObject({
    key: 'web',
    received: 0,
    sent: bytes,
    requests: 1,
  });
  expect(await rowOf(userMeter(aliceId), `org:${orgId}`, 'raw')).toMatchObject({
    key: 'web',
    sent: bytes,
    requests: 1,
  });
});

test('counting a response leaves its status and headers as they were', async () => {
  const res = await alice.fetch(`/api/raw/${org}/app/small.txt`);
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toBe('application/octet-stream');
  expect(res.headers.get('content-disposition')).toContain('small.txt');
  expect(res.headers.get('content-length')).toBe('6');
  expect(await res.text()).toBe('small\n');
});

test('a second member has their own row', async () => {
  await (await bob.fetch(`/api/tree/${org}/app`)).arrayBuffer();
  expect(
    await settled(() => rowOf(orgMeter(), `user:${bobId}`, 'read'))
  ).toMatchObject({ requests: 1 });
  expect(await rowOf(orgMeter(), `user:${aliceId}`, 'read')).toBeUndefined();
  expect(await rowOf(userMeter(bobId), `org:${orgId}`, 'read')).toMatchObject({
    requests: 1,
  });
});

test('a repository page is counted as a read', async () => {
  const res = await alice.fetch(`/${org}/app/tree/small.txt`);
  expect(res.status).toBe(200);
  const html = await res.text();
  expect(html).toContain('small.txt');
  const row = await settled(() => rowOf(orgMeter(), `user:${aliceId}`, 'read'));
  expect(row?.requests).toBe(1);
  expect(row?.sent).toBe(new TextEncoder().encode(html).byteLength);
});

test("a visitor's read of a public repository is a public read", async () => {
  const res = await fetch(`${dev.base}/api/raw/${org}/pub/a.txt`);
  expect(res.status).toBe(200);
  const bytes = (await res.arrayBuffer()).byteLength;
  expect(await settled(() => rowOf(orgMeter(), 'public', 'raw'))).toMatchObject(
    { key: 'web', sent: bytes, requests: 1 }
  );
});

test('a signed-in outsider pays for a public read from their own limit', async () => {
  expect(
    (await (await carol.fetch(`/api/raw/${org}/pub/a.txt`)).text()).length
  ).toBeGreaterThan(0);
  expect(await settled(() => rowOf(orgMeter(), 'public', 'raw'))).toMatchObject(
    { requests: 2 }
  );
  expect(await rowOf(userMeter(carolId), `org:${orgId}`, 'raw')).toMatchObject({
    requests: 1,
  });
});

// The message a transfer refusal carries after its first half: when the
// limit eases, as Retry-After says, and the other way out. The CLI prints
// it as it is.
const eases = (res: Response) =>
  `wait ${duration(Number(res.headers.get('retry-after')))} for the oldest days to leave the window, or ask for a higher limit`;

test('a user over their limit is refused with Retry-After, and others read on', async () => {
  await setUserLimit(bobId, 1);
  const before = await settled(() => orgMeter());
  const mine = await userMeter(bobId);
  const res = await bob.fetch(`/api/tree/${org}/app`);
  expect(res.status).toBe(429);
  expect(await res.json<Record<string, string>>()).toEqual({
    error: 'user_transfer_limit',
    message: `you have reached your transfer limit of 1 byte for the last 30 days; ${eases(res)}`,
  });
  expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
  // The refused request is counted, against nobody: a refusal must not push
  // the limit further out for the person it refused.
  const after = await settled(() => orgMeter());
  expect(rowsOf(after, 'none', 'read').requests).toBe(
    rowsOf(before, 'none', 'read').requests + 1
  );
  expect(rowsOf(after, `user:${bobId}`, 'read')).toEqual(
    rowsOf(before, `user:${bobId}`, 'read')
  );
  expect(after.used).toBe(before.used);
  expect((await userMeter(bobId)).used).toBe(mine.used);
  const other = await alice.fetch(`/api/tree/${org}/app`);
  expect(other.status).toBe(200);
  await other.arrayBuffer();
});

test('an organization over its limit refuses members and still serves public reads', async () => {
  await setLimit(org, { transfer: 1 });
  const res = await alice.fetch(`/api/tree/${org}/app`);
  expect(res.status).toBe(429);
  expect(await res.json<Record<string, string>>()).toEqual({
    error: 'transfer_limit',
    message: `this organization has reached its transfer limit of 1 byte for the last 30 days; ${eases(res)}`,
  });
  expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
  const visitor = await fetch(`${dev.base}/api/raw/${org}/pub/a.txt`);
  expect(visitor.status).toBe(200);
  await visitor.arrayBuffer();
  const outsider = await carol.fetch(`/api/raw/${org}/pub/a.txt`);
  expect(outsider.status).toBe(200);
  await outsider.arrayBuffer();
});

// Bun's fetch goes on reading a body after its reader cancels, so this
// shows only that a cancelled download is counted once and with bytes. The
// raw-socket tests after it close the connection and check the bytes.
test('a download whose reader cancels is counted once', async () => {
  await setLimit(org, { transfer: 1024 ** 3 });
  const before = await settled(() =>
    rowOf(orgMeter(), `user:${aliceId}`, 'raw')
  );
  const res = await alice.fetch(`/api/raw/${org}/app/big.txt`);
  expect(res.status).toBe(200);
  const reader = res.body?.getReader();
  if (reader === undefined) throw new Error('the download has no body');
  await reader.read();
  await reader.cancel();
  const row = await settled(async () => {
    const found = await rowOf(orgMeter(), `user:${aliceId}`, 'raw');
    return found?.requests === before?.requests ? undefined : found;
  });
  expect(row?.sent).toBeGreaterThan(before?.sent ?? 0);
  expect(row?.requests).toBe((before?.requests ?? 0) + 1);
});

// A reader who closes the connection partway is counted once, for the bytes
// the Worker had handed to the connection by then: at least what the reader
// received, and never more than the file. How many that is depends on how
// fast the connection drains. Here it read 8 to 12 KiB in half a second; on
// a CI runner the whole 4 MiB arrived in that time and was rightly counted
// in full. So this test asserts only the bounds. That a stream cut off
// partway is counted partway is shown by the streamed change below, and
// that a chunk is counted only when workerd takes it by settle.test.ts.
test('a download closed early is counted once, for no more than the file', async () => {
  const path = `/api/raw/${org}/app/big.txt`;
  const before = await settled(() =>
    rowOf(orgMeter(), `user:${aliceId}`, 'raw')
  );
  const url = new URL(dev.base);
  const got = await new Promise<number>((resolve, reject) => {
    let bytes = 0;
    const socket = connect(Number(url.port), url.hostname, () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: ${url.host}\r\nCookie: ${alice.header()}\r\nConnection: close\r\n\r\n`
      );
      // Long enough for the Worker to answer, then closed.
      setTimeout(() => {
        socket.destroy();
        resolve(bytes);
      }, 500);
    });
    socket.on('data', (d: Buffer) => {
      bytes += d.length;
    });
    socket.once('error', reject);
  });
  const row = await settled(async () => {
    const found = await rowOf(orgMeter(), `user:${aliceId}`, 'raw');
    return found?.requests === before?.requests ? undefined : found;
  });
  expect(row?.requests).toBe((before?.requests ?? 0) + 1);
  const sent = (row?.sent ?? 0) - (before?.sent ?? 0);
  expect(sent).toBeLessThanOrEqual(BIG.length);
  // What the reader received includes the response's headers, a few
  // hundred bytes, on top of the body bytes the Worker counted.
  expect(sent).toBeGreaterThanOrEqual(Math.min(got, BIG.length) - 4096);
});

test('a HEAD request for a file is counted with no bytes sent', async () => {
  const before = await settled(() =>
    rowOf(orgMeter(), `user:${aliceId}`, 'raw')
  );
  const res = await alice.fetch(`/api/raw/${org}/app/big.txt`, {
    method: 'HEAD',
  });
  expect(res.status).toBe(200);
  expect(res.headers.get('content-length')).toBe(String(BIG.length));
  await res.arrayBuffer();
  const row = await settled(async () => {
    const found = await rowOf(orgMeter(), `user:${aliceId}`, 'raw');
    return found?.requests === before?.requests ? undefined : found;
  });
  expect(row?.requests).toBe((before?.requests ?? 0) + 1);
  expect(row?.sent).toBe(before?.sent ?? 0);
});

test('a streamed change the reader abandons partway is counted for what was sent', async () => {
  // Version 2 rewrites 32 files of 100 kB, so part 1 of its change streams
  // about 6 MiB of patches from the tenant object, a file at a time. When
  // the connection closes, workerd cancels the counted stream, and the
  // request is added for the bytes the Worker had sent by then.
  await migrateRepo(dev, owner, org, 'wide', [
    files(32, 100_000),
    files(32, 100_000),
  ]);
  const path = `/api/changes/${org}/wide/2?part=1`;
  const whole = await alice.fetch(path);
  expect(whole.status).toBe(200);
  const length = (await whole.arrayBuffer()).byteLength;
  expect(length).toBeGreaterThan(4 * 1024 * 1024);
  const before = await settled(() =>
    rowOf(orgMeter(), `user:${aliceId}`, 'read')
  );
  // A raw connection that takes the first bytes and closes, so nothing
  // reads the rest on the reader's behalf.
  const url = new URL(dev.base);
  await new Promise<void>((resolve, reject) => {
    const socket = connect(Number(url.port), url.hostname, () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: ${url.host}\r\nCookie: ${alice.header()}\r\nConnection: close\r\n\r\n`
      );
    });
    socket.once('data', () => {
      socket.destroy();
      resolve();
    });
    socket.once('error', reject);
  });
  const row = await settled(async () => {
    const found = await rowOf(orgMeter(), `user:${aliceId}`, 'read');
    return found?.requests === before?.requests ? undefined : found;
  });
  expect(row?.requests).toBe((before?.requests ?? 0) + 1);
  const sent = (row?.sent ?? 0) - (before?.sent ?? 0);
  expect(sent).toBeGreaterThan(0);
  expect(sent).toBeLessThan(length);
});

test('two organizations never share a count', async () => {
  const other = await meter(`org|${otherOrgId}`, 'report');
  expect(other.rows).toEqual([]);
});

test('a migration is counted under the linked key that ran it', async () => {
  await migrateRepo(dev, owner, org, 'moved', [files(3, 5_000)]);
  const rows = (await settled(() => orgMeter())).rows.filter(
    (r) => r.group === 'migrate'
  );
  expect(rows.length).toBeGreaterThan(0);
  expect(
    rows.every((r) => r.who === `user:${aliceId}` && r.key === ownerDid)
  ).toBe(true);
  expect(rows.reduce((n, r) => n + r.received, 0)).toBeGreaterThan(15_000);
  const mine = (await userMeter(aliceId)).rows;
  expect(mine.some((r) => r.group === 'migrate' && r.key === ownerDid)).toBe(
    true
  );
  // Resolving the organization and getting a credential are machine
  // requests, by the same key.
  expect(
    (await orgMeter()).rows.some(
      (r) => r.group === 'machine' && r.key === ownerDid
    )
  ).toBe(true);
});

test('over the transfer limit, a step is refused and status and rollback are not', async () => {
  await setUserLimit(aliceId, 1);
  const migration = await migrationOf(owner, org, 'moved');
  const refused = (await migration.missing().catch((e: unknown) => e)) as {
    status?: number;
    code?: string;
  };
  expect([refused.status, refused.code]).toEqual([429, 'user_transfer_limit']);
  expect((await migration.status())?.state).toBe('cutover');
  expect((await migration.rollback())?.state).toBe('rolled_back');
});

test('a request with a forged proof is counted against nobody', async () => {
  // Alice's credential, with a proof signed by a key that is not hers.
  const send = await forgedStepIn(
    dev,
    owner,
    Identity.create(),
    org,
    'moved',
    'status'
  );
  const before = await settled(() => orgMeter());
  const res = await send();
  expect(res.status).toBe(403);
  expect(await res.json()).toMatchObject({ error: 'bad_proof' });
  const after = await settled(async () => {
    const report = await orgMeter();
    return rowsOf(report, 'none', 'migrate').requests ===
      rowsOf(before, 'none', 'migrate').requests
      ? undefined
      : report;
  });
  expect(rowsOf(after, 'none', 'migrate').requests).toBe(
    rowsOf(before, 'none', 'migrate').requests + 1
  );
  expect(after.used).toBe(before.used);
});

test('a settings page is counted and never refused', async () => {
  await setLimit(org, { transfer: 1 });
  const before = await settled(() =>
    rowOf(orgMeter(), `user:${aliceId}`, 'manage')
  );
  const res = await alice.fetch(`/${org}/settings/members`);
  expect(res.status).toBe(200);
  await res.arrayBuffer();
  const row = await settled(async () => {
    const found = await rowOf(orgMeter(), `user:${aliceId}`, 'manage');
    return found?.requests === before?.requests ? undefined : found;
  });
  expect(row?.requests).toBe((before?.requests ?? 0) + 1);
});

test('a page over a limit says so instead of the shared 404', async () => {
  // The organization's limit is still 1 byte, and it is checked first.
  const res = await alice.fetch(`/${org}/app/tree/small.txt`);
  expect(res.status).toBe(307);
  const location = res.headers.get('location') ?? '';
  expect(location).toContain('/limit?');
  const search = new URL(location, dev.base).searchParams;
  expect(search.get('which')).toBe('organization');
  expect(search.get('org')).toBe(org);
  expect(Number(search.get('retry'))).toBeGreaterThan(0);
  const page = await alice.fetch(location);
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('has reached its transfer limit');
});
