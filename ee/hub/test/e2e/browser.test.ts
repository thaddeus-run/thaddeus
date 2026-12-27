import { Identity, ready } from '@thaddeus.run/identity';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  type Browser,
  type BrowserContext,
  chromium,
  type Locator,
  type Page,
  type Request,
  type Route,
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

  async function setBobRead(read: boolean): Promise<void> {
    const grants = read
      ? [{ repo: 'app', scopes: ['read'], paths: ['src/**'] }]
      : [];
    const res = await alice.request.post(
      `${dev.base}/api/orgs/${org}/members`,
      {
        headers: { origin: dev.base },
        data: { email: 'bob@hub.test', admin: false, grants },
      }
    );
    expect(res.status()).toBe(204);
  }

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
    await setBobRead(true);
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

  test('THA-59: returning to private pages after revocation shows no cached repository data', async () => {
    async function clickAcrossRevocation(
      link: Locator,
      matches: (url: string) => boolean
    ): Promise<number> {
      let requests = 0;
      let firstHeld = (): void => undefined;
      const held = new Promise<void>((resolve) => {
        firstHeld = resolve;
      });
      let releaseFirst = (): void => undefined;
      const release = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let firstDone = (): void => undefined;
      const done = new Promise<void>((resolve) => {
        firstDone = resolve;
      });
      const handler = async (route: Route) => {
        const url = decodeURIComponent(route.request().url());
        if (!matches(url)) {
          await route.continue();
          return;
        }
        requests += 1;
        if (requests === 1) {
          try {
            const response = await route.fetch();
            firstHeld();
            await release;
            await route.fulfill({ response });
          } finally {
            firstDone();
          }
          return;
        }
        releaseFirst();
        await done;
        await route.continue();
      };
      await bob.route('**/_serverFn/**', handler);
      try {
        await link.click();
        await held;
        await setBobRead(false);
        await link.click();
        const timer = setTimeout(releaseFirst, 500);
        try {
          await bob
            .getByRole('heading', { name: 'Not found' })
            .waitFor({ timeout: 10000 });
        } finally {
          clearTimeout(timer);
        }
        return requests;
      } finally {
        releaseFirst();
        await bob.unroute('**/_serverFn/**', handler);
        await setBobRead(true);
      }
    }

    await open(bob, `/${org}/app/tree/`);
    await bob.locator('button[data-item-path="src/"]').waitFor();
    await bob.getByRole('link', { name: 'Repositories', exact: true }).click();
    await bob.getByRole('heading', { name: 'Repositories' }).waitFor();
    const link = bob.getByRole('link', { name: 'app', exact: true }).last();
    // A click can adopt a request started on hover with the old grant.
    const preloads: string[] = [];
    const record = (request: Request) => {
      if (request.url().includes('/_serverFn/')) preloads.push(request.url());
    };
    bob.on('request', record);
    await link.hover();
    await bob.waitForLoadState('networkidle');
    bob.off('request', record);
    expect(preloads).toEqual([]);
    // Hold the first authorized response, revoke Bob, then click again.
    // The second navigation must not adopt the in-flight response.
    expect(
      await clickAcrossRevocation(
        link,
        (url) => url.includes('app') && url.includes('path')
      )
    ).toBe(2);
    expect(await bob.locator('[data-item-path]').count()).toBe(0);

    await open(bob, `/${org}/app/tree/`);
    const changes = bob.getByRole('link', { name: 'Changes', exact: true });
    await changes.waitFor();
    expect(
      await clickAcrossRevocation(
        changes,
        (url) => url.includes('app') && !url.includes('path')
      )
    ).toBe(2);
    expect(await bob.getByRole('link', { name: 'version 1' }).count()).toBe(0);
    expect(
      await bob.getByRole('link', { name: 'app', exact: true }).count()
    ).toBe(0);
  }, 120_000);

  test('toggles public repository visibility for visitors and shuts them out when made private', async () => {
    const visitor = await (await browser.newContext()).newPage();
    try {
      const before = await visitor.goto(`${dev.base}/${org}/app/tree/src/a.ts`);
      expect(new URL(before?.url() ?? dev.base).pathname).toBe('/sign-in');
      const announcement = visitor.getByRole('link', { name: /What's new/ });
      const post = await announcement.getAttribute('href');
      expect(post).toBe('https://thaddeus.run/blog/thaddeus-0-15');

      await open(alice, `/${org}/app/settings`);
      await alice.getByRole('button', { name: 'Make public' }).click();
      await alice.getByTestId('public').waitFor();

      await open(visitor, `/${org}/app/tree/src/a.ts`);
      expect(await announcement.getAttribute('href')).toBe(post);
      await visitor
        .getByText('export const a = 2;')
        .first()
        .waitFor({ timeout: 60_000 });
      expect(
        await visitor.getByRole('link', { name: 'Settings' }).count()
      ).toBe(0);

      // The public page stays readable when Bob loses his member grant.
      // The next client navigation must drop both private links.
      await open(bob, `/${org}/app/tree/src/a.ts`);
      const workspace = bob.getByRole('link', { name: 'Workspaces' });
      const repo = bob
        .getByRole('navigation', { name: 'Acme' })
        .getByRole('link', { name: 'app' });
      await workspace.waitFor();
      await repo.waitFor();
      await setBobRead(false);
      await bob.getByRole('link', { name: 'Changes', exact: true }).click();
      await bob.waitForURL(`${dev.base}/${org}/app/changes`);
      await workspace.waitFor({ state: 'detached', timeout: 5000 });
      expect(await repo.count()).toBe(0);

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
