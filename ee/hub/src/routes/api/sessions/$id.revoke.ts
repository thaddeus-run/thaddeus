import { createFileRoute } from '@tanstack/react-router';

import {
  clearedSessionCookie,
  endOwnWebSession,
  withWebSession,
} from '@/server/session';

// Signs one of the user's browsers out from another.
export const Route = createFileRoute('/api/sessions/$id/revoke')({
  server: {
    handlers: {
      POST: ({ params }) =>
        withWebSession(async ({ user, session }) => {
          if (!(await endOwnWebSession(user.id, params.id))) {
            return Response.json({ error: 'no such session' }, { status: 404 });
          }
          return new Response(null, {
            status: 204,
            headers:
              params.id === session.id
                ? { 'set-cookie': clearedSessionCookie() }
                : {},
          });
        }),
    },
  },
});
