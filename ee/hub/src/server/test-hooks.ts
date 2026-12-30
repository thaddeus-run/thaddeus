import { type Action, proveAction } from '@thaddeus.run/authority';
import { count, eq } from 'drizzle-orm';

import type { HubEnv } from '../env';
import { rootKey } from '../trusted/keys';
import type { CacheFaultMode } from '../trusted/sealed-cache';
import { type BackendProbe, contains } from '../trusted/tenant-object';
import { authorizeWeb } from './authorize';
import { db } from './context';
import { linkedKeys, members, organizations, user, webKeys } from './db/schema';
import { MAILBOX } from './email';
import { notFound } from './errors';
import { findOrg, syncUserOrgs, TENANT_ID, useTenantIdNext } from './orgs';
import { webSession } from './session';
import { cachedWebKeys, forgetWebKeys, webKeyOf } from './web-key';

// Routes under /__test/ that tests use to reach inside the Worker, such as
// writing straight to a tenant object. They answer only when HUB_TEST_HOOKS
// is '1', which alchemy.run.ts sets for stages whose name starts with `test`.
// Otherwise this returns null and the request falls through to the app,
// which answers 404 like for any unknown path.
export async function testHook(
  request: Request,
  env: HubEnv
): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/__test/') || env.HUB_TEST_HOOKS !== '1') {
    return null;
  }
  const [area, tenant, op] = url.pathname.split('/').slice(2);
  if (area === 'email') {
    const to = (url.searchParams.get('to') ?? '').toLowerCase();
    const found = JSON.parse(
      await env.TENANT.getByName(MAILBOX).testBackend({
        op: 'get',
        key: `mail/${to}`,
      })
    ) as { value?: string } | null;
    return found === null
      ? new Response('no email', { status: 404 })
      : new Response(atob(found.value ?? ''), {
          headers: { 'content-type': 'application/json' },
        });
  }
  // The fake GitHub's authorize page: signs in as the email in fake_email
  // by handing it back as the code.
  if (area === 'oauth' && tenant === 'authorize') {
    const redirect = new URL(url.searchParams.get('redirect_uri') ?? '/');
    redirect.searchParams.set(
      'code',
      btoa(url.searchParams.get('fake_email') ?? '')
    );
    redirect.searchParams.set('state', url.searchParams.get('state') ?? '');
    return Response.redirect(redirect.toString(), 302);
  }
  if (area === 'db' && tenant === 'roundtrip' && request.method === 'POST') {
    return Response.json(await dbRoundtrip());
  }
  // Signs an action for the browser's session and asks the tenant whether
  // it may, as a page would before reading. The path names the organization
  // by handle, like a page's URL.
  if (
    area === 'authorize' &&
    tenant !== undefined &&
    request.method === 'POST'
  ) {
    const signedIn = await webSession();
    if (signedIn === null)
      return new Response('sign in first', { status: 401 });
    const action = await request.json<Omit<Action, 'tenant'>>();
    try {
      const signed = await authorizeWeb(signedIn, tenant, action);
      const found = await findOrg(tenant);
      if (found === null) throw notFound();
      const outcome = await env.TENANT.getByName(found.id).whoCan(signed);
      return Response.json({ token: signed.token, outcome });
    } catch (error) {
      const status = (error as { status?: unknown }).status;
      return Response.json({
        refused: typeof status === 'number' ? status : 500,
        error: String(error),
      });
    }
  }
  // For the change page measurements: replaces the stored patches of one
  // version's changed files, `limit` of them from `offset` in path order,
  // with patches of generated text, `lines` lines on each side (see
  // trusted/seeded.ts), sealed through key custody. It signs an edit over
  // the whole repository for the browser's session, so only a member who
  // may edit it can seed it.
  if (
    area === 'seed-patches' &&
    tenant !== undefined &&
    request.method === 'POST'
  ) {
    const signedIn = await webSession();
    if (signedIn === null)
      return new Response('sign in first', { status: 401 });
    const number = (name: string, fallback?: number) =>
      Number(url.searchParams.get(name) ?? fallback);
    const repo = url.searchParams.get('repo') ?? '';
    try {
      const signed = await authorizeWeb(signedIn, tenant, {
        scope: 'edit',
        repo,
        paths: ['**'],
      });
      const found = await findOrg(tenant);
      if (found === null) throw notFound();
      const outcome = await env.TENANT.getByName(found.id).testSeedPatches(
        signed,
        url.searchParams.get('view') ?? 'main',
        number('version'),
        number('lines'),
        { offset: number('offset', 0), limit: number('limit', 50) }
      );
      return Response.json(outcome, { status: outcome.ok ? 200 : 400 });
    } catch (error) {
      const status = (error as { status?: unknown }).status;
      return Response.json(
        { ok: false, error: String(error) },
        { status: typeof status === 'number' ? status : 500 }
      );
    }
  }
  // Uses a stored credential again with a fresh proof from the user's web
  // key, as someone who kept the token would.
  if (area === 'replay' && tenant !== undefined && request.method === 'POST') {
    const body = await request.json<{
      userId: string;
      token: string;
      action: Omit<Action, 'tenant'>;
    }>();
    const key = await webKeyOf(body.userId);
    const action: Action = { ...body.action, tenant };
    const outcome = await env.TENANT.getByName(tenant).whoCan({
      token: body.token,
      action,
      proof: proveAction(key, body.token, action),
    });
    return Response.json(outcome);
  }
  // Links a machine key to a user without the device flow, for tests of the
  // routes a linked machine calls.
  if (area === 'link-key' && request.method === 'POST') {
    const body = await request.json<{
      userId: string;
      did: string;
      machine?: string;
    }>();
    await db()
      .insert(linkedKeys)
      .values({
        did: body.did,
        userId: body.userId,
        machine: body.machine ?? 'test',
      })
      .onConflictDoNothing();
    await syncUserOrgs(body.userId);
    return new Response('ok');
  }
  if (area === 'webkey' && tenant !== undefined && request.method === 'POST') {
    return Response.json(await webKeyHook(env, tenant, url.searchParams));
  }
  // Gives the next organization created the tenant ID in the path, so a
  // test can arm a failure on its tenant object before it exists.
  if (
    area === 'next-tenant-id' &&
    tenant !== undefined &&
    request.method === 'POST'
  ) {
    if (!TENANT_ID.test(tenant)) return unknown();
    useTenantIdNext(tenant);
    return new Response('ok');
  }
  // Throws away the limiter object for one key (`k`), as an idle eviction
  // would; its count must survive in storage.
  if (area === 'ratelimit' && tenant === 'evict' && request.method === 'POST') {
    await env.RATE_LIMITER.getByName(url.searchParams.get('k') ?? '')
      .testEvict()
      .catch(() => undefined);
    return new Response('ok');
  }
  // Forgets the limiter's count for one key (`k`), so a test can open a new
  // window with its next request instead of waiting a minute.
  if (area === 'ratelimit' && tenant === 'reset' && request.method === 'POST') {
    await env.RATE_LIMITER.getByName(
      url.searchParams.get('k') ?? ''
    ).testReset();
    return new Response('ok');
  }
  // One usage meter method, with its arguments as a JSON array. The path
  // names the meter, such as org|<tenant ID>, percent-encoded.
  if (
    area === 'meter' &&
    tenant !== undefined &&
    op !== undefined &&
    request.method === 'POST'
  ) {
    if (!(METER_METHODS as readonly string[]).includes(op)) return unknown();
    const args = await request.json<unknown[]>();
    const stub = env.USAGE.getByName(
      decodeURIComponent(tenant)
    ) as unknown as Record<MeterMethod, (...a: unknown[]) => Promise<unknown>>;
    if (op === 'testEvict' || op === 'testForgetTotals') {
      // The object resets itself, so the call fails by design.
      await stub[op]().catch(() => undefined);
      return new Response('null');
    }
    return Response.json((await stub[op as MeterMethod](...args)) ?? null);
  }
  if (tenant === undefined) return unknown();
  const object = env.TENANT.getByName(tenant);

  // A string value under one key, for the restart checks.
  if (area === 'tenant') {
    const key = url.searchParams.get('k') ?? '';
    if (op === 'put' && request.method === 'POST') {
      const value = url.searchParams.get('v') ?? '';
      await object.testBackend({ op: 'put', key, value: btoa(value) });
      return new Response('ok');
    }
    if (op === 'get') {
      const found = JSON.parse(
        await object.testBackend({ op: 'get', key })
      ) as { value?: string } | null;
      return found === null
        ? new Response('missing', { status: 404 })
        : new Response(atob(found.value ?? ''));
    }
  }

  if (area === 'tenant' && op === 'evict' && request.method === 'POST') {
    // The object resets itself, so the call that asked fails by design.
    await object.testEvict().catch(() => undefined);
    return new Response('ok');
  }
  if (area === 'tenant' && op === 'fail' && request.method === 'POST') {
    await object.testFailNext(
      url.searchParams.get('method') ?? '',
      Number(url.searchParams.get('after') ?? '0')
    );
    return new Response('ok');
  }
  // The storage count's sizing scan (TenantObject.testUnsize and the two
  // after it). `unsize-one` ends by throwing the object away, so the evict
  // call fails by design.
  if (area === 'tenant' && op === 'unsize' && request.method === 'POST') {
    await object.testUnsize(url.searchParams.get('manual') === '1');
    return new Response('ok');
  }
  if (area === 'tenant' && op === 'size' && request.method === 'POST') {
    const done = await object.testSizeSlice(
      Number(url.searchParams.get('rows') ?? '5000')
    );
    return Response.json({ done });
  }
  if (area === 'tenant' && op === 'unsize-one' && request.method === 'POST') {
    await object.testUnsizeOne(
      url.searchParams.get('k') ?? '',
      url.searchParams.get('v') ?? undefined
    );
    await object.testEvict().catch(() => undefined);
    return new Response('ok');
  }
  // A recount of the storage count; with manual=1 the test drives its scan.
  if (area === 'tenant' && op === 'recount' && request.method === 'POST') {
    await object.testRecount(url.searchParams.get('manual') === '1');
    return new Response('ok');
  }
  // Deletes a row as a Worker from before the count would, then throws the
  // object away, so the evict call fails by design.
  if (area === 'tenant' && op === 'drop-one' && request.method === 'POST') {
    await object.testDropOne(url.searchParams.get('k') ?? '');
    await object.testEvict().catch(() => undefined);
    return new Response('ok');
  }
  // Puts an object of `size` bytes under the tenant's prefix in R2 with no
  // row pointing at it, as a put that died between its object and its row
  // would leave behind.
  if (area === 'tenant' && op === 'orphan' && request.method === 'POST') {
    const size = Number(url.searchParams.get('size') ?? '0');
    await env.CONTENT.put(
      `${tenant}/orphan-${crypto.randomUUID()}`,
      new Uint8Array(size)
    );
    return new Response('ok');
  }
  // Sets the fixed storage ceiling to `bytes`, or back to STORAGE_CEILING
  // without it.
  if (area === 'tenant' && op === 'ceiling' && request.method === 'POST') {
    const bytes = url.searchParams.get('bytes');
    await object.testCeiling(bytes === null ? null : Number(bytes));
    return new Response('ok');
  }
  // Runs the tenant object's alarm now and answers when the next is armed.
  if (area === 'tenant' && op === 'alarm' && request.method === 'POST') {
    return Response.json(await object.testAlarm());
  }
  if (area === 'tenant' && op === 'clock' && request.method === 'POST') {
    await object.testClock(Number(url.searchParams.get('ms') ?? '0'));
    return new Response('ok');
  }
  if (
    area === 'tenant' &&
    op === 'delivery-cache' &&
    request.method === 'POST'
  ) {
    const mode = (url.searchParams.get('mode') ?? 'stats') as CacheFaultMode;
    return Response.json(await object.testDeliveryCache(mode));
  }

  // One tenant object method, with its arguments as a JSON array.
  if (area === 'trusted' && op !== undefined && request.method === 'POST') {
    const args = await request.json<unknown[]>();
    if (!(TRUSTED_METHODS as readonly string[]).includes(op)) return unknown();
    // The stub is a proxy, so call the method on it rather than through
    // Function.prototype.apply, which it would take for a remote method.
    const stub = object as unknown as Record<
      TrustedMethod,
      (...a: unknown[]) => Promise<unknown>
    >;
    // File bytes come back as { $u8: base64 }, as store records carry them.
    const body = JSON.stringify(
      await stub[op as TrustedMethod](...args),
      (_k, v: unknown) => (v instanceof Uint8Array ? { $u8: base64(v) } : v)
    );
    return new Response(body, {
      headers: { 'content-type': 'application/json' },
    });
  }

  // Any backend operation, as JSON in and out.
  if (area === 'backend' && request.method === 'POST') {
    const probe = await request.json<BackendProbe>();
    try {
      return Response.json({
        ok: true,
        result: JSON.parse(await object.testBackend(probe)) as unknown,
      });
    } catch (error) {
      return Response.json({
        ok: false,
        error:
          error instanceof Error
            ? `${error.name}: ${error.message}`
            : String(error),
      });
    }
  }
  return unknown();
}

