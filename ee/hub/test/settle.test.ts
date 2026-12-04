import { expect, test } from 'bun:test';

import type { HubEnv } from '../src/env';
import { inRequest } from '../src/server/context';
import { charge, settle } from '../src/server/usage';

// settle wraps a response body in a stream that counts the bytes sent. It
// must take a chunk from the body only when the runtime asks for one to
// send, or it counts bytes nobody sent: a reader that closes the connection
// early would be charged a chunk more than went out. The meters are not
// reached here: the body is neither finished nor cancelled.
test('a counted body takes nothing from the response until it is read', async () => {
  let pulled = 0;
  const source = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(4096));
        if (pulled === 3) controller.close();
      },
    },
    { highWaterMark: 0 }
  );
  const ctx = { waitUntil: () => undefined } as unknown as ExecutionContext;
  await inRequest(
    {} as HubEnv,
    ctx,
    new Request('http://hub.test/api/raw/acme/app/a.txt'),
    async () => {
      await charge({
        orgId: 'acme',
        who: 'public',
        group: 'raw',
        limited: false,
      });
      const counted = settle(new Response(source));
      await Bun.sleep(20);
      expect(pulled).toBe(0);
      const reader = counted.body?.getReader();
      if (reader === undefined) throw new Error('the response has no body');
      expect((await reader.read()).value?.byteLength).toBe(4096);
      await Bun.sleep(20);
      expect(pulled).toBe(1);
    }
  );
});
