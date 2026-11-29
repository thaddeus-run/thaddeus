import { createFileRoute } from '@tanstack/react-router';

import { listVersions } from '@/server/repo';
import { withWebSession } from '@/server/session';

// The repository's versions, newest first.
export const Route = createFileRoute('/api/versions/$org/$repo')({
  server: {
    handlers: {
      GET: ({ params }) =>
        withWebSession(async (signedIn) =>
          Response.json(await listVersions(signedIn, params.org, params.repo))
        ),
    },
  },
});