const TRUSTED_METHODS = [
  'did',
  'createTenant',
  'policy',
  'changePolicy',
  'issue',
  'revoke',
  'whoCan',
  // Reads, so a test can act as a worker that holds its own credential.
  'tree',
  'read',
  // What the object stores, for the usage tests.
  'storageUsage',
  'storageCheck',
] as const;
type TrustedMethod = (typeof TRUSTED_METHODS)[number];

const METER_METHODS = [
  'check',
  'add',
  'report',
  'testClock',
  'testEvict',
  'testForgetTotals',
  'testAlarm',
  'testDump',
] as const;
type MeterMethod = (typeof METER_METHODS)[number];

// Writes a user, an organization and a membership through the Worker's
// Hyperdrive binding and reads the membership back.
async function dbRoundtrip(): Promise<unknown> {
  const id = crypto.randomUUID();
  const handle = `org-${id.slice(0, 8)}`;
  await db()
    .insert(user)
    .values({ id, name: 'Probe', email: `${id}@probe.test` });
  await db()
    .insert(organizations)
    .values({ id: handle, handle, name: 'Probe', createdBy: id });
  await db()
    .insert(members)
    .values({
      orgId: handle,
      userId: id,
      admin: true,
      grants: [{ repo: 'app', scopes: ['read'], paths: ['src/**'] }],
    });
  return db().select().from(members).where(eq(members.orgId, handle));
}

