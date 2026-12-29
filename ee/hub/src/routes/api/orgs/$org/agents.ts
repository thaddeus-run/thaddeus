import { createFileRoute } from '@tanstack/react-router';

import { changeAgent, listAgents } from '@/server/agents';
import { jsonBody, withWebSession } from '@/server/session';

export const Route = createFileRoute('/api/orgs/$org/agents')({
  server: {
    handlers: {
      GET: ({ params, request }) =>
        withWebSession(async ({ user }) => {
          const before = Number(
            new URL(request.url).searchParams.get('before')
          );
          return Response.json(await listAgents(user.id, params.org, before));
        }),
      POST: ({ params, request }) =>
        withWebSession(async ({ user }) => {
          await changeAgent(user.id, params.org, await jsonBody(request));
          return new Response(null, { status: 204 });
        }),
    },
  },
});
