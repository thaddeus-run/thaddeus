import type { HubEnv } from '../env';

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
  const parts = url.pathname.split('/').slice(2);
  if (parts[0] === 'tenant' && parts[1] !== undefined) {
    const tenant = env.TENANT.getByName(parts[1]);
    const key = url.searchParams.get('k') ?? '';
    if (parts[2] === 'put' && request.method === 'POST') {
      await tenant.testPut(key, url.searchParams.get('v') ?? '');
      return new Response('ok');
    }
    if (parts[2] === 'get') {
      const value = await tenant.testGet(key);
      return value === null
        ? new Response('missing', { status: 404 })
        : new Response(value);
    }
  }
  return new Response('unknown test hook', { status: 404 });
}
