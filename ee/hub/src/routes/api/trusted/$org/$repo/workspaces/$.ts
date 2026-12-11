import { createFileRoute } from '@tanstack/react-router';

import { machineRoute } from '@/server/machine';
import { workspaceCall } from '@/server/workspace';

// One call of the remote workspace API: session, create or list, or a call
// on one workspace by its id. Every request is signed by the key that holds
// the credential, an agent's key included.
export const Route = createFileRoute('/api/trusted/$org/$repo/workspaces/$')({
  server: {
    handlers: {
      POST: ({ params, request }) =>
        machineRoute(() =>
          workspaceCall(params.org, params.repo, params._splat ?? '', request)
        ),
    },
  },
});
