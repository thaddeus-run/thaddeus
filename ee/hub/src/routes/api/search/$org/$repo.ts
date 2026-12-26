import { createFileRoute } from '@tanstack/react-router';
import type { RepositorySearch } from '@thaddeus.run/workspace';

import { openSearchRepo, searchRepo } from '@/server/repo';
import { jsonBody, withViewer } from '@/server/session';

// Keep search terms and continuation paths out of URLs and request logs.
export const Route = createFileRoute('/api/search/$org/$repo')({
  server: {
    handlers: {
      POST: ({ params, request }) =>
        withViewer(async (viewer) => {
          const open = await openSearchRepo(viewer, params.org, params.repo);
          const input = await jsonBody<RepositorySearch>(request);
          return Response.json(await searchRepo(open, input));
        }),
    },
  },
});
