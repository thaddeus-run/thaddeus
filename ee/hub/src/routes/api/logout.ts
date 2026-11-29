import { createFileRoute } from '@tanstack/react-router';

import {
  clearedSessionCookie,
  endWebSession,
  withWebSession,
} from '@/server/session';

// Signs this browser out: ends its web session and clears the cookie.
export const Route = createFileRoute('/api/logout')({
  server: {
    handlers: {
      POST: () =>
        withWebSession(async ({ session }) => {
          await endWebSession(session.id);
          return new Response(null, {
            status: 204,
            headers: { 'set-cookie': clearedSessionCookie() },
          });
        }),
    },
  },
});
