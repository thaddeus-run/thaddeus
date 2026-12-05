import { present, STATES, TRUST_STATES } from '@thaddeus.run/trust';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { type Browser, chromium, type Page } from 'playwright';
import type { ReactNode } from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';

import { TrustDetails } from '../src/components/trust';
import {
  BROKEN,
  Gallery,
  sample,
  WEB_KEY,
  WebSessionRecord,
  Why,
} from './support/trust-gallery';

// The shared trust marks, in every state: the markup each renders, how a
// keyboard and a screen reader meet them in Chromium once React has
// hydrated them, their colours' contrast, and that no other hub source
// marks a record by itself. None of this needs the Worker, so it runs
// without `alchemy dev`.

const SRC = join(import.meta.dir, '..', 'src');

let browser: Browser;
// test/support/trust-view.tsx, bundled for the browser.
let bundle = '';

beforeAll(async () => {
  browser = await chromium.launch();
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, 'support', 'trust-view.tsx')],
    target: 'browser',
    define: { 'process.env.NODE_ENV': '"development"' },
  });
  if (!built.success) throw new AggregateError(built.logs, 'bundle failed');
  bundle = (await built.outputs[0]?.text()) ?? '';
});

afterAll(async () => {
  await browser?.close();
});

// A page holding `view` rendered on the server and then hydrated, as a hub
// page is, with every console error and page error it raised. It renders
// with `renderToString`, which keeps the markers between adjacent text that
// hydration needs, as the hub's streamed pages do. The browser gets this
// process's locale and time zone, so dates render the same on both sides.
async function hydrated(
  view: 'gallery' | 'recorded',
  node: ReactNode
): Promise<{ tab: Page; errors: string[] }> {
  const { locale, timeZone } = Intl.DateTimeFormat().resolvedOptions();
  const tab = await browser.newPage({ locale, timezoneId: timeZone });
  const errors: string[] = [];
  tab.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  tab.on('pageerror', (e) => errors.push(e.message));
  await tab.setContent(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>trust</title></head><body><div id="root" data-view="${view}">${renderToString(node)}</div></body></html>`
  );
  await tab.addScriptTag({ content: bundle });
  // Each mark gains its popover target once its effect has run.
  const marks = await tab.locator('[data-trust] > button').count();
  await tab.waitForFunction(
    (n) => document.querySelectorAll('button[popovertarget]').length === n,
    marks
  );
  return { tab, errors };
}

describe('the trust marks, rendered', () => {
  for (const state of TRUST_STATES) {
    test(`${state} renders its mark, its caution and its card`, () => {
      const html = renderToStaticMarkup(
        <Why v={sample(state)} of={`the ${state} why`} />
      );
      expect(html).toMatchSnapshot();
      expect(html).toContain(`data-trust="${state}"`);
      expect(html).toContain(`>${STATES[state].mark}</button>`);
      // Only a verified record looks like a pass and goes without caution.
      expect(html.includes('text-accent')).toBe(state === 'verified');
      expect(html.includes('data-caution')).toBe(state !== 'verified');
      // The card is empty until it opens.
      expect(html).not.toContain('Signed by');
      const card = renderToStaticMarkup(
        <TrustDetails of={`the ${state} why`} shown={present(sample(state))} />
      );
      expect(card).toMatchSnapshot();
      for (const term of [
        'Signed by',
        'Checked by',
        'Evidence',
        'You still trust',
      ]) {
        expect(card).toContain(`>${term}</span>`);
      }
    });
  }

  test('a verified record with nobody named as its checker shows as unverifiable', () => {
    const html = renderToStaticMarkup(<Why v={BROKEN} of="the broken why" />);
    expect(html).toMatchSnapshot();
    expect(html).toContain('data-trust="unverifiable"');
    expect(html).not.toContain('[verified]');
    expect(html).not.toContain('text-accent');
    const card = renderToStaticMarkup(
      <TrustDetails of="the broken why" shown={present(BROKEN)} />
    );
    expect(card).toContain(
      'This page got a verification it cannot show as given'
    );
  });
});

describe('a record ThadHub made for a web session', () => {
  test('names who asked as attributed and never as a signer', async () => {
    const { tab, errors } = await hydrated('recorded', <WebSessionRecord />);
    const asked = tab.getByTestId('requested-by');
    expect(await asked.innerText()).toContain('alice@hub.test, web session');
    expect(await asked.locator('[data-trust]').getAttribute('data-trust')).toBe(
      'attributed'
    );
    expect(await tab.getByTestId('signed-by').innerText()).toBe(
      'Nobody. No person or agent signed this version.'
    );
    // The one verified mark is ThadHub's signature on its own record, and
    // its card names ThadHub's key as the signer, not the web key.
    const verified = tab.locator('[data-trust="verified"]');
    expect(await verified.count()).toBe(1);
    await verified.getByRole('button').click();
    const card = tab.getByRole('dialog', {
      name: '[verified] ThadHub’s signature on its record',
    });
    expect(await card.innerText()).toContain(`ThadHub’s service key`);
    expect(await card.locator(`[data-did="${WEB_KEY}"]`).count()).toBe(0);
    await tab.keyboard.press('Escape');
    // The requester's card says ThadHub signed, and who asked did not.
    await asked.getByRole('button').click();
    const why = tab.getByRole('dialog', {
      name: '[attributed] who asked for this version',
    });
    const text = await why.innerText();
    expect(text).toContain('[attributed]');
    expect(text).toContain(STATES.attributed.meaning);
    expect(text).toContain('for a web session this is its word alone');
    expect(errors).toEqual([]);
    await tab.close();
  });
});

describe('the trust marks in a browser', () => {
  let tab: Page;
  let errors: string[];

  beforeAll(async () => {
    ({ tab, errors } = await hydrated('gallery', <Gallery />));
  });

  afterAll(async () => {
    await tab?.close();
  });

  test('hydrate without an error', () => {
    // React reports a hydration mismatch and a <div> inside a <p> as
    // console errors.
    expect(errors).toEqual([]);
  });

  for (const state of [...TRUST_STATES, 'broken'] as const) {
    test(`${state}: the mark is a button that opens and closes its card from the keyboard`, async () => {
      const section = tab.locator(`[data-gallery="${state}"]`);
      expect(await section.ariaSnapshot()).toMatchSnapshot();
      const mark = section.getByRole('button');
      await mark.focus();
      await tab.keyboard.press('Enter');
      // The card itself, open or not; by role it is found only while open.
      const popover = section.locator('[popover]');
      const card = section.getByRole('dialog');
      await card.waitFor();
      expect(await popover.evaluate((el) => el.matches(':popover-open'))).toBe(
        true
      );
      // The card, as a screen reader meets it: the mark, the meaning, and
      // the signer, checker, evidence and what is left to trust.
      expect(await card.ariaSnapshot()).toMatchSnapshot();
      await tab.keyboard.press('Escape');
      expect(await popover.evaluate((el) => el.matches(':popover-open'))).toBe(
        false
      );
      // A closed card holds nothing.
      expect(await popover.evaluate((el) => el.childElementCount)).toBe(0);
      expect(await mark.evaluate((el) => el === document.activeElement)).toBe(
        true
      );
    });
  }

  test('a mark inside a paragraph keeps its card when the browser parses the page', async () => {
    // The why page puts marks in paragraphs; the server's HTML must parse
    // back into the tree React rendered, or hydration fails.
    for (const section of await tab.locator('[data-gallery]').all()) {
      expect(await section.locator('p [popover]').count()).toBe(1);
    }
  });

  test('the marks are reached in order with Tab', async () => {
    // A fresh page, so Tab starts at the top rather than at the last mark
    // the tests above focused.
    const fresh = await hydrated('gallery', <Gallery />);
    const reached: string[] = [];
    for (let i = 0; i <= TRUST_STATES.length; i++) {
      await fresh.tab.keyboard.press('Tab');
      reached.push(
        await fresh.tab.evaluate(
          () => document.activeElement?.textContent ?? ''
        )
      );
    }
    await fresh.tab.close();
    expect(reached).toEqual([
      ...TRUST_STATES.map((s) => STATES[s].mark),
      '[unverifiable]',
    ]);
  });
});

// The colours of the palette in styles.css, light (`:root`) and dark.
function palette(
  css: string,
  selector: ':root' | '.dark'
): Map<string, string> {
  const at = css.indexOf(`${selector} {`);
  const block = css.slice(at, css.indexOf('}', at));
  return new Map(
    [...block.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6});/gi)].map((m) => [
      m[1] ?? '',
      m[2] ?? '',
    ])
  );
}

// WCAG 2 relative luminance and contrast ratio of two #rrggbb colours.
function luminance(hex: string): number {
  const [r = 0, g = 0, b = 0] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
}

test('every tone reads at 4.5:1 or more on the page, on the card and on its chip, light and dark', () => {
  const css = readFileSync(join(SRC, 'styles.css'), 'utf8');
  // The token behind each tone's text class in components/trust.tsx.
  const tone = {
    trusted: 'accent',
    refused: 'refuse',
    caution: 'ink',
    neutral: 'muted',
  };
  const source = readFileSync(join(SRC, 'components', 'trust.tsx'), 'utf8');
  // The ground a mark sits on, by tone: its chip in components/trust.tsx.
  // The rule beside a record is the same colour on the page and on a panel.
  const chip = {
    trusted: 'tint',
    refused: 'refuse-soft',
    caution: 'caution-soft',
    neutral: 'fill',
  };
  for (const [name, token] of Object.entries(tone)) {
    expect(source).toContain(`${name}: { text: 'text-${token}'`);
  }
  for (const [name, ground] of Object.entries(chip)) {
    expect(source).toContain(`${name}: 'bg-${ground}'`);
  }
  for (const selector of [':root', '.dark'] as const) {
    const colours = palette(css, selector);
    for (const [name, token] of Object.entries(tone)) {
      const grounds = ['paper', 'surface', chip[name as keyof typeof chip]];
      for (const ground of grounds) {
        const ratio = contrast(
          colours.get(token) ?? '',
          colours.get(ground) ?? ''
        );
        expect({ selector, token, ground, ok: ratio >= 4.5 }).toEqual({
          selector,
          token,
          ground,
          ok: true,
        });
      }
    }
  }
});

// Every source file of the hub, but the generated route tree.
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry.name) && entry.name !== 'routeTree.gen.ts'
      ? [path]
      : [];
  });
}

test('no hub source but components/trust.tsx marks a record by itself', () => {
  const marks = TRUST_STATES.map((s) => STATES[s].mark);
  const offenders = sources(SRC)
    .filter((path) => !path.endsWith(join('components', 'trust.tsx')))
    .flatMap((path) => {
      const text = readFileSync(path, 'utf8');
      return [...marks, 'data-trust', 'data-caution']
        .filter((needle) => text.includes(needle))
        .map((needle) => `${relative(SRC, path)}: ${needle}`);
    });
  expect(offenders).toEqual([]);
});
