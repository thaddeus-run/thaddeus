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
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, 'support', 'hint-view.tsx')],
    target: 'browser',
    define: { 'process.env.NODE_ENV': '"development"' },
  });
  if (!built.success) throw new AggregateError(built.logs, 'bundle failed');
  bundle = (await built.outputs[0]?.text()) ?? '';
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

// A page with the table rendered on the server and hydrated, and its "?".
async function hydrated(): Promise<{ tab: Page; hint: Locator }> {
  const tab = await browser.newPage();
  await tab.setContent(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>hint</title><style>${css}</style></head><body><div id="root">${renderToString(<HintTable />)}</div></body></html>`
  );
  await tab.addScriptTag({ content: bundle });
  // Hydration is done once React has attached to the button.
  await tab.waitForFunction(() =>
    Object.keys(document.querySelector('.hint') ?? {}).some((k) =>
      k.startsWith('__reactProps')
    )
  );
  return { tab, hint: tab.locator('.hint') };
}

// Whether the hint's words are showing.
const open = (hint: Locator): Promise<boolean> =>
  hint.evaluate((b) => getComputedStyle(b, '::after').visibility === 'visible');

describe('a usage hint', () => {
  test('its words stay open while the pointer moves slowly from the "?" onto them', async () => {
    const { tab, hint } = await hydrated();
    const button = await hint.boundingBox();
    const cell = await tab.locator('th').boundingBox();
    if (button === null || cell === null) throw new Error('not laid out');
    const from = { x: button.x + 4, y: button.y + 4 };
    const to = { x: cell.x + 24, y: cell.y + cell.height + 12 };
    await tab.mouse.move(from.x, from.y);
    expect(await open(hint)).toBe(true);
    // Into the words, which open under the cell, in ten steps with a pause
    // at each, so no step is quick enough to outrun a closing delay.
    for (let i = 1; i <= 10; i++) {
      await tab.mouse.move(
        from.x + ((to.x - from.x) * i) / 10,
        from.y + ((to.y - from.y) * i) / 10
      );
      await tab.waitForTimeout(150);
      expect(await open(hint)).toBe(true);
    }
    // And away from both, past the words, which then close.
    await tab.mouse.move(cell.x + 600, cell.y + 400);
    await tab.waitForTimeout(400);
    expect(await open(hint)).toBe(false);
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
