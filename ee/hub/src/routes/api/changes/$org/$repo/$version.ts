import { createFileRoute } from '@tanstack/react-router';

import { HubError } from '@/server/errors';
import { changePart, countChange, loadChange, openRepo } from '@/server/repo';
import { withViewer } from '@/server/session';

// What one version changed. Without `part`, the page data: the readable
// changed paths with their kinds, how many are hidden and how many parts
// there are. With `?part=n`, that part's patches as NDJSON, streamed, one
// line per file. A visitor reads a public repository's changes here as
// anyone does; for anything else they get the 401 that asks them to sign in.
//
// POST counts the lines of a change whose files were stored without them,
// one bounded slice a call from file `?from=n`, and answers `{lines, left}`
// (countChange). The page calls it for a change whose page data has no
// lines. Anyone who may read the change may count it: it stores only counts
// of what their read shows them.
// A whole number from 0, as a part or a place in the changed files is.
const WHOLE = /^(0|[1-9][0-9]{0,8})$/;

export const Route = createFileRoute('/api/changes/$org/$repo/$version')({
  server: {
    handlers: {
      GET: ({ params, request }) =>
        withViewer(async (viewer) => {
          const part = new URL(request.url).searchParams.get('part');
          // Checked before anything is looked up, so the answer says
          // nothing about the repository.
          if (part !== null && !WHOLE.test(part)) {
            throw new HubError(
              400,
              'malformed',
              'part is a whole number from 0'
            );
          }
          const open = await openRepo(viewer, params.org, params.repo);
          if (part === null) {
            return Response.json(await loadChange(open, params.version));
          }
          const body = await changePart(open, params.version, Number(part));
          return new Response(body, {
            headers: {
              'content-type': 'application/x-ndjson',
              'cache-control': 'private, no-store',
            },
          });
        }),
      POST: ({ params, request }) =>
        withViewer(async (viewer) => {
          const from = new URL(request.url).searchParams.get('from') ?? '0';
          if (!WHOLE.test(from)) {
            throw new HubError(
              400,
              'malformed',
              'from is a whole number from 0'
            );
          }
          const open = await openRepo(viewer, params.org, params.repo);
          return Response.json(
            await countChange(open, params.version, Number(from))
          );
        }),
    },
  },
});
