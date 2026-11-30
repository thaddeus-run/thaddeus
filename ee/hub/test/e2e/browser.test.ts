import { Identity, ready } from '@thaddeus.run/identity';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import {
  type Browser,
  type BrowserContext,
  chromium,
  type Page,
} from 'playwright';

import { lastEmail } from '../support/browser';
import { type Dev, startDev } from '../support/dev';
import { linkKeyByHook } from '../support/hub';
import { migrateRepo } from '../support/migrate';

// The real user path in a real Chromium: sign in by magic link, create an
// organization in the dashboard, open a file and a change that Pierre's
// components render, and see the 404 page for a path outside a grant.
let dev: Dev;
let browser: Browser;
const org = `acme-${crypto.randomUUID().slice(0, 6)}`;
const shots = join(import.meta.dir, '../../.alchemy/test-logs');

// Opens a page and waits until React has hydrated it.
async function open(page: Page, path: string): Promise<void> {
  await page.goto(`${dev.base}${path}`);
  await page.waitForSelector('html[data-hydrated]', { timeout: 120_000 });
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
  await page.getByRole('heading', { name: 'Organizations' }).waitFor();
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

  test('a user signs in by magic link and creates an organization', async () => {
    alice = await signIn(await browser.newContext(), 'alice@hub.test');
    await alice.getByRole('link', { name: 'New organization' }).click();
    await alice.getByLabel(/Handle/).waitFor();
    await alice.getByLabel(/Handle/).fill(org);
    await alice.getByLabel('Name').fill('Acme');
    await alice.getByRole('button', { name: 'Create' }).click();
    await alice.getByText(org, { exact: true }).waitFor();
    await alice.screenshot({ path: join(shots, 'browser-home.png') });
  }, 120_000);

  test('case 9: a migrated repository opens a file and a change', async () => {
    const key = Identity.create();
    await linkKeyByHook(dev, 'alice@hub.test', key.did);
    await migrateRepo(dev, key, org, 'app', [
      {
        'src/a.ts': 'export const a = 1;\n',
        'secret/key.txt': 'k1\n',
        // Over the 256 KiB a page carries, so the browser fetches it raw.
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
    await alice.screenshot({ path: join(shots, 'browser-file.png') });
    await open(alice, `/${org}/app/changes/2`);
    await alice
      .getByText('export const c = 2;')
      .first()
      .waitFor({ timeout: 60_000 });
    expect(await alice.getByText('2 files changed').count()).toBe(1);
    await alice.screenshot({ path: join(shots, 'browser-change.png') });
  }, 240_000);

  test('case 1: a member reads inside their grant and gets the 404 page outside it', async () => {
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
    await bob.screenshot({ path: join(shots, 'browser-404.png') });
  }, 240_000);

  test('saving a blank path field is refused, and the grant stays as it was', async () => {
    await open(alice, `/${org}/settings/members`);
    const row = alice.locator('li', { hasText: 'bob@hub.test' });
    const paths = row.getByLabel('paths in app');
    expect(await paths.inputValue()).toBe('src/**');
    await paths.fill('');
    await paths.blur();
    await row.getByRole('button', { name: 'Save' }).click();
    await alice
      .getByText('a grant needs at least one path pattern')
      .waitFor({ timeout: 30_000 });
    await alice.screenshot({ path: join(shots, 'browser-blank-paths.png') });
    const res = await alice.request.get(`${dev.base}/api/orgs/${org}/members`);
    const { members } = (await res.json()) as {
      members: {
        email: string;
        grants: { repo: string; scopes: string[]; paths: string[] }[];
      }[];
    };
    expect(members.find((m) => m.email === 'bob@hub.test')?.grants).toEqual([
      { repo: 'app', scopes: ['read'], paths: ['src/**'] },
    ]);
  }, 120_000);
  test('a path with spaces stays one pattern, one per line', async () => {
    await open(alice, `/${org}/settings/members`);
    const row = alice.locator('li', { hasText: 'bob@hub.test' });
    const paths = row.getByLabel('paths in app');
    await paths.fill('docs/release notes.md\nsrc/**');
    await paths.blur();
    await row.getByRole('button', { name: 'Save' }).click();
    const grantsOfBob = async () => {
      const res = await alice.request.get(
        `${dev.base}/api/orgs/${org}/members`
      );
      const { members } = (await res.json()) as {
        members: { email: string; grants: { paths: string[] }[] }[];
      };
      return members.find((m) => m.email === 'bob@hub.test')?.grants[0]?.paths;
    };
    let saved = await grantsOfBob();
    for (let i = 0; i < 50 && saved?.length === 1; i++) {
      await Bun.sleep(100);
      saved = await grantsOfBob();
    }
    expect(saved).toEqual(['docs/release notes.md', 'src/**']);
  }, 120_000);

  test('a file that failed to load does not hide the next one', async () => {
    const big = '**/api/raw/**/src/big.txt';
    await alice.route(big, (route) => route.abort());
    try {
      await open(alice, `/${org}/app/tree/src/big.txt`);
      await alice
        .getByText('The file could not be loaded.')
        .waitFor({ timeout: 60_000 });
      await alice.locator('button[data-item-path="src/a.ts"]').click();
      await alice
        .getByText('export const a = 2;')
        .first()
        .waitFor({ timeout: 30_000 });
    } finally {
      await alice.unroute(big);
    }
  }, 120_000);

  test('a large change shows 50 files first and the rest on request', async () => {
    const key = Identity.create();
    await linkKeyByHook(dev, 'alice@hub.test', key.did);
    const files = (n: number) =>
      Object.fromEntries(
        Array.from({ length: 60 }, (_, i) => [
          `lib/f${String(i).padStart(2, '0')}.ts`,
          `export const v = ${n};\n`,
        ])
      );
    await migrateRepo(dev, key, org, 'many', [files(1), files(2)]);
    await open(alice, `/${org}/many/changes/2`);
    await alice.getByText('showing 50 of 60').waitFor({ timeout: 60_000 });
    await alice.getByRole('button', { name: 'Show the next 10' }).click();
    await alice.getByText('showing 50 of 60').waitFor({ state: 'detached' });
    expect(
      await alice.getByRole('button', { name: /Show the next/ }).count()
    ).toBe(0);
    await alice.screenshot({ path: join(shots, 'browser-change-more.png') });
  }, 240_000);
});
