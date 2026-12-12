import { present, STATES, TRUST_STATES } from '@thaddeus.run/trust';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { type Browser, chromium, type Locator, type Page } from 'playwright';
import type { ReactNode } from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';

import { TrustDetails } from '../src/components/trust';
import { HintTable } from './support/hint-gallery';
import {
  BROKEN,
  Gallery,
  sample,
  WEB_KEY,
  WebSessionRecord,
  Why,
} from './support/trust-gallery';

const SRC = join(import.meta.dir, '..', 'src');

let browser: Browser;
let trustBundle = '';
let hintBundle = '';
let hintCss = '';

function bundleScript(entry: string): string {
  const built = Bun.spawnSync([
    process.execPath,
    'build',
    entry,
    '--target=browser',
    '--define',
    'process.env.NODE_ENV="development"',
  ]);
  if (built.exitCode !== 0) {
    throw new Error(`bundle failed: ${built.stderr.toString()}`);
  }
  return built.stdout.toString();
}

beforeAll(async () => {
  browser = await chromium.launch();
  trustBundle = bundleScript(
    join(import.meta.dir, 'support', 'trust-view.tsx')
  );
  hintBundle = bundleScript(join(import.meta.dir, 'support', 'hint-view.tsx'));
  const styles = readFileSync(join(SRC, 'styles.css'), 'utf8');
  const palette = /:root \{[^}]*\}/.exec(styles)?.[0];
  const start = styles.indexOf('.hint {');
  const end = styles.indexOf('/* The card a trust mark');
  if (palette === undefined || start === -1 || end === -1) {
    throw new Error('styles.css no longer has the palette or the .hint rules');
  }
  hintCss = `${palette}\n${styles.slice(start, end)}`;
});

afterAll(async () => {
  await browser?.close();
});

async function hydratedTrust(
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
  await tab.addScriptTag({ content: trustBundle });
  const marks = await tab.locator('[data-trust] > button').count();
  await tab.waitForFunction(
    (n) => document.querySelectorAll('button[popovertarget]').length === n,
    marks
  );
  return { tab, errors };
}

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

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry.name) && entry.name !== 'routeTree.gen.ts'
      ? [path]
      : [];
  });
}

