import type { Scope } from '@thaddeus.run/authority';
import { Identity, ready } from '@thaddeus.run/identity';
import { encodeRecord } from '@thaddeus.run/store';
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';

import {
  base64url,
  HubClient,
  type HubTarget,
} from '../../../packages/cli/src/hub-client';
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
import { call } from './support/trusted';
import {
  meter as meterIn,
  rowsOf,
  setLimit,
  settled,
  setUserLimit,
  type TransferReport,
} from './support/usage';

// Who pays for a signed migration step. A credential token is not a secret:
// it does nothing without its holder's key. So a step is charged to the
// user behind the key only once the caller has shown it holds that key, and
// a request that has not is recorded under `none`, checked against no limit.
// Alice is an admin of `org`; `owner` is her linked key, which holds every
// token here. A stranger's key signs the forged proofs.
setDefaultTimeout(60_000);

let dev: Dev;
let alice: CookieJar;
let owner: Identity;
let aliceId = '';
let orgId = '';
let service = '';
let target: HubTarget;
const org = `acme-${crypto.randomUUID().slice(0, 6)}`;

beforeAll(async () => {
  await ready();
  dev = await startDev();
  alice = await signInByMagicLink(dev.base, 'alice@hub.test');
  expect((await createOrg(alice, org)).status).toBe(201);
  owner = Identity.create();
  await linkKeyByHook(dev, 'alice@hub.test', owner.did);
  await migrateRepo(dev, owner, org, 'app', [{ 'a.txt': 'text\n' }]);
  aliceId = await userIdOf(dev, 'alice@hub.test');
  orgId = await tenantIdOf(dev, org);
  service = await call<string>(dev, orgId, 'did');
  target = { org, tenant: orgId, repo: 'app' };
}, 300_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

const orgMeter = () => meterIn(dev, `org|${orgId}`, 'report');
const userMeter = () => meterIn(dev, `user|${aliceId}`, 'report');

// A credential for Alice's key, as `thaddeus hub migrate` gets one; with
// `ttlMs`, one that lasts that long.
const tokenFor = (ttlMs?: number) =>
  new HubClient(dev.base, owner).issue(target, service, ttlMs);

/**
 * Sends one migration step of `app` with `token` and a proof signed by
 * `signer` over exactly this request, and answers the raw Response. With a
 * signer other than Alice's key the proof is forged; it still parses.
 */
async function sendStep(
  token: string,
  signer: Identity,
  step: string,
  scope: Scope,
  body: Uint8Array<ArrayBuffer> = new Uint8Array(),
  query: Record<string, string> = {}
): Promise<Response> {
  const { proof } = await new HubClient(dev.base, signer).prove(
    target,
    token,
    step,
    scope,
    body,
    query
  );
  const search = new URLSearchParams(query).toString();
  return fetch(
    `${dev.base}/api/trusted/${org}/app/migrate/${step}${search === '' ? '' : `?${search}`}`,
    {
      method: 'POST',
      headers: {
        'x-thaddeus-token': token,
        'x-thaddeus-proof': base64url(
          new TextEncoder().encode(JSON.stringify(proof))
        ),
      },
      body,
      keepalive: false,
    }
  );
}

// Alice's migrate rows in her organization's meter, and in her own.
const alicesMigrate = async () => ({
  org: rowsOf(await orgMeter(), `user:${aliceId}`, 'migrate'),
  own: rowsOf(await userMeter(), `org:${orgId}`, 'migrate'),
});

/**
 * Runs `send`, which makes `n` requests, and waits until all of them have
 * reached the organization's meter, under Alice or under `none`. Answers
 * the reports from before and after.
 */
async function counted(
  n: number,
  send: () => Promise<void>
): Promise<{ before: TransferReport; after: TransferReport }> {
  const total = (r: TransferReport) =>
    rowsOf(r, 'none', 'migrate').requests +
    rowsOf(r, `user:${aliceId}`, 'migrate').requests;
  const before = await settled(() => orgMeter());
  await send();
  const after = await settled(async () => {
    const report = await orgMeter();
    return total(report) === total(before) + n ? report : undefined;
  });
  return { before, after };
}

test("a token without its key spends nobody's transfer, whatever the Worker refuses", async () => {
  const token = await tokenFor();
  const stranger = Identity.create();
  // Not a store record: a megabyte of random bytes.
  const junk = crypto.getRandomValues(new Uint8Array(1024 * 1024));
  const mine = await settled(() => alicesMigrate());
  const { before, after } = await counted(4, async () => {
    const refusals = [
      await sendStep(token, stranger, 'open', 'edit', junk),
      await sendStep(token, stranger, 'cutover', 'integrate', junk),
      await sendStep(token, stranger, 'verify', 'read'),
      await sendStep(
        token,
        stranger,
        'patches',
        'edit',
        new Uint8Array(encodeRecord({})),
        { limit: '5' }
      ),
    ];
    for (const res of refusals) {
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'malformed' });
    }
  });
  expect(await alicesMigrate()).toEqual(mine);
  const none = rowsOf(after, 'none', 'migrate');
  const was = rowsOf(before, 'none', 'migrate');
  expect(none.requests).toBe(was.requests + 4);
  expect(none.received - was.received).toBeGreaterThanOrEqual(2 * junk.length);
  expect(after.used).toBe(before.used);
});

