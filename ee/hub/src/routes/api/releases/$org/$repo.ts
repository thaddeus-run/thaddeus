import { createFileRoute } from '@tanstack/react-router';

import { createReleaseFromWeb, loadReleases } from '@/server/releases';
import { openRepo } from '@/server/repo';
import { withViewer, withWebSession } from '@/server/session';

export const Route = createFileRoute('/api/releases/$org/$repo')({
  server: {
    handlers: {
      GET: ({ params, request }) =>
        withViewer(async (viewer) => {
          const search = new URL(request.url).searchParams;
          const tag = search.get('tag') ?? undefined;
          const after = search.get('cursor') ?? undefined;
          const open = await openRepo(viewer, params.org, params.repo);
          const page = await loadReleases(open, tag, after, viewer, params.org);
          return Response.json({ public: open.public, page });
        }),
      POST: ({ params, request }) =>
        withWebSession((viewer) =>
          createReleaseFromWeb(viewer, params.org, params.repo, request)
        ),
    },
  },
});
