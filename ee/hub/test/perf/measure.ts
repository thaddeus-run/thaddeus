// Measures ThadHub's tree, file and change pages on this machine, against the
// targets of the scale design (docs/superpowers/specs/
// 2026-12-01-thadhub-scale-design.md, Goals and section 5).
//
// It builds the repository on a keyless server inside this process, moves it
// into ThadHub through the hub's signed routes with the client calls
// `thaddeus hub migrate` makes, then opens each page in Chromium and times
// from navigation start: the tree and the file five times after a
// warm-up load, the change once. The file gets the design's two numbers
// apart: its first lines on screen and highlighted, from navigation start,
// and the lines on screen highlighted after a 400,000 px scroll, from the
// wheel event. Run it with
//
//   cd ee/hub && PERF_FILES=1000 bun test/perf/measure.ts
//
// or `PERF_FILES=1000 CI= moonx hub:perf`, which builds the packages first,
// and it prints one JSON report. It is not part of `moonx hub:test`.
//
// PERF_BUILD=prod, the default, serves Vite's production build in workerd
// (test/support/prod.ts) and aborts unless the page's main script is a hashed
// asset from dist/client and React runs in production mode. PERF_BUILD=dev
// serves `alchemy dev`'s development build, for comparison only.
// PERF_CHANGE_LINES sets how many lines the change's patch holds (see
// CHANGED below). PERF_SEED_LINES, with PERF_CHANGE_LINES, migrates small
// changed files and then replaces each one's stored patch, through the
// /__test/seed-patches hook, with a rewrite of that many lines on each side
// (see SEED below). PERF_ONLY=migrate stops after the migration, with each
// step's time in the report's `migrateSteps`. PERF_ONLY=change times only
// the change page. PERF_ADDED times only the change page of a version that
// adds that many one-line files (see ADDED below).
import { Identity, ready } from '@thaddeus.run/identity';
import { PATCH_FILES, VERIFY_FILES } from '@thaddeus.run/migrate';
import { MemoryBackend } from '@thaddeus.run/persist';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Browser, chromium, type Page } from 'playwright';

import {
  evidenceParts,
  HubClient,
} from '../../../../packages/cli/src/hub-client';
import { Author } from '../../../../packages/migrate/test/helpers';
import { createServer } from '../../../../packages/server/src';
import { windowLabel } from '../../src/components/change-stream';
import { seededFirstLine } from '../../src/trusted/seeded';
import { lastEmail, signInByMagicLink } from '../support/browser';
import { lineOnScreen } from '../support/code-lines';
import { type Dev, startDev } from '../support/dev';
import { createOrg, linkKeyByHook, tenantIdOf } from '../support/hub';
import { clientDir, startProd } from '../support/prod';
import { evidenceRecords, readSource, transferTo } from '../support/source';

await ready();
const org = 'perf';
// PERF_BUILD picks what the hub serves: `prod` (the default) or `dev`.
const build = process.env.PERF_BUILD ?? 'prod';
if (build !== 'prod' && build !== 'dev') {
  throw new Error(`PERF_BUILD must be prod or dev, not ${build}`);
}
// PERF_SCALE=small rehearses the whole script on a small repository.
const small = process.env.PERF_SCALE === 'small';
// PERF_ADDED: the repository's first version adds that many one-line files
// and nothing else, and a second version adds one more file. The change
// timed is version 1, so every file in it is added and its patch is a whole
// patch, which the change route builds from the file when it serves it.
// Only the change page is timed. At most 3,000 files (BATCH), one publish.
const ADDED =
  process.env.PERF_ADDED === undefined
    ? undefined
    : Number(process.env.PERF_ADDED);
if (
  ADDED !== undefined &&
  !(Number.isSafeInteger(ADDED) && ADDED > 1 && ADDED <= 3_000)
) {
  throw new Error('PERF_ADDED must be a whole number of files from 2 to 3,000');
}
if (ADDED !== undefined && (small || process.env.PERF_CHANGE_LINES)) {
  throw new Error('PERF_ADDED goes without PERF_SCALE and PERF_CHANGE_LINES');
}
// PERF_ONLY=migrate measures the migration and skips the pages;
// PERF_ONLY=change skips the tree and the file.
const migrateOnly = process.env.PERF_ONLY === 'migrate';
const changeOnly = process.env.PERF_ONLY === 'change' || ADDED !== undefined;
// PERF_FILES sets the repository's file count. A keyless server refuses a
// push into a repository past about 20,000 files (quota_batch_too_large, a
// fixed 64 MiB limit), so 50,000 files cannot be built through one today.
const FILES = small
  ? 1_000
  : (ADDED ?? Number(process.env.PERF_FILES ?? 50_000));
