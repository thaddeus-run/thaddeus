import { Identity, ready } from '@thaddeus.run/identity';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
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

// Runs `wait`. When it fails, saves a screenshot and the page's HTML under
// the test log directory before failing, so a timeout shows whether the page
// was slow, failed or got the 404 page.
async function recorded(
  page: Page,
  name: string,
  wait: () => Promise<unknown>
): Promise<void> {
  try {
    await wait();
  } catch (error) {
    await page
      .screenshot({ path: join(shots, `${name}.png`) })
      .catch(() => undefined);
    await Bun.write(
      join(shots, `${name}.html`),
      await page.content().catch((e: unknown) => String(e))
    );
    throw error;
  }
}

// Opens one member on the members page, which shows one at a time, and
// returns their pane: the admin switch, the grants and Save.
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
    const row = await member(alice, 'bob@hub.test');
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
    const row = await member(alice, 'bob@hub.test');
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
  test('a grant unticked and ticked again shows each of its fields once', async () => {
    await open(alice, `/${org}/settings/members`);
    const row = await member(alice, 'bob@hub.test');
    const read = row.locator('label.chip', { hasText: /^read$/ }).first();
    const fields = () =>
      row
        .locator('textarea')
        .evaluateAll((all) =>
          all.map(
            (t) =>
              `${t.getAttribute('aria-label')}${(t as HTMLTextAreaElement).disabled ? ', off' : ''}`
          )
        );
    // Nothing here is saved. The page makes both fields new each time the
    // grant goes or comes back, and an old one must not stay beside the new.
    await read.click();
    expect(await fields()).toEqual([
      'paths in app, off',
      'paths left out in app, off',
    ]);
    await read.click();
    expect(await fields()).toEqual(['paths in app', 'paths left out in app']);
    expect(await row.getByLabel('paths in app').inputValue()).toBe('**');
    await read.click();
    await read.click();
    expect(await fields()).toEqual(['paths in app', 'paths left out in app']);
  }, 120_000);

  test('a file that failed to load does not hide the next one', async () => {
    // The page reads the file at the version it shows, so the address ends
    // in `?at=`.
    const big = '**/api/raw/**/src/big.txt?at=*';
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

  test('a large change shows its first part first and the rest as the reader scrolls', async () => {
    const key = Identity.create();
    await linkKeyByHook(dev, 'alice@hub.test', key.did);
    // Three files rewritten whole, each a patch of about 280 KB: the first
    // is past the first part's 256 KiB on its own, so the other two come in
    // the next part.
    const files = (n: number) =>
      Object.fromEntries(
        Array.from({ length: 3 }, (_, i) => [
          `lib/f${String(i).padStart(2, '0')}.ts`,
          Array.from(
            { length: 2_000 },
            (_, j) => `export const value${j} = ${n}; // ${'x'.repeat(40)}\n`
          ).join(''),
        ])
      );
    await migrateRepo(dev, key, org, 'many', [files(1), files(2)]);
    await open(alice, `/${org}/many/changes/2`);
    await alice.getByText('file 1 of 3').waitFor({ timeout: 60_000 });
    // No button asks for the rest: a wheel to the end of the first file
    // brings the other two.
    expect(await alice.getByRole('button', { name: /next/i }).count()).toBe(0);
    const scroller = alice.getByTestId('change-scroller');
    const box = await scroller.boundingBox();
    await alice.mouse.move(
      (box?.x ?? 0) + (box?.width ?? 0) / 2,
      (box?.y ?? 0) + 200
    );
    // The first file's 4,000 lines are laid out a moment after its name is
    // in the status line; until then there is nowhere to scroll to.
    const toEnd = () =>
      scroller.evaluate(
        (el) => el.scrollHeight - el.scrollTop - el.clientHeight
      );
    for (let i = 0; i < 300 && (await toEnd()) < 20_000; i++)
      await Bun.sleep(100);
    // The loading screen goes a frame after the first line is drawn, and a
    // wheel over it would not reach the change.
    await alice
      .getByTestId('change-loading')
      .waitFor({ state: 'detached', timeout: 30_000 });
    await alice.mouse.wheel(0, await toEnd());
    await alice
      .getByText('file 1 of 3')
      .waitFor({ state: 'detached', timeout: 60_000 });
    await alice.screenshot({ path: join(shots, 'browser-change-more.png') });
  }, 240_000);

  test('the file tree starts with its folders closed, except the ones that lead to the open file', async () => {
    await open(alice, `/${org}/app/tree/`);
    const src = alice.locator('button[data-item-path="src/"]');
    await src.waitFor({ timeout: 60_000 });
    expect(await src.getAttribute('aria-expanded')).toBe('false');
    expect(
      await alice.locator('button[data-item-path="secret/"]').count()
    ).toBe(1);
    expect(
      await alice.locator('button[data-item-path="src/a.ts"]').count()
    ).toBe(0);
    await alice.screenshot({ path: join(shots, 'browser-tree-closed.png') });
    await src.click();
    await alice.locator('button[data-item-path="src/a.ts"]').click();
    await alice
      .getByText('export const a = 2;')
      .first()
      .waitFor({ timeout: 30_000 });
    // Opened by its address, the file's own folder is open and the others
    // are not.
    await open(alice, `/${org}/app/tree/src/a.ts`);
    await alice
      .locator('button[data-item-path="src/"][aria-expanded="true"]')
      .waitFor({ timeout: 60_000 });
    expect(
      await alice.locator('button[data-item-path="src/a.ts"]').count()
    ).toBe(1);
    expect(
      await alice.locator('button[data-item-path="secret/key.txt"]').count()
    ).toBe(0);
    // A folder's address opens that folder.
    await open(alice, `/${org}/app/tree/secret`);
    await alice
      .locator('button[data-item-path="secret/key.txt"]')
      .waitFor({ timeout: 60_000 });
    expect(
      await alice.locator('button[data-item-path="src/a.ts"]').count()
    ).toBe(0);
  }, 180_000);

  test('the file page names its version, and a version link keeps showing that version', async () => {
    await open(alice, `/${org}/app/tree/src/a.ts`);
    const bar = alice.getByTestId('version');
    await bar.getByText('version 2', { exact: true }).waitFor();
    await bar.getByRole('link', { name: 'Link to this version' }).click();
    await alice.waitForURL(`**/${org}/app/tree/src/a.ts?at=2`);
    await alice
      .getByText('export const a = 2;')
      .first()
      .waitFor({ timeout: 30_000 });
    // Version 1 has the older text, says a newer one exists, and stays
    // pinned when another file is opened from the tree.
    await open(alice, `/${org}/app/tree/src/a.ts?at=1`);
    await alice
      .getByText('export const a = 1;')
      .first()
      .waitFor({ timeout: 60_000 });
    await bar.getByText('the latest is version 2').waitFor();
    expect(
      await alice.locator('button[data-item-path="src/c.ts"]').count()
    ).toBe(0);
    await alice.screenshot({ path: join(shots, 'browser-version.png') });
    await alice.locator('button[data-item-path="src/big.txt"]').click();
    await alice.waitForURL(`**/${org}/app/tree/src/big.txt?at=1`);
    // The address changes before the page shows the new file, and the link
    // below is built from the file shown.
    await alice
      .getByTestId('file')
      .getByText('src/big.txt', { exact: true })
      .waitFor({ timeout: 30_000 });
    await bar.getByRole('link', { name: 'Open the latest' }).click();
    await alice.waitForURL(`**/${org}/app/tree/src/big.txt`);
    await bar.getByText('version 2', { exact: true }).waitFor();
  }, 180_000);

  test('an admin leaves a path out of a grant, and the member loses it at once', async () => {
    const setExcept = async (text: string) => {
      await open(alice, `/${org}/settings/members`);
      const row = await member(alice, 'bob@hub.test');
      const except = row.getByLabel('paths left out in app');
      await except.fill(text);
      await except.blur();
      const saved = alice.waitForResponse(
        (r) =>
          r.url().endsWith(`/api/orgs/${org}/members`) &&
          r.request().method() === 'POST'
      );
      await row.getByRole('button', { name: 'Save' }).click();
      expect((await saved).status()).toBe(204);
    };
    const bobStatus = async () =>
      (await bob.goto(`${dev.base}/${org}/app/tree/src/a.ts`))?.status();
    expect(await bobStatus()).toBe(200);
    await setExcept('src/a.ts');
    await alice.screenshot({ path: join(shots, 'browser-except.png') });
    expect(await bobStatus()).toBe(404);
    await bob.getByRole('heading', { name: 'Not found' }).waitFor();
    // The rest of the grant still opens, and the tree does not name the file.
    await open(bob, `/${org}/app/tree/src/c.ts`);
    await bob
      .getByText('export const c = 2;')
      .first()
      .waitFor({ timeout: 60_000 });
    expect(await bob.locator('button[data-item-path="src/c.ts"]').count()).toBe(
      1
    );
    expect(await bob.locator('button[data-item-path="src/a.ts"]').count()).toBe(
      0
    );
    // The field shows what was saved, and clearing it gives the file back.
    await open(alice, `/${org}/settings/members`);
    expect(
      await (
        await member(alice, 'bob@hub.test')
      )
        .getByLabel('paths left out in app')
        .inputValue()
    ).toBe('src/a.ts');
    await setExcept('');
    expect(await bobStatus()).toBe(200);
  }, 240_000);

  test('an admin makes a repository public, a visitor reads it without signing in, and private again shuts them out', async () => {
    const visitor = await (await browser.newContext()).newPage();
    const before = await visitor.goto(`${dev.base}/${org}/app/tree/src/a.ts`);
    expect(new URL(before?.url() ?? dev.base).pathname).toBe('/sign-in');

    await open(alice, `/${org}/app/settings`);
    await alice
      .getByTestId('visibility')
      .getByText(/^Private\./)
      .waitFor();
    await alice.getByRole('button', { name: 'Make public' }).click();
    await alice
      .getByTestId('visibility')
      .getByText(/^Public\./)
      .waitFor();
    await alice.getByTestId('public').waitFor();
    await alice.screenshot({ path: join(shots, 'browser-public-setting.png') });

    await open(visitor, `/${org}/app/tree/src/a.ts`);
    await visitor
      .getByText('export const a = 2;')
      .first()
      .waitFor({ timeout: 60_000 });
    await visitor.getByRole('link', { name: 'Sign in' }).waitFor();
    await visitor.getByTestId('public').waitFor();
    expect(await visitor.getByRole('link', { name: 'Settings' }).count()).toBe(
      0
    );
    // A path outside any member's grant is public too.
    await visitor.locator('button[data-item-path="secret/"]').click();
    await visitor.locator('button[data-item-path="secret/key.txt"]').click();
    await visitor.getByText('k1').first().waitFor({ timeout: 30_000 });
    await visitor.screenshot({ path: join(shots, 'browser-visitor.png') });
    await visitor.getByRole('link', { name: 'Changes' }).click();
    await visitor.getByRole('link', { name: 'version 2' }).click();
    await visitor
      .getByText('export const c = 2;')
      .first()
      .waitFor({ timeout: 60_000 });

    await alice.getByRole('button', { name: 'Make private' }).click();
    await alice
      .getByTestId('visibility')
      .getByText(/^Private\./)
      .waitFor();
    const after = await visitor.goto(`${dev.base}/${org}/app/tree/src/a.ts`);
    expect(new URL(after?.url() ?? dev.base).pathname).toBe('/sign-in');
    await visitor.context().close();
  }, 240_000);

  // The rename comes last: every case above opens the organization under the
  // handle it was created with.
  test('a member who is not an admin gets the 404 page for the organization settings', async () => {
    const res = await bob.goto(`${dev.base}/${org}/settings/general`);
    expect(res?.status()).toBe(404);
    await bob.getByRole('heading', { name: 'Not found' }).waitFor();
    expect(await bob.getByTestId('rename-handle').count()).toBe(0);
  }, 120_000);

  test('a handle with an uppercase letter is not sent, on the settings page and the new organization page', async () => {
    // Every request that would create or rename an organization.
    const posts: string[] = [];
    const seePosts = (request: { method(): string; url(): string }) => {
      if (request.method() === 'POST' && request.url().includes('/api/orgs'))
        posts.push(request.url());
    };
    alice.on('request', seePosts);
    try {
      await open(alice, `/${org}/settings/general`);
      const handle = alice.getByTestId('rename-handle');
      await handle.fill('Upper');
      await alice.getByTestId('rename-submit').click();
      await Bun.sleep(1_000);
      expect(
        await handle.evaluate((e) => (e as HTMLInputElement).validity.valid)
      ).toBe(false);
      expect(posts).toEqual([]);
      expect(new URL(alice.url()).pathname).toBe(`/${org}/settings/general`);
      expect(await alice.getByText(org, { exact: true }).count()).toBe(1);

      await open(alice, '/new');
      await alice.getByLabel(/Handle/).fill('Upper');
      await alice.getByLabel('Name').fill('Upper');
      await alice.getByRole('button', { name: 'Create' }).click();
      await Bun.sleep(1_000);
      expect(
        await alice
          .getByLabel(/Handle/)
          .evaluate((e) => (e as HTMLInputElement).validity.valid)
      ).toBe(false);
      expect(posts).toEqual([]);
      expect(new URL(alice.url()).pathname).toBe('/new');
    } finally {
      alice.off('request', seePosts);
    }
  }, 120_000);

  test('an admin renames the organization, and its old addresses lead to the new one', async () => {
    const renamed = `renamed-${crypto.randomUUID().slice(0, 6)}`;
    const taken = `taken-${crypto.randomUUID().slice(0, 6)}`;
    const made = await bob.request.post(`${dev.base}/api/orgs`, {
      headers: { origin: dev.base, 'content-type': 'application/json' },
      data: { handle: taken, name: 'Taken' },
    });
    expect(made.status()).toBe(201);
    // A tab opened before the rename, whose links still name the old handle.
    // No file is open in it, so the file it opens later is the first it
    // shows.
    const stale = await alice.context().newPage();
    await open(stale, `/${org}/app/tree/`);
    // Folders start closed, so open the one the file is in.
    await stale
      .locator('button[data-item-path="src/"]')
      .click({ timeout: 60_000 });
    await stale
      .locator('button[data-item-path="src/c.ts"]')
      .waitFor({ timeout: 60_000 });

    // Alice belongs to this organization alone, so the home page has one
    // Manage link, the gear beside the organization's name. It opens the
    // organization's members, and the tabs there lead to its settings.
    await open(alice, '/');
    await alice.getByRole('link', { name: /^Manage / }).click();
    await alice.waitForURL(`${dev.base}/${org}/settings/members`);
    await alice.getByRole('link', { name: 'Settings', exact: true }).click();
    await alice.waitForURL(`${dev.base}/${org}/settings/general`);
    await alice
      .getByRole('heading', { name: 'Organization settings' })
      .waitFor();
    // The two settings pages link to each other.
    await alice.getByRole('link', { name: 'Members', exact: true }).click();
    await alice.waitForURL(`${dev.base}/${org}/settings/members`);
    await alice.getByRole('link', { name: 'Settings', exact: true }).click();
    await alice.waitForURL(`${dev.base}/${org}/settings/general`);

    // A handle another organization has is refused, and the page stays.
    await alice.getByTestId('rename-handle').fill(taken);
    await alice.getByTestId('rename-submit').click();
    await alice.getByTestId('rename-error').waitFor({ timeout: 30_000 });
    expect(await alice.getByTestId('rename-error').textContent()).toBe(
      `${taken} is taken`
    );
    expect(new URL(alice.url()).pathname).toBe(`/${org}/settings/general`);
    await alice.screenshot({ path: join(shots, 'browser-rename-taken.png') });

    await alice.getByTestId('rename-handle').fill(renamed);
    await alice.getByTestId('rename-submit').click();
    // Both waits load the page under the new handle, so they get as long as
    // the other loader waits here.
    await recorded(alice, 'browser-rename-url', () =>
      alice.waitForURL(`${dev.base}/${renamed}/settings/general`, {
        timeout: 60_000,
      })
    );
    await recorded(alice, 'browser-rename-handle', () =>
      alice.getByText(renamed, { exact: true }).waitFor({ timeout: 60_000 })
    );
    expect(await alice.getByTestId('rename-error').count()).toBe(0);
    await alice.screenshot({ path: join(shots, 'browser-renamed.png') });

    // A full page load of a file under the old handle.
    await open(alice, `/${org}/app/tree/src/a.ts`);
    expect(new URL(alice.url()).pathname).toBe(`/${renamed}/app/tree/src/a.ts`);
    await alice
      .getByText('export const a = 2;')
      .first()
      .waitFor({ timeout: 60_000 });

    // A client-side navigation from the stale tab to a file under the old
    // handle. The mark on the window shows the page never reloaded.
    await stale.evaluate(() => {
      (window as { stale?: boolean }).stale = true;
    });
    await stale.locator('button[data-item-path="src/c.ts"]').click();
    await stale.waitForURL(`${dev.base}/${renamed}/app/tree/src/c.ts`, {
      timeout: 60_000,
    });
    await stale
      .getByText('export const c = 2;')
      .first()
      .waitFor({ timeout: 60_000 });
    expect(
      await stale.evaluate(() => (window as { stale?: boolean }).stale)
    ).toBe(true);
    await stale.screenshot({ path: join(shots, 'browser-renamed-file.png') });
  }, 240_000);
});
