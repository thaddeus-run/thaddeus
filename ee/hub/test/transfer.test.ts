import { Identity, ready } from '@thaddeus.run/identity';
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { connect } from 'node:net';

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
  meter as meterIn,
  rowOf,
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

test('a user over their limit is refused with Retry-After, and others read on', async () => {
  await setUserLimit(bobId, 1);
  const res = await bob.fetch(`/api/tree/${org}/app`);
  expect(res.status).toBe(429);
  expect(await res.json()).toMatchObject({ error: 'user_transfer_limit' });
  expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
  const other = await alice.fetch(`/api/tree/${org}/app`);
  expect(other.status).toBe(200);
  await other.arrayBuffer();
});

test('an organization over its limit refuses members and still serves public reads', async () => {
  await setLimit(org, { transfer: 1 });
  const res = await alice.fetch(`/api/tree/${org}/app`);
  expect(res.status).toBe(429);
  expect(await res.json()).toMatchObject({ error: 'transfer_limit' });
  expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
  const visitor = await fetch(`${dev.base}/api/raw/${org}/pub/a.txt`);
  expect(visitor.status).toBe(200);
  await visitor.arrayBuffer();
  const outsider = await carol.fetch(`/api/raw/${org}/pub/a.txt`);
  expect(outsider.status).toBe(200);
  await outsider.arrayBuffer();
});

// Bun's fetch goes on reading a body after its reader cancels, and the raw
// route sends a file as one chunk, so this shows the request counted once.
// The next test closes the connection partway and checks the bytes.
test('a download the reader abandons is counted for what was sent', async () => {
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
