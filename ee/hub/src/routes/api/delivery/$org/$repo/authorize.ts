import { createFileRoute } from '@tanstack/react-router';

import { authorizeDeliveryForWeb } from '@/server/delivery';
import { withWebSession } from '@/server/session';

// Issues a short-lived, read-only, repository- and path-scoped delivery
// credential from a signed-in browser session without browser key wrapping.
export const Route = createFileRoute('/api/delivery/$org/$repo/authorize')({
  server: {
    handlers: {
      POST: ({ params, request }) =>
        withWebSession((viewer) =>
          authorizeDeliveryForWeb(viewer, params.org, params.repo, request)
        ),
    },
  },
});
