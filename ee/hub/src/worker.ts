// The Worker entry. Alchemy deploys this module instead of TanStack Start's
// own server entry because the Worker must also export the Durable Object
// class.
//
// The first import hands libsodium its precompiled WebAssembly module. It has
// to run before anything else loads libsodium, so it stays first.
import '@thaddeus.run/identity/workerd';
import handler from '@tanstack/react-start/server-entry';

import type { HubEnv } from './env';
import { inRequest } from './server/context';
import { assertSameOrigin, needsSameOrigin } from './server/origin';
import { testHook } from './server/test-hooks';

export { TenantObject } from './trusted/tenant-object';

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
        if (refusal instanceof Response) return refusal;
        throw refusal;
      }
    }
    return inRequest(env, ctx, request, async () => {
      const hooked = await testHook(request, env);
      if (hooked !== null) return hooked;
      return handler.fetch(request);
    });
  },
};
