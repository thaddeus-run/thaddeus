import { afterAll, beforeAll, expect, test } from 'bun:test';
import postgres from 'postgres';

import {
  applyMigrations,
  startPostgres,
  type TestPostgres,
} from './support/postgres';

// 0002_tenant_id gives every organization a tenant ID beside its handle, and
// keys members, repositories and session credentials by that ID. Production
// has rows when the deploy runs it, so this starts from the schema before it,
// writes rows the way the Worker wrote them, applies 0002 and checks what is
// left.

let pg: TestPostgres;
let sql: postgres.Sql;

beforeAll(async () => {
  pg = await startPostgres({ through: '0001_repository_cutover' });
  sql = postgres(pg.url, { max: 1, onnotice: () => undefined });
  await sql`insert into "user" (id, name, email)
    values ('u1', 'Alice', 'alice@hub.test')`;
  await sql`insert into organization (handle, name, created_by)
    values ('acme', 'Acme', 'u1')`;
  await sql`insert into member (org, user_id, admin, grants)
    values ('acme', 'u1', true, '[]'::jsonb)`;
  await sql`insert into repository
      (org, name, source_server, source_repo, created_by, cutover_at)
    values ('acme', 'web', 'https://keyless.test', 'acme/web', 'u1', now())`;
  // session_credential had no foreign key, so a credential can name an
  // organization that is gone.
  await sql`insert into session_credential (session_id, org, token, expires_at)
    values ('s1', 'acme', 'kept', now() + interval '1 hour'),
           ('s1', 'gone', 'orphan', now() + interval '1 hour')`;
  await applyMigrations(pg.url);
}, 120_000);

afterAll(async () => {
  await sql?.end();
  await pg?.stop();
}, 30_000);

// A query's rows as a plain array, to compare with toEqual.
async function rows(
  query: PromiseLike<readonly postgres.Row[]>
): Promise<postgres.Row[]> {
  return [...(await query)];
}

// The Postgres error code a statement fails with, or 'ok'.
async function codeOf(query: PromiseLike<unknown>): Promise<string> {
  try {
    await query;
    return 'ok';
  } catch (error) {
    return String((error as { code?: unknown }).code ?? error);
  }
}

test('an existing organization gets its handle as its ID', async () => {
  expect(await rows(sql`select id, handle from organization`)).toEqual([
    { id: 'acme', handle: 'acme' },
  ]);
});

test('its members, repositories and credentials still join to it', async () => {
  expect(
    await rows(sql`select m.user_id from member m
      join organization o on o.id = m.org where o.handle = 'acme'`)
  ).toEqual([{ user_id: 'u1' }]);
  expect(
    await rows(sql`select r.name from repository r
      join organization o on o.id = r.org where o.handle = 'acme'`)
  ).toEqual([{ name: 'web' }]);
  expect(
    await rows(sql`select c.token from session_credential c
      join organization o on o.id = c.org where o.handle = 'acme'`)
  ).toEqual([{ token: 'kept' }]);
});

// 0003_public_repository runs in the same upgrade. It adds the column that
// makes a repository public and the table of public reader keys.
test('a repository that existed before the upgrade stays private, and no organization has a public reader', async () => {
  expect(await rows(sql`select name, public_at from repository`)).toEqual([
    { name: 'web', public_at: null },
  ]);
  expect(await rows(sql`select org from public_reader`)).toEqual([]);
});

test('a public reader key belongs to an organization that exists', async () => {
  const insert = (org: string) =>
    codeOf(sql`insert into public_reader (org, did, wrapped, root_key_id)
      values (${org}, ${`did:key:${org}`}, ''::bytea, 'local')`);
  expect(await insert('nobody')).toBe('23503');
  expect(await insert('acme')).toBe('ok');
  await sql`delete from public_reader`;
});

test('a credential for an organization that does not exist is gone', async () => {
  expect(await rows(sql`select token from session_credential`)).toEqual([
    { token: 'kept' },
  ]);
});

test('an organization needs an ID and a handle', async () => {
  expect(
    await codeOf(sql`insert into organization (handle, name, created_by)
      values ('beta', 'Beta', 'u1')`)
  ).toBe('23502');
  expect(
    await codeOf(sql`insert into organization (id, name, created_by)
      values ('org-beta', 'Beta', 'u1')`)
  ).toBe('23502');
});

