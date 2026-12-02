import { createFileRoute, Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { getOrgs } from '@/server/fns';

export const Route = createFileRoute('/_app/')({
  loader: () => getOrgs(),
  component: Home,
});

function Home(): ReactNode {
  const orgs = Route.useLoaderData();
  return (
    <main className="mx-auto max-w-3xl px-6 py-10">
      <div className="mb-6 flex items-baseline justify-between">
        <h1 className="text-lg">Organizations</h1>
        <Link to="/new" className="text-accent hover:underline">
          New organization
        </Link>
      </div>
      {orgs.length === 0 && (
        <p className="text-muted">
          You belong to no organization yet. Create one, or ask an admin to add
          you.
        </p>
      )}
      <ul className="flex flex-col gap-6">
        {orgs.map((o) => (
          <li key={o.org} className="border-rule bg-surface border p-4">
            <div className="mb-2 flex items-baseline gap-3">
              <span className="font-medium">{o.name}</span>
              <span className="text-muted">{o.org}</span>
              <span className="flex-1" />
              {o.admin && (
                <>
                  <Link
                    to="/$org/settings/members"
                    params={{ org: o.org }}
                    className="text-muted hover:text-ink"
                  >
                    Members
                  </Link>
                  <Link
                    to="/$org/settings/general"
                    params={{ org: o.org }}
                    className="text-muted hover:text-ink"
                  >
                    Settings
                  </Link>
                </>
              )}
            </div>
            {o.repositories.length === 0 ? (
              <p className="text-muted">
                No repositories. An admin moves one in with{' '}
                <code>thaddeus hub migrate</code>.
              </p>
            ) : (
              <ul>
                {o.repositories.map((r) => (
                  <li key={r.name}>
                    <Link
                      to="/$org/$repo/tree/$"
                      params={{ org: o.org, repo: r.name, _splat: '' }}
                      className="text-accent hover:underline"
                    >
                      {o.org}/{r.name}
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </main>
  );
}
