import { createFileRoute } from '@tanstack/react-router';

import { startLink } from '@/server/link';
import { machineRoute } from '@/server/machine';
import { jsonBody } from '@/server/session';

// A machine asks to link its key: answers a device code for the machine and
// a user code for the person to approve.
export const Route = createFileRoute('/api/hub/link/start')({
  server: {
    handlers: {
      POST: ({ request }) =>
        machineRoute(async () =>
          Response.json(
            await startLink(
              await jsonBody(request),
              request.headers.get('cf-connecting-ip') ?? 'local'
            )
          )
        ),
    },
  },
});
