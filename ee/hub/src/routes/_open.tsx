import { createFileRoute, Outlet } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { AppFrame } from '@/components/app-frame';
import { getMe } from '@/server/fns';

// The pages that read a repository: its files and its changes. Anyone may
// open them, signed in or not. Each page's loader decides what its viewer
// may see, and sends a visitor to sign in unless the repository is public.
export const Route = createFileRoute('/_open')({
  beforeLoad: async () => ({ me: await getMe() }),
  component: OpenLayout,
});

function OpenLayout(): ReactNode {
  const { me } = Route.useRouteContext();
  return (
    <AppFrame me={me}>
      <Outlet />
    </AppFrame>
  );
}
