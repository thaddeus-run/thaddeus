import { createFileRoute } from '@tanstack/react-router';

import { loadChange } from '@/server/repo';
import { withWebSession } from '@/server/session';

// What one version changed: the readable changed paths, how many are hidden,
// and the text of one page of 50 files (?page=0, 1, ...).
export const Route = createFileRoute('/api/changes/$org/$repo/$version')({
  server: {
    handlers: {
      GET: ({ params, request }) =>
        withWebSession(async (signedIn) => {
          const page = Number(
            new URL(request.url).searchParams.get('page') ?? '0'
          );
          return Response.json(
            await loadChange(
              signedIn,
              params.org,
              params.repo,
              params.version,
              page
            )
          );
        }),
    },
  },
});
