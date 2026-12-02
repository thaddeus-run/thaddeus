import {
  createFileRoute,
  Link,
  Outlet,
  redirect,
  useRouter,
} from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { HighlightPool } from '@/components/worker-pool';
import { getMe } from '@/server/fns';

// Every page under this layout needs a signed-in user; anyone else goes to
// the sign-in page. Its pages share one pool of highlight workers.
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
  const router = useRouter();

  async function signOut(): Promise<void> {
    await fetch('/api/logout', { method: 'POST' });
    await router.navigate({ to: '/sign-in' });
  }

  return (
    <div className="min-h-screen">
      <header className="border-rule flex items-center gap-6 border-b px-6 py-3">
        <Link to="/" className="font-medium">
          ThadHub
        </Link>
        <span className="flex-1" />
        <Link to="/settings/keys" className="text-muted hover:text-ink">
          Keys
        </Link>
        <Link to="/settings/sessions" className="text-muted hover:text-ink">
          Sessions
        </Link>
        <span className="text-muted">{me.email}</span>
        <button
          type="button"
          onClick={() => void signOut()}
          className="text-muted hover:text-ink"
        >
          Sign out
        </button>
      </header>
      <HighlightPool>
        <Outlet />
      </HighlightPool>
    </div>
  );
}
