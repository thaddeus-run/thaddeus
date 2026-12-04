// The Worker entry. Alchemy deploys this module instead of TanStack Start's
// own server entry because the Worker must also export the Durable Object
// classes.
//
// The first import hands libsodium its precompiled WebAssembly module. It has
// to run before anything else loads libsodium, so it stays first.
import '@thaddeus.run/identity/workerd';
import handler from '@tanstack/react-start/server-entry';

import type { HubEnv } from './env';
import { inRequest } from './server/context';
import { assertSameOrigin, needsSameOrigin } from './server/origin';
import { testHook } from './server/test-hooks';
import { settle } from './server/usage';

export { RateLimiter } from './trusted/rate-limiter';
export { TenantObject } from './trusted/tenant-object';
export { UsageMeter } from './trusted/usage-meter';

export default {
  async fetch(
    request: Request,
    env: HubEnv,
    ctx: ExecutionContext
  ): Promise<Response> {
    const url = new URL(request.url);
    if (needsSameOrigin(url.pathname)) {
      try {
        assertSameOrigin(request, env.HUB_ORIGIN ?? url.origin);
      } catch (refusal) {
        if (refusal instanceof Response) return privateByDefault(refusal);
        throw refusal;
      }
    }
    const response = await inRequest(env, ctx, request, async () => {
      const hooked = await testHook(request, env);
      if (hooked !== null) return hooked;
      // A request that someone was charged for is counted as its body ends.
      return settle(await handler.fetch(request));
    });
    return privateByDefault(response);
  },
};

// Every answer the Worker gives depends on who asked: a page carries file
// text, a list names members and sessions. A browser or proxy must not keep
// one, so a response that names no cache policy gets `private, no-store`.
// Static assets never reach the Worker, and a route that sets its own policy
// keeps it.
function privateByDefault(response: Response): Response {
  if (response.status === 101 || response.headers.has('cache-control')) {
    return response;
  }
  const out = new Response(response.body, response);
  out.headers.set('cache-control', 'private, no-store');
  return out;
}