describe('trust marks and contrast invariants', () => {
  test('every trust state renders its mark, caution rules, and broken fallback', () => {
    for (const state of TRUST_STATES) {
      const html = renderToStaticMarkup(
        <Why v={sample(state)} of={`the ${state} why`} />
      );
      expect(html).toContain(`data-trust="${state}"`);
      expect(html).toContain(`>${STATES[state].mark}</button>`);
      expect(html.includes('text-accent')).toBe(state === 'verified');
      expect(html.includes('data-caution')).toBe(state !== 'verified');
      const card = renderToStaticMarkup(
        <TrustDetails of={`the ${state} why`} shown={present(sample(state))} />
      );
      for (const term of [
        'Signed by',
        'Checked by',
        'Evidence',
        'You still trust',
      ]) {
        expect(card).toContain(`>${term}</span>`);
      }
    }

    const broken = renderToStaticMarkup(<Why v={BROKEN} of="the broken why" />);
    expect(broken).toContain('data-trust="unverifiable"');
    expect(broken).not.toContain('[verified]');
    expect(broken).not.toContain('text-accent');
  });

  test('hydrated trust marks separate web attribution from signatures and open/close via keyboard', async () => {
    const rec = await hydratedTrust('recorded', <WebSessionRecord />);
    try {
      const asked = rec.tab.getByTestId('requested-by');
      expect(await asked.innerText()).toContain('alice@hub.test, web session');
      expect(
        await asked.locator('[data-trust]').getAttribute('data-trust')
      ).toBe('attributed');
      expect(await rec.tab.getByTestId('signed-by').innerText()).toBe(
        'Nobody. No person or agent signed this version.'
      );
      const verified = rec.tab.locator('[data-trust="verified"]');
      expect(await verified.count()).toBe(1);
      await verified.getByRole('button').click();
      const card = rec.tab.getByRole('dialog', {
        name: '[verified] ThadHub’s signature on its record',
      });
      expect(await card.innerText()).toContain('ThadHub’s service key');
      expect(await card.locator(`[data-did="${WEB_KEY}"]`).count()).toBe(0);
      await rec.tab.keyboard.press('Escape');
      expect(rec.errors).toEqual([]);
    } finally {
      await rec.tab.close();
    }

    const gal = await hydratedTrust('gallery', <Gallery />);
    try {
      expect(gal.errors).toEqual([]);
      for (const state of ['verified', 'attributed', 'broken'] as const) {
        const section = gal.tab.locator(`[data-gallery="${state}"]`);
        const mark = section.getByRole('button');
        await mark.focus();
        await gal.tab.keyboard.press('Enter');
        const popover = section.locator('[popover]');
        await section.getByRole('dialog').waitFor();
        expect(
          await popover.evaluate((el) => el.matches(':popover-open'))
        ).toBe(true);
        await gal.tab.keyboard.press('Escape');
        expect(
          await popover.evaluate((el) => el.matches(':popover-open'))
        ).toBe(false);
        expect(await mark.evaluate((el) => el === document.activeElement)).toBe(
          true
        );
      }
    } finally {
      await gal.tab.close();
    }
  });

  test('palette tones meet 4.5:1 contrast and only components/trust.tsx renders trust marks', () => {
    const css = readFileSync(join(SRC, 'styles.css'), 'utf8');
    const tone = {
      trusted: 'accent',
      refused: 'refuse',
      caution: 'ink',
      neutral: 'muted',
    } as const;
    const chip = {
      trusted: 'tint',
      refused: 'refuse-soft',
      caution: 'caution-soft',
      neutral: 'fill',
    } as const;
    for (const selector of [':root', '.dark'] as const) {
      const colours = palette(css, selector);
      for (const [name, token] of Object.entries(tone)) {
        for (const ground of [
          'paper',
          'surface',
          chip[name as keyof typeof chip],
        ]) {
          const ratio = contrast(
            colours.get(token) ?? '',
            colours.get(ground) ?? ''
          );
          expect(ratio).toBeGreaterThanOrEqual(4.5);
        }
      }
    }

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
});

describe('usage hint popover', () => {
  const isOpen = (hint: Locator) =>
    hint.evaluate(
      (b) => getComputedStyle(b, '::after').visibility === 'visible'
    );

  test('stays open across hover onto text, fits viewport, and closes on Escape', async () => {
    const tab = await browser.newPage();
    try {
      await tab.setContent(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>hint</title><style>${hintCss}</style></head><body><div id="root">${renderToString(<HintTable />)}</div></body></html>`
      );
      await tab.addScriptTag({ content: hintBundle });
      await tab.waitForFunction(() =>
        [...document.querySelectorAll('.hint')].every((b) =>
          Object.keys(b).some((k) => k.startsWith('__reactProps'))
        )
      );
      const hint = tab.locator('.hint').first();
      const far = tab.locator('.hint').nth(1);

      for (const target of [hint, far]) {
        const box = await target.boundingBox();
        const cell = await target.locator('..').boundingBox();
        if (box === null || cell === null) throw new Error('not laid out');
        const x = box.x + 4;
        const from = box.y + 4;
        const to = cell.y + cell.height + 12;
        await tab.mouse.move(x, from);
        expect(await isOpen(target)).toBe(true);
        for (let i = 1; i <= 4; i++) {
          await tab.mouse.move(x, from + ((to - from) * i) / 4);
          await tab.waitForTimeout(80);
          expect(await isOpen(target)).toBe(true);
        }
      }
      const overflow = await tab.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth
      );
      expect(overflow).toBeLessThanOrEqual(0);

      await tab.keyboard.press('Escape');
      expect(await isOpen(far)).toBe(false);
      await hint.focus();
      expect(await isOpen(hint)).toBe(true);
      await tab.keyboard.press('Escape');
      expect(await isOpen(hint)).toBe(false);
      expect(await hint.evaluate((b) => b === document.activeElement)).toBe(
        true
      );
    } finally {
      await tab.close();
    }
  });
});
