import { createFileRoute } from '@tanstack/react-router';

import { withViewer, withWebSession } from '@/server/session';
import { decideReview, workspacePage } from '@/server/workspace';

export const Route = createFileRoute('/api/workspaces/$org/$repo')({
  server: {
    handlers: {
      POST: ({ params, request }) =>
        withWebSession(async (viewer) =>
          Response.json(
            await decideReview(viewer, params.org, params.repo, request)
          )
        ),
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
