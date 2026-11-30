import { createFileRoute } from '@tanstack/react-router';

import { issueForMachine, machineRoute } from '@/server/machine';

// A credential for a machine, for a signed issue request from its own key.
export const Route = createFileRoute('/api/trusted/$org/issue')({
  server: {
    handlers: {
      POST: ({ params, request }) =>
        machineRoute(() => issueForMachine(params.org, request)),
    },
  },
});
