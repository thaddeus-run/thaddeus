import { createFileRoute } from '@tanstack/react-router';
import type { RepositorySearch } from '@thaddeus.run/workspace';

import { notFound } from '@/server/errors';
import { openRepo, searchRepo } from '@/server/repo';
import { jsonBody, withViewer } from '@/server/session';

// Keep search terms and continuation paths out of URLs and request logs.
export const Route = createFileRoute('/api/search/$org/$repo')({
  server: {
    handlers: {
      POST: ({ params, request }) =>
        withViewer(async (viewer) => {
          if (!__HUB_ANALYZER__) throw notFound();
          const open = await openRepo(viewer, params.org, params.repo);
          const input = await jsonBody<RepositorySearch>(request);
          return Response.json(await searchRepo(open, input));
        }),
    },
  },
});
