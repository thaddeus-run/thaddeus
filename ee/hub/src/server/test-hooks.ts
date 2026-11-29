import type { HubEnv } from '../env';
import type { BackendProbe } from '../trusted/tenant-object';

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

function unknown(): Response {
  return new Response('unknown test hook', { status: 404 });
}