// Web key checks that have to run inside the Worker, next to the root key.
async function webKeyHook(
  env: HubEnv,
  op: string,
  params: URLSearchParams
): Promise<unknown> {
  const userId = params.get('user') ?? '';
  if (op === 'users') {
    const ids = Array.from({ length: Number(params.get('n') ?? '1') }, () =>
      crypto.randomUUID()
    );
    for (const id of ids) {
      await db()
        .insert(user)
        .values({ id, name: 'Probe', email: `${id}@probe.test` });
    }
    return ids;
  }
  if (op === 'did') {
    if (params.get('fresh') === '1') forgetWebKeys();
    return { did: (await webKeyOf(userId)).did };
  }
  if (op === 'cached') {
    return { cached: cachedWebKeys(Number(params.get('aged') ?? '0')) };
  }
  if (op === 'race') {
    forgetWebKeys();
    const keys = await Promise.all(
      Array.from({ length: Number(params.get('n') ?? '20') }, () =>
        webKeyOf(userId)
      )
    );
    const [rows] = await db()
      .select({ n: count() })
      .from(webKeys)
      .where(eq(webKeys.userId, userId));
    return { dids: new Set(keys.map((k) => k.did)).size, rows: rows?.n ?? 0 };
  }
  if (op === 'inspect') {
    const [row] = await db()
      .select()
      .from(webKeys)
      .where(eq(webKeys.userId, userId));
    if (row === undefined) return null;
    const seed = await rootKey(env).unwrap(
      row.wrapped,
      new TextEncoder().encode(`thaddeus.hub.web-key.v1\0${userId}`)
    );
    return {
      wrappedLength: row.wrapped.byteLength,
      seedInWrapped: contains(row.wrapped, seed),
    };
  }
  if (op === 'move') {
    // Copies one user's row over another's, as someone with database access
    // might, then tries to use it as the second user's key.
    const to = params.get('to') ?? '';
    const [row] = await db()
      .select()
      .from(webKeys)
      .where(eq(webKeys.userId, userId));
    if (row === undefined) return null;
    // The DID is unique, so the original row moves rather than duplicates,
    // and it is put back afterwards.
    await db().delete(webKeys).where(eq(webKeys.userId, to));
    await db().delete(webKeys).where(eq(webKeys.userId, userId));
    await db()
      .insert(webKeys)
      .values({ ...row, userId: to });
    forgetWebKeys();
    let outcome: { unwrapped: boolean; error?: string };
    try {
      await webKeyOf(to);
      outcome = { unwrapped: true };
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      outcome = {
        unwrapped: false,
        error: `${String(code)}: ${String(error)}`,
      };
    }
    await db().delete(webKeys).where(eq(webKeys.userId, to));
    await db().insert(webKeys).values(row);
    return outcome;
  }
  return { error: `unknown web key hook ${op}` };
}

function base64(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function unknown(): Response {
  return new Response('unknown test hook', { status: 404 });
}
