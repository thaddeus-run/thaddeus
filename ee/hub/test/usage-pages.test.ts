import { Identity, ready } from '@thaddeus.run/identity';
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from 'bun:test';

import { HubClient } from '../../../packages/cli/src/hub-client';
import { type CookieJar, signInByMagicLink } from './support/browser';
import { type Dev, startDev } from './support/dev';
import { createOrg, setMember, tenantIdOf, userIdOf } from './support/hub';
import { migrateRepo } from './support/migrate';
import { files, meter, migrationOf, settled, usage } from './support/usage';

// The two usage pages. Alice is an admin of `org` and moves in `app`, `gone`
// and `pub` with her linked key, then rolls `gone` back and makes `pub`
// public. Bob and Dave are members who may read `app`; Carol belongs to no
// organization and reads `pub`.
setDefaultTimeout(60_000);

let dev: Dev;
let alice: CookieJar;
let bob: CookieJar;
let carol: CookieJar;
let dave: CookieJar;
let aliceKey: Identity;
let orgId = '';
let aliceId = '';
let bobId = '';
let carolId = '';
let daveId = '';
const org = `acme-${crypto.randomUUID().slice(0, 6)}`;
const DAY = 86_400_000;

beforeAll(async () => {
  await ready();
  dev = await startDev();
  [alice, bob, carol, dave] = await Promise.all(
    ['alice', 'bob', 'carol', 'dave'].map((who) =>
      signInByMagicLink(dev.base, `${who}@hub.test`)
    )
  );
  expect((await createOrg(alice, org)).status).toBe(201);
  orgId = await tenantIdOf(dev, org);
  aliceId = await userIdOf(dev, 'alice@hub.test');
  bobId = await userIdOf(dev, 'bob@hub.test');
  carolId = await userIdOf(dev, 'carol@hub.test');
  daveId = await userIdOf(dev, 'dave@hub.test');
  aliceKey = Identity.create();
  const linked = await fetch(`${dev.base}/__test/link-key`, {
    method: 'POST',
    body: JSON.stringify({
      userId: aliceId,
      did: aliceKey.did,
      machine: 'alice-laptop',
    }),
  });
  expect(linked.status).toBe(200);
  for (const repo of ['app', 'gone', 'pub']) {
    await migrateRepo(dev, aliceKey, org, repo, [files(3, 2_000)]);
  }
  expect(
    (await (await migrationOf(dev, aliceKey, org, 'gone')).rollback()).state
  ).toBe('rolled_back');
  const read = [{ repo: 'app', scopes: ['read'], paths: ['**'] }];
  expect((await setMember(alice, org, 'bob@hub.test', read)).status).toBe(204);
  expect((await setMember(alice, org, 'dave@hub.test', read)).status).toBe(204);
  expect(
    (
      await alice.json(`/api/orgs/${org}/repos/pub/visibility`, {
        public: true,
      })
    ).status
  ).toBe(204);
  expect((await alice.fetch(`/api/raw/${org}/app/f0.txt`)).status).toBe(200);
  expect((await bob.fetch(`/api/tree/${org}/app`)).status).toBe(200);
  expect((await dave.fetch(`/api/tree/${org}/app`)).status).toBe(200);
  expect((await carol.fetch(`/api/tree/${org}/pub`)).status).toBe(200);
  await settled(() => meter(dev, `org|${orgId}`, 'report'));
}, 300_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

/**
 * One table cell: its text, its `title`, which holds exact bytes, whether
 * it is a row header (`th`), as a member's row starts and the rows of their
 * keys do not, and the name of its "?" button, which says what the row is.
 */
interface Cell {
  text: string;
  title: string | null;
  header: boolean;
  hint: string | null;
}

/**
 * The body rows of the table labelled `label` in a page, as cells, read
 * with Bun's HTMLRewriter the way a screen reader reaches them.
 */
async function tableRows(html: string, label: string): Promise<Cell[][]> {
  const rows: Cell[][] = [];
  let cell: Cell | undefined;
  const table = `table[aria-label="${label}"] tbody`;
  await new HTMLRewriter()
    .on(`${table} tr`, {
      element() {
        rows.push([]);
      },
    })
    .on(`${table} th, ${table} td`, {
      element(e) {
        cell = {
          text: '',
          title: e.getAttribute('title'),
          header: e.tagName === 'th',
          hint: null,
        };
        rows.at(-1)?.push(cell);
      },
      text(t) {
        if (cell !== undefined) cell.text += t.text;
      },
    })
    .on(`${table} button.hint`, {
      element(e) {
        if (cell !== undefined) cell.hint = e.getAttribute('aria-label');
      },
    })
    .transform(new Response(html))
    .text();
  return rows.map((r) => r.map((c) => ({ ...c, text: c.text.trim() })));
}

/** Each element with role="meter" in a page, by its attributes. */
async function meters(html: string): Promise<Record<string, string>[]> {
  const found: Record<string, string>[] = [];
  await new HTMLRewriter()
    .on('[role="meter"]', {
      element(e) {
        found.push(Object.fromEntries(e.attributes));
      },
    })
    .transform(new Response(html))
    .text();
  return found;
}

// A page as a signed-in browser loads it, after its status is checked.
async function page(jar: CookieJar, path: string): Promise<string> {
  const res = await jar.fetch(path);
  expect(res.status).toBe(200);
  return res.text();
}

// Every signed-in page carries the viewer's session from the _app layout,
// `me`, with the viewer's own user ID. That is not a usage loader's data, so
// a page is searched for IDs without it.
const withoutSession = (html: string): string =>
  html.replace(/me:\$R\[\d+\]=\{id:"[^"]*"/g, 'me:{');

// The exact bytes a cell's title holds, as `12345 bytes`.
const bytesOf = (cell: Cell | undefined): number =>
  Number.parseInt(cell?.title ?? '', 10);

describe("an organization's usage page", () => {
  test('an admin sees storage per repository', async () => {
    const html = await page(alice, `/${org}/settings/usage`);
    const stored = await usage(dev, orgId);
    const [storage] = await meters(html);
    expect(storage?.['aria-label']).toBe('Storage');
    expect(Number(storage?.['data-used'])).toBe(stored.bytes);
    expect(Number(storage?.['data-limit'])).toBe(5 * 1024 ** 3);
    const rows = await tableRows(html, 'Storage by repository');
    expect(rows.map((r) => r[0]?.text.split(/\s+/)[0]).sort()).toEqual(
      ['Organization', 'app', 'gone', 'pub'].sort()
    );
    const gone = rows.find((r) => r[0]?.text.startsWith('gone'));
    expect(gone?.[0]?.text).toContain('withdrawn');
    expect(rows.find((r) => r[0]?.text.startsWith('app'))?.[0]?.text).toBe(
      'app'
    );
    // A repository is named by its name; the organization's own records
    // say what they are.
    expect(rows.find((r) => r[0]?.text === 'app')?.[0]?.hint).toBeNull();
    expect(
      rows.find((r) => r[0]?.text === 'Organization records')?.[0]?.hint
    ).toContain('audit records and policy versions');
    expect(rows.reduce((n, r) => n + bytesOf(r[1]), 0)).toBe(stored.bytes);
    expect(rows.reduce((n, r) => n + Number(r[2]?.text), 0)).toBe(
      stored.records
    );
  });

  test('an admin sees transfer per member, their keys, and public reads', async () => {
    // The page reads the meter before its own request is added to it, so
    // the meter is read once earlier page loads have landed, then the page.
    const report = await settled(() => meter(dev, `org|${orgId}`, 'report'));
    const html = await page(alice, `/${org}/settings/usage`);
    const [, transfer] = await meters(html);
    expect(transfer?.['aria-label']).toBe('Transfer');
    expect(Number(transfer?.['data-used'])).toBe(report.used);
    expect(Number(transfer?.['data-limit'])).toBe(50 * 1024 ** 3);
    const rows = await tableRows(html, 'Transfer by member');
    const names = rows.map((r) => r[0]?.text);
    expect(names).toContain('alice@hub.test');
    expect(names).toContain('bob@hub.test');
    expect(names).toContain('dave@hub.test');
    expect(names).toContain('Public reads');
    // Alice's keys follow her row: the browser and her linked machine.
    const at = names.indexOf('alice@hub.test');
    const next = rows.findIndex((r, i) => i > at && r[0]?.header === true);
    const keys = rows
      .slice(at + 1, next === -1 ? rows.length : next)
      .map((r) => r[0]?.text);
    expect(rows[at]?.[0]?.header).toBe(true);
    expect(keys).toContain('browser');
    expect(keys).toContain('alice-laptop');
    // Each key says what it is: the browser, or a machine she linked.
    const hintOf = (name: string) =>
      rows.slice(at + 1).find((r) => r[0]?.text === name)?.[0]?.hint;
    expect(hintOf('browser')).toBe(
      'What browser is: What this member transferred while signed in to ThadHub in a browser.'
    );
    expect(hintOf('alice-laptop')).toStartWith(
      'What alice-laptop is: What the CLI or an agent transferred with the key this member linked'
    );
    expect(rows[at]?.[0]?.hint).toBeNull();
    // Public reads: what the meter holds for `public`, and no limit's.
    const pub = report.rows.filter((r) => r.who === 'public');
    const row = rows.find((r) => r[0]?.text === 'Public reads');
    expect(row?.[0]?.hint).toContain('They count against none of its limits.');
    expect(bytesOf(row?.[1])).toBe(pub.reduce((n, r) => n + r.received, 0));
    expect(bytesOf(row?.[2])).toBe(pub.reduce((n, r) => n + r.sent, 0));
    expect(bytesOf(row?.[2])).toBeGreaterThan(0);
  });

  // Nothing stops a member from giving two machines one label, or from
  // calling a machine "removed key". Each linked key is still its own row;
  // the label is only its name.
  test('two linked keys with the same label each have their own row', async () => {
    const link = async (machine: string) => {
      const key = Identity.create();
      const linked = await fetch(`${dev.base}/__test/link-key`, {
        method: 'POST',
        body: JSON.stringify({ userId: aliceId, did: key.did, machine }),
      });
      expect(linked.status).toBe(200);
      await new HubClient(dev.base, key).resolve(org);
    };
    await link('alice-laptop');
    await link('removed key');
    await link('removed key');
    await settled(() => meter(dev, `org|${orgId}`, 'report'));
    const rows = await tableRows(
      await page(alice, `/${org}/settings/usage`),
      'Transfer by member'
    );
    const names = rows.map((r) => r[0]?.text);
    const at = names.indexOf('alice@hub.test');
    const next = rows.findIndex((r, i) => i > at && r[0]?.header === true);
    const keys = rows
      .slice(at + 1, next === -1 ? rows.length : next)
      .map((r) => r[0]?.text);
    expect(keys.filter((k) => k === 'alice-laptop')).toHaveLength(2);
    expect(keys.filter((k) => k === 'removed key')).toHaveLength(2);
    // A machine called "removed key" is still a linked machine, and its
    // "?" says so: the page goes by what the key is, not by its name.
    const named = rows
      .slice(at + 1, next === -1 ? rows.length : next)
      .filter((r) => r[0]?.text === 'removed key');
    for (const r of named) {
      expect(r[0]?.hint).toStartWith(
        'What removed key is: What the CLI or an agent transferred'
      );
    }
  });

  test('it counts requests per route group and says since when', async () => {
    const html = await page(alice, `/${org}/settings/usage`);
    const rows = await tableRows(html, 'Requests by kind');
    expect(rows.map((r) => r[0]?.text)).toEqual([
      'Repository pages',
      'Raw files',
      'Migration steps',
      'Machine requests',
      'Settings',
    ]);
    for (const r of rows) {
      expect(r[0]?.hint).toStartWith(`What ${r[0]?.text} is: `);
    }
    const report = await meter(dev, `org|${orgId}`, 'report');
    const migrate = report.rows
      .filter((r) => r.group === 'migrate')
      .reduce((n, r) => n + r.requests, 0);
    expect(Number(rows[2]?.[1]?.text)).toBe(migrate);
    const since = new Date(report.since ?? 0).toISOString().slice(0, 10);
    expect(html).toContain(`Counted since ${since}`);
    expect(html).not.toContain('still being counted');
  });

  test('a member who is not an admin, and an outsider, get the 404 the other settings pages give', async () => {
    expect((await bob.fetch(`/${org}/settings/usage`)).status).toBe(404);
    expect((await carol.fetch(`/${org}/settings/usage`)).status).toBe(404);
    expect((await bob.fetch(`/${org}/settings/members`)).status).toBe(404);
    const visitor = await fetch(`${dev.base}/${org}/settings/usage`, {
      redirect: 'manual',
    });
    expect(visitor.headers.get('location')).toContain('/sign-in');
  });

  test('a removed member stays in the window as "removed member"', async () => {
    expect(
      (await alice.json(`/api/orgs/${org}/members/${bobId}/remove`, {})).ok
    ).toBe(true);
    const html = await page(alice, `/${org}/settings/usage`);
    const names = (await tableRows(html, 'Transfer by member')).map(
      (r) => r[0]?.text
    );
    expect(names).toContain('removed member');
    expect(names).not.toContain('bob@hub.test');
    expect(html).not.toContain('bob@hub.test');
  });

  test('the page, its loader data too, holds no user ID, key DID or tenant ID', async () => {
    const html = withoutSession(await page(alice, `/${org}/settings/usage`));
    // Alice's machine is named on it; its key is not.
    expect(html).toContain('alice-laptop');
    for (const id of [aliceId, bobId, carolId, daveId, aliceKey.did, orgId]) {
      expect(html).not.toContain(id);
    }
  });

  test('each meter says how much is left and, for transfer, what comes back at midnight', async () => {
    // A request 29 days ago, the last day still in the window.
    await meter(dev, `org|${orgId}`, 'testClock', -29 * DAY);
    await meter(dev, `org|${orgId}`, 'add', {
      who: `user:${daveId}`,
      key: 'web',
      group: 'read',
      received: 0,
      sent: 3 * 1024 ** 2,
    });
    await meter(dev, `org|${orgId}`, 'testClock', 0);
    const html = await page(alice, `/${org}/settings/usage`);
    const [storage, transfer] = await meters(html);
    for (const m of [storage, transfer]) {
      expect(m?.['aria-valuemin']).toBe('0');
      expect(m?.['aria-valuemax']).toBe('100');
      expect(Number(m?.['aria-valuenow'])).toBeGreaterThanOrEqual(99);
      expect(m?.['aria-valuetext']).toMatch(/^\d+% left, .+ of .+ used/);
    }
    expect(html).toMatch(/>\d+%<\/span>/);
    expect(html).toContain('3 MiB back in');
    expect(transfer?.['aria-valuetext']).toContain('3 MiB back in');
    expect(storage?.['aria-valuetext']).not.toContain('back in');
  });
});

describe("a user's usage page", () => {
  test('a user sees their own transfer against their limit, by organization and by key', async () => {
    const report = await settled(() => meter(dev, `user|${daveId}`, 'report'));
    const html = await page(dave, '/settings/usage');
    const [transfer] = await meters(html);
    expect(transfer?.['aria-label']).toBe('Transfer');
    expect(Number(transfer?.['data-used'])).toBe(report.used);
    expect(report.used).toBeGreaterThan(0);
    expect(Number(transfer?.['data-limit'])).toBe(25 * 1024 ** 3);
    const orgs = await tableRows(html, 'Transfer by organization');
    expect(orgs.map((r) => r[0]?.text)).toEqual([org]);
    expect(bytesOf(orgs[0]?.[2])).toBe(
      report.rows.reduce((n, r) => n + r.sent, 0)
    );
    const keys = await tableRows(html, 'Transfer by key');
    expect(keys.map((r) => r[0]?.text)).toEqual(['browser']);
    const since = new Date(report.since ?? 0).toISOString().slice(0, 10);
    expect(html).toContain(`Counted since ${since}`);
  });

  test('a linked machine is named by its label', async () => {
    const html = await page(alice, '/settings/usage');
    const rows = await tableRows(html, 'Transfer by key');
    const keys = rows.map((r) => r[0]?.text);
    expect(keys).toContain('browser');
    expect(keys).toContain('alice-laptop');
    const hintOf = (name: string) =>
      rows.find((r) => r[0]?.text === name)?.[0]?.hint;
    expect(hintOf('browser')).toBe(
      'What browser is: What you transferred while signed in to ThadHub in a browser.'
    );
    expect(hintOf('alice-laptop')).toStartWith(
      'What alice-laptop is: What the CLI or an agent transferred with the key you linked'
    );
    // The key table's heading says what a key is.
    expect(html).toContain(
      'aria-label="What Key is: Where your transfer came from'
    );
  });

  test('an organization whose public repository they read is "another organization"', async () => {
    const html = await page(carol, '/settings/usage');
    const orgs = await tableRows(html, 'Transfer by organization');
    expect(orgs.map((r) => r[0]?.text)).toEqual(['another organization']);
    expect(orgs[0]?.[0]?.hint).toContain('you are not a member of');
    expect(bytesOf(orgs[0]?.[2])).toBeGreaterThan(0);
    expect(html).not.toContain(org);
  });

  test('an organization they have left is "another organization"', async () => {
    // Bob was removed from `org` on the organization's page above.
    const html = await page(bob, '/settings/usage');
    const orgs = await tableRows(html, 'Transfer by organization');
    expect(orgs.map((r) => r[0]?.text)).toEqual(['another organization']);
    expect(html).not.toContain(org);
  });

  test('the page, its loader data too, holds no tenant ID, user ID or key DID', async () => {
    const html = withoutSession(await page(alice, '/settings/usage'));
    expect(html).toContain('alice-laptop');
    for (const id of [orgId, aliceId, aliceKey.did]) {
      expect(html).not.toContain(id);
    }
  });

  test("nobody else's numbers are on it", async () => {
    const html = await page(dave, '/settings/usage');
    expect(html).not.toContain('alice@hub.test');
    expect(html).not.toContain('alice-laptop');
    expect(html).not.toContain('Public reads');
    expect(await meters(html)).toHaveLength(1);
  });

  test('the meter says what comes back at midnight', async () => {
    await meter(dev, `user|${daveId}`, 'testClock', -29 * DAY);
    await meter(dev, `user|${daveId}`, 'add', {
      who: `org:${orgId}`,
      key: 'web',
      group: 'read',
      received: 0,
      sent: 2 * 1024 ** 2,
    });
    await meter(dev, `user|${daveId}`, 'testClock', 0);
    const html = await page(dave, '/settings/usage');
    const [transfer] = await meters(html);
    expect(transfer?.['aria-valuetext']).toContain('2 MiB back in');
    expect(html).toContain('2 MiB back in');
  });

  test('a visitor is sent to sign in', async () => {
    const res = await fetch(`${dev.base}/settings/usage`, {
      redirect: 'manual',
    });
    expect(res.headers.get('location')).toContain('/sign-in');
  });

  test('the rail links to it once on every signed-in page, and the limit page too', async () => {
    const links = (html: string) =>
      html.split('href="/settings/usage"').length - 1;
    // The user's own places are the rail's first <nav>.
    const rail = (html: string) =>
      /<nav aria-label="ThadHub"[^>]*>.*?<\/nav>/s.exec(html)?.[0] ?? '';
    for (const path of ['/settings/keys', '/settings/sessions']) {
      const html = await page(dave, path);
      expect(links(rail(html))).toBe(1);
      expect(links(html)).toBe(1);
    }
    // The limit page has its own link besides the rail's.
    const limit = await page(dave, '/limit?which=user&retry=3600');
    expect(links(limit)).toBe(2);
    expect(limit).toContain('See your usage');
  });

  test('after a rename, a member sees the new handle and an outsider neither', async () => {
    const renamed = `renamed-${crypto.randomUUID().slice(0, 6)}`;
    const res = await alice.json(`/api/orgs/${org}/rename`, {
      handle: renamed,
    });
    expect(res.ok).toBe(true);
    const member = await page(dave, '/settings/usage');
    expect(
      (await tableRows(member, 'Transfer by organization')).map(
        (r) => r[0]?.text
      )
    ).toEqual([renamed]);
    expect(member).not.toContain(orgId);
    const outsider = withoutSession(await page(carol, '/settings/usage'));
    expect(
      (await tableRows(outsider, 'Transfer by organization')).map(
        (r) => r[0]?.text
      )
    ).toEqual(['another organization']);
    for (const text of [org, renamed, orgId, carolId]) {
      expect(outsider).not.toContain(text);
    }
  });
});
