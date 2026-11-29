import { createFileRoute } from '@tanstack/react-router';
import type { Grant } from '@thaddeus.run/authority';

import { listMembers, setMember } from '@/server/orgs';
import { jsonBody, withWebSession } from '@/server/session';

export const Route = createFileRoute('/api/orgs/$org/members')({
  server: {
    handlers: {
      // Members and their grants, for admins only.
      GET: ({ params }) =>
        withWebSession(async ({ user }) =>
          Response.json(await listMembers(user.id, params.org))
        ),
      // Adds or changes one member by email.
      POST: ({ params, request }) =>
        withWebSession(async ({ user }) => {
          const body = await jsonBody<{
            email?: string;
            admin?: boolean;
            grants?: Grant[];
          }>(request);
          await setMember(user.id, params.org, {
            email: body.email ?? '',
            admin: body.admin === true,
            grants: body.grants ?? [],
          });
          return new Response(null, { status: 204 });
        }),
    },
  },
});
