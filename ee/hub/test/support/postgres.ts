import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import EmbeddedPostgres from 'embedded-postgres';
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';

import { freePort } from './ports';

// A real Postgres 17 for one test file, from the embedded-postgres binaries,
// so tests need neither Docker nor a system install. It gets a fresh data
// directory and one database with every migration in drizzle/ applied, or
// only those up to `through` for a test of the migration after it.
export interface TestPostgres {
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly password: string;
  readonly url: string;
  stop(): Promise<void>;
}

export interface StartOptions {
  // The tag of the last migration to apply, such as
  // '0001_repository_cutover'. Every migration when unset.
  readonly through?: string;
}

const hubDir = join(import.meta.dir, '../..');
const migrations = join(hubDir, 'drizzle');

/**
 * Applies the migrations in `folder` that the database does not have yet, as
 * the deploy does. A test that started at an earlier migration calls this to
 * run the rest.
 */
export async function applyMigrations(
  url: string,
  folder = migrations
): Promise<void> {
  const sql = postgres(url, { max: 1, onnotice: () => undefined });
  try {
    await migrate(drizzle(sql), { migrationsFolder: folder });
  } finally {
    await sql.end();
  }
}

// Writes a copy of drizzle/ into `into` whose journal ends at the migration
// tagged `tag`. Drizzle applies what the journal lists, so this stops there.
function migrationsThrough(tag: string, into: string): string {
  const journal = JSON.parse(
    readFileSync(join(migrations, 'meta', '_journal.json'), 'utf8')
  ) as { entries: { tag: string }[] };
  const last = journal.entries.findIndex((e) => e.tag === tag);
  if (last === -1) throw new Error(`no migration tagged ${tag}`);
  const entries = journal.entries.slice(0, last + 1);
  mkdirSync(join(into, 'meta'), { recursive: true });
  for (const e of entries) {
    copyFileSync(join(migrations, `${e.tag}.sql`), join(into, `${e.tag}.sql`));
  }
  writeFileSync(
    join(into, 'meta', '_journal.json'),
    JSON.stringify({ ...journal, entries })
  );
  return into;
}

export async function startPostgres(
  options: StartOptions = {}
): Promise<TestPostgres> {
  const port = await freePort();
  const dir = join(hubDir, '.alchemy', 'test-pg', crypto.randomUUID());
  mkdirSync(dir, { recursive: true });
  // Beside the data directory, which initdb needs empty.
  const partial = `${dir}-migrations`;
  const user = 'postgres';
  const password = 'postgres';
  const server = new EmbeddedPostgres({
    databaseDir: dir,
    port,
    user,
    password,
    persistent: false,
    // bun does not run the binaries' install script, which creates their
    // library symlinks, so let embedded-postgres create them when it starts.
    autoRehydrateSymlinks: true,
    onLog: () => undefined,
    onError: () => undefined,
  });
  await server.initialise();
  await server.start();
  const database = 'hub';
  await server.createDatabase(database);
  const url = `postgres://${user}:${password}@127.0.0.1:${port}/${database}`;
  await applyMigrations(
    url,
    options.through === undefined
      ? migrations
      : migrationsThrough(options.through, partial)
  );
  return {
    port,
    database,
    user,
    password,
    url,
    async stop() {
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
      rmSync(partial, { recursive: true, force: true });
    },
  };
}
