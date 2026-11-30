import { expect, test } from 'bun:test';

import { boundedBody } from '../src/server/signed-request';

// The streamed-upload test in trusted-routes.test.ts goes through Alchemy's
// dev proxy, which can turn the 413 into a 502. This one calls the reader
// directly, so the status and the early stop are both exact.
test('a streamed body over the limit is refused with 413 once the limit is passed', async () => {
  const chunk = new Uint8Array(1024 * 1024);
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= 200) {
        controller.close();
        return;
      }
      sent += 1;
      controller.enqueue(chunk);
    },
  });
  const request = new Request('http://hub.test/put', {
    method: 'POST',
    body,
    duplex: 'half',
  } as RequestInit);
  const refused = await boundedBody(request, 16 * 1024 * 1024).then(
    () => null,
    (error: unknown) => error as { status?: number; code?: string }
  );
  expect(refused).toMatchObject({ status: 413, code: 'too_large' });
  expect(sent).toBeLessThan(20);
});
