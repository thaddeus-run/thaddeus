import { createFileRoute } from '@tanstack/react-router';

import { listWebSessions, withWebSession } from '@/server/session';

// The signed-in user's web sessions, with the current one marked.
export const Route = createFileRoute('/api/sessions/')({
  server: {
    handlers: {
      GET: () =>
        withWebSession(async ({ user, session }) => {
          const all = await listWebSessions(user.id);
          return Response.json(
            all.map((s) => ({ ...s, current: s.id === session.id }))
          );
        }),
    },
  },
});