// The change rewrites every line of CHANGED files, so its patch holds one
// deleted and one added line per rewritten line. Unset, PERF_CHANGE_LINES
// keeps #253's change: 200 files of 500 lines, a 200,000-line patch. Set, the
// change rewrites 1,250 lines per file in as many files as it takes for the
// patch to hold that many lines: 1,000,000 is 400 files.
const changeLines =
  process.env.PERF_CHANGE_LINES === undefined
    ? undefined
    : Number(process.env.PERF_CHANGE_LINES);
if (changeLines !== undefined && !(changeLines > 0)) {
  throw new Error('PERF_CHANGE_LINES must be a positive number of lines');
}
// PERF_SEED_LINES: the change is migrated with SEED_REAL_LINES lines per
// changed file, and then each file's stored patch is replaced through the
// test hook with one that rewrites SEED lines on each side, the hook's
// generated text. The patch then holds 2 * SEED lines per file, in as many
// files as it takes to hold PERF_CHANGE_LINES: 10,000,000 at 2,500 is 2,000
// files. The migration stays small; the page reads the seeded patches.
const SEED =
  process.env.PERF_SEED_LINES === undefined
    ? undefined
    : Number(process.env.PERF_SEED_LINES);
if (SEED !== undefined && !(Number.isSafeInteger(SEED) && SEED > 0)) {
  throw new Error('PERF_SEED_LINES must be a positive whole number of lines');
}
if (SEED !== undefined && changeLines === undefined) {
  throw new Error('PERF_SEED_LINES needs PERF_CHANGE_LINES');
}
const SEED_REAL_LINES = 10;
const LINES_PER_CHANGED = small
  ? 50
  : changeLines === undefined
    ? 500
    : SEED === undefined
      ? 1_250
      : SEED_REAL_LINES;
const CHANGED = small
  ? 20
  : ADDED !== undefined
    ? 0
    : changeLines === undefined
      ? 200
      : Math.ceil(changeLines / (2 * (SEED ?? LINES_PER_CHANGED)));
const BIG_LINES = small ? 2_000 : 100_000;
if (FILES <= CHANGED + 1) {
  throw new Error(
    `PERF_FILES must exceed the ${CHANGED} changed files and the big one`
  );
}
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
// A changed line ends with a 23-byte comment in #253's change. Set,
// PERF_CHANGE_LINES leaves it out: the keyless server takes a push of at
// most 64 MiB, and the rewrite's push carries the first version's files as
// well, so 400 files of 1,250 lines with the comment (29.4 MB a version)
// were refused as quota_batch_too_large and without it (17.4 MB) are not.
const lineTail = changeLines === undefined ? ` // ${'x'.repeat(20)}` : '';
const changedLine = (file: number, line: number, version: number) =>
  `export const value_${file}_${line} = ${version * 1000 + line};${lineTail}\n`;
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
for (let l = 0; l < BIG_LINES && ADDED === undefined; l++)
  big += `export function f${l}(x: number): number { return x * ${l} + ${l % 7}; }\n`;
// The small files: file `n` is `src/pkg<n / 100>/file<n % 100>.ts`, and its
// one line names `n`.
const smallPath = (n: number) =>
  `src/pkg${String(Math.floor(n / 100)).padStart(3, '0')}/file${n % 100}.ts`;
const smallLine = (n: number) => `export const id = ${n};`;
const total = FILES - CHANGED - 1;
let written = 0;
let versions = 0;
const [, buildMs] = await timed(async () => {
  if (ADDED !== undefined) {
    const batch: Record<string, string> = {};
    for (; written < ADDED; written++)
      batch[smallPath(written)] = `${smallLine(written)}\n`;
    await step(`publish ${ADDED} added files`, () => author.publish(batch));
    await step('publish one more file', () =>
      author.publish({ 'README.md': '# perf\n' })
    );
    versions = 2;
    return;
  }
  let batch: Record<string, string> = { ...changing(1), 'big.ts': big };
  while (written < total) {
    for (let n = 0; n < BATCH && written < total; n++, written++) {
      batch[smallPath(written)] = `${smallLine(written)}\n`;
    }
    await step(`publish up to ${written}`, () => author.publish(batch));
    versions += 1;
    batch = {};
  }
  await step('publish the rewrite', () => author.publish(changing(2)));
  versions += 1;
});
// Versions count from 1, so the last publish made version `versions`. With
// PERF_ADDED the change timed is version 1, the added files.
const changeVersion = ADDED === undefined ? versions : 1;

