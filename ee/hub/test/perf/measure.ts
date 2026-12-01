// Measures ThadHub against the THA-54 performance targets (spec section 7) on
// this machine, under alchemy dev:
//
//   - a tree of 50,000 files interactive within 1 second,
//   - a 100,000-line file highlighted and scrollable within 3 seconds,
//   - a change of 100,000 lines across 200 files highlighted and scrollable
//     within 3 seconds.
//
// It builds the repository on a keyless server inside this process, moves it
// into ThadHub through the hub's signed routes with the client calls
// `thaddeus hub migrate` makes, then opens each page in Chromium and times
// from navigation start: the tree and the file five times after a
// warm-up load, the change once. Run it with
//
//   cd ee/hub && bun test/perf/measure.ts
//
// and it prints one JSON report. It is not part of `moonx hub:test`.
// PERF_ONLY=migrate stops after the migration, with each step's time in the
// report's `migrateSteps`.
import { Identity, ready } from '@thaddeus.run/identity';
import { PATCH_FILES, VERIFY_FILES } from '@thaddeus.run/migrate';
import { MemoryBackend } from '@thaddeus.run/persist';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright';

import {
  evidenceParts,
  HubClient,
} from '../../../../packages/cli/src/hub-client';
import { Author } from '../../../../packages/migrate/test/helpers';
import { createServer } from '../../../../packages/server/src';
import { lastEmail, signInByMagicLink } from '../support/browser';
import { startDev } from '../support/dev';
import { createOrg, linkKeyByHook, tenantIdOf } from '../support/hub';
import { evidenceRecords, readSource, transferTo } from '../support/source';

await ready();
const org = 'perf';
// PERF_SCALE=small rehearses the whole script on a small repository.
const small = process.env.PERF_SCALE === 'small';
// PERF_ONLY=migrate measures the migration and skips the pages.
const migrateOnly = process.env.PERF_ONLY === 'migrate';
// PERF_FILES sets the repository's file count. A keyless server refuses a
// push into a repository past about 20,000 files (quota_batch_too_large, a
// fixed 64 MiB limit), so 50,000 files cannot be built through one today.
const FILES = small ? 1_000 : Number(process.env.PERF_FILES ?? 50_000);
const CHANGED = small ? 20 : 200;
const LINES_PER_CHANGED = small ? 50 : 500;
const BIG_LINES = small ? 2_000 : 100_000;
// Files per published version, under the keyless server's 4,096 operations
// per request.
const BATCH = small ? 500 : 3_000;

const timed = async <T>(run: () => Promise<T>): Promise<[T, number]> => {
  const start = performance.now();
  const value = await run();
  return [value, Math.round(performance.now() - start)];
};
// One line per step on stderr, so a failure shows how far it got. `into`
// also keeps the step's time under its name.
async function step<T>(
  name: string,
  run: () => Promise<T>,
  into?: Record<string, number>
): Promise<T> {
  const [value, ms] = await timed(run);
  console.error(`[perf] ${name}: ${ms} ms`);
  if (into !== undefined) into[name] = ms;
  return value;
}

// 1. The repository: FILES files in all, one of them BIG_LINES lines long,
// published BATCH files at a time as a repository grows, then a version
// that rewrites every line of CHANGED files.
const keyless = createServer({
  backend: new MemoryBackend(),
  quotas: { maxObjects: 1_000_000, objectCreationLimit: 1_000_000 },
  maxRequestBodyBytes: 1024 * 1024 * 1024,
  maxReputationContributions: 100_000,
});
const source = {
  url: 'http://keyless-perf.test',
  fetch: keyless.fetch.bind(keyless),
};
const owner = Identity.create();
const name = 'acme/perf';
const author = await Author.create(source, owner, name);
const changedLine = (file: number, line: number, version: number) =>
  `export const value_${file}_${line} = ${version * 1000 + line}; // ${'x'.repeat(20)}\n`;
const changing = (version: number): Record<string, string> => {
  const files: Record<string, string> = {};
  for (let c = 0; c < CHANGED; c++) {
    let text = '';
    for (let l = 0; l < LINES_PER_CHANGED; l++)
      text += changedLine(c, l, version);
    files[`changing/c${c}.ts`] = text;
  }
  return files;
};
let big = '';
for (let l = 0; l < BIG_LINES; l++)
  big += `export function f${l}(x: number): number { return x * ${l} + ${l % 7}; }\n`;
