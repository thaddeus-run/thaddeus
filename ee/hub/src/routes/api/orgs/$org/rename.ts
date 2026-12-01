import { createFileRoute } from '@tanstack/react-router';

import { renameOrg } from '@/server/orgs';
import { jsonBody, withWebSession } from '@/server/session';

// Gives an organization a new handle, for its admins. The old handle stays
// with the organization and sends its members to the new one.
export const Route = createFileRoute('/api/orgs/$org/rename')({
  server: {
    handlers: {
      POST: ({ params, request }) =>
        withWebSession(async ({ user }) => {
          const body = await jsonBody<{ handle?: unknown }>(request);
          const handle = await renameOrg(
            user.id,
            params.org,
            typeof body.handle === 'string' ? body.handle : ''
          );
          return Response.json({ handle });
        }),
    },
  },
});
