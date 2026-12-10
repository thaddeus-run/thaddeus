import { createFileRoute } from '@tanstack/react-router';

import { openRepo } from '@/server/repo';
import { withViewer } from '@/server/session';
import { listWorkspaces } from '@/server/workspace';

// The repository's remote workspaces and where each stands, for the
// organization's admins.
export const Route = createFileRoute('/api/workspaces/$org/$repo')({
  server: {
    handlers: {
      GET: ({ params, request }) =>
        withViewer(async (viewer) =>
          Response.json(
            await listWorkspaces(
              await openRepo(viewer, params.org, params.repo),
              new URL(request.url).searchParams.get('after')
            )
          )
        ),
    },
  },
});
