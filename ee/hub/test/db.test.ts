import { afterAll, beforeAll, expect, test } from 'bun:test';
import postgres from 'postgres';

import { type Dev, startDev } from './support/dev';

let dev: Dev;

beforeAll(async () => {
  dev = await startDev();
}, 300_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

test('the Worker reaches Postgres through its Hyperdrive binding', async () => {
  const res = await fetch(`${dev.base}/__test/db/roundtrip`, {
    method: 'POST',
  });
  expect(res.status).toBe(200);
  const rows = JSON.parse(await res.text()) as {
    orgId: string;
    admin: boolean;
    grants: unknown;
  }[];
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    admin: true,
    grants: [{ repo: 'app', scopes: ['read'], paths: ['src/**'] }],
  });
  // The row is really in the database the test started, not in a cache.
  const sql = postgres(dev.postgres.url, { max: 1 });
  try {
    const [row] =
      await sql`select org, admin from member where org = ${rows[0]?.orgId ?? ''}`;
    expect(row).toMatchObject({ admin: true });
  } finally {
    await sql.end();
  }
});
