import { Identity, ready } from '@thaddeus.run/identity';
import { decodeRecord, encodeRecord } from '@thaddeus.run/store';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { type Browser, chromium, type Page } from 'playwright';

import type { WhyPage } from '../src/server/why';
import {
  CookieJar,
  requestMagicLink,
  signInByMagicLink,
} from './support/browser';
import type { Dev } from './support/dev';
import { createOrg, linkKeyByHook, setMember, tenantIdOf } from './support/hub';
import { migrateFrom, migrateRepo } from './support/migrate';
import { startProd } from './support/prod';
import { sourceAuthor } from './support/source';
import { evict } from './support/trusted';

// The why page and /api/why against the production build in workerd: a
// repository moved in from a keyless server whose pushes carried signed
// "why" claims, read by its admin, by a member whose grant covers src/ only,
// by a member of another organization and by a visitor.
//
//   1. Alice adds src/a.ts, secret/key.txt and README.md: "start the app",
//      task THA-1.
//   2. An agent signs "rotate the key and bump a" over src/a.ts and
//      secret/key.txt as agent:fixer@1.
//   3. Alice changes README.md with no why.
//   4. Alice changes secret/key.txt: "secret rotation note".
//   5. Alice adds 205 files under many/: "add many files", one page and a
//      bit of operations.

let dev: Dev;
let alice: CookieJar;
let bob: CookieJar;
let carol: CookieJar;
let aliceKey: Identity;
let agentKey: Identity;
// Carol's linked machine, in her own organization only.
const carolKey = Identity.create();
let tenant = '';
const org = `acme-${crypto.randomUUID().slice(0, 6)}`;
const beta = `beta-${crypto.randomUUID().slice(0, 6)}`;
const NOT_FOUND = '{"error":"not_found"}';
const MANY = 205;

