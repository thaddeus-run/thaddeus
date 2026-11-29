import { createFileRoute } from '@tanstack/react-router';

import { listLinkedKeys } from '@/server/link';
import { withWebSession } from '@/server/session';

// The signed-in user's linked machine keys.
export const Route = createFileRoute('/api/keys/')({
  server: {
    handlers: {
      GET: () =>
        withWebSession(async ({ user }) =>
          Response.json(await listLinkedKeys(user.id))
        ),
    },
  },
});
