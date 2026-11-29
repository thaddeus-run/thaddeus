import { createFileRoute } from '@tanstack/react-router';

import { auth } from '@/server/auth';

// Every Better Auth endpoint: sign-in by magic link or GitHub, the OAuth
// callbacks, get-session and sign-out.
export const Route = createFileRoute('/api/auth/$')({
  server: {
    handlers: {
      GET: ({ request }) => auth().handler(request),
      POST: ({ request }) => auth().handler(request),
    },
  },
});
