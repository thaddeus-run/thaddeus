import { createFileRoute } from '@tanstack/react-router';

import { removeLinkedKey } from '@/server/link';
import { withWebSession } from '@/server/session';

// Unlinks one machine key and revokes what it holds.
export const Route = createFileRoute('/api/keys/$did/remove')({
  server: {
    handlers: {
      POST: ({ params }) =>
        withWebSession(async ({ user }) => {
          await removeLinkedKey(user.id, decodeURIComponent(params.did));
          return new Response(null, { status: 204 });
        }),
    },
  },
});
