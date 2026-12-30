import { createFileRoute } from '@tanstack/react-router';

import { authorizeDeliveryForMachine } from '@/server/delivery';
import { machineRoute } from '@/server/machine';

// Issues a short-lived, read-only, repository- and path-scoped delivery
// credential for a signed member request.
export const Route = createFileRoute(
  '/api/trusted/$org/$repo/delivery/authorize'
)({
  server: {
    handlers: {
      POST: ({ params, request }) =>
        machineRoute(() =>
          authorizeDeliveryForMachine(params.org, params.repo, request)
        ),
    },
  },
});
