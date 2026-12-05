import { createFileRoute, Outlet, redirect } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { AppFrame } from '@/components/app-frame';
import { getMe, getOrgs } from '@/server/fns';

// Every page under this layout needs a signed-in user; anyone else goes to
// the sign-in page. The pages that read a repository live under `_open`,
// since a public repository is read without signing in.
//
// The layout also loads the user's organizations and repositories, for the
// rail, and the dashboard reads them from here. They are kept for half a
// minute, so moving between pages does not ask for them each time; a page
// that changes them (a new organization, a new handle) invalidates the
// router, which loads them again.
export const Route = createFileRoute('/_app')({
  beforeLoad: async () => {
    const me = await getMe();
    if (me === null) throw redirect({ to: '/sign-in' });
    return { me };
  },
  loader: () => getOrgs(),
  staleTime: 30_000,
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
