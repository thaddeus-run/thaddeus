import { createFileRoute } from '@tanstack/react-router';

import { withWebSession } from '@/server/session';

// Who is signed in, or 401.
export const Route = createFileRoute('/api/me')({
  server: {
    handlers: {
      GET: () =>
        withWebSession(async ({ user, session }) =>
          Response.json({ user, session })
        ),
    },
  },
});
