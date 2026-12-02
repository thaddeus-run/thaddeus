import { Identity, ready } from '@thaddeus.run/identity';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { type Browser, chromium, type Page } from 'playwright';

import { seededFirstLine } from '../src/trusted/seeded';
import {
  CookieJar,
  requestMagicLink,
  signInByMagicLink,
} from './support/browser';
import { codeViewIds, lineOnScreen } from './support/code-lines';
import type { Dev } from './support/dev';
import { createOrg, linkKeyByHook } from './support/hub';
import { migrateRepo } from './support/migrate';
import { startProd } from './support/prod';

// The change page on a change larger than the view holds at once, in
// Chromium against the production build. Version 2 of `wide` changes 200
// files; each one's stored patch is then replaced through the
// /__test/seed-patches hook with a rewrite of 2,000 lines a side, so the
// change holds about 800,000 patch lines in at least four parts: one file
// first, then up to 94 files a part.

let dev: Dev;
let alice: CookieJar;
let browser: Browser;
const org = `wide-${crypto.randomUUID().slice(0, 6)}`;
const SEED = 2_000;
const FILES = 200;
const paths = Array.from(
  { length: FILES },
  (_, i) => `w/f${String(i).padStart(3, '0')}.ts`
);
let parts: { start: number; count: number }[] = [];

// `n` numbered lines with line `changed` (1-based) edited.
function code(n: number, changed = 0): string {
  let out = '';
  for (let i = 1; i <= n; i++) {
    out +=
      i === changed
        ? `export const v${i} = -1;\n`
        : `export const v${i} = ${i};\n`;
  }
  return out;
}

// The first and the last new line of a seeded file, as the page shows them.
const escape = (text: string) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&');
const firstLine = (path: string) =>
  new RegExp(`^${escape(seededFirstLine(path, SEED))}`);
const lastLine = (path: string) =>
  new RegExp(
    `^${escape(`export const seed_${SEED - 1} = ${2 * SEED - 1}; // ${path}`)}`
  );

beforeAll(async () => {
  await ready();
  dev = await startProd();
  alice = await signInByMagicLink(dev.base, 'alice@hub.test');
  expect((await createOrg(alice, org)).status).toBe(201);
  const key = Identity.create();
  await linkKeyByHook(dev, 'alice@hub.test', key.did);
  await migrateRepo(dev, key, org, 'wide', [
    Object.fromEntries(paths.map((p) => [p, code(10)])),
    Object.fromEntries(paths.map((p, i) => [p, code(10, (i % 10) + 1)])),
  ]);
  for (let offset = 0; offset < FILES; ) {
    const res = await alice.fetch(
      `/__test/seed-patches/${org}?repo=wide&version=2&lines=${SEED}&offset=${offset}&limit=50`,
      { method: 'POST' }
    );
    const body = await res.json<{ value?: { seeded: number } }>();
    expect(res.status).toBe(200);
    offset += body.value?.seeded ?? FILES;
  }
  const res = await alice.fetch(`/api/changes/${org}/wide/2`);
  const data = await res.json<{
    files: { path: string }[];
    parts: { start: number; count: number }[];
  }>();
  expect(data.files.map((f) => f.path)).toEqual(paths);
  parts = data.parts;
  expect(parts.length).toBeGreaterThanOrEqual(4);
  expect(parts[0]).toEqual({ start: 0, count: 1 });
  browser = await chromium.launch();
}, 300_000);

afterAll(async () => {
  await browser?.close();
  await dev?.stop();
}, 30_000);

async function asAlice(): Promise<Page> {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const tab = await context.newPage();
  await tab.goto(
    await requestMagicLink(new CookieJar(dev.base), 'alice@hub.test')
  );
  await tab.getByRole('heading', { name: 'Organizations' }).waitFor();
  return tab;
}

// The id of the first or last item in the page's CodeView, and how far the
// scroller is from its top and from its end, read at once: files keep
// coming in while a part streams, so the end a wheel aims at is the one
// read with it.
const edges = (tab: Page) =>
  tab.getByTestId('change-scroller').evaluate((el) => {
    const items = (
      window as unknown as {
        __INSTANCE?: { items?: { item: { id: string } }[] };
      }
    ).__INSTANCE?.items;
    return {
      first: items?.[0]?.item.id ?? '',
      last: items?.at(-1)?.item.id ?? '',
      top: el.scrollTop,
      left: el.scrollHeight - el.scrollTop - el.clientHeight,
    };
  });

