import { createFileRoute } from '@tanstack/react-router';

import { listTree } from '@/server/repo';
import { withWebSession } from '@/server/session';

// The files the viewer may read at the repository's head.
export const Route = createFileRoute('/api/tree/$org/$repo')({
  server: {
    handlers: {
      GET: ({ params }) =>
        withWebSession(async (signedIn) =>
          Response.json({
            entries: (await listTree(signedIn, params.org, params.repo)).map(
              (e) => ({
                path: e.path,
              })
            ),
          })
        ),
    },
  },
});
