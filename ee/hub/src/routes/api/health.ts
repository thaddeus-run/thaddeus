import { createFileRoute } from '@tanstack/react-router';

// A liveness check that touches no binding, so it answers as soon as the
// Worker is up. Test helpers wait on it.
export const Route = createFileRoute('/api/health')({
  server: {
    handlers: {
      GET: () => Response.json({ ok: true }),
    },
  },
});
