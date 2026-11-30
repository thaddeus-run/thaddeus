import { createFileRoute } from '@tanstack/react-router';

import { approveLink } from '@/server/link';
import { jsonBody, withWebSession } from '@/server/session';

// The signed-in user approves a user code shown by their machine.
export const Route = createFileRoute('/api/hub/link/approve')({
  server: {
    handlers: {
      POST: ({ request }) =>
        withWebSession(async ({ user }) => {
          const { userCode } = await jsonBody<{ userCode?: string }>(request);
          return Response.json(await approveLink(user.id, userCode ?? ''));
        }),
    },
  },
});
