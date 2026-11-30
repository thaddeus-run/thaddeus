import { createFileRoute } from '@tanstack/react-router';

import { completeLink } from '@/server/link';
import { machineRoute } from '@/server/machine';
import { jsonBody } from '@/server/session';

// The machine finishes linking by signing the device code with its key.
export const Route = createFileRoute('/api/hub/link/complete')({
  server: {
    handlers: {
      POST: ({ request }) =>
        machineRoute(async () =>
          Response.json(await completeLink(await jsonBody(request)))
        ),
    },
  },
});
