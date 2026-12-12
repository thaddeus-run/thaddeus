import { Identity, ready } from '@thaddeus.run/identity';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  type Browser,
  type BrowserContext,
  chromium,
  type Locator,
  type Page,
} from 'playwright';

import { lastEmail } from '../support/browser';
import { type Dev, startDev } from '../support/dev';
import { linkKeyByHook } from '../support/hub';
import { migrateRepo } from '../support/migrate';

let dev: Dev;
let browser: Browser;
const org = `acme-${crypto.randomUUID().slice(0, 6)}`;

async function open(page: Page, path: string): Promise<void> {
  await page.goto(`${dev.base}${path}`);
  await page.waitForSelector('html[data-hydrated]', { timeout: 120_000 });
}

async function member(page: Page, email: string): Promise<Locator> {
  await page.getByRole('button', { name: email }).click();
  return page.getByRole('region', { name: email });
}

async function signIn(context: BrowserContext, email: string): Promise<Page> {
  const page = await context.newPage();
  await open(page, '/sign-in');
  await page.getByLabel('Email').fill(email);
  await page.getByRole('button', { name: 'Email me a sign-in link' }).click();
  await page
    .getByText(`If ${email} may sign in, a link is on its way.`)
    .waitFor();
  const link = (await lastEmail(dev.base, email))?.text.match(
    /https?:\/\/\S+/
  )?.[0];
  if (link === undefined) throw new Error(`no magic link for ${email}`);
  await page.goto(link);
  await page.waitForSelector('html[data-hydrated]', { timeout: 120_000 });
  await page.getByRole('heading', { name: 'Repositories' }).waitFor();
  return page;
}

beforeAll(async () => {
  await ready();
  dev = await startDev();
  browser = await chromium.launch();
}, 300_000);

afterAll(async () => {
  await browser?.close();
  await dev?.stop();
}, 60_000);