beforeAll(async () => {
  await ready();
  dev = await startProd();
  alice = await signInByMagicLink(dev.base, 'alice@hub.test');
  expect((await createOrg(alice, org)).status).toBe(201);
  aliceKey = Identity.create();
  agentKey = Identity.create();
  await linkKeyByHook(dev, 'alice@hub.test', aliceKey.did);
  const name = 'src/app';
  const { server, author } = await sourceAuthor(aliceKey, name, []);
  await author.publish(
    {
      'src/a.ts': 'export const a = 1;\n',
      'secret/key.txt': 'k1\n',
      'README.md': '# app\n',
    },
    'main',
    { intent: 'start the app', task: 'THA-1' }
  );
  await author.publish(
    { 'src/a.ts': 'export const a = 2;\n', 'secret/key.txt': 'k2\n' },
    'main',
    {
      intent: 'rotate the key and bump a',
      actorKind: 'agent:fixer@1',
      actor: agentKey,
    }
  );
  await author.publish({ 'README.md': '# app, again\n' });
  // Signed by Carol's key, which she links to ThadHub in her own
  // organization only.
  await author.publish({ 'secret/key.txt': 'k4\n' }, 'main', {
    intent: 'secret rotation note',
    actor: carolKey,
  });
  const many: Record<string, string> = {};
  for (let i = 0; i < MANY; i++) {
    many[`many/f${String(i).padStart(3, '0')}.txt`] = `${i}\n`;
  }
  await author.publish(many, 'main', { intent: 'add many files' });
  await migrateFrom(dev, aliceKey, org, 'app', server, name);
  tenant = await tenantIdOf(dev, org);
  expect(
    (
      await setMember(alice, org, 'bob@hub.test', [
        { repo: 'app', scopes: ['read'], paths: ['src/**'] },
      ])
    ).status
  ).toBe(204);
  bob = await signInByMagicLink(dev.base, 'bob@hub.test');
  // A second organization with its own repository, which Bob is not in.
  carol = await signInByMagicLink(dev.base, 'carol@hub.test');
  expect((await createOrg(carol, beta)).status).toBe(201);
  await linkKeyByHook(dev, 'carol@hub.test', carolKey.did);
  await migrateRepo(dev, carolKey, beta, 'app', [{ 'src/a.ts': 'beta\n' }]);
}, 400_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

const why = async (jar: CookieJar, version: string | number, query = '') => {
  const res = await jar.fetch(`/api/why/${org}/app/${version}${query}`);
  const body = await res.text();
  return {
    status: res.status,
    body,
    page: res.status === 200 ? (JSON.parse(body) as WhyPage) : null,
  };
};

// One backend operation inside the organization's tenant object.
const probe = async (body: Record<string, unknown>) => {
  const res = await fetch(`${dev.base}/__test/backend/${tenant}`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  const out = await res.json<{
    ok: boolean;
    result?: unknown;
    error?: string;
  }>();
  if (!out.ok) throw new Error(`probe ${String(body.op)}: ${out.error}`);
  return out.result;
};

// The stored keys of every evidence record of one kind, and of the why
// index, in the tenant object.
const keysUnder = async (part: string) =>
  ((await probe({ op: 'list', prefix: 'migrate/' })) as string[]).filter((k) =>
    k.includes(part)
  );

describe('/api/why', () => {
  test('the admin reads how ThadHub recorded a version and every claim on it', async () => {
    const { status, page } = await why(alice, 1);
    expect(status).toBe(200);
    if (page === null) throw new Error('no page');
    expect(page.version).toBe(1);
    // ThadHub's record was requested by Alice's linked machine during the
    // migration's cutover. It is her request, not her signature.
    expect(page.recorded.kind).toBe('human');
    expect(page.recorded.requestedBy).toEqual({
      did: aliceKey.did,
      role: 'machine',
      name: 'alice@hub.test',
      machine: 'test',
    });
    expect(page.recorded.onBehalfOf).toBeNull();
    expect(page.recorded.signedBy).toEqual([]);
    // The owner-signed record on the keyless server stands behind it.
    expect(page.source?.status).toBe('verified');
    expect(page.source?.version).toBe(1);
    expect(page.source?.owner.did).toBe(aliceKey.did);
    expect(page.operations.map((o) => o.path).sort()).toEqual([
      'README.md',
      'secret/key.txt',
      'src/a.ts',
    ]);
    for (const op of page.operations) {
      expect(op.status).toBe('verified');
      expect(op.removed).toBe(false);
      expect(op.author.did).toBe(aliceKey.did);
      expect(op.claims).toEqual([
        {
          status: 'verified',
          actor: {
            did: aliceKey.did,
            role: 'machine',
            name: 'alice@hub.test',
            machine: 'test',
          },
          actorKind: 'human',
          intent: 'start the app',
          reasoning: null,
          task: 'THA-1',
          prompt: false,
        },
      ]);
    }
    expect(page.total).toBe(3);
    expect(page.unexplained).toBe(0);
    expect(page.hidden).toBe(0);
  });

  test('a claim an agent signed names the agent, whose key ThadHub does not know', async () => {
    const { page } = await why(alice, 2);
    expect(page?.operations).toHaveLength(2);
    for (const op of page?.operations ?? []) {
      expect(op.author.did).toBe(aliceKey.did);
      expect(op.claims).toHaveLength(1);
      expect(op.claims[0]?.status).toBe('verified');
      expect(op.claims[0]?.actorKind).toBe('agent:fixer@1');
      expect(op.claims[0]?.actor).toEqual({
        did: agentKey.did,
        role: null,
        name: null,
        machine: null,
      });
    }
  });

  test("a key linked by someone outside the organization is not called a member's", async () => {
    // Carol linked the key that signed version 4's why, but she is not in
    // this organization: to it, hers is a key ThadHub does not know.
    const { page } = await why(alice, 4);
    expect(page?.operations[0]?.claims[0]?.actor).toEqual({
      did: carolKey.did,
      role: null,
      name: null,
      machine: null,
    });
    // The operation's author is Alice, a member, as before.
    expect(page?.operations[0]?.author.role).toBe('machine');
  });

  test('a version without a why lists nothing and counts what it added', async () => {
    const { page } = await why(alice, 3);
    expect(page?.operations).toEqual([]);
    expect(page?.total).toBe(0);
    expect(page?.unexplained).toBe(1);
    expect(page?.hidden).toBe(0);
    expect(page?.source?.status).toBe('verified');
  });

  test('a member reads only the claims on paths their grant covers', async () => {
    const one = await why(bob, 1);
    expect(one.status).toBe(200);
    expect(one.page?.operations.map((o) => o.path)).toEqual(['src/a.ts']);
    expect(one.page?.hidden).toBe(2);
    expect(one.body).not.toContain('secret/key.txt');
    expect(one.body).not.toContain('README.md');
    // A version that changed only a path outside the grant: its claim is
    // never sent, and only a count says something changed.
    const four = await why(bob, 4);
    expect(four.status).toBe(200);
    expect(four.page?.operations).toEqual([]);
    expect(four.page?.total).toBe(0);
    expect(four.page?.unexplained).toBe(0);
    expect(four.page?.hidden).toBe(1);
    expect(four.body).not.toContain('secret rotation note');
    expect(four.body).not.toContain('secret/');
    // Alice signed in by email link and has no name. Bob is a member but no
    // admin, so he sees her machine's role and key and not her email, which
    // only admins see.
    expect(four.page?.recorded.requestedBy).toEqual({
      did: aliceKey.did,
      role: 'machine',
      name: null,
      machine: null,
    });
    // The list of versions says the same and no more. Version 2's why is on
    // src/a.ts too, so Bob's list has it. Version 4's is only on a path
    // outside his grant, so its line carries none, and no line names that
    // path or the email only an admin sees.
    const list = await bob.fetch(`/${org}/app/changes`);
    expect(list.status).toBe(200);
    const lines = await list.text();
    expect(lines).toContain('rotate the key and bump a');
    expect(lines).not.toContain('secret rotation note');
    expect(lines).not.toContain('secret/');
    expect(lines).not.toContain('alice@hub.test');
    // The admin's list has that why.
    const all = await (await alice.fetch(`/${org}/app/changes`)).text();
    expect(all).toContain('secret rotation note');
  });

  test('anyone who may not read the repository gets the shared refusals', async () => {
    // A member of another organization, and a member with no grant on it.
    expect(await why(carol, 1)).toMatchObject({
      status: 404,
      body: NOT_FOUND,
    });
    expect(
      (await setMember(alice, org, 'dave@hub.test', [], false)).status
    ).toBe(204);
    const dave = await signInByMagicLink(dev.base, 'dave@hub.test');
    expect(await why(dave, 1)).toMatchObject({ status: 404, body: NOT_FOUND });
    // A visitor is asked to sign in, as for a repository that does not exist.
    const visitor = new CookieJar(dev.base);
    const asVisitor = await why(visitor, 1);
    expect(asVisitor.status).toBe(401);
    expect(asVisitor.body).not.toContain('start the app');
    const missing = await visitor.fetch(`/api/why/${org}/nope/1`);
    expect(missing.status).toBe(401);
    // Carol's own repository of the same name stays hers.
    expect((await carol.fetch(`/api/why/${beta}/app/1`)).status).toBe(200);
    expect((await alice.fetch(`/api/why/${beta}/app/1`)).status).toBe(404);
  });

  test('a version or page that does not exist is refused', async () => {
    for (const version of ['0', '7', 'abc', '01', '-1']) {
      expect(await why(alice, version)).toMatchObject({
        status: 404,
        body: NOT_FOUND,
      });
    }
    for (const from of ['-1', 'x', '1.5']) {
      expect((await why(alice, 1, `?from=${from}`)).status).toBe(400);
    }
  });

  test('more than a page of operations comes in pages', async () => {
    const first = await why(alice, 5);
    expect(first.page?.total).toBe(MANY);
    expect(first.page?.operations).toHaveLength(200);
    expect(first.page?.from).toBe(0);
    const rest = await why(alice, 5, '?from=200');
    expect(rest.page?.from).toBe(200);
    expect(rest.page?.operations).toHaveLength(MANY - 200);
    const paths = [
      ...(first.page?.operations ?? []),
      ...(rest.page?.operations ?? []),
    ].map((o) => o.path);
    expect(new Set(paths).size).toBe(MANY);
    expect((await why(alice, 5, `?from=${MANY}`)).page?.operations).toEqual([]);
  });
});

describe('a repository migrated before the why index', () => {
  test('gets the index on its first read, with the same answer', async () => {
    const before = await why(alice, 2);
    const index = await keysUnder('/why/');
    // One record per version 0 to 5, and the marker.
    expect(index).toHaveLength(7);
    for (const key of index) await probe({ op: 'delete', key });
    expect(await keysUnder('/why/')).toEqual([]);
    const after = await why(alice, 2);
    expect(after.page).toEqual(before.page);
    expect((await keysUnder('/why/')).sort()).toEqual(index.sort());
  });

  test('keeps its index when the tenant object restarts', async () => {
    const before = await why(alice, 2);
    const index = (await keysUnder('/why/')).sort();
    // Thrown away and built again from storage, as after Cloudflare evicts
    // an idle object or restarts it.
    await evict(dev, tenant);
    const after = await why(alice, 2);
    expect(after.page).toEqual(before.page);
    expect((await keysUnder('/why/')).sort()).toEqual(index);
  });
});

// Rewrites the intent of the stored claim on `path` at `version` in place,
// as tampering with the tenant object's storage would. Returns the genuine
// record so a test can put it back.
async function alterClaim(
  version: number,
  path: string,
  intent: string
): Promise<() => Promise<void>> {
  const op = (await why(alice, version)).page?.operations.find(
    (o) => o.path === path
  );
  if (op === undefined) throw new Error(`no operation on ${path}`);
  for (const key of await keysUnder('/evidence/provenance/')) {
    const got = (await probe({ op: 'get', key })) as { value: string };
    const bytes = Uint8Array.from(atob(got.value), (c) => c.charCodeAt(0));
    const stored = decodeRecord(bytes) as {
      record: { op: string; intent: string };
    };
    if (stored.record.op !== op.id) continue;
    const altered = encodeRecord({
      ...stored,
      record: { ...stored.record, intent },
    });
    await probe({
      op: 'put',
      key,
      value: btoa(String.fromCharCode(...altered)),
    });
    return async () => {
      await probe({ op: 'put', key, value: got.value });
    };
  }
  throw new Error(`no stored claim on ${op.id}`);
}

describe('a claim whose signature does not check out', () => {
  test('is shown with its text, marked unverified', async () => {
    const restore = await alterClaim(4, 'secret/key.txt', 'nothing to see');
    try {
      const { page } = await why(alice, 4);
      const claim = page?.operations[0]?.claims[0];
      expect(claim?.intent).toBe('nothing to see');
      expect(claim?.status).toBe('unverified');
      // The operation and the owner's record are untouched and still hold.
      expect(page?.operations[0]?.status).toBe('verified');
      expect(page?.source?.status).toBe('verified');
    } finally {
      await restore();
    }
    expect((await why(alice, 4)).page?.operations[0]?.claims[0]?.status).toBe(
      'verified'
    );
  });
});

describe('a public repository', () => {
  test('answers a visitor, naming no member', async () => {
    const res = await alice.json(`/api/orgs/${org}/repos/app/visibility`, {
      public: true,
    });
    expect(res.status).toBe(204);
    try {
      const visitor = new CookieJar(dev.base);
      const { status, page } = await why(visitor, 1);
      expect(status).toBe(200);
      expect(page?.operations).toHaveLength(3);
      // Roles only: no name and no machine label for someone outside.
      expect(page?.recorded.requestedBy).toEqual({
        did: aliceKey.did,
        role: 'machine',
        name: null,
        machine: null,
      });
      expect(page?.operations[0]?.claims[0]?.actor.name).toBeNull();
      // Carol is signed in but not a member: the same.
      expect((await why(carol, 1)).page?.recorded.requestedBy.name).toBeNull();
    } finally {
      expect(
        (
          await alice.json(`/api/orgs/${org}/repos/app/visibility`, {
            public: false,
          })
        ).status
      ).toBe(204);
    }
    expect((await why(new CookieJar(dev.base), 1)).status).toBe(401);
  });
});

describe('the why page in a browser', () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await chromium.launch();
  });

  afterAll(async () => {
    await browser?.close();
  });

  async function signedIn(email: string): Promise<Page> {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
    });
    const tab = await context.newPage();
    await tab.goto(await requestMagicLink(new CookieJar(dev.base), email));
    await tab.getByRole('heading', { name: 'Repositories' }).waitFor();
    return tab;
  }

  test('opens from the change page and says who asked, who signed and why', async () => {
    const tab = await signedIn('alice@hub.test');
    await tab.goto(`${dev.base}/${org}/app/changes/2`);
    await tab.waitForSelector('html[data-hydrated]', { timeout: 60_000 });
    await tab.getByRole('link', { name: 'Why', exact: true }).click();
    await tab.waitForURL(`${dev.base}/${org}/app/why/2`);
    const recorded = tab.getByTestId('recorded');
    await recorded.getByText('Recorded by ThadHub').waitFor();
    expect(await recorded.getByTestId('requested-by').innerText()).toContain(
      'alice@hub.test, machine test'
    );
    expect(await recorded.getByTestId('signed-by').innerText()).toBe(
      'Nobody. No person or agent signed this version.'
    );
    // Who asked is ThadHub's attribution, marked as such, never a signature.
    const asked = recorded.getByTestId('requested-by').locator('[data-trust]');
    expect(await asked.getAttribute('data-trust')).toBe('attributed');
    expect(await asked.innerText()).toBe('[attributed]');
    expect(
      await tab.getByTestId('source').locator('[data-trust]').innerText()
    ).toBe('[verified]');
    // The owner's mark opens a card that names the signer, who checked it,
    // the evidence and what is left to trust.
    await tab
      .getByRole('button', {
        name: '[verified] the owner’s signature: details',
      })
      .click();
    const card = tab.getByRole('dialog', {
      name: '[verified] the owner’s signature',
    });
    await card.waitFor();
    const facts = await card.innerText();
    for (const line of [
      'Signed by',
      'Checked by',
      'ThadHub, on its server, when it built this page',
      'Evidence',
      'The owner’s signature over the version',
      'You still trust',
      'The server the record came from could have held back newer records.',
    ]) {
      expect(facts).toContain(line);
    }
    await tab.keyboard.press('Escape');
    await card.waitFor({ state: 'hidden' });
    const claims = tab.getByTestId('claim');
    expect(await claims.count()).toBe(2);
    for (const claim of await claims.all()) {
      expect(await claim.getAttribute('data-trust')).toBe('verified');
      expect(await claim.getByTestId('intent').innerText()).toBe(
        'rotate the key and bump a'
      );
      const text = await claim.innerText();
      expect(text).toContain('[verified]');
      expect(text).toContain('agent:fixer@1');
      expect(text).toContain('a key ThadHub does not know');
    }
    await tab.context().close();
  }, 120_000);

  test('a member sees only their paths and a count of the rest', async () => {
    const tab = await signedIn('bob@hub.test');
    await tab.goto(`${dev.base}/${org}/app/why/1`);
    await tab.getByTestId('why').waitFor();
    const ops = tab.getByTestId('operation');
    expect(await ops.count()).toBe(1);
    expect(await ops.first().getAttribute('data-path')).toBe('src/a.ts');
    expect(await tab.getByTestId('why-hidden').innerText()).toBe(
      '2 operations on paths you cannot read are hidden.'
    );
    // The hidden operations are marked omitted: whether they verify is
    // unknown to Bob.
    expect(
      await tab
        .locator('[data-trust="omitted"]')
        .getByRole('button')
        .innerText()
    ).toBe('[omitted]');
    expect(await tab.content()).not.toContain('secret/key.txt');
    await tab.goto(`${dev.base}/${org}/app/why/4`);
    expect(await tab.getByTestId('why-empty').innerText()).toBe(
      'Nobody signed a why for this version.'
    );
    expect(await tab.getByTestId('why-hidden').innerText()).toBe(
      '1 operation on paths you cannot read is hidden.'
    );
    await tab.context().close();
  }, 120_000);

  test('a version with no why says so', async () => {
    const tab = await signedIn('alice@hub.test');
    await tab.goto(`${dev.base}/${org}/app/why/3`);
    expect(await tab.getByTestId('why-empty').innerText()).toBe(
      'Nobody signed a why for this version.'
    );
    expect(await tab.getByTestId('unexplained').innerText()).toBe(
      '1 other operation in this version carries no why.'
    );
    await tab.context().close();
  }, 120_000);

  test('an altered claim shows marked unverified', async () => {
    const restore = await alterClaim(4, 'secret/key.txt', 'nothing to see');
    try {
      const tab = await signedIn('alice@hub.test');
      await tab.goto(`${dev.base}/${org}/app/why/4`);
      const claim = tab.getByTestId('claim');
      await claim.waitFor();
      expect(await claim.getAttribute('data-trust')).toBe('unverified');
      expect(await claim.getByTestId('intent').innerText()).toBe(
        'nothing to see'
      );
      const text = await claim.innerText();
      expect(text).toContain('[unverified]');
      expect(text).toContain(
        'This signature does not check out. Nobody vouches for what this record says.'
      );
      await tab.context().close();
    } finally {
      await restore();
    }
  }, 120_000);

  test('a long list of versions asks about the lines past the first as the reader reaches them, and says when that fails', async () => {
    // Thirty versions in a short window. The newest eight lines come with
    // the page, the next eight are near enough to ask about at once, and the
    // last fourteen wait until the reader scrolls to them.
    await migrateRepo(
      dev,
      aliceKey,
      org,
      'long',
      Array.from({ length: 30 }, (_, i) => ({ 'count.txt': `${i}\n` }))
    );
    // Every request that asks about versions, and whether the hub answers.
    let asked = 0;
    let down = false;
    // A signed-in tab with a short window that counts those requests.
    const short = async (): Promise<Page> => {
      const tab = await signedIn('alice@hub.test');
      await tab.setViewportSize({ width: 1280, height: 420 });
      await tab.route(/\/_serverFn\/.*payload=/, async (route) => {
        if (!decodeURIComponent(route.request().url()).includes('versions')) {
          await route.continue();
          return;
        }
        asked += 1;
        if (down) await route.fulfill({ status: 500, body: 'down' });
        else await route.continue();
      });
      await tab.goto(`${dev.base}/${org}/long/changes`);
      await tab.waitForSelector('html[data-hydrated]', { timeout: 60_000 });
      return tab;
    };
    const line = (tab: Page, version: number) =>
      tab.getByRole('listitem').filter({
        has: tab.getByRole('link', { name: `version ${version}`, exact: true }),
      });
    const said = 'Nobody signed a why for this version.';

    const tab = await short();
    await line(tab, 30).getByText(said).waitFor();
    await line(tab, 15).getByText(said).waitFor({ timeout: 30_000 });
    expect(asked).toBe(1);
    expect(await line(tab, 1).getByText(said).count()).toBe(0);
    await tab
      .locator('.scroller')
      .evaluate((el) => el.scrollTo(0, el.scrollHeight));
    await line(tab, 1).getByText(said).waitFor({ timeout: 30_000 });
    await line(tab, 14).getByText(said).waitFor({ timeout: 30_000 });
    expect(asked).toBe(3);
    // Version 1 of the test repositories adds one file and one line.
    expect(await line(tab, 1).innerText()).toContain('+1');
    await tab.context().close();

    // The hub does not answer for the lines further down: they say so, the
    // lines the page came with stay, and trying again loads them. A fresh
    // tab, so the page opens at its top and asks about the second batch.
    down = true;
    const again = await short();
    await again
      .getByText('These lines could not be loaded.')
      .waitFor({ timeout: 30_000 });
    await line(again, 30).getByText(said).waitFor();
    expect(await line(again, 20).getByText(said).count()).toBe(0);
    down = false;
    await again.getByRole('button', { name: 'Try again' }).click();
    await line(again, 20).getByText(said).waitFor({ timeout: 30_000 });
    await again.context().close();
  }, 240_000);

  test('shows a loading note while the page data loads, then the page', async () => {
    const tab = await signedIn('alice@hub.test');
    await tab.goto(`${dev.base}/${org}/app/changes`);
    await tab.waitForSelector('html[data-hydrated]', { timeout: 60_000 });
    // The why page's data is held back, as a slow read would hold it. Of
    // the server functions, only a page's data carries a payload.
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    await tab.route(/\/_serverFn\/.*payload=/, async (route) => {
      await held;
      await route.continue();
    });
    await tab
      .getByRole('listitem')
      .filter({ hasText: 'version 1' })
      .getByRole('link', { name: 'Why' })
      .click();
    const loading = tab.getByTestId('why-loading');
    await loading
      .getByText('Loading why version 1 changed')
      .waitFor({ timeout: 10_000 });
    release();
    await tab.getByTestId('recorded').waitFor({ timeout: 30_000 });
    await loading.waitFor({ state: 'detached', timeout: 10_000 });
    await tab.context().close();
  }, 120_000);

  test('says when the page data cannot be read, and tries again', async () => {
    const tab = await signedIn('alice@hub.test');
    await tab.goto(`${dev.base}/${org}/app/changes`);
    await tab.waitForSelector('html[data-hydrated]', { timeout: 60_000 });
    let fail = true;
    await tab.route(/\/_serverFn\/.*payload=/, async (route) => {
      if (fail) await route.fulfill({ status: 500, body: 'down' });
      else await route.continue();
    });
    await tab
      .getByRole('listitem')
      .filter({ hasText: 'version 2' })
      .getByRole('link', { name: 'Why' })
      .click();
    const failed = tab.getByTestId('why-failed');
    await failed.waitFor({ timeout: 30_000 });
    expect(await failed.getByRole('alert').innerText()).toBe(
      'The records of this version could not be read.'
    );
    expect(await tab.getByTestId('claim').count()).toBe(0);
    fail = false;
    await failed.getByRole('button', { name: 'Try again' }).click();
    await tab.getByTestId('recorded').waitFor({ timeout: 30_000 });
    expect(await tab.getByTestId('claim').count()).toBe(2);
    await tab.context().close();
  }, 120_000);

  test('loads the operations past the first page on request', async () => {
    const tab = await signedIn('alice@hub.test');
    await tab.goto(`${dev.base}/${org}/app/why/5`);
    await tab.waitForSelector('html[data-hydrated]', { timeout: 60_000 });
    const ops = tab.getByTestId('operation');
    expect(await ops.count()).toBe(200);
    const more = tab.getByTestId('why-more');
    expect(await more.innerText()).toBe(`Show more (${MANY - 200} left)`);
    await more.click();
    await more.waitFor({ state: 'detached', timeout: 30_000 });
    expect(await ops.count()).toBe(MANY);
    await tab.context().close();
  }, 120_000);
});
