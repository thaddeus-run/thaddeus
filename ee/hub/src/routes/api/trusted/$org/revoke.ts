import { createFileRoute } from '@tanstack/react-router';

import { machineRoute } from '@/server/machine';
import { revokeForMachine } from '@/server/workspace';

// Ends a session: revokes a credential for a signed revocation from the key
// that holds it, the member behind it or an admin.
export const Route = createFileRoute('/api/trusted/$org/revoke')({
  server: {
    handlers: {
      POST: ({ params, request }) =>
        machineRoute(() => revokeForMachine(params.org, request)),
    },
  },
});
