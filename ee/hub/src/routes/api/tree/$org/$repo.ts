import { createFileRoute } from '@tanstack/react-router';

import { listTree, openRepo, pinnedVersion } from '@/server/repo';
import { withViewer } from '@/server/session';

// The files the viewer may read at the repository's head, or at the version
// `?at=` names, with what identifies that version.
export const Route = createFileRoute('/api/tree/$org/$repo')({
  server: {
    handlers: {
      GET: ({ params, request }) =>
        withViewer(async (viewer) => {
          const at = pinnedVersion(new URL(request.url).searchParams.get('at'));
          const open = await openRepo(viewer, params.org, params.repo);
          const tree = await listTree(open, at);
          return Response.json({
            version: tree.version,
            revision: tree.revision,
            at: tree.at,
            head: tree.head,
            entries: tree.entries.map((e) => ({ path: e.path })),
          });
        }),
    },
  },
});
