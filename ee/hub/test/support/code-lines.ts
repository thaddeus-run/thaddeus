import type { Page } from 'playwright';

export interface LineOptions {
  // Also wait until the line's text shows at least two colours, which only
  // a highlighted line does: plain text is one colour throughout.
  readonly highlighted?: boolean;
  readonly timeout?: number;
  // How often to look: every animation frame (the default, so the time
  // returned is within a frame of the change) or every so many ms.
  readonly polling?: 'raf' | number;
}

// Waits until a code line whose text matches `pattern` is on screen and
// returns the page's performance.now() at the check that first saw it, which
// on a fresh page is milliseconds since navigation start. Pierre renders each
// file into the shadow root of a <diffs-container>, one [data-line] element
// per line, and this looks only at those lines: Playwright's text search over
// a page of 50 diffs (about 400,000 elements) did not finish a pass in three
// minutes.
export async function lineOnScreen(
  page: Page,
  pattern: RegExp,
  { highlighted = false, timeout = 180_000, polling = 'raf' }: LineOptions = {}
): Promise<number> {
  const found = await page.waitForFunction(
    ({ source, highlighted }) => {
      const re = new RegExp(source);
      for (const host of document.querySelectorAll('diffs-container')) {
        for (const line of host.shadowRoot?.querySelectorAll('[data-line]') ??
          []) {
          if (!re.test(line.textContent ?? '')) continue;
          const box = line.getBoundingClientRect();
          if (!(box.height > 0 && box.bottom > 0 && box.top < innerHeight))
            continue;
          if (highlighted) {
            const colours = new Set(
              [...line.querySelectorAll('span')].map(
                (span) => getComputedStyle(span).color
              )
            );
            if (colours.size < 2) continue;
          }
          return performance.now();
        }
      }
      return 0;
    },
    { source: pattern.source, highlighted },
    { timeout, polling }
  );
  return Math.round(await found.jsonValue());
}

// The ids of every item in the page's CodeView, in order, whether or not it
// is on screen. CodeView draws only the items near the screen, so the DOM
// cannot say what it holds; this reads Pierre's own handle on the instance,
// which CodeView.setup leaves on `window.__INSTANCE`, and fails when it is
// not there.
export async function codeViewIds(page: Page): Promise<string[]> {
  const ids = await page.evaluate(
    () =>
      (
        window as unknown as {
          __INSTANCE?: { items?: { item: { id: string } }[] };
        }
      ).__INSTANCE?.items?.map((record) => record.item.id) ?? null
  );
  if (ids === null) throw new Error('the page has no CodeView instance');
  return ids;
}
