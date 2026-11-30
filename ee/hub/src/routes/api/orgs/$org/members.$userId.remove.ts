import { createFileRoute } from '@tanstack/react-router';

import { removeMember } from '@/server/orgs';
import { withWebSession } from '@/server/session';

// Removes a member and revokes everything their keys hold in the tenant.
export const Route = createFileRoute('/api/orgs/$org/members/$userId/remove')({
  server: {
    handlers: {
      POST: ({ params }) =>
        withWebSession(async ({ user }) => {
          await removeMember(user.id, params.org, params.userId);
          return new Response(null, { status: 204 });
        }),
    },
  },
});
