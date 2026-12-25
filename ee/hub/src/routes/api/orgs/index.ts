import { createFileRoute } from '@tanstack/react-router';

import { createOrg, myOrganizations } from '@/server/orgs';
import { jsonBody, withWebSession } from '@/server/session';

export const Route = createFileRoute('/api/orgs/')({
  server: {
    handlers: {
      // The signed-in user's organizations and their repositories.
      GET: () =>
        withWebSession(async ({ user }) => {
          const orgs = await myOrganizations(user.id);
          return Response.json(
            orgs.map(({ repositories, ...org }) => ({
              ...org,
              repositories: repositories.map(({ name }) => ({ name })),
            }))
          );
        }),
      // Creates an organization with the signed-in user as its admin.
      POST: ({ request }) =>
        withWebSession(async ({ user }) => {
          const body = await jsonBody<{ handle?: string; name?: string }>(
            request
          );
          await createOrg(user.id, body.handle ?? '', body.name ?? '');
          return Response.json({ handle: body.handle }, { status: 201 });
        }),
    },
  },
});
