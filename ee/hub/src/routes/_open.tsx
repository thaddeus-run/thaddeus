import { createFileRoute, Outlet } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { AppFrame } from '@/components/app-frame';
import { keptFor } from '@/lib/kept';
import { getMe, getPlaces } from '@/server/fns';

const places = keptFor(30_000);

// The pages that read a repository: its files and its changes. Anyone may
// open them, signed in or not. Each page's loader decides what its viewer
// may see, and sends a visitor to sign in unless the repository is public.
// A signed-in reader gets their repositories in the rail, as under `_app`;
// a visitor has none to list.
export const Route = createFileRoute('/_open')({
  beforeLoad: async () => ({ me: await getMe() }),
  loader: ({ context }) => {
    places.asked();
    return context.me === null ? [] : getPlaces();
  },
  staleTime: 30_000,
  // True once the list is old, and otherwise nothing at all, never false.
  // With no answer the router keeps its own rules, one of which hands a
  // navigation the reload that `router.invalidate()` already started; told
  // false, it keeps the old list, and a new organization never shows.
  shouldReload: () => (places.stale() ? true : undefined),
  component: OpenLayout,
});

function OpenLayout(): ReactNode {
  const { me } = Route.useRouteContext();
  const orgs = Route.useLoaderData();
  return (
    <AppFrame me={me} orgs={orgs}>
      <Outlet />
    </AppFrame>
  );
}