const total = FILES - CHANGED - 1;
let written = 0;
let versions = 0;
const [, buildMs] = await timed(async () => {
  let batch: Record<string, string> = { ...changing(1), 'big.ts': big };
  while (written < total) {
    for (let n = 0; n < BATCH && written < total; n++, written++) {
      const dir = `src/pkg${String(Math.floor(written / 100)).padStart(3, '0')}`;
      batch[`${dir}/file${written % 100}.ts`] =
        `export const id = ${written};\n`;
    }
    await step(`publish up to ${written}`, () => author.publish(batch));
    versions += 1;
    batch = {};
  }
  await step('publish the rewrite', () => author.publish(changing(2)));
  versions += 1;
});
// Versions count from 1, so the last publish made version `versions`.
const changeVersion = versions;

// 2. ThadHub, a signed-in admin, the owner's key linked to her, and the
// migration.
const dev = await startDev();
const report: Record<string, unknown> = {
  machine: `${process.platform} ${process.arch}`,
  date: new Date().toISOString(),
  files: FILES,
  buildMs,
  changeVersion,
};
try {
  const alice = await signInByMagicLink(dev.base, 'alice@hub.test');
  await createOrg(alice, org);
  await linkKeyByHook(dev, 'alice@hub.test', owner.did);
  // Each migration step's time, as `thaddeus hub migrate` runs them: every
  // step repeated until the hub says it is done.
  const migrateSteps: Record<string, number> = {};
  const migrateStep = <T>(name: string, run: () => Promise<T>): Promise<T> =>
    step(name, run, migrateSteps);
  const [, migrateMs] = await timed(async () => {
    const hub = new HubClient(dev.base, owner);
    const tenant = await tenantIdOf(dev, org);
    const target = { org, tenant, repo: 'perf' };
    const service = await migrateStep('prepare', () =>
      hub.prepare(target, { server: source.url, repo: name })
    );
    const token = await migrateStep('issue', () => hub.issue(target, service));
    const migration = hub.migration(target, token, service);
    const read = await migrateStep('read the source', () =>
      readSource(source, owner, name)
    );
    const consent = read.consent(owner, { service, tenant, repo: 'perf' });
    await migrateStep('open', () => migration.open(consent));
    const parts = evidenceParts(evidenceRecords(read.evidence));
    report.evidenceParts = parts.length;
    await migrateStep('evidence', async () => {
      for (const part of parts) await migration.evidence(part);
    });
    const finished = await migrateStep('finish', () => migration.finish());
    report.migratedFiles = finished.files;
    await migrateStep('upload', () =>
      transferTo(read, owner, migration, consent)
    );
    await migrateStep('patches', async () => {
      while (!(await migration.patches(PATCH_FILES)).done);
    });
    await migrateStep('verify', async () => {
      while (!(await migration.verifyNext(VERIFY_FILES)).done);
    });
    await migrateStep('cutover', async () =>
      migration.cutover(await read.latest())
    );
  });
  report.migrateMs = migrateMs;
  report.migrateSteps = migrateSteps;
  if (migrateOnly) {
    // process.exit skips the finally below, so stop the hub here.
    await dev.stop();
    console.log(JSON.stringify(report, null, 2));
    process.exit(0);
  }

  // 3. The pages, five times each, in a browser signed in as Alice.
  const browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  await page.goto(`${dev.base}/sign-in`);
  await page.waitForSelector('html[data-hydrated]', { timeout: 120_000 });
  await page.getByLabel('Email').fill('alice@hub.test');
  await page.getByRole('button', { name: 'Email me a sign-in link' }).click();
  await page.getByText('a link is on its way').waitFor();
  const link =
    (await lastEmail(dev.base, 'alice@hub.test'))?.text.match(
      /https?:\/\/\S+/
    )?.[0] ?? '';
  await page.goto(link);
  await page
    .getByRole('heading', { name: 'Organizations' })
    .waitFor({ timeout: 120_000 });

  // Milliseconds from navigation start to the moment `ready` resolves. A
  // failure leaves a screenshot next to the test logs.
  async function since(
    path: string,
    ready: (p: Page) => Promise<void>
  ): Promise<number> {
    await page.goto(`${dev.base}${path}`);
    try {
      await ready(page);
    } catch (error) {
      await page.screenshot({
        path: join(
          import.meta.dir,
          '../../.alchemy/test-logs/perf-failure.png'
        ),
      });
      throw error;
    }
    return page.evaluate(() => Math.round(performance.now()));
  }
  // Waits until a code line whose text matches `pattern` is on screen.
  // Pierre renders each file into the shadow root of a <diffs-container>,
  // one [data-line] element per line, and this looks only at those lines:
  // Playwright's text search over a page of 50 diffs (about 400,000
  // elements) did not finish a pass in three minutes.
  const lineOnScreen = async (
    p: Page,
    pattern: RegExp,
    timeout = 180_000
  ): Promise<void> => {
    await p.waitForFunction(
      (source) => {
        const re = new RegExp(source);
        for (const host of document.querySelectorAll('diffs-container')) {
          for (const line of host.shadowRoot?.querySelectorAll('[data-line]') ??
            []) {
            if (!re.test(line.textContent ?? '')) continue;
            const box = line.getBoundingClientRect();
            if (box.height > 0 && box.bottom > 0 && box.top < innerHeight)
              return true;
          }
        }
        return false;
      },
      pattern.source,
      { timeout, polling: 50 }
    );
  };

  // The first load warms the dev server's module graph and is reported
  // apart; then five timed loads. Each result goes to stderr at once, so a
  // later failure does not lose it.
  const runs = async (path: string, ready: (p: Page) => Promise<void>) => {
    const warm = await since(path, ready);
    const out: number[] = [];
    for (let i = 0; i < 5; i++) out.push(await since(path, ready));
    const sorted = [...out].sort((a, b) => a - b);
    const result = { warm, runs: out, median: sorted[2], worst: sorted[4] };
    console.error(`[perf] ${path}: ${JSON.stringify(result)}`);
    return result;
  };

  // The tree accepts a click: the `changing` folder row answers by flipping
  // whether it is expanded. Rows are buttons in the tree's open shadow root.
  report.tree = await runs(`/${org}/perf/tree`, async (p) => {
    // Row names are split for truncation, so match the row by its path.
    const row = p.locator('button[data-item-path="changing/"]');
    await row.waitFor({ timeout: 180_000 });
    const flipped =
      (await row.getAttribute('aria-expanded')) === 'true' ? 'false' : 'true';
    await row.click();
    await p
      .locator(`button[data-item-path="changing/"][aria-expanded="${flipped}"]`)
      .waitFor({ timeout: 180_000 });
  });
  // The big file: its first lines are highlighted, and scrolling far down
  // renders lines from there.
  report.file = await runs(`/${org}/perf/tree/big.ts`, async (p) => {
    await lineOnScreen(p, /^export function f0\(x: number\)/);
    await p.mouse.move(900, 500);
    await p.mouse.wheel(0, 400_000);
    await lineOnScreen(p, /^export function f[0-9]{4,}\(/);
  });
  // The change: the first diff is highlighted, and scrolling renders more.
  // The change, once: after its first screen the page builds a diff for
  // every changed file on the main thread, which at full size keeps it busy
  // for minutes, and the check below runs only when the page is free again.
  // This load is timed alone, with ten minutes to finish.
  const changeMs = await since(
    `/${org}/perf/changes/${changeVersion}`,
    async (p) => {
      await lineOnScreen(p, /^export const value_0_0 = 2000;/, 600_000);
      await p.mouse.move(900, 500);
      await p.mouse.wheel(0, 200_000);
      await lineOnScreen(
        p,
        /^export const value_[1-9][0-9]*_[0-9]+ = 2[0-9]{3};/,
        600_000
      );
    }
  ).catch((error: unknown) => `failed: ${String(error).split('\n')[0]}`);
  report.change = changeMs;
  console.error(`[perf] change: ${JSON.stringify(changeMs)}`);
  await browser.close();
} finally {
  await dev.stop();
}
console.log(JSON.stringify(report, null, 2));