describe('in a browser', () => {
  let alice: Page;
  let bob: Page;

  test('signs in by magic link, creates org, and opens a migrated file and change', async () => {
    alice = await signIn(await browser.newContext(), 'alice@hub.test');
    await alice.getByRole('link', { name: 'New organization' }).click();
    await alice.getByLabel(/Handle/).fill(org);
    await alice.getByLabel('Name').fill('Acme');
    await alice.getByRole('button', { name: 'Create' }).click();
    await alice.getByText(org, { exact: true }).waitFor();

    const key = Identity.create();
    await linkKeyByHook(dev, 'alice@hub.test', key.did);
    await migrateRepo(dev, key, org, 'app', [
      {
        'src/a.ts': 'export const a = 1;\n',
        'secret/key.txt': 'k1\n',
        'src/big.txt': `${'x'.repeat(300 * 1024)}\n`,
      },
      {
        'src/a.ts': 'export const a = 2;\n',
        'src/c.ts': 'export const c = 2;\n',
      },
    ]);

    await open(alice, `/${org}/app/tree/src/a.ts`);
    await alice
      .getByText('export const a = 2;')
      .first()
      .waitFor({ timeout: 60_000 });
    await open(alice, `/${org}/app/tree/src/a.ts?at=1`);
    await alice
      .getByText('export const a = 1;')
      .first()
      .waitFor({ timeout: 60_000 });

    await open(alice, `/${org}/app/changes/2`);
    await alice
      .getByText('export const c = 2;')
      .first()
      .waitFor({ timeout: 60_000 });
    expect(await alice.getByText('2 files changed').count()).toBe(1);
  }, 240_000);

  test('enforces member grants and exclusions live in UI and shows 404 outside grant', async () => {
    const res = await alice.request.post(
      `${dev.base}/api/orgs/${org}/members`,
      {
        headers: { origin: dev.base, 'content-type': 'application/json' },
        data: {
          email: 'bob@hub.test',
          admin: false,
          grants: [{ repo: 'app', scopes: ['read'], paths: ['src/**'] }],
        },
      }
    );
    expect(res.status()).toBe(204);
    bob = await signIn(await browser.newContext(), 'bob@hub.test');

    await open(bob, `/${org}/app/tree/src/a.ts`);
    await bob
      .getByText('export const a = 2;')
      .first()
      .waitFor({ timeout: 60_000 });
    const forbidden = await bob.goto(
      `${dev.base}/${org}/app/tree/secret/key.txt`
    );
    expect(forbidden?.status()).toBe(404);
    await bob.getByRole('heading', { name: 'Not found' }).waitFor();
    expect(await bob.getByText('k1').count()).toBe(0);

    // Excluding src/a.ts in the members UI immediately blocks Bob from reading it.
    await open(alice, `/${org}/settings/members`);
    const row = await member(alice, 'bob@hub.test');
    const except = row.getByLabel('paths left out in app');
    await except.fill('src/a.ts');
    await except.blur();
    const saved = alice.waitForResponse(
      (r) =>
        r.url().endsWith(`/api/orgs/${org}/members`) &&
        r.request().method() === 'POST'
    );
    await row.getByRole('button', { name: 'Save' }).click();
    expect((await saved).status()).toBe(204);
    expect(
      (await bob.goto(`${dev.base}/${org}/app/tree/src/a.ts`))?.status()
    ).toBe(404);
  }, 240_000);

  test('toggles public repository visibility for visitors and shuts them out when made private', async () => {
    const visitor = await (await browser.newContext()).newPage();
    try {
      const before = await visitor.goto(`${dev.base}/${org}/app/tree/src/a.ts`);
      expect(new URL(before?.url() ?? dev.base).pathname).toBe('/sign-in');

      await open(alice, `/${org}/app/settings`);
      await alice.getByRole('button', { name: 'Make public' }).click();
      await alice.getByTestId('public').waitFor();

      await open(visitor, `/${org}/app/tree/src/a.ts`);
      await visitor
        .getByText('export const a = 2;')
        .first()
        .waitFor({ timeout: 60_000 });
      expect(
        await visitor.getByRole('link', { name: 'Settings' }).count()
      ).toBe(0);

      await alice.getByRole('button', { name: 'Make private' }).click();
      await alice
        .getByTestId('visibility')
        .getByText(/^Private\./)
        .waitFor();
      const after = await visitor.goto(`${dev.base}/${org}/app/tree/src/a.ts`);
      expect(new URL(after?.url() ?? dev.base).pathname).toBe('/sign-in');
    } finally {
      await visitor.context().close();
    }
  }, 240_000);

  test('renames org in UI and redirects stale client tab and old URLs', async () => {
    const renamed = `renamed-${crypto.randomUUID().slice(0, 6)}`;
    const stale = await alice.context().newPage();
    await open(stale, `/${org}/app/tree/`);
    await stale
      .locator('button[data-item-path="src/"]')
      .click({ timeout: 60_000 });
    await stale
      .locator('button[data-item-path="src/c.ts"]')
      .waitFor({ timeout: 60_000 });

    await open(alice, `/${org}/settings/general`);
    await alice.getByTestId('rename-handle').fill(renamed);
    await alice.getByTestId('rename-submit').click();
    await alice.waitForURL(`${dev.base}/${renamed}/settings/general`, {
      timeout: 60_000,
    });

    await open(alice, `/${org}/app/tree/src/a.ts`);
    expect(new URL(alice.url()).pathname).toBe(`/${renamed}/app/tree/src/a.ts`);

    await stale.locator('button[data-item-path="src/c.ts"]').click();
    await stale.waitForURL(`${dev.base}/${renamed}/app/tree/src/c.ts`, {
      timeout: 60_000,
    });
    await stale
      .getByText('export const c = 2;')
      .first()
      .waitFor({ timeout: 60_000 });
    await stale.close();
  }, 240_000);
});
