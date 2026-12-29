import { createFileRoute } from '@tanstack/react-router';

import { withViewer } from '@/server/session';
import { workspacePage } from '@/server/workspace';

export const Route = createFileRoute('/api/workspaces/$org/$repo')({
  server: {
    handlers: {
      GET: ({ params, request }) =>
        withViewer(async (viewer) => {
          const page = await workspacePage(
            viewer,
            params.org,
            params.repo,
            new URL(request.url).searchParams
          );
          return page instanceof Response ? page : Response.json(page);
        }),
    },
  },
});