// Puts the mouse over the change's scroller.
async function hover(tab: Page): Promise<void> {
  const box = await tab.getByTestId('change-scroller').boundingBox();
  await tab.mouse.move(
    (box?.x ?? 0) + (box?.width ?? 0) / 2,
    (box?.y ?? 0) + 200
  );
}

// Wheels exactly to the end of what the scroller holds, and says which
// file was last there.
async function wheelToEnd(tab: Page): Promise<string> {
  await hover(tab);
  const { left, last } = await edges(tab);
  await tab.mouse.wheel(0, left);
  return last;
}

// What the page's CodeView holds, checked to be consecutive files of the
// change in order, so no file is there twice.
async function held(tab: Page): Promise<string[]> {
  const ids = await codeViewIds(tab);
  const first = paths.indexOf(ids[0] ?? '');
  if (ids.length > 0)
    expect(ids).toEqual(paths.slice(first, first + ids.length));
  // Within the budget: 300,000 lines and the files on screen, at 4,003
  // lines a file with its header.
  expect(ids.length).toBeLessThanOrEqual(76);
  return ids;
}

// Waits until the window holds files past `last`.
async function grows(tab: Page, last: string): Promise<string[]> {
  await tab.waitForFunction(
    (last) => {
      const items = (
        window as unknown as {
          __INSTANCE?: { items?: { item: { id: string } }[] };
        }
      ).__INSTANCE?.items;
      return items !== undefined && items.at(-1)?.item.id !== last;
    },
    last,
    { timeout: 60_000, polling: 100 }
  );
  return held(tab);
}

// The status line's words for the window.
const windowText = (tab: Page) =>
  tab.getByTestId('change-window').textContent();

// Wheels up exactly to the top of what the scroller holds, and says which
// file was first there.
async function wheelToTop(tab: Page): Promise<string> {
  await hover(tab);
  const { top, first } = await edges(tab);
  await tab.mouse.wheel(0, -top);
  return first;
}

