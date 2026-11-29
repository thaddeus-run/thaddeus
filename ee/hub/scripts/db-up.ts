import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import EmbeddedPostgres from 'embedded-postgres';
// Starts a local Postgres for `moonx hub:dev` on port 54329 with database
// `hub`, the defaults alchemy.run.ts uses, applies every migration in
// drizzle/, and keeps running until interrupted. Data stays in
// .alchemy/dev-pg between runs.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';

const hubDir = join(import.meta.dir, '..');
const dir = join(hubDir, '.alchemy', 'dev-pg');
const port = 54329;
const server = new EmbeddedPostgres({
  databaseDir: dir,
  port,
  user: 'postgres',
  password: 'postgres',
  persistent: true,
  autoRehydrateSymlinks: true,
});
const fresh = !existsSync(join(dir, 'PG_VERSION'));
if (fresh) await server.initialise();
await server.start();
if (fresh) await server.createDatabase('hub');
const sql = postgres(`postgres://postgres:postgres@127.0.0.1:${port}/hub`, {
  max: 1,
});
await migrate(drizzle(sql), { migrationsFolder: join(hubDir, 'drizzle') });
await sql.end();
console.log(`postgres ready on 127.0.0.1:${port}, database hub`);

const stop = async () => {
  await server.stop();
  process.exit(0);
};
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
await new Promise(() => undefined);
