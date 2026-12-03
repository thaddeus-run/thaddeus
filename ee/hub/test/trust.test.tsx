import { STATES, TRUST_STATES, type TrustState } from '@thaddeus.run/trust';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { type Browser, chromium, type Page } from 'playwright';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  Attested,
  CHECKED_BY,
  type Shown,
  TrustMark,
} from '../src/components/trust';
import { RecordedBy } from '../src/components/why-records';
import type { WhyPage } from '../src/server/why';

// The shared trust marks, in every state: the markup each renders, how a
// keyboard and a screen reader meet them in Chromium, their colours'
// contrast, and that no other hub source marks a record by itself. None of
// this needs the Worker, so it runs without `alchemy dev`.

const SRC = join(import.meta.dir, '..', 'src');
const SIGNER = 'did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK';
const SERVICE = 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH';
const WEB_KEY = 'did:key:z6MkjchhfUsD6mmvni8mCdXHw216Xrm9bQe2mBH1P5RDjVJG';

// A record in `state` as the why page would hand it over: a why signed by
// a member's machine and checked by the Worker, or, for `attributed`,
// ThadHub's record of who asked.
function sample(state: TrustState): Shown {
  const omitted = state === 'omitted';
  const unchecked = omitted || state === 'unverifiable';
  return {
    state,
    record: state === 'attributed' ? 'service-record' : 'provenance-claim',
    id: omitted ? null : 'b3f1c2d4e5f60718',
    signer: omitted ? null : (
      <span>
        {state === 'attributed' ? 'ThadHub’s service key ' : 'alice, machine '}
        {SIGNER}
      </span>
    ),
    verifier: unchecked ? null : CHECKED_BY.server,
  };
}

// One why in `v`'s state: its mark, its text and, unless verified, its
// caution.
function Why(props: { readonly v: Shown }): ReactNode {
  return (
    <Attested v={props.v} testId="claim">
      <p>
        <TrustMark v={props.v} of="the signature on this why" /> human
      </p>
      <p>rotate the key</p>
    </Attested>
  );
}

// A verified record that names nobody as its checker, as a page that
// forgot the checker would build it.
const BROKEN: Shown = { ...sample('verified'), verifier: null };

function Gallery(): ReactNode {
  return (
    <main>
      {TRUST_STATES.map((state) => (
        <section key={state} data-gallery={state} aria-label={state}>
          <Why v={sample(state)} />
        </section>
      ))}
      <section data-gallery="broken" aria-label="broken">
        <Why v={BROKEN} />
      </section>
    </main>
  );
}

const page = (body: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>trust</title></head><body>${body}</body></html>`;

describe('the trust marks, rendered', () => {
  for (const state of TRUST_STATES) {
    test(`${state} renders its mark, its card and its caution`, () => {
      const html = renderToStaticMarkup(<Why v={sample(state)} />);
      expect(html).toMatchSnapshot();
      expect(html).toContain(`data-trust="${state}"`);
      expect(html).toContain(`>${STATES[state].mark}</button>`);
      for (const term of [
        'Signed by',
        'Checked by',
        'Evidence',
        'You still trust',
      ]) {
        expect(html).toContain(`>${term}</span>`);
      }
      // Only a verified record looks like a pass and goes without caution.
      expect(html.includes('text-accent')).toBe(state === 'verified');
      expect(html.includes('data-caution')).toBe(state !== 'verified');
    });
  }

  test('a verified record with nobody named as its checker shows as unverifiable', () => {
    const html = renderToStaticMarkup(<Why v={BROKEN} />);
    expect(html).toMatchSnapshot();
    expect(html).toContain('data-trust="unverifiable"');
    expect(html).not.toContain('[verified]');
    expect(html).not.toContain('text-accent');
    expect(html).toContain(
      'This page got a verification without a signer or a checker'
    );
  });
});

describe('a record ThadHub made for a web session', () => {
  // A version recorded for a member's web session: ThadHub names the web
  // key under requestedBy and nobody signed (ADR 0006, ADR 0007).
  const recorded: WhyPage['recorded'] = {
    id: 'c0ffee'.repeat(10),
    at: Date.UTC(2026, 11, 3, 12),
    service: SERVICE,
    kind: 'human',
    requestedBy: {
      did: WEB_KEY,
      role: 'web',
      name: 'alice@hub.test',
      machine: null,
    },
    onBehalfOf: null,
    signedBy: [],
  };

  test('names who asked as attributed and never as a signer', async () => {
    const tab = await browser.newPage();
    await tab.setContent(
      page(renderToStaticMarkup(<RecordedBy recorded={recorded} version={7} />))
    );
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
      name: 'How ThadHub’s signature on its record was checked',
    });
    expect(await card.innerText()).toContain(`ThadHub’s service key`);
    expect(await card.locator(`[data-did="${WEB_KEY}"]`).count()).toBe(0);
    await tab.keyboard.press('Escape');
    // The requester's card says ThadHub signed, and who asked did not.
    await asked.getByRole('button').click();
    const why = tab.getByRole('dialog', {
      name: 'How who asked for this version was checked',
    });
    const text = await why.innerText();
    expect(text).toContain('[attributed]');
    expect(text).toContain(STATES.attributed.meaning);
    expect(text).toContain('for a web session this is its word alone');
    await tab.close();
  });
});

let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
});

describe('the trust marks in a browser', () => {
  let tab: Page;

  beforeAll(async () => {
    tab = await browser.newPage();
    await tab.setContent(page(renderToStaticMarkup(<Gallery />)));
  });

  afterAll(async () => {
    await tab?.close();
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
    const fresh = await browser.newPage();
    await fresh.setContent(page(renderToStaticMarkup(<Gallery />)));
    const reached: string[] = [];
    for (let i = 0; i <= TRUST_STATES.length; i++) {
      await fresh.keyboard.press('Tab');
      reached.push(
        await fresh.evaluate(() => document.activeElement?.textContent ?? '')
      );
    }
    await fresh.close();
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

test('every tone reads at 4.5:1 or more on the page and on the card, light and dark', () => {
  const css = readFileSync(join(SRC, 'styles.css'), 'utf8');
  // The token behind each tone's text class in components/trust.tsx.
  const tone = {
    trusted: 'accent',
    refused: 'refuse',
    caution: 'ink',
    neutral: 'muted',
  };
  const source = readFileSync(join(SRC, 'components', 'trust.tsx'), 'utf8');
  for (const [name, token] of Object.entries(tone)) {
    expect(source).toContain(`${name}: { text: 'text-${token}'`);
  }
  for (const selector of [':root', '.dark'] as const) {
    const colours = palette(css, selector);
    for (const token of Object.values(tone)) {
      for (const ground of ['paper', 'surface']) {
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
