import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import EmbeddedPostgres from 'embedded-postgres';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';

import { freePort } from './ports';

// A real Postgres 17 for one test file, from the embedded-postgres binaries,
// so tests need neither Docker nor a system install. It gets a fresh data
// directory and one database with every migration in drizzle/ applied.
export interface TestPostgres {
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly password: string;
  readonly url: string;
  stop(): Promise<void>;
}

const hubDir = join(import.meta.dir, '../..');

export async function startPostgres(): Promise<TestPostgres> {
  const port = await freePort();
  const dir = join(hubDir, '.alchemy', 'test-pg', crypto.randomUUID());
  mkdirSync(dir, { recursive: true });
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
  const sql = postgres(url, { max: 1, onnotice: () => undefined });
  try {
    await migrate(drizzle(sql), {
      migrationsFolder: join(hubDir, 'drizzle'),
    });
  } finally {
    await sql.end();
  }
  return {
    port,
    database,
    user,
    password,
    url,
    async stop() {
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
