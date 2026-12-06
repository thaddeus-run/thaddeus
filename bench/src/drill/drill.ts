import { Identity, ready } from '@thaddeus.run/identity';
import { randomBytes } from 'node:crypto';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';

import { type CliOutcome, runCli, writeCliHome } from '../e2e/home';
import { type RunningServe, startServe } from '../e2e/serve';

// The backup, restore, migration and rollback drill (THA-18). It drives the
// compiled CLI against real `thaddeus serve` processes through every step an
// operator takes in docs/backend-recovery.md, checks what a user sees after
// each one, and records every step with what it observed. Nothing here is
// mocked: the stores are real directories and, with --s3, a real bucket.

export const DRILL_VERSION = 1;

/** One step of the drill and what it observed. */
export interface DrillStep {
  readonly phase: string;
  readonly name: string;
  readonly ok: boolean;
  readonly ms: number;
  /** The command output or comparison that decided the step. */
  readonly detail: string;
}

export interface DrillResult {
  readonly version: typeof DRILL_VERSION;
  readonly startedAt: string;
  /** Where the store moves in the migration phase. */
  readonly migrationTarget: 'directory' | 's3';
  readonly ok: boolean;
  readonly ms: number;
  readonly steps: readonly DrillStep[];
}

export interface DrillOptions {
  /** The command that runs the CLI, from cliCommand(). */
  readonly cli: readonly string[];
  /** An empty directory the drill owns. */
  readonly workDir: string;
  /**
   * Migrate to this bucket prefix instead of a second directory. The drill
   * adds a fresh sub-prefix, so the prefix itself may hold other drills.
   */
  readonly s3?: { readonly url: string; readonly endpoint?: string };
  /** Called with one line per finished step. */
  readonly log?: (line: string) => void;
}

// How long one CLI command may take before the drill calls it hung.
const COMMAND_TIMEOUT_MS = 120_000;
// How much of a command's output a failed step keeps.
const OUTPUT_TAIL_CHARS = 1_500;

// A user: an identity with a HOME of its own. A user who moves to a clean
// environment keeps the key and gets a new HOME.
interface User {
  readonly did: string;
  readonly seed: Uint8Array;
  readonly home: string;
}

class StepFailed extends Error {}

