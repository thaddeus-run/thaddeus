import { createFileRoute } from '@tanstack/react-router';

import { HubError } from '@/server/errors';
import { setRepoVisibility } from '@/server/orgs';
import { jsonBody, withWebSession } from '@/server/session';

// Makes a repository public or private, for an admin of its organization.
export const Route = createFileRoute('/api/orgs/$org/repos/$repo/visibility')({
  server: {
    handlers: {
      POST: ({ params, request }) =>
        withWebSession(async ({ user }) => {
          const body = await jsonBody<{ public?: unknown }>(request);
          if (typeof body.public !== 'boolean') {
            throw new HubError(
              400,
              'malformed',
              'the body must say { "public": true } or { "public": false }'
            );
          }
          await setRepoVisibility(
            user.id,
            params.org,
            params.repo,
            body.public
          );
          return new Response(null, { status: 204 });
        }),
    },
  },
});
