import { createServerFn } from '@tanstack/react-start';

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
