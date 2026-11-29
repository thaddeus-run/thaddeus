import { notFound } from '@tanstack/react-router';
import { createServerFn } from '@tanstack/react-start';

import { HubError } from './errors';
import { listMembers, myOrganizations } from './orgs';
import { listWebSessions, webSession } from './session';

// Server functions the pages call. Each runs in the Worker, inside the
// request that asked, so it sees that request's cookie.

/** The signed-in user, or null. */
export const getMe = createServerFn({ method: 'GET' }).handler(async () => {
  const found = await webSession();
  return found === null ? null : found.user;
});

/** The signed-in user's web sessions, with the current one marked. */
export const getSessions = createServerFn({ method: 'GET' }).handler(
  async () => {
    const found = await webSession();
    if (found === null) return [];
    const all = await listWebSessions(found.user.id);
    return all.map((s) => ({ ...s, current: s.id === found.session.id }));
  }
);

/** The signed-in user's organizations and their repositories. */
export const getOrgs = createServerFn({ method: 'GET' }).handler(async () => {
  const found = await webSession();
  return found === null ? [] : myOrganizations(found.user.id);
});

/** An organization's members, for its admins; anyone else gets a 404. */
export const getMembers = createServerFn({ method: 'GET' })
  .inputValidator((org: string) => org)
  .handler(async ({ data: org }) => {
    const found = await webSession();
    if (found === null) throw notFound();
    try {
      return await listMembers(found.user.id, org);
    } catch (error) {
      if (error instanceof HubError && error.status === 404) throw notFound();
      throw error;
    }
  });
