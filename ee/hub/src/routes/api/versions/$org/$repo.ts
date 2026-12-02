import { createFileRoute } from '@tanstack/react-router';

import { listVersions, openRepo } from '@/server/repo';
import { withViewer } from '@/server/session';

// The repository's versions, newest first.
export const Route = createFileRoute('/api/versions/$org/$repo')({
  server: {
    handlers: {
      GET: ({ params }) =>
        withViewer(async (viewer) =>
          Response.json(
            await listVersions(await openRepo(viewer, params.org, params.repo))
          )
        ),
    },
  },
});
