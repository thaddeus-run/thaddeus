import { createFileRoute, getRouteApi, Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { IconChevron, IconOrgNew, IconRepoOn } from '@/components/icons';
import { Empty, Page, Scroller } from '@/components/ui';

// The dashboard: every organization the user belongs to and the repositories
// they may read in each. The list is the layout's (routes/_app.tsx), the
// same one the rail shows, so the two never disagree.
export const Route = createFileRoute('/_app/')({
  component: Home,
});

const app = getRouteApi('/_app');

const count = (n: number, one: string, many: string): string =>
  `${n} ${n === 1 ? one : many}`;

function Home(): ReactNode {
  const orgs = app.useLoaderData();
  const repositories = orgs.reduce((n, o) => n + o.repositories.length, 0);
  return (
    <Page narrow>
      <div className="bar">
        <h1>Repositories</h1>
        {orgs.length > 0 && (
          <span className="text-muted">
            {`${repositories} in ${count(orgs.length, 'organization', 'organizations')}`}
          </span>
        )}
        <span className="flex-1" />
        <Link to="/new" className="btn">
          New organization
        </Link>
      </div>
      <Scroller>
        {orgs.length === 0 && (
          <Empty icon={<IconOrgNew size={24} />} title="No organization yet">
            You belong to no organization yet. Create one, or ask an admin to
            add you.
          </Empty>
        )}
        {orgs.map((o) => (
          <section key={o.org} className="panel overflow-hidden">
            <header className="flex min-h-12 flex-wrap items-center gap-x-3 px-4 py-1.5">
              <h2 className="text-[15px] font-semibold tracking-tight">
                {o.name}
              </h2>
              <span className="text-muted font-mono text-[13px]">{o.org}</span>
              <span className="flex-1" />
              {o.admin && (
                <div className="-mr-2 flex">
                  <Link
                    to="/$org/settings/members"
                    params={{ org: o.org }}
                    className="lnk"
                  >
                    Members
                  </Link>
                  <Link
                    to="/$org/settings/usage"
                    params={{ org: o.org }}
                    className="lnk"
                  >
                    Usage
                  </Link>
                  <Link
                    to="/$org/settings/general"
                    params={{ org: o.org }}
                    className="lnk"
                  >
                    Settings
                  </Link>
                </div>
              )}
            </header>
            {o.repositories.length === 0 ? (
              <p className="text-muted border-rule border-t px-4 py-3.5">
                No repositories. An admin moves one in with{' '}
                <code className="text-ink font-mono text-[13px]">
                  thaddeus hub migrate
                </code>
                .
              </p>
            ) : (
              <ul>
                {o.repositories.map((r) => (
                  <li key={r.name} className="border-rule border-t">
                    <Link
                      to="/$org/$repo/tree/$"
                      params={{ org: o.org, repo: r.name, _splat: '' }}
                      className="group hover:bg-fill/70 flex items-center gap-3 px-4 py-2.5"
                    >
                      <span className="glyph text-accent">
                        <IconRepoOn />
                      </span>
                      <span className="min-w-0 flex-1 truncate font-medium">
                        {r.name}
                      </span>
                      <span className="text-muted hidden font-mono text-[13px] sm:inline">
                        {o.org}/{r.name}
                      </span>
                      <span className="text-faint group-hover:text-ink">
                        <IconChevron className="-rotate-90" />
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </section>
        ))}
      </Scroller>
    </Page>
  );
}
