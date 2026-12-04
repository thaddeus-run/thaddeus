import { createFileRoute, Link, useRouter } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { getSessions } from '@/server/fns';

export const Route = createFileRoute('/_app/settings/sessions')({
  head: () => ({ meta: [{ title: 'Sessions · ThadHub' }] }),
  loader: () => getSessions(),
  component: Sessions,
});

const when = (d: Date | string | null): string =>
  d === null ? 'never' : new Date(d).toLocaleString();

function Sessions(): ReactNode {
  const sessions = Route.useLoaderData();
  const router = useRouter();

  async function revoke(id: string, current: boolean): Promise<void> {
    await fetch(`/api/sessions/${id}/revoke`, { method: 'POST' });
    if (current) await router.navigate({ to: '/sign-in' });
    else await router.invalidate();
  }

  return (
    <main className="mx-auto max-w-3xl px-6 py-10">
      <div className="mb-6 flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2">
        <h1 className="text-lg">Web sessions</h1>
        <Link to="/settings/usage" className="text-muted hover:text-ink">
          Usage
        </Link>
      </div>
      <p className="text-muted mb-6">
        Each browser you signed in from. A session ends 8 hours after sign-in,
        or after an hour without use.
      </p>
      <ul className="divide-rule border-rule divide-y border-y">
        {sessions.map((s) => (
          <li key={s.id} className="flex items-center gap-4 py-3">
            <div className="flex-1">
              <div>
                {s.userAgent ?? 'Unknown browser'}
                {s.current && (
                  <span className="text-accent ml-2">this browser</span>
                )}
              </div>
              <div className="text-muted">
                signed in {when(s.createdAt)}, last used {when(s.lastSeenAt)}
              </div>
            </div>
            <button
              type="button"
              onClick={() => void revoke(s.id, s.current)}
              className="border-rule hover:border-refuse hover:text-refuse border px-3 py-1"
            >
              Sign out
            </button>
          </li>
        ))}
      </ul>
    </main>
  );
}
