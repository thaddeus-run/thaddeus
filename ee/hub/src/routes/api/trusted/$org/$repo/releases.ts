import { createFileRoute } from '@tanstack/react-router';

import { machineRoute } from '@/server/machine';
import { createReleaseFromMachine } from '@/server/releases';

// Policy-authorized release creation for a signed machine or agent credential.
export const Route = createFileRoute('/api/trusted/$org/$repo/releases')({
  server: {
    handlers: {
      POST: ({ params, request }) =>
        machineRoute(() =>
          createReleaseFromMachine(params.org, params.repo, request)
        ),
    },
  },
});
