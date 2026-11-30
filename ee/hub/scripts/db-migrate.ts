import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
// Applies every migration in drizzle/ to the database named by HUB_DB_HOST,
// HUB_DB_PORT, HUB_DB_NAME, HUB_DB_USER and HUB_DB_PASSWORD, over verified TLS. The
// deploy runs it before the Worker so a new schema is in place first; a
// migration already applied is skipped.
import { join } from 'node:path';
import postgres from 'postgres';

const need = (name: string): string => {
  const value = process.env[name];
  if (value === undefined || value === '') {
    console.error(`${name} must be set`);
    process.exit(2);
  }
  return value;
};

const sql = postgres({
  host: need('HUB_DB_HOST'),
  port: Number(process.env.HUB_DB_PORT ?? '5432'),
  database: need('HUB_DB_NAME'),
  username: need('HUB_DB_USER'),
  password: need('HUB_DB_PASSWORD'),
  // Checks the server's certificate against the system roots, as
  // PlanetScale's own URLs ask (sslrootcert=system); 'require' would not.
  ssl: 'verify-full',
  max: 1,
  connect_timeout: 30,
  onnotice: () => undefined,
});
try {
  await migrate(drizzle(sql), {
    migrationsFolder: join(import.meta.dir, '..', 'drizzle'),
  });
  const [row] = await sql<{ n: number }[]>`
    select count(*)::int as n from drizzle.__drizzle_migrations`;
  console.log(`migrations applied: ${row?.n ?? 0}`);
} finally {
  await sql.end();
}
