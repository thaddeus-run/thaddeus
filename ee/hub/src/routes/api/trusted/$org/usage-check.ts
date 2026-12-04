import { createFileRoute } from '@tanstack/react-router';

import { machineRoute, usageCheckForMachine } from '@/server/machine';

// One slice of an organization's storage check, or the start of a recount,
// for a signed request from a machine key linked to one of its admins.
// `moonx hub:usage-check` calls it.
export const Route = createFileRoute('/api/trusted/$org/usage-check')({
  server: {
    handlers: {
      POST: ({ params, request }) =>
        machineRoute(() => usageCheckForMachine(params.org, request)),
    },
  },
});
