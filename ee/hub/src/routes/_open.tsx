import { createFileRoute, Outlet } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { AppFrame } from '@/components/app-frame';
import { getNavigation } from '@/server/fns';

// A public page may stay open after the reader loses a private grant.
// Refresh the rail and workspace links even when the layout stays mounted.
export const Route = createFileRoute('/_open')({
  beforeLoad: () => getNavigation(),
  component: OpenLayout,
});

function OpenLayout(): ReactNode {
  const { me, orgs } = Route.useRouteContext();
  return (
    <AppFrame me={me} orgs={orgs}>
      <Outlet />
    </AppFrame>
  );
}
