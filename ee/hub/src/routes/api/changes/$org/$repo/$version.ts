import { createFileRoute } from '@tanstack/react-router';

import { HubError } from '@/server/errors';
import { changePart, loadChange } from '@/server/repo';
import { withWebSession } from '@/server/session';

// What one version changed. Without `part`, the page data: the readable
// changed paths with their kinds, how many are hidden and how many parts
// there are. With `?part=n`, that part's patches as NDJSON, streamed, one
// line per file.
export const Route = createFileRoute('/api/changes/$org/$repo/$version')({
  server: {
    handlers: {
      GET: ({ params, request }) =>
        withWebSession(async (signedIn) => {
          const part = new URL(request.url).searchParams.get('part');
          if (part === null) {
            return Response.json(
              await loadChange(
                signedIn,
                params.org,
                params.repo,
                params.version
              )
            );
          }
          // Checked before anything is looked up, so the answer says
          // nothing about the repository.
          if (!/^(0|[1-9][0-9]{0,8})$/.test(part)) {
            throw new HubError(
              400,
              'malformed',
              'part is a whole number from 0'
            );
          }
          const body = await changePart(
            signedIn,
            params.org,
            params.repo,
            params.version,
            Number(part)
          );
          return new Response(body, {
            headers: {
              'content-type': 'application/x-ndjson',
              'cache-control': 'private, no-store',
            },
          });
        }),
    },
  },
});