describe('a change larger than the view', () => {
  test('a part that arrives while the reader is at the end is drawn without another scroll', async () => {
    const tab = await asAlice();
    // The second part is held until the reader is at the end of the first.
    let asked = false;
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    await tab.route('**/api/changes/**', async (route) => {
      if (new URL(route.request().url()).searchParams.get('part') === '1') {
        asked = true;
        await held;
      }
      await route.continue();
    });
    await tab.goto(`${dev.base}/${org}/wide/changes/2`);
    await lineOnScreen(tab, firstLine(paths[0] ?? ''), {
      highlighted: true,
      timeout: 60_000,
    });
    for (let i = 0; i < 600 && !asked; i++) await Bun.sleep(100);
    expect(asked).toBe(true);
    expect(await codeViewIds(tab)).toEqual([paths[0]]);
    await wheelToEnd(tab);
    // The end of what is shown is on screen, and the view has drawn it.
    await tab
      .getByText('Loading the rest of the change…')
      .waitFor({ timeout: 30_000 });
    await lineOnScreen(tab, lastLine(paths[0] ?? ''), { timeout: 30_000 });
    await Bun.sleep(1_000);
    release();
    // No wheel, no click: the next file is drawn, highlighted, as it
    // arrives.
    await lineOnScreen(tab, firstLine(paths[1] ?? ''), {
      highlighted: true,
      timeout: 15_000,
    });
    await tab.context().close();
  }, 180_000);

  test('scrolling to the end again and again reaches the last file with the window bounded', async () => {
    const tab = await asAlice();
    await tab.goto(`${dev.base}/${org}/wide/changes/2`);
    await lineOnScreen(tab, firstLine(paths[0] ?? ''), {
      highlighted: true,
      timeout: 60_000,
    });
    let dropped = false;
    for (let step = 0; step < 60; step++) {
      await held(tab);
      const last = await wheelToEnd(tab);
      if (last === paths.at(-1)) break;
      const after = await grows(tab, last);
      // The file that was last is still where the wheel put it: what the
      // window added below and dropped above did not move the screen.
      await lineOnScreen(tab, lastLine(last), { timeout: 10_000 });
      if (after[0] !== paths[0]) dropped = true;
    }
    expect(dropped).toBe(true);
    await wheelToEnd(tab);
    await lineOnScreen(tab, lastLine(paths.at(-1) ?? ''), {
      highlighted: true,
      timeout: 30_000,
    });
    const ids = await held(tab);
    expect(ids.at(-1)).toBe(paths.at(-1));
    expect(ids[0]).not.toBe(paths[0]);
    expect(await windowText(tab)).toBe(
      `files ${paths.indexOf(ids[0] ?? '') + 1} to 200 of 200`
    );
    await tab.context().close();
  }, 300_000);

  test('scrolling back to the top shows the first file again, every file once', async () => {
    const tab = await asAlice();
    await tab.goto(`${dev.base}/${org}/wide/changes/2`);
    await lineOnScreen(tab, firstLine(paths[0] ?? ''), {
      highlighted: true,
      timeout: 60_000,
    });
    // Down until the window has left the first files behind.
    for (let step = 0; step < 60; step++) {
      const before = await held(tab);
      if (before[0] !== paths[0] && before.length > 0) break;
      await grows(tab, await wheelToEnd(tab));
    }
    expect((await held(tab))[0]).not.toBe(paths[0]);
    // Then up, a wheel to the top of the window at a time.
    for (let step = 0; step < 60; step++) {
      await held(tab);
      const first = await wheelToTop(tab);
      if (first === paths[0]) break;
      await tab.waitForFunction(
        (first) =>
          (
            window as unknown as {
              __INSTANCE?: { items?: { item: { id: string } }[] };
            }
          ).__INSTANCE?.items?.[0]?.item.id !== first,
        first,
        { timeout: 60_000, polling: 100 }
      );
      // The file that was first is still on screen.
      await lineOnScreen(tab, firstLine(first), { timeout: 10_000 });
    }
    await wheelToTop(tab);
    await lineOnScreen(tab, firstLine(paths[0] ?? ''), {
      highlighted: true,
      timeout: 30_000,
    });
    expect((await held(tab))[0]).toBe(paths[0]);
    await tab.context().close();
  }, 300_000);

  test('pressing the button for the next part again and again keeps the window bounded and reaches the last file', async () => {
    const tab = await asAlice();
    await tab.goto(`${dev.base}/${org}/wide/changes/2`);
    await lineOnScreen(tab, firstLine(paths[0] ?? ''), {
      highlighted: true,
      timeout: 60_000,
    });
    // No wheel: only the button on the status line, from the top.
    const button = tab.getByRole('button', { name: 'Show the next part' });
    for (let press = 0; press < 40; press++) {
      const before = await held(tab);
      if (before.at(-1) === paths.at(-1)) break;
      await button.click({ timeout: 60_000 });
      await grows(tab, before.at(-1) ?? '');
    }
    const ids = await held(tab);
    expect(ids.at(-1)).toBe(paths.at(-1));
    expect(ids[0]).not.toBe(paths[0]);
    expect(await windowText(tab)).toBe(
      `files ${paths.indexOf(ids[0] ?? '') + 1} to 200 of 200`
    );
    await tab.context().close();
  }, 300_000);

  test('opening a file far outside the window from the tree shows it', async () => {
    const tab = await asAlice();
    await tab.goto(`${dev.base}/${org}/wide/changes/2`);
    await lineOnScreen(tab, firstLine(paths[0] ?? ''), {
      highlighted: true,
      timeout: 60_000,
    });
    const target = paths[190] ?? '';
    await tab.getByPlaceholder('Search').fill('f190.ts');
    await tab.locator(`button[data-item-path="${target}"]`).click();
    await lineOnScreen(tab, firstLine(target), {
      highlighted: true,
      timeout: 60_000,
    });
    // A window around the file, not every file up to it: the files of the
    // second part never came back.
    const ids = await held(tab);
    expect(ids).toContain(target);
    expect(ids).not.toContain(paths[1]);
    await tab.context().close();
  }, 180_000);
});
