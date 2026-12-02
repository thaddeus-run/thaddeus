import { createFileRoute } from '@tanstack/react-router';

import { loadChange, openRepo } from '@/server/repo';
import { withViewer } from '@/server/session';

// What one version changed: the readable changed paths, how many are hidden,
// and the text of one page of 50 files (?page=0, 1, ...).
export const Route = createFileRoute('/api/changes/$org/$repo/$version')({
  server: {
    handlers: {
      GET: ({ params, request }) =>
        withViewer(async (viewer) => {
          const page = Number(
            new URL(request.url).searchParams.get('page') ?? '0'
          );
          return Response.json(
            await loadChange(
              await openRepo(viewer, params.org, params.repo),
              params.version,
              page
            )
          );
        }),
    },
  },
});
