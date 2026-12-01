import { createFileRoute } from '@tanstack/react-router';

import { machineRoute, resolveForMachine } from '@/server/machine';

// The tenant ID and current handle of an organization, for a signed request
// from a machine key linked to one of its members.
export const Route = createFileRoute('/api/trusted/$org/resolve')({
  server: {
    handlers: {
      POST: ({ params, request }) =>
        machineRoute(() => resolveForMachine(params.org, request)),
    },
  },
});