/** Runs the whole drill. Stops at the first failed step. */
export async function runDrill(opts: DrillOptions): Promise<DrillResult> {
  await ready();
  const started = performance.now();
  const startedAt = new Date().toISOString();
  const steps: DrillStep[] = [];
  const log = opts.log ?? (() => {});
  const work = opts.workDir;
  const cli = opts.cli;
  const s3Flags =
    opts.s3?.endpoint === undefined ? [] : ['--s3-endpoint', opts.s3.endpoint];
  let server: RunningServe | undefined;
  let port: number | undefined;

  const step = async (
    phase: string,
    name: string,
    body: () => Promise<string>
  ): Promise<string> => {
    const t0 = performance.now();
    let ok = false;
    let detail: string;
    try {
      detail = await body();
      ok = true;
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error);
    }
    const ms = Math.round(performance.now() - t0);
    steps.push({ phase, name, ok, ms, detail });
    log(
      `${ok ? 'ok  ' : 'FAIL'} ${phase}: ${name} (${ms} ms)\n     ${detail.split('\n').join('\n     ')}`
    );
    if (!ok) throw new StepFailed(`${phase}: ${name}`);
    return detail;
  };

  const user = (
    label: string,
    seed: Uint8Array = new Uint8Array(randomBytes(32))
  ): User => {
    const home = join(
      work,
      'homes',
      `${label}-${randomBytes(4).toString('hex')}`
    );
    writeCliHome(home, seed);
    return { did: Identity.fromSeed(seed).did, seed, home };
  };
  // The same person on a clean machine: same key, empty HOME.
  const moved = (label: string, from: User): User => user(label, from.seed);

  const cliAs = (
    who: User | string,
    cwd: string,
    args: readonly string[]
  ): Promise<CliOutcome> => {
    mkdirSync(cwd, { recursive: true });
    return runCli(cli, args, {
      home: typeof who === 'string' ? who : who.home,
      cwd,
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
  };
  // Runs a command that must exit with `code` and returns its output.
  const expectCode = async (
    code: number,
    who: User | string,
    cwd: string,
    args: readonly string[]
  ): Promise<string> => {
    const outcome = await cliAs(who, cwd, args);
    const output = outcome.output.trim();
    if (outcome.code !== code) {
      throw new Error(
        `thaddeus ${args.join(' ')} exited ${outcome.code}, expected ${code}: ${output.slice(-OUTPUT_TAIL_CHARS)}`
      );
    }
    return output;
  };
  const must = (who: User | string, cwd: string, args: readonly string[]) =>
    expectCode(0, who, cwd, args);

  // The store commands run as an operator with no identity.
  const operator = join(work, 'homes', 'operator');
  mkdirSync(operator, { recursive: true });
  const store = (args: readonly string[]) => must(operator, work, args);
  // The line that reports a command's result. The store commands also print
  // progress lines ("read 25 keys") on stderr, which are skipped.
  const lastLine = (text: string): string =>
    text
      .split('\n')
      .filter((line) => !/^(read|copied) \d+ keys$/.test(line))
      .at(-1) ?? '';

  const serve = async (location: string): Promise<string> => {
    const s3 = location.startsWith('s3://');
    server = await startServe({
      cli,
      root: s3 ? undefined : location,
      flags: s3 ? ['--s3', location, ...s3Flags] : [],
      ...(port === undefined ? {} : { port }),
    });
    port = server.port;
    return `serving ${location} on ${server.url} (pid ${server.pid})`;
  };
  const stop = async (): Promise<string> => {
    const running = server;
    server = undefined;
    if (running === undefined) return 'no server was running';
    await running.stop();
    return `stopped pid ${running.pid}`;
  };
  const url = (): string => {
    if (server === undefined) throw new Error('no server is running');
    return server.url;
  };

  let clones = 0;
  // A fresh clone of the repository and its `log`, as a user who never had
  // a checkout would see it.
  const freshClone = async (
    who: User,
    label: string
  ): Promise<{ dir: string; log: string; files: Record<string, string> }> => {
    const dir = join(work, 'clones', `${label}-${clones++}`);
    mkdirSync(dirname(dir), { recursive: true });
    await must(who, dirname(dir), [
      'clone',
      'acme/web',
      dir,
      '--server',
      url(),
    ]);
    return { dir, log: await must(who, dir, ['log']), files: filesOf(dir) };
  };
  const sameAs = (
    what: string,
    expected: { log: string; files: Record<string, string> },
    actual: { log: string; files: Record<string, string> }
  ): string => {
    if (actual.log !== expected.log) {
      throw new Error(
        `${what}: log differs\n--- expected\n${expected.log}\n--- actual\n${actual.log}`
      );
    }
    const a = JSON.stringify(expected.files);
    const b = JSON.stringify(actual.files);
    if (a !== b) throw new Error(`${what}: files differ: ${a} vs ${b}`);
    const ops = actual.log.split('\n').filter((l) => /^[0-9a-f]{10}\b/.test(l));
    return `${what}: same log (${ops.length} operations) and the same ${Object.keys(actual.files).length} files`;
  };

  const source = join(work, 'source', 'data');
  const backup = join(work, 'backup', 'store');
  const backupInventory = join(work, 'backup', 'store.inventory.json');
  const restored = join(work, 'clean-env', 'data');
  const migrateInventory = join(
    work,
    'clean-env',
    'before-migration.inventory.json'
  );
  const target =
    opts.s3 === undefined
      ? join(work, 'migrated', 'data')
      : `${opts.s3.url.replace(/\/?$/, '/')}drill-${Date.now()}-${randomBytes(3).toString('hex')}/`;
  const rolledBack = join(work, 'rolled-back', 'data');
  mkdirSync(source, { recursive: true });
  mkdirSync(dirname(backup), { recursive: true });
  mkdirSync(dirname(restored), { recursive: true });
  mkdirSync(dirname(rolledBack), { recursive: true });
  if (opts.s3 === undefined) mkdirSync(dirname(target), { recursive: true });

  try {
    // --- 1. A server with history from two identities.
    const owner = user('owner');
    const guest = user('guest');
    const ownerDir = join(work, 'checkouts', 'owner');
    const guestDir = join(work, 'checkouts', 'guest');
    let reference = { log: '', files: {} as Record<string, string> };

    await step('seed', 'start a server on a data directory', () =>
      serve(source)
    );
    await step(
      'seed',
      'the owner creates acme/web and pushes twice',
      async () => {
        writeFile(ownerDir, 'src/main.rs', 'fn main() {}\n');
        await must(owner, ownerDir, ['init', 'acme/web', '--server', url()]);
        await must(owner, ownerDir, ['push', '-m', 'initial import']);
        writeFile(ownerDir, 'src/main.rs', 'fn main() { println!("hi"); }\n');
        return lastLine(
          await must(owner, ownerDir, ['push', '-m', 'print a greeting'])
        );
      }
    );
    await step(
      'seed',
      'a second identity is granted, pushes, and the owner lands it',
      async () => {
        await must(owner, ownerDir, ['grant', guest.did]);
        await must(guest, dirname(guestDir), [
          'clone',
          'acme/web',
          guestDir,
          '--server',
          url(),
        ]);
        writeFile(guestDir, 'src/auth.rs', 'fn login() {}\n');
        // A delegate's push uploads and exits 1 until the owner lands it.
        await expectCode(1, guest, guestDir, ['push', '-m', 'add login']);
        const landed = await must(owner, guestDir, ['land']);
        await must(owner, ownerDir, ['pull']);
        return lastLine(landed);
      }
    );
    await step('seed', 'record what a fresh clone shows', async () => {
      reference = await freshClone(owner, 'seed');
      if (!reference.log.includes('add login')) {
        throw new Error(
          `the landed change is not in the log:\n${reference.log}`
        );
      }
      return `${Object.keys(reference.files).join(', ')}; log:\n${reference.log}`;
    });
    await step('seed', 'stop the server', stop);

    // --- 2. A backup of the stopped store, with its inventory.
    await step('backup', 'inventory the stopped store', async () =>
      lastLine(
        await store([
          'store-inventory',
          '--store',
          source,
          '--out',
          backupInventory,
        ])
      )
    );
    await step('backup', 'copy the store to the backup', async () =>
      lastLine(await store(['store-copy', '--from', source, '--to', backup]))
    );
    await step('backup', 'check the backup against the inventory', async () =>
      lastLine(
        await store([
          'store-verify',
          '--store',
          backup,
          '--against',
          backupInventory,
        ])
      )
    );

    // --- 3. Restore into a clean environment: a new data directory, new
    // server process, and users on new machines with only their keys.
    const owner2 = moved('owner-clean', owner);
    const guest2 = moved('guest-clean', guest);
    await step(
      'restore',
      'copy the backup into an empty data directory',
      async () =>
        lastLine(
          await store(['store-copy', '--from', backup, '--to', restored])
        )
    );
    await step(
      'restore',
      'check the restore against the backup inventory',
      async () =>
        lastLine(
          await store([
            'store-verify',
            '--store',
            restored,
            '--against',
            backupInventory,
          ])
        )
    );
    await step('restore', 'start a server on the restored store', () =>
      serve(restored)
    );
    await step(
      'restore',
      'the owner, on a new machine, sees the same history and files',
      async () =>
        sameAs(
          'fresh clone after restore',
          reference,
          await freshClone(owner2, 'restored-owner')
        )
    );
    await step(
      'restore',
      'the second identity can still read: its grant was restored',
      async () =>
        sameAs(
          'guest clone after restore',
          reference,
          await freshClone(guest2, 'restored-guest')
        )
    );
    const owner2Dir = join(work, 'checkouts', 'owner-clean');
    let afterRestore = reference;
    await step('restore', 'the restored server takes a new push', async () => {
      await must(owner2, dirname(owner2Dir), [
        'clone',
        'acme/web',
        owner2Dir,
        '--server',
        url(),
      ]);
      writeFile(owner2Dir, 'README.md', '# web\n');
      const pushed = await must(owner2, owner2Dir, [
        'push',
        '-m',
        'after restore',
      ]);
      afterRestore = await freshClone(owner2, 'after-restore');
      if (!afterRestore.log.includes('after restore')) {
        throw new Error(
          `the push is not in a fresh clone:\n${afterRestore.log}`
        );
      }
      return lastLine(pushed);
    });
    await step('restore', 'stop the server', stop);

    // --- 4. Migrate the restored store to another backend.
    const where =
      opts.s3 === undefined ? 'a second data directory' : 'a bucket';
    await step('migrate', 'inventory the store before the move', async () =>
      lastLine(
        await store([
          'store-inventory',
          '--store',
          restored,
          '--out',
          migrateInventory,
        ])
      )
    );
    await step('migrate', `copy the store to ${where}`, async () =>
      lastLine(
        await store([
          'store-copy',
          '--from',
          restored,
          '--to',
          target,
          ...s3Flags,
        ])
      )
    );
    await step('migrate', 'check the copy against the inventory', async () =>
      lastLine(
        await store([
          'store-verify',
          '--store',
          target,
          '--against',
          migrateInventory,
          ...s3Flags,
        ])
      )
    );
    await step('migrate', `start a server on ${where}`, () => serve(target));
    await step(
      'migrate',
      'a fresh clone shows the same history and files',
      async () =>
        sameAs(
          'fresh clone after migration',
          afterRestore,
          await freshClone(owner2, 'migrated')
        )
    );
    let afterMigration = afterRestore;
    await step(
      'migrate',
      'an existing checkout pulls and pushes on the new backend',
      async () => {
        await must(owner2, owner2Dir, ['pull']);
        writeFile(
          owner2Dir,
          'src/main.rs',
          'fn main() { println!("moved"); }\n'
        );
        const pushed = await must(owner2, owner2Dir, [
          'push',
          '-m',
          'on the new backend',
        ]);
        afterMigration = await freshClone(owner2, 'after-migration');
        if (!afterMigration.log.includes('on the new backend')) {
          throw new Error(
            `the push is not in a fresh clone:\n${afterMigration.log}`
          );
        }
        return lastLine(pushed);
      }
    );
    await step('migrate', 'stop the server', stop);

    // --- 5a. Roll back, copying the writes made on the new backend.
    await step(
      'rollback',
      'copy the new backend back into an empty data directory',
      async () =>
        lastLine(
          await store([
            'store-copy',
            '--from',
            target,
            '--to',
            rolledBack,
            ...s3Flags,
          ])
        )
    );
    await step('rollback', 'read both stores and compare them', async () =>
      lastLine(
        await store([
          'store-verify',
          '--store',
          rolledBack,
          '--against',
          target,
          ...s3Flags,
        ])
      )
    );
    await step('rollback', 'start a server on the rolled-back directory', () =>
      serve(rolledBack)
    );
    await step(
      'rollback',
      'the writes made on the new backend are there',
      async () =>
        sameAs(
          'fresh clone after rollback',
          afterMigration,
          await freshClone(owner2, 'rolled-back')
        )
    );
    await step(
      'rollback',
      'the existing checkout pulls and pushes again',
      async () => {
        await must(owner2, owner2Dir, ['pull']);
        writeFile(owner2Dir, 'README.md', '# web, rolled back\n');
        return lastLine(
          await must(owner2, owner2Dir, ['push', '-m', 'after rollback'])
        );
      }
    );
    await step('rollback', 'stop the server', stop);

    // --- 5b. Roll back to the old directory without copying those writes.
    // The writes are lost, and a checkout that saw them must say so.
    await step(
      'rollback',
      'start a server on the store from before the migration',
      () => serve(restored)
    );
    await step(
      'rollback',
      'a fresh clone shows the history from before the migration',
      async () =>
        sameAs(
          'fresh clone of the old store',
          afterRestore,
          await freshClone(owner2, 'old-store')
        )
    );
    await step(
      'rollback',
      'a checkout that saw newer writes refuses the older store',
      async () => {
        const refused = await expectCode(1, owner2, owner2Dir, ['pull']);
        if (!refused.includes('older than the local pin')) {
          throw new Error(`pull failed without the rollback error: ${refused}`);
        }
        return lastLine(refused);
      }
    );
    await step('rollback', 'stop the server', stop);
  } catch (error) {
    if (!(error instanceof StepFailed)) {
      steps.push({
        phase: 'drill',
        name: 'unexpected error',
        ok: false,
        ms: 0,
        detail:
          error instanceof Error
            ? (error.stack ?? error.message)
            : String(error),
      });
    }
  } finally {
    await stop().catch(() => {});
  }

  return {
    version: DRILL_VERSION,
    startedAt,
    migrationTarget: opts.s3 === undefined ? 'directory' : 's3',
    ok: steps.length > 0 && steps.every((s) => s.ok),
    ms: Math.round(performance.now() - started),
    steps,
  };
}

function writeFile(root: string, path: string, text: string): void {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
}

// Every file a user sees in a checkout, without the CLI's own state.
function filesOf(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (name.startsWith('.')) continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else files[relative(root, full)] = readFileSync(full, 'utf8');
    }
  };
  walk(root);
  return files;
}