test('an expired token names no payer, even with a proof by its key', async () => {
  const expired = await tokenFor(1);
  await Bun.sleep(5);
  const junk = crypto.getRandomValues(new Uint8Array(256 * 1024));
  const mine = await settled(() => alicesMigrate());
  const { before, after } = await counted(2, async () => {
    const open = await sendStep(expired, owner, 'open', 'edit', junk);
    expect(open.status).toBe(400);
    await open.arrayBuffer();
    const status = await sendStep(expired, owner, 'status', 'read');
    expect(status.status).toBe(403);
    expect(await status.json()).toMatchObject({ error: 'expired' });
  });
  expect(await alicesMigrate()).toEqual(mine);
  expect(rowsOf(after, 'none', 'migrate').requests).toBe(
    rowsOf(before, 'none', 'migrate').requests + 2
  );
  expect(after.used).toBe(before.used);
});

test('a token without its key gets the same answer whether its holder is over a limit or not', async () => {
  const token = await tokenFor();
  const expired = await tokenFor(1);
  await Bun.sleep(5);
  // A forged proof on a limited step, and an expired token with a real one.
  const answers = async () => {
    const forged = await sendStep(token, Identity.create(), 'missing', 'edit');
    const late = await sendStep(expired, owner, 'missing', 'edit');
    return [forged.status, await forged.json(), late.status, await late.json()];
  };
  const under = await answers();
  expect(under[0]).toBe(403);
  expect(under[1]).toMatchObject({ error: 'bad_proof' });
  expect(under[2]).toBe(403);
  expect(under[3]).toMatchObject({ error: 'expired' });
  await setUserLimit(dev, aliceId, 1);
  try {
    expect(await answers()).toEqual(under);
    await setLimit(dev, org, { transfer: 1 });
    expect(await answers()).toEqual(under);
    // Alice's own key is still refused by her limit before anything else.
    const own = await sendStep(token, owner, 'missing', 'edit');
    expect(own.status).toBe(429);
    await own.arrayBuffer();
  } finally {
    await setUserLimit(dev, aliceId, null);
    await setLimit(dev, org, { transfer: null });
  }
});

test("a step signed by Alice's key is still charged to her", async () => {
  const token = await tokenFor();
  const mine = await settled(() => alicesMigrate());
  await counted(1, async () => {
    const res = await sendStep(token, owner, 'status', 'read');
    expect(res.status).toBe(200);
    await res.arrayBuffer();
  });
  // The two meters are written side by side, so her own may land after her
  // organization's: wait for both.
  const now = await settled(async () => {
    const seen = await alicesMigrate();
    return seen.own.requests === mine.own.requests + 1 ? seen : undefined;
  });
  expect(now.org.requests).toBe(mine.org.requests + 1);
  expect(now.own.requests).toBe(mine.own.requests + 1);
});

// The Worker cannot see a revocation, so a removed member's key still proves
// it holds its credential until the credential runs out. It must not be
// checked against the organization's limit: the 429 would tell someone who
// no longer belongs what the limit is and when it eases.
test("a removed member's key learns nothing of the organization's limit", async () => {
  await signInByMagicLink(dev.base, 'bob@hub.test');
  expect(
    // Every scope, as a migration's credential asks for.
    (
      await setMember(alice, org, 'bob@hub.test', [
        {
          repo: 'app',
          scopes: ['edit', 'execute', 'integrate', 'read', 'review'],
          paths: ['**'],
        },
      ])
    ).status
  ).toBe(204);
  const bobKey = Identity.create();
  await linkKeyByHook(dev, 'bob@hub.test', bobKey.did);
  const token = await new HubClient(dev.base, bobKey).issue(target, service);
  const bobId = await userIdOf(dev, 'bob@hub.test');
  const removed = await alice.json(
    `/api/orgs/${org}/members/${bobId}/remove`,
    {},
    { keepalive: false }
  );
  expect(removed.status).toBe(204);
  await setLimit(dev, org, { transfer: 1 });
  try {
    const before = await settled(() => orgMeter());
    const res = await sendStep(token, bobKey, 'finish', 'edit');
    const answer = await res.json<{ error?: string }>();
    expect(res.status).not.toBe(429);
    expect(answer.error).not.toBe('transfer_limit');
    const after = await settled(async () => {
      const report = await orgMeter();
      return rowsOf(report, 'none', 'migrate').requests ===
        rowsOf(before, 'none', 'migrate').requests + 1
        ? report
        : undefined;
    });
    expect(rowsOf(after, `user:${bobId}`, 'migrate').requests).toBe(0);
  } finally {
    await setLimit(dev, org, { transfer: null });
  }
});