// 2. ThadHub, a signed-in admin, the owner's key linked to her, and the
// migration.
const dev = build === 'prod' ? await startProd() : await startDev();
const report: Record<string, unknown> = {
  machine: `${process.platform} ${process.arch}`,
  date: new Date().toISOString(),
  build,
  files: FILES,
  bigLines: ADDED === undefined ? BIG_LINES : 0,
  changedFiles: CHANGED,
  changedLinesPerFile: SEED ?? LINES_PER_CHANGED,
  changePatchLines: 2 * CHANGED * (SEED ?? LINES_PER_CHANGED),
  // Whether the change's patches were seeded through the test hook, and
  // how many lines the migration itself rewrote per file.
  seeded:
    SEED === undefined
      ? false
      : { linesPerSide: SEED, migratedLinesPerFile: LINES_PER_CHANGED },
  // With PERF_ADDED, how many one-line files version 1 added.
  added: ADDED ?? false,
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
  if (SEED !== undefined) {
    // Replaces the rewrite's stored patches, 50 files a call, signed as
    // Alice, who holds every scope on the repository since she moved it in.
    const [seeded, seedMs] = await timed(async () => {
      let offset = 0;
      for (;;) {
        const res = await alice.fetch(
          `/__test/seed-patches/${org}?repo=perf&version=${changeVersion}&lines=${SEED}&offset=${offset}&limit=50`,
          { method: 'POST' }
        );
        const body = await res.json<{
          ok: boolean;
          value?: { seeded: number; total: number };
        }>();
        if (!body.ok || body.value === undefined) {
          throw new Error(`seeding patches stopped: ${JSON.stringify(body)}`);
        }
        offset += body.value.seeded;
        if (body.value.seeded === 0 || offset >= body.value.total) {
          return offset;
        }
      }
    });
    console.error(`[perf] seeded ${seeded} patches: ${seedMs} ms`);
    report.seedFiles = seeded;
    report.seedMs = seedMs;
  }
  if (migrateOnly) {
    // process.exit skips the finally below, so stop the hub here.
    await dev.stop();
    console.log(JSON.stringify(report, null, 2));
    process.exit(0);
  }

  // 3. The pages, five times each, in a browser signed in as Alice, after a
  // check of what the hub serves. On the production build anything else
  // stops the run before a number is taken.
  const browser = await chromium.launch();
  const served = await servedBuild(browser, dev).catch(async (error) => {
    await browser.close();
    throw error;
  });
  report.served = served;
  console.error(`[perf] served: ${JSON.stringify(served)}`);
  if (build === 'prod' && !served.production) {
    await browser.close();
    throw new Error(
      `PERF_BUILD=prod, but the hub does not serve the production build: ${JSON.stringify(served)}`
    );
  }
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

  // Runs `check`; when it fails, leaves a screenshot next to the test logs.
  async function shot<T>(check: () => Promise<T>): Promise<T> {
    try {
      return await check();
    } catch (error) {
      await page.screenshot({
        path: join(
          import.meta.dir,
          '../../.alchemy/test-logs/perf-failure.png'
        ),
      });
      throw error;
    }
  }
  // Milliseconds from navigation start to the moment `ready` resolves.
  async function since(
    path: string,
    ready: (p: Page) => Promise<void>
  ): Promise<number> {
    await page.goto(`${dev.base}${path}`);
    await shot(() => ready(page));
    return page.evaluate(() => Math.round(performance.now()));
  }

  // On the production build, every timed page must load its module scripts
  // from dist/client too, not only the sign-in page checked above.
  const checkScripts = async (path: string): Promise<void> => {
    if (build !== 'prod') return;
    const scripts = await moduleScripts(page);
    const found = await Promise.all(scripts.map((s) => fromDist(dev, s)));
    if (scripts.length === 0 || found.includes(false)) {
      throw new Error(
        `${path} loads ${JSON.stringify(scripts)}, not hashed assets from dist/client`
      );
    }
  };

  // The first load warms the server (under `alchemy dev`, Vite's module
  // graph) and the browser's cache, and is reported apart; then five timed
  // loads. Each result goes to stderr at once, so a later failure does not
  // lose it.
  const runs = async (path: string, ready: (p: Page) => Promise<void>) => {
    const warm = await since(path, ready);
    await checkScripts(path);
    const out: number[] = [];
    for (let i = 0; i < 5; i++) out.push(await since(path, ready));
    const sorted = [...out].sort((a, b) => a - b);
    const result = { warm, runs: out, median: sorted[2], worst: sorted[4] };
    console.error(`[perf] ${path}: ${JSON.stringify(result)}`);
    return result;
  };

  // The tree and the big file; PERF_ONLY=change skips them.
  async function treeAndFile(): Promise<void> {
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
        .locator(
          `button[data-item-path="changing/"][aria-expanded="${flipped}"]`
        )
        .waitFor({ timeout: 180_000 });
    });
    // The big file, against the design's two targets. One load: navigate,
    // wait until the first line is on screen with its token colours
    // (`firstLines`, from navigation start; `firstText` is the same line on
    // screen in any colour), wait until the whole file has replaced the first
    // lines the page drew as they arrived (`fullView`), then wheel 400,000 px
    // down and wait until a line from there is on screen with its colours
    // (`scroll`, from the wheel event's own timestamp). `untilScrolled` is
    // navigation start to the end of the scroll, the span the combined time
    // before this covered, though that one did not wait for colours. The
    // check starts as soon as the navigation commits, since the first lines
    // can be on screen before the page's load event.
    const filePath = `/${org}/perf/tree/big.ts`;
    const fileLoad = () =>
      shot(async () => {
        await page.goto(`${dev.base}${filePath}`, { waitUntil: 'commit' });
        const first = /^export function f0\(x: number\)/;
        const [firstText, firstLines] = await Promise.all([
          lineOnScreen(page, first),
          lineOnScreen(page, first, { highlighted: true }),
        ]);
        // The page draws a large file's first lines as they arrive, then the
        // whole file once a worker has highlighted it; only the whole file
        // scrolls that far.
        const fullView = Math.round(
          await (
            await page.waitForFunction(
              () =>
                document.querySelector('[data-file-state="full"]') === null
                  ? 0
                  : performance.now(),
              undefined,
              { polling: 'raf', timeout: 180_000 }
            )
          ).jsonValue()
        );
        await page.mouse.move(900, 500);
        await page.evaluate(() => {
          addEventListener(
            'wheel',
            (event) =>
              Object.assign(window, { __perfWheelAt: event.timeStamp }),
            { once: true, capture: true, passive: true }
          );
        });
        await page.mouse.wheel(0, 400_000);
        const untilScrolled = await lineOnScreen(
          page,
          /^export function f[0-9]{4,}\(/,
          { highlighted: true }
        );
        const wheelAt = await page.evaluate(
          () => (window as unknown as { __perfWheelAt?: number }).__perfWheelAt
        );
        if (wheelAt === undefined || wheelAt < fullView) {
          throw new Error(`the wheel event was not seen after the whole file`);
        }
        return {
          firstText,
          firstLines,
          fullView,
          wheelAt: Math.round(wheelAt),
          scroll: Math.round(untilScrolled - wheelAt),
          untilScrolled,
        };
      });
    const fileWarm = await fileLoad();
    console.error(`[perf] ${filePath} warm-up: ${JSON.stringify(fileWarm)}`);
    await checkScripts(filePath);
    const fileRuns: Awaited<ReturnType<typeof fileLoad>>[] = [];
    for (let i = 0; i < 5; i++) {
      fileRuns.push(await fileLoad());
      console.error(`[perf] ${filePath}: ${JSON.stringify(fileRuns.at(-1))}`);
    }
    const fileStat = (key: keyof (typeof fileRuns)[number]) => {
      const out = fileRuns.map((r) => r[key]);
      const sorted = [...out].sort((a, b) => a - b);
      return {
        warm: fileWarm[key],
        runs: out,
        median: sorted[2],
        worst: sorted[4],
      };
    };
    report.file = {
      firstText: fileStat('firstText'),
      firstLines: fileStat('firstLines'),
      fullView: fileStat('fullView'),
      scroll: fileStat('scroll'),
      untilScrolled: fileStat('untilScrolled'),
    };
    console.error(`[perf] file: ${JSON.stringify(report.file)}`);
  }
  if (!changeOnly) await treeAndFile();

  // The change against the design's two targets, from one warm-up load and
  // then five. `firstLine`: navigation start to the first changed line on
  // screen with its colours. `nextPart`: once the first part is all on the
  // page, one wheel to the end of what is shown, then the next part's first
  // line on screen with its colours, from the wheel event's own timestamp.
  // `readAhead` says whether the next part had finished downloading before
  // that wheel. The parts come from the page data.
  const changePath = `/${org}/perf/changes/${changeVersion}`;
  const changeData: {
    files: { path: string }[];
    parts: { start: number; count: number }[];
  } = await page.evaluate(async (url) => {
    const res = await fetch(url);
    return res.json();
  }, `/api/changes/${org}/perf/${changeVersion}`);
  const [firstPart, nextPart] = changeData.parts;
  // The first and the last rewritten line of changing/c<n>.ts in the new
  // version, as the migration wrote them or as the hook seeded them. With
  // PERF_ADDED, the one line of an added file, which is both.
  const lineOf = (path: string | undefined, which: 'first' | 'last') => {
    if (ADDED !== undefined) {
      const at = /^src\/pkg([0-9]+)\/file([0-9]+)\.ts$/.exec(path ?? '');
      if (at === null) throw new Error(`no added file at ${path}`);
      return new RegExp(
        `^${smallLine(Number(at[1]) * 100 + Number(at[2]))}`.replaceAll(
          /[.*+?${}()|[\]\\]/g,
          '\\$&'
        )
      );
    }
    const n = /^changing\/c([0-9]+)\.ts$/.exec(path ?? '')?.[1];
    if (path === undefined || n === undefined) {
      throw new Error(`no changed file at ${path}`);
    }
    if (SEED !== undefined) {
      const line =
        which === 'first'
          ? seededFirstLine(path, SEED)
          : `export const seed_${SEED - 1} = ${2 * SEED - 1}; // ${path}`;
      return new RegExp(`^${line.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);
    }
    const l = which === 'first' ? 0 : LINES_PER_CHANGED - 1;
    return new RegExp(`^export const value_${n}_${l} = ${2000 + l};`);
  };
  const firstLineOf = (path: string | undefined) => lineOf(path, 'first');
  const firstPattern = firstLineOf(changeData.files[0]?.path);
  const nextPattern =
    nextPart === undefined
      ? undefined
      : firstLineOf(changeData.files[nextPart.start]?.path);
  report.changeParts = {
    count: changeData.parts.length,
    first: firstPart,
    next: nextPart,
  };
  // A next part not on screen with its colours within 60 s of the wheel,
  // sixty times the target, is recorded as not shown and the loads go on.
  // This notes what the page held then: how many files CodeView holds, its
  // own scroll position and height, the status line, and where the next
  // part's first line is (`nextLineTop`, px from the top of the window, or
  // null when no such line is drawn), with a screenshot. Then a 300 px wheel
  // down, a few notches of a reader's wheel, and `afterNudge`: ms from it
  // until that line is on screen with its colours, or null after 10 s.
  async function notShown(pattern: RegExp) {
    type Viewer = {
      items?: unknown[];
      getScrollHeight(): number;
      getScrollTop(): number;
      getHeight(): number;
    };
    const state = await page.evaluate((source) => {
      const v = (window as unknown as { __INSTANCE?: Viewer }).__INSTANCE;
      const re = new RegExp(source);
      let nextLineTop: number | null = null;
      for (const host of document.querySelectorAll('diffs-container')) {
        for (const line of host.shadowRoot?.querySelectorAll('[data-line]') ??
          []) {
          if (re.test(line.textContent ?? ''))
            nextLineTop = Math.round(line.getBoundingClientRect().top);
        }
      }
      return {
        items: v?.items?.length ?? null,
        scrollTop: v === undefined ? null : Math.round(v.getScrollTop()),
        scrollHeight: v === undefined ? null : Math.round(v.getScrollHeight()),
        height: v === undefined ? null : Math.round(v.getHeight()),
        status:
          document.querySelector('[data-testid="change-window"]')
            ?.textContent ?? null,
        nextLineTop,
        windowHeight: innerHeight,
      };
    }, pattern.source);
    const screenshot = join(
      import.meta.dir,
      `../../.alchemy/test-logs/perf-next-part-${Date.now()}.png`
    );
    await page.screenshot({ path: screenshot });
    const nudgeAt = await page.evaluate(() => performance.now());
    await page.mouse.wheel(0, 300);
    const after = await lineOnScreen(page, pattern, {
      highlighted: true,
      timeout: 10_000,
    }).catch(() => undefined);
    return {
      stuck: state,
      screenshot,
      afterNudge: after === undefined ? null : Math.round(after - nudgeAt),
    };
  }
  const changeLoad = () =>
    shot(async () => {
      await page.goto(`${dev.base}${changePath}`, { waitUntil: 'commit' });
      const firstLine = await lineOnScreen(page, firstPattern, {
        highlighted: true,
        timeout: 600_000,
      });
      if (firstPart === undefined || nextPattern === undefined)
        return { firstLine };
      await page
        .getByText(windowLabel(0, firstPart.count, changeData.files.length), {
          exact: true,
        })
        .waitFor({ timeout: 600_000 });
      const scroller = page.getByTestId('change-scroller');
      const box = await scroller.boundingBox();
      if (box === null) throw new Error('the change has no scroller');
      await page.mouse.move(box.x + box.width / 2, box.y + 200);
      const left = await scroller.evaluate(
        (el) => el.scrollHeight - el.scrollTop - el.clientHeight
      );
      await page.evaluate(() => {
        addEventListener(
          'wheel',
          (event) => Object.assign(window, { __perfWheelAt: event.timeStamp }),
          { once: true, capture: true, passive: true }
        );
      });
      await page.mouse.wheel(0, left + 1_000);
      const nextAt = await lineOnScreen(page, nextPattern, {
        highlighted: true,
        timeout: 60_000,
      }).catch(() => undefined);
      const wheelAt = await page.evaluate(
        () => (window as unknown as { __perfWheelAt?: number }).__perfWheelAt
      );
      if (wheelAt === undefined)
        throw new Error('the wheel event was not seen');
      if (nextAt === undefined) {
        return {
          firstLine,
          wheelAt: Math.round(wheelAt),
          nextPart: null,
          ...(await notShown(nextPattern)),
        };
      }
      const readAhead = await page.evaluate(
        (at) =>
          performance
            .getEntriesByType('resource')
            .some(
              (e) =>
                new URL(e.name).searchParams.get('part') === '1' &&
                (e as PerformanceResourceTiming).responseEnd > 0 &&
                (e as PerformanceResourceTiming).responseEnd <= at
            ),
        wheelAt
      );
      return {
        firstLine,
        wheelAt: Math.round(wheelAt),
        nextPart: Math.round(nextAt - wheelAt),
        readAhead,
      };
    });
  const changeWarm = await changeLoad();
  console.error(`[perf] ${changePath} warm-up: ${JSON.stringify(changeWarm)}`);
  await checkScripts(changePath);
  const changeRuns: Awaited<ReturnType<typeof changeLoad>>[] = [];
  for (let i = 0; i < 5; i++) {
    changeRuns.push(await changeLoad());
    console.error(`[perf] ${changePath}: ${JSON.stringify(changeRuns.at(-1))}`);
  }
  const changeStat = (key: 'firstLine' | 'nextPart') => {
    const out = changeRuns.map((r) =>
      key in r ? r[key as keyof typeof r] : undefined
    );
    const numbers = out.filter((n): n is number => typeof n === 'number');
    const sorted = [...numbers].sort((a, b) => a - b);
    return {
      warm:
        key in changeWarm
          ? changeWarm[key as keyof typeof changeWarm]
          : undefined,
      runs: out,
      median: sorted[Math.floor((sorted.length - 1) / 2)],
      worst: sorted.at(-1),
    };
  };
  report.change = {
    firstLine: changeStat('firstLine'),
    nextPart: changeStat('nextPart'),
    readAhead: changeRuns.map((r) => ('readAhead' in r ? r.readAhead : null)),
  };
  console.error(`[perf] change: ${JSON.stringify(report.change)}`);

  // The whole change, in one more load: the first changed line, then a
  // wheel to the end of what is shown whenever no file has shown for 2 s,
  // until the last file is in the view, then a wheel to the end and the
  // last file's last line on screen with its colours. `ms` runs from just
  // before the first wheel. `steps` notes each time more files showed: how
  // far into the change the view reaches (`shown`, one past the index of
  // its last file), how many files it holds (`held`), ms since the first
  // wheel, the main thread's JS heap in MiB (CDP Performance.getMetrics,
  // JSHeapUsedSize) and the renderer's resident memory, workers included
  // (`rendererMemory`). `renderers` is each renderer's most resident memory
  // since it started, read at the end. A crash of the tab ends the walk with
  // what had shown by then, and `reached` says whether the last line was
  // seen.
  //
  // When no file has shown for 2 minutes of wheels, `stalled` notes where
  // CodeView and its scroller stood, with a screenshot, and the walk goes on
  // the other way a reader has: the last file chosen in the tree, which
  // shows every part up to it and scrolls to it. `tree` times that from the
  // click until the last file's first line is on screen with its colours,
  // with the same memory every 2 s.
  async function toLastFile() {
    const total = changeData.files.length;
    const lastPattern = lineOf(changeData.files.at(-1)?.path, 'last');
    let crashed = false;
    page.once('crash', () => {
      crashed = true;
    });
    const steps: {
      shown: number;
      held: number;
      ms: number;
      heapMiB: number;
      rssMiB: number;
    }[] = [];
    const out = {
      reached: false,
      parts: changeData.parts.length,
      files: total,
      firstLine: undefined as number | undefined,
      ms: undefined as number | undefined,
      wheels: 0,
      peakHeapMiB: 0,
      shown: 0,
      mostHeld: 0,
      crashed: false,
      error: undefined as string | undefined,
      renderers: [] as ReturnType<typeof rendererMemory>,
      steps,
      stalled: undefined as unknown,
      tree: undefined as
        | {
            reached: boolean;
            ms?: number;
            shown: number;
            steps: (typeof steps)[number][];
          }
        | undefined,
    };
    type Viewer = {
      items?: { item: { id: string } }[];
      scrollPageOffset?: number;
      getScrollHeight(): number;
      getScrollTop(): number;
      getHeight(): number;
    };
    // How far into the change the view reaches, one past the index of the
    // last file it holds, and how many files it holds. Pierre's CodeView
    // leaves itself on window.__INSTANCE.
    const paths = changeData.files.map((f) => f.path);
    const viewNow = async () => {
      const ids = await page.evaluate(() => {
        const items = (window as unknown as { __INSTANCE?: Viewer }).__INSTANCE
          ?.items;
        return {
          last: items?.at(-1)?.item.id ?? null,
          held: items?.length ?? 0,
        };
      });
      const shown = ids.last === null ? 0 : paths.indexOf(ids.last) + 1;
      out.mostHeld = Math.max(out.mostHeld, ids.held);
      return { shown, held: ids.held };
    };
    const shownNow = async () => (await viewNow()).shown;
    // A wheel past the end of what is shown, by CodeView's own measure of
    // the change's height, which is larger than the scroller's.
    const wheelToEnd = async () => {
      const left = await page.evaluate(() => {
        const v = (window as unknown as { __INSTANCE?: Viewer }).__INSTANCE;
        return v === undefined
          ? 0
          : v.getScrollHeight() - v.getScrollTop() - v.getHeight();
      });
      await page.mouse.wheel(0, Math.max(0, left) + 1_000);
      out.wheels += 1;
    };
    try {
      await page.goto(`${dev.base}${changePath}`, { waitUntil: 'commit' });
      out.firstLine = await lineOnScreen(page, firstPattern, {
        highlighted: true,
        timeout: 600_000,
      });
      const cdp = await context.newCDPSession(page);
      await cdp.send('Performance.enable');
      const heapMiB = async () => {
        const { metrics } = await cdp.send('Performance.getMetrics');
        const used =
          metrics.find((m) => m.name === 'JSHeapUsedSize')?.value ?? 0;
        const mib = Math.round(used / (1024 * 1024));
        out.peakHeapMiB = Math.max(out.peakHeapMiB, mib);
        return mib;
      };
      const box = await page.getByTestId('change-scroller').boundingBox();
      if (box === null) throw new Error('the change has no scroller');
      await page.mouse.move(box.x + box.width / 2, box.y + 200);
      const started = await page.evaluate(() => performance.now());
      const since = async () =>
        Math.round((await page.evaluate(() => performance.now())) - started);
      out.shown = await shownNow();
      let still = 0;
      while (out.shown < total) {
        await wheelToEnd();
        const before = out.shown;
        const last = paths[before - 1] ?? null;
        await page
          .waitForFunction(
            (prev) =>
              (
                window as unknown as { __INSTANCE?: Viewer }
              ).__INSTANCE?.items?.at(-1)?.item.id !== prev,
            last,
            { timeout: 2_000, polling: 100 }
          )
          .catch(() => undefined);
        const now = await viewNow();
        if (now.shown > before) {
          out.shown = now.shown;
          still = 0;
          steps.push({
            shown: now.shown,
            held: now.held,
            ms: await since(),
            heapMiB: await heapMiB(),
            rssMiB: Math.max(0, ...rendererMemory().map((r) => r.nowMiB)),
          });
          console.error(
            `[perf] to the last file: ${JSON.stringify(steps.at(-1))} of ${total}`
          );
        } else if (++still >= 60) {
          out.stalled = {
            ...(await page.evaluate(() => {
              const v = (window as unknown as { __INSTANCE?: Viewer })
                .__INSTANCE;
              const el = document.querySelector(
                '[data-testid="change-scroller"]'
              );
              return {
                scrollTop:
                  v === undefined ? null : Math.round(v.getScrollTop()),
                scrollHeight:
                  v === undefined ? null : Math.round(v.getScrollHeight()),
                height: v === undefined ? null : Math.round(v.getHeight()),
                pageOffset: v?.scrollPageOffset ?? null,
                domScrollTop: el === null ? null : Math.round(el.scrollTop),
                domScrollHeight: el?.scrollHeight ?? null,
                domClientHeight: el?.clientHeight ?? null,
              };
            })),
            ms: await since(),
            screenshot: join(
              import.meta.dir,
              `../../.alchemy/test-logs/perf-stalled-${Date.now()}.png`
            ),
          };
          await page.screenshot({
            path: (out.stalled as { screenshot: string }).screenshot,
          });
          console.error(
            `[perf] to the last file stalled: ${JSON.stringify(out.stalled)}`
          );
          break;
        }
      }
      if (out.shown >= total) {
        await wheelToEnd();
        const lastAt = await lineOnScreen(page, lastPattern, {
          highlighted: true,
          timeout: 600_000,
        });
        out.ms = Math.round(lastAt - started);
        out.reached = true;
      } else {
        const lastPath = changeData.files.at(-1)?.path ?? '';
        const lastFirst = lineOf(lastPath, 'first');
        const tree = {
          reached: false,
          ms: undefined as number | undefined,
          shown: out.shown,
          steps: [] as (typeof steps)[number][],
        };
        out.tree = tree;
        await page
          .getByPlaceholder('Search')
          .fill(lastPath.split('/').at(-1) ?? '');
        const clicked = await page.evaluate(() => performance.now());
        await page.locator(`button[data-item-path="${lastPath}"]`).click();
        for (let tries = 0; tries < 300 && !tree.reached; tries++) {
          const seen = await lineOnScreen(page, lastFirst, {
            highlighted: true,
            timeout: 2_000,
          }).catch(() => undefined);
          const now = await viewNow();
          tree.shown = now.shown;
          tree.steps.push({
            shown: now.shown,
            held: now.held,
            ms: Math.round(
              (await page.evaluate(() => performance.now())) - clicked
            ),
            heapMiB: await heapMiB(),
            rssMiB: Math.max(0, ...rendererMemory().map((r) => r.nowMiB)),
          });
          console.error(
            `[perf] the last file from the tree: ${JSON.stringify(tree.steps.at(-1))} of ${total}`
          );
          if (seen !== undefined) {
            tree.reached = true;
            tree.ms = Math.round(seen - clicked);
          }
        }
      }
      await heapMiB();
      await cdp.detach();
    } catch (error) {
      out.error = String(error).slice(0, 1_000);
    }
    out.crashed = crashed;
    out.renderers = rendererMemory();
    return out;
  }
  report.toLastFile = await toLastFile();
  console.error(
    `[perf] to the last file: ${JSON.stringify(report.toLastFile)}`
  );
  await browser.close();
} finally {
  await dev.stop();
}
console.log(JSON.stringify(report, null, 2));

// The memory of each Chromium renderer under this process, in MiB, from
// /proc: VmHWM, the most it has held resident since it started, and VmRSS,
// what it holds now. Pierre's highlighting workers run in the renderer, so
// this is the tab's whole memory. A renderer serves every load of a context,
// so its peak covers them all. Empty where /proc is missing.
function rendererMemory(): { pid: number; peakMiB: number; nowMiB: number }[] {
  const table = spawnSync('ps', ['-eo', 'pid=,ppid=,args='], {
    encoding: 'utf8',
  }).stdout;
  const parent = new Map<number, number>();
  const renderers: number[] = [];
  for (const line of table.split('\n')) {
    const [pid, ppid, ...args] = line.trim().split(/\s+/);
    parent.set(Number(pid), Number(ppid));
    if (args.includes('--type=renderer')) renderers.push(Number(pid));
  }
  const mine = (pid: number) => {
    for (let p = parent.get(pid); p !== undefined && p > 1; p = parent.get(p))
      if (p === process.pid) return true;
    return false;
  };
  const out: { pid: number; peakMiB: number; nowMiB: number }[] = [];
  for (const pid of renderers.filter(mine)) {
    let status = '';
    try {
      status = readFileSync(`/proc/${pid}/status`, 'utf8');
    } catch {
      continue;
    }
    const kib = (field: string) =>
      Number(new RegExp(`^${field}:\\s+(\\d+) kB`, 'm').exec(status)?.[1] ?? 0);
    out.push({
      pid,
      peakMiB: Math.round(kib('VmHWM') / 1024),
      nowMiB: Math.round(kib('VmRSS') / 1024),
    });
  }
  return out;
}

// The src of each module script on the page, such as /assets/index-R9sU3vcz.js
// in a production build or /@vite/client under `alchemy dev`.
function moduleScripts(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll('script[type="module"][src]')].map(
      (s) => s.getAttribute('src') ?? ''
    )
  );
}

// Whether `src` names a content-hashed file in dist/client, such as
// /assets/index-R9sU3vcz.js, and the hub serves exactly that file's bytes.
async function fromDist(dev: Dev, src: string): Promise<boolean> {
  if (!/^\/assets\/[^/]+-[\w-]{8}\.js$/.test(src)) return false;
  let file: Buffer;
  try {
    file = readFileSync(join(clientDir, src));
  } catch {
    return false;
  }
  const res = await fetch(`${dev.base}${src}`);
  if (!res.ok) return false;
  return Buffer.compare(file, Buffer.from(await res.arrayBuffer())) === 0;
}

// What the hub serves, read in a browser context of its own: the sign-in
// page's module scripts, whether each comes from dist/client, and the
// bundleType React DOM hands the React DevTools hook as it starts, 0 in a
// production build and 1 in a development one. The hook here is a stand-in
// that only records it. React calls the hook on every commit, so it stays
// out of the context that takes the timings.
async function servedBuild(browser: Browser, dev: Dev) {
  const context = await browser.newContext();
  try {
    await context.addInitScript(() => {
      const bundleTypes: number[] = [];
      Object.assign(window, {
        __perfBundleTypes: bundleTypes,
        __REACT_DEVTOOLS_GLOBAL_HOOK__: {
          supportsFiber: true,
          renderers: new Map(),
          inject(internals: { bundleType?: number }) {
            bundleTypes.push(internals.bundleType ?? -1);
            return bundleTypes.length;
          },
          checkDCE() {},
          onCommitFiberRoot() {},
          onCommitFiberUnmount() {},
          onPostCommitFiberRoot() {},
        },
      });
    });
    const page = await context.newPage();
    await page.goto(`${dev.base}/sign-in`);
    await page.waitForSelector('html[data-hydrated]', { timeout: 120_000 });
    const scripts = await moduleScripts(page);
    const fromDistClient = await Promise.all(
      scripts.map((s) => fromDist(dev, s))
    );
    const reactBundleTypes = await page.evaluate(
      () =>
        (window as unknown as { __perfBundleTypes: number[] }).__perfBundleTypes
    );
    return {
      scripts,
      fromDistClient,
      reactBundleTypes,
      production:
        scripts.length > 0 &&
        !fromDistClient.includes(false) &&
        reactBundleTypes.length > 0 &&
        reactBundleTypes.every((t) => t === 0),
    };
  } finally {
    await context.close();
  }
}
