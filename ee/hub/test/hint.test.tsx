import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Browser, chromium, type Locator, type Page } from 'playwright';
import { renderToString } from 'react-dom/server';

import { HintTable } from './support/hint-gallery';

// The "?" of a usage table (src/components/hint.tsx) in Chromium, once React
// has hydrated it, with the hub's own `.hint` rules from styles.css. Its
// words cover the rows under it, so they must stay open while the pointer
// moves onto them and close on Escape (WCAG 1.4.13). None of this needs the
// Worker, so it runs without `alchemy dev`.

let browser: Browser;
// test/support/hint-view.tsx, bundled for the browser.
let bundle = '';
// The palette and the `.hint` rules, cut from styles.css as they ship.
let css = '';

beforeAll(async () => {
  browser = await chromium.launch();
  // Bundled by `bun build` in its own process: a second `Bun.build` in the
  // test process makes trust.test.tsx's own bundle fail with EISDIR on
  // React's files when the two files run in one `bun test`.
  const built = Bun.spawnSync([
    process.execPath,
    'build',
    join(import.meta.dir, 'support', 'hint-view.tsx'),
    '--target=browser',
    '--define',
    'process.env.NODE_ENV="development"',
  ]);
  if (built.exitCode !== 0) {
    throw new Error(`bundle failed: ${built.stderr.toString()}`);
  }
  bundle = built.stdout.toString();
  const styles = readFileSync(
    join(import.meta.dir, '..', 'src', 'styles.css'),
    'utf8'
  );
  const palette = /:root \{[^}]*\}/.exec(styles)?.[0];
  const start = styles.indexOf('.hint {');
  const end = styles.indexOf('/* The card a trust mark');
  if (palette === undefined || start === -1 || end === -1) {
    throw new Error('styles.css no longer has the palette or the .hint rules');
  }
  css = `${palette}\n${styles.slice(start, end)}`;
});

afterAll(async () => {
  await browser?.close();
});

// A page with the tables rendered on the server and hydrated, the "?" of
// the short name and the "?" of the long one.
async function hydrated(): Promise<{
  tab: Page;
  hint: Locator;
  far: Locator;
}> {
  const tab = await browser.newPage();
  await tab.setContent(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>hint</title><style>${css}</style></head><body><div id="root">${renderToString(<HintTable />)}</div></body></html>`
  );
  await tab.addScriptTag({ content: bundle });
  // Hydration is done once React has attached to every button.
  await tab.waitForFunction(() =>
    [...document.querySelectorAll('.hint')].every((b) =>
      Object.keys(b).some((k) => k.startsWith('__reactProps'))
    )
  );
  return {
    tab,
    hint: tab.locator('.hint').first(),
    far: tab.locator('.hint').nth(1),
  };
}

// Moves the pointer from the "?" of `hint` straight down into its words,
// which open under the cell, in ten steps with a pause at each, so no step
// is quick enough to outrun a closing delay. The words must stay open all
// the way.
async function slowlyInto(tab: Page, hint: Locator): Promise<void> {
  const button = await hint.boundingBox();
  const cell = await hint.locator('..').boundingBox();
  if (button === null || cell === null) throw new Error('not laid out');
  const x = button.x + 4;
  const from = button.y + 4;
  const to = cell.y + cell.height + 12;
  await tab.mouse.move(x, from);
  expect(await open(hint)).toBe(true);
  for (let i = 1; i <= 10; i++) {
    await tab.mouse.move(x, from + ((to - from) * i) / 10);
    await tab.waitForTimeout(150);
    expect(await open(hint)).toBe(true);
  }
}

// Whether the hint's words are showing.
const open = (hint: Locator): Promise<boolean> =>
  hint.evaluate((b) => getComputedStyle(b, '::after').visibility === 'visible');

describe('a usage hint', () => {
  test('its words stay open while the pointer moves slowly from the "?" onto them', async () => {
    const { tab, hint } = await hydrated();
    await slowlyInto(tab, hint);
    // And away from both, past the words, which then close.
    await tab.mouse.move(1000, 700);
    await tab.waitForTimeout(400);
    expect(await open(hint)).toBe(false);
    await tab.close();
  });

  test('a "?" after a long name in a wide cell keeps its words open on the way down too', async () => {
    const { tab, far } = await hydrated();
    // The "?" sits past where the words would open from the cell's edge.
    const button = await far.boundingBox();
    const cell = await far.locator('..').boundingBox();
    if (button === null || cell === null) throw new Error('not laid out');
    expect(button.x - cell.x).toBeGreaterThan(22 * 16);
    await slowlyInto(tab, far);
    // The words stay on the screen.
    const overflow = await tab.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth
    );
    expect(overflow).toBeLessThanOrEqual(0);
    await tab.close();
  });

  test('Escape closes words opened by focus, and focus stays on the "?"', async () => {
    const { tab, hint } = await hydrated();
    await hint.focus();
    expect(await open(hint)).toBe(true);
    await tab.keyboard.press('Escape');
    expect(await open(hint)).toBe(false);
    expect(await hint.evaluate((b) => b === document.activeElement)).toBe(true);
    // Leaving and coming back opens them again.
    await hint.blur();
    await hint.focus();
    expect(await open(hint)).toBe(true);
    await tab.close();
  });

  test('Escape closes words opened by the pointer until it leaves and comes back', async () => {
    const { tab, hint } = await hydrated();
    const button = await hint.boundingBox();
    if (button === null) throw new Error('not laid out');
    await tab.mouse.move(button.x + 4, button.y + 4);
    expect(await open(hint)).toBe(true);
    await tab.keyboard.press('Escape');
    expect(await open(hint)).toBe(false);
    await tab.mouse.move(button.x + 600, button.y + 400);
    await tab.waitForTimeout(400);
    await tab.mouse.move(button.x + 4, button.y + 4);
    expect(await open(hint)).toBe(true);
    await tab.close();
  });
});
