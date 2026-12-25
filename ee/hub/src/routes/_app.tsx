import { createFileRoute, Outlet, redirect } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { AppFrame } from '@/components/app-frame';
import { getNavigation } from '@/server/fns';

// Check the session and grants before each navigation, including moves
// between pages of this layout. A revoked link must not survive in the
// router's loader cache.
export const Route = createFileRoute('/_app')({
  beforeLoad: async () => {
    const { me, orgs } = await getNavigation();
    if (me === null) throw redirect({ to: '/sign-in' });
    return { me, orgs };
  },
  component: AppLayout,
});

function AppLayout(): ReactNode {
  const { me, orgs } = Route.useRouteContext();
  return (
    <AppFrame me={me} orgs={orgs}>
      <Outlet />
    </AppFrame>
  );
}
