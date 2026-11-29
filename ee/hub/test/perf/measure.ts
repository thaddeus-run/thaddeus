// Measures ThadHub against the THA-54 performance targets (spec section 7) on
// this machine, under alchemy dev:
//
//   - a tree of 50,000 files interactive within 1 second,
//   - a 100,000-line file highlighted and scrollable within 3 seconds,
//   - a change of 100,000 lines across 200 files highlighted and scrollable
//     within 3 seconds.
//
// It builds the repository with the compiled CLI on a real keyless server,
// moves it into ThadHub with `thaddeus hub migrate`, then opens each page five
// times in Chromium and times from navigation start. Run it with
//
//   CI= moon run cli:compile && cd ee/hub && bun test/perf/measure.ts
//
// and it prints one JSON report. It is not part of `moonx hub:test`.
import { ready } from '@thaddeus.run/identity';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Page } from 'playwright';

import { lastEmail, signInByMagicLink } from '../support/browser';
import { startDev } from '../support/dev';
import { createOrg } from '../support/hub';
import { freePort } from '../support/ports';

await ready();
const binary = resolve(
  import.meta.dir,
  '../../../../packages/cli/release/thaddeus'
);
const root = mkdtempSync(join(tmpdir(), 'thadhub-perf-'));
const home = join(root, 'home');
mkdirSync(home, { recursive: true });
const org = 'perf';
// PERF_SCALE=small rehearses the whole script on a small repository.
const small = process.env.PERF_SCALE === 'small';
const FILES = small ? 1_000 : 50_000;
const CHANGED = small ? 20 : 200;
const LINES_PER_CHANGED = small ? 50 : 500;
const BIG_LINES = small ? 2_000 : 100_000;

