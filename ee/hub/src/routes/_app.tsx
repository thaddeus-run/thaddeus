import { createFileRoute, Outlet, redirect } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { AppFrame } from '@/components/app-frame';
import { getMe } from '@/server/fns';

// Every page under this layout needs a signed-in user; anyone else goes to
// the sign-in page. The pages that read a repository live under `_open`,
// since a public repository is read without signing in.
export const Route = createFileRoute('/_app')({
  beforeLoad: async () => {
    const me = await getMe();
    if (me === null) throw redirect({ to: '/sign-in' });
    return { me };
  },
  component: AppLayout,
});

function AppLayout(): ReactNode {
  const { me } = Route.useRouteContext();
  return (
    <AppFrame me={me}>
      <Outlet />
    </AppFrame>
  );
}
