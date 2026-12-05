import { createFileRoute, Outlet, redirect } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { AppFrame } from '@/components/app-frame';
import { keptFor } from '@/lib/kept';
import { getMe, getPlaces } from '@/server/fns';

const places = keptFor(30_000);

// Every page under this layout needs a signed-in user; anyone else goes to
// the sign-in page. The pages that read a repository live under `_open`,
// since a public repository is read without signing in.
//
// The layout also loads the user's organizations and repositories, for the
// rail, and the dashboard reads them from here. They are kept for half a
// minute, so moving between pages does not ask for them each time, and the
// first move after that asks again (lib/kept.ts). A page that changes them
// (a new organization, a new handle) invalidates the router, which loads
// them at once.
export const Route = createFileRoute('/_app')({
  beforeLoad: async () => {
    const me = await getMe();
    if (me === null) throw redirect({ to: '/sign-in' });
    return { me };
  },
  loader: () => {
    places.asked();
    return getPlaces();
  },
  staleTime: 30_000,
  // True once the list is old, and otherwise nothing at all, never false.
  // With no answer the router keeps its own rules, one of which hands a
  // navigation the reload that `router.invalidate()` already started; told
  // false, it keeps the old list, and a new organization never shows.
  shouldReload: () => (places.stale() ? true : undefined),
  component: AppLayout,
});

function AppLayout(): ReactNode {
  const { me } = Route.useRouteContext();
  const orgs = Route.useLoaderData();
  return (
    <AppFrame me={me} orgs={orgs}>
      <Outlet />
    </AppFrame>
  );
}
