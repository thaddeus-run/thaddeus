import { createFileRoute } from '@tanstack/react-router';
import type { ReactNode } from 'react';

export const Route = createFileRoute('/_app/')({
  component: Home,
});

function Home(): ReactNode {
  const { me } = Route.useRouteContext();
  return (
    <main className="mx-auto max-w-3xl px-6 py-10">
      <p className="text-muted">Signed in as {me.email}.</p>
    </main>
  );
}