test('a second organization cannot take a handle in use', async () => {
  let constraint: unknown;
  try {
    await sql`insert into organization (id, handle, name, created_by)
      values ('org-other', 'acme', 'Other', 'u1')`;
  } catch (error) {
    expect((error as { code?: unknown }).code).toBe('23505');
    constraint = (error as { constraint_name?: unknown }).constraint_name;
  }
  expect(constraint).toBe('organization_handle_unique');
});

test('members, repositories, credentials and retired handles name an organization by its ID', async () => {
  for (const missing of ['nobody', 'beta']) {
    expect(
      await codeOf(
        sql`insert into member (org, user_id) values (${missing}, 'u1')`
      )
    ).toBe('23503');
    expect(
      await codeOf(sql`insert into repository
          (org, name, source_server, source_repo, created_by)
        values (${missing}, 'api', 'https://keyless.test', 'x/api', 'u1')`)
    ).toBe('23503');
    expect(
      await codeOf(sql`insert into session_credential
          (session_id, org, token, expires_at)
        values ('s2', ${missing}, 't', now())`)
    ).toBe('23503');
    expect(
      await codeOf(sql`insert into retired_handle (handle, org)
        values ('old-beta', ${missing})`)
    ).toBe('23503');
    // An organization whose ID is not its handle, so the second round shows
    // a handle does not stand in for the ID.
    await sql`insert into organization (id, handle, name, created_by)
      values ('org-beta', 'beta', 'Beta', 'u1') on conflict do nothing`;
  }
  expect(
    await codeOf(
      sql`insert into member (org, user_id) values ('org-beta', 'u1')`
    )
  ).toBe('ok');
});

test('deleting an organization removes its members, repositories, credentials and retired handles', async () => {
  await sql`insert into retired_handle (handle, org) values ('acme-old', 'acme')`;
  const [retired] = await sql<{ retired_at: Date }[]>`
    select retired_at from retired_handle where handle = 'acme-old'`;
  expect(retired?.retired_at).toBeInstanceOf(Date);
  await sql`delete from organization where id = 'acme'`;
  const [left] = await sql<{ n: number }[]>`
    select (select count(*) from member where org = 'acme')
         + (select count(*) from repository where org = 'acme')
         + (select count(*) from session_credential where org = 'acme')
         + (select count(*) from retired_handle where org = 'acme') as n`;
  expect(Number(left?.n)).toBe(0);
  // The other organization keeps its member.
  expect(await rows(sql`select org from member`)).toEqual([
    { org: 'org-beta' },
  ]);
});

test('a lock held on organization fails the migration within seconds, and the migration changes nothing', async () => {
  // A second database still at 0001, and an open transaction that holds a
  // lock on organization, as a long read would during a deploy.
  const busy = await startPostgres({ through: '0001_repository_cutover' });
  const holder = postgres(busy.url, { max: 1, onnotice: () => undefined });
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let locked = () => {};
  const isLocked = new Promise<void>((resolve) => {
    locked = resolve;
  });
  const holding = holder.begin(async (tx) => {
    await tx`lock table organization in access share mode`;
    locked();
    await released;
  });
  try {
    await isLocked;
    const started = Date.now();
    const outcome = await Promise.race([
      applyMigrations(busy.url).then(
        () => 'applied',
        (error: unknown) => {
          const e = error as { code?: unknown; cause?: { code?: unknown } };
          return String(e.code ?? e.cause?.code ?? error);
        }
      ),
      Bun.sleep(30_000).then(() => 'still waiting after 30 s'),
    ]);
    // 55P03 is lock_not_available, which lock_timeout raises.
    expect(outcome).toBe('55P03');
    expect(Date.now() - started).toBeLessThan(20_000);
    release();
    await holding;
    const check = postgres(busy.url, { max: 1, onnotice: () => undefined });
    try {
      expect(
        await rows(check`
          select column_name from information_schema.columns
          where table_name = 'organization' and column_name = 'id'`)
      ).toEqual([]);
    } finally {
      await check.end();
    }
    // With the lock gone, the same migration goes through.
    await applyMigrations(busy.url);
  } finally {
    release();
    await holding.catch(() => undefined);
    await holder.end();
    await busy.stop();
  }
}, 120_000);
