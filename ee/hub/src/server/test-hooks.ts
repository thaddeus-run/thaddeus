import { eq } from 'drizzle-orm';

import type { HubEnv } from '../env';
import type { BackendProbe } from '../trusted/tenant-object';
import { db } from './context';
import { members, organizations, user } from './db/schema';
import { MAILBOX } from './email';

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
  if (area === 'tenant' && op === 'clock' && request.method === 'POST') {
    await object.testClock(Number(url.searchParams.get('ms') ?? '0'));
    return new Response('ok');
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
    return Response.json(await stub[op as TrustedMethod](...args));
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
] as const;
type TrustedMethod = (typeof TRUSTED_METHODS)[number];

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
    .values({ handle, name: 'Probe', createdBy: id });
  await db()
    .insert(members)
    .values({
      org: handle,
      userId: id,
      admin: true,
      grants: [{ repo: 'app', scopes: ['read'], paths: ['src/**'] }],
    });
  return db().select().from(members).where(eq(members.org, handle));
}

function unknown(): Response {
  return new Response('unknown test hook', { status: 404 });
}