async function cli(args: string[], cwd = root): Promise<string> {
  const proc = Bun.spawn([binary, ...args], {
    cwd,
    env: { ...process.env, HOME: home },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0)
    throw new Error(
      `thaddeus ${args.join(' ')} exited ${code}: ${out}\n${err}`
    );
  return out;
}

const timed = async <T>(run: () => Promise<T>): Promise<[T, number]> => {
  const start = performance.now();
  const value = await run();
  return [value, Math.round(performance.now() - start)];
};

// 1. The repository: 50,000 files in all, one of them 100,000 lines long, and
// a second version that rewrites every line of 200 files.
const work = join(root, 'repo');
const changedLine = (file: number, line: number, version: number) =>
  `export const value_${file}_${line} = ${version * 1000 + line}; // ${'x'.repeat(20)}\n`;
let written = 0;
for (let d = 0; written < FILES - CHANGED - 1; d++) {
  const dir = join(work, 'src', `pkg${String(d).padStart(3, '0')}`);
  mkdirSync(dir, { recursive: true });
  for (let f = 0; f < 100 && written < FILES - CHANGED - 1; f++, written++) {
    writeFileSync(join(dir, `file${f}.ts`), `export const id = ${written};\n`);
  }
}
mkdirSync(join(work, 'changing'), { recursive: true });
for (let c = 0; c < CHANGED; c++) {
  let text = '';
  for (let l = 0; l < LINES_PER_CHANGED; l++) text += changedLine(c, l, 1);
  writeFileSync(join(work, 'changing', `c${c}.ts`), text);
}
let big = '';
for (let l = 0; l < BIG_LINES; l++)
  big += `export function f${l}(x: number): number { return x * ${l} + ${l % 7}; }\n`;
writeFileSync(join(work, 'big.ts'), big);

const port = await freePort();
const server = `http://localhost:${port}`;
// The default quotas allow 10,000 new objects an hour and a smaller request
// body than one push of this repository needs.
const keyless = spawn(
  binary,
  [
    'serve',
    '--data',
    join(root, 'data'),
    '--port',
    String(port),
    '--max-objects',
    '1000000',
    '--object-creation-limit',
    '1000000',
    '--max-request-body-bytes',
    String(1024 * 1024 * 1024),
  ],
  {
    env: { ...process.env, HOME: home },
    stdio: 'ignore',
  }
);
// Stops the keyless server and removes the scratch directory however this
// script ends, since /tmp may be memory.
process.on('exit', () => {
  keyless.kill('SIGINT');
  rmSync(root, { recursive: true, force: true });
});
for (let i = 0; i < 100; i++) {
  if ((await fetch(`${server}/version`).catch(() => null))?.ok === true) break;
  await Bun.sleep(100);
}
await cli(['identity', 'init']);
await cli(['use', server]);
await cli(['init', 'acme/perf'], work);
const [, firstPushMs] = await timed(() => cli(['push', '-m', 'first'], work));
for (let c = 0; c < CHANGED; c++) {
  let text = '';
  for (let l = 0; l < LINES_PER_CHANGED; l++) text += changedLine(c, l, 2);
  writeFileSync(join(work, 'changing', `c${c}.ts`), text);
}
const [, secondPushMs] = await timed(() => cli(['push', '-m', 'second'], work));

// 2. ThadHub, a signed-in admin, a linked machine, and the migration.
const dev = await startDev();
const report: Record<string, unknown> = {
  machine: `${process.platform} ${process.arch}`,
  date: new Date().toISOString(),
  files: FILES,
  firstPushMs,
  secondPushMs,
};
try {
  const alice = await signInByMagicLink(dev.base, 'alice@hub.test');
  await createOrg(alice, org);
  const login = Bun.spawn([binary, 'hub', 'login', dev.base], {
    env: { ...process.env, HOME: home },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  let out = '';
  const reader = login.stdout.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += new TextDecoder().decode(value);
    const code = /and enter ([A-Z]{4}-[A-Z]{4})/.exec(out)?.[1];
    if (code !== undefined) {
      await alice.json('/api/hub/link/approve', { userCode: code });
      break;
    }
  }
  reader.releaseLock();
  await login.exited;
  const [migrated, migrateMs] = await timed(() =>
    cli(['hub', 'migrate', server, 'acme/perf', '--to', `${org}/perf`])
  );
  report.migrateMs = migrateMs;
  report.migrateOutput = migrated.trim().split('\n').at(-1);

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
  const runs = async (path: string, ready: (p: Page) => Promise<void>) => {
    await since(path, ready); // warm the dev server's module graph once
    const out: number[] = [];
    for (let i = 0; i < 5; i++) out.push(await since(path, ready));
    const sorted = [...out].sort((a, b) => a - b);
    return { runs: out, median: sorted[2], worst: sorted[4] };
  };

  // The tree accepts a click: the `changing` folder row answers by flipping
  // whether it is expanded. Rows are buttons in the tree's open shadow root.
  report.tree = await runs(`/${org}/perf/tree`, async (p) => {
    // Row names are split for truncation, so match the row by its path.
    const row = p.locator('button[data-item-path="changing/"]');
    await row.waitFor({ timeout: 60_000 });
    const flipped =
      (await row.getAttribute('aria-expanded')) === 'true' ? 'false' : 'true';
    await row.click();
    await p
      .locator(`button[data-item-path="changing/"][aria-expanded="${flipped}"]`)
      .waitFor({ timeout: 60_000 });
  });
  // The big file: its first lines are highlighted, and scrolling far down
  // renders lines from there.
  report.file = await runs(`/${org}/perf/tree/big.ts`, async (p) => {
    const view = p.getByTestId('file');
    await view
      .getByText('export function f0(x: number)')
      .waitFor({ timeout: 60_000 });
    await p.mouse.move(900, 500);
    await p.mouse.wheel(0, 400_000);
    await view
      .getByText(/export function f[0-9]{4,}\(/)
      .first()
      .waitFor({ timeout: 60_000 });
  });
  // The change: the first diff is highlighted, and scrolling renders more.
  report.change = await runs(`/${org}/perf/changes/2`, async (p) => {
    const view = p.getByTestId('diff');
    await view
      .getByText('export const value_0_0 = 2000;')
      .first()
      .waitFor({ timeout: 60_000 });
    await p.mouse.move(900, 500);
    await p.mouse.wheel(0, 200_000);
    await view
      .getByText(/export const value_[1-9][0-9]*_0 = 2000;/)
      .first()
      .waitFor({ timeout: 60_000 });
  });
  await browser.close();
} finally {
  keyless.kill('SIGINT');
  await dev.stop();
  rmSync(root, { recursive: true, force: true });
}
console.log(JSON.stringify(report, null, 2));
