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
import { testHook } from './server/test-hooks';

export { TenantObject } from './trusted/tenant-object';

export default {
  async fetch(
    request: Request,
    env: HubEnv,
    ctx: ExecutionContext
  ): Promise<Response> {
    return inRequest(env, ctx, request, async () => {
      const hooked = await testHook(request, env);
      if (hooked !== null) return hooked;
      return handler.fetch(request);
    });
  },
};
