import { createFileRoute } from '@tanstack/react-router';

import { HubError } from '@/server/errors';
import { openRepo } from '@/server/repo';
import { withViewer } from '@/server/session';
import { loadWhy } from '@/server/why';

// Why one version changed: how ThadHub recorded it, the owner-signed record
// it reproduces, and the operations it added on paths the viewer may read
// that carry a signed why, each signature checked by the hub (WhyPage).
// `?from=n` answers the page of those operations from the nth on. A
// visitor reads a public repository's why as anyone does; for anything
// else they get the 401 that asks them to sign in.
const WHOLE = /^(0|[1-9][0-9]{0,8})$/;

export const Route = createFileRoute('/api/why/$org/$repo/$version')({
  server: {
    handlers: {
      GET: ({ params, request }) =>
        withViewer(async (viewer) => {
          const from = new URL(request.url).searchParams.get('from') ?? '0';
          // Checked before anything is looked up, so the answer says
          // nothing about the repository.
          if (!WHOLE.test(from)) {
            throw new HubError(
              400,
              'malformed',
              'from is a whole number from 0'
            );
          }
          const open = await openRepo(viewer, params.org, params.repo);
          return Response.json(
            await loadWhy(open, params.version, Number(from))
          );
        }),
    },
  },
});
