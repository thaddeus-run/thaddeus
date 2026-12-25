import { createFileRoute, getRouteApi, Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import {
  IconChevron,
  IconOrgNew,
  IconRepoOn,
  IconSettings,
} from '@/components/icons';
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
  const { orgs } = app.useRouteContext();
  const repositories = orgs.reduce((n, o) => n + o.repositories.length, 0);
  return (
    <Page narrow>
      <div className="bar">
        <div className="flex items-baseline gap-x-2.5">
          <h1>Repositories</h1>
          {orgs.length > 0 && (
            <span className="text-muted">
              {`${repositories} in ${count(orgs.length, 'organization', 'organizations')}`}
            </span>
          )}
        </div>
        <span className="flex-1" />
        {/* Opening a repository is what this page is for, so this is a
            quiet button, unless there is nothing else to do here. */}
        <Link to="/new" className={orgs.length === 0 ? 'btn' : 'btn btn-quiet'}>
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
        {/* An organization is a name over the panel of its repositories. The
            name is larger than a repository's, since it heads them. An admin
            gets one way into the organization's own pages (its members,
            usage and settings, which that page's tabs offer): a gear beside
            the name, well away from the page's own button. */}
        {orgs.map((o) => (
          <section key={o.org} className="mt-3 first:mt-0">
            <header className="flex min-h-9 flex-wrap items-center gap-x-2 gap-y-1 pb-1.5 pl-4">
              <h2 className="text-[16px] font-semibold tracking-tight">
                {o.name}
              </h2>
              {/* The handle is the organization's part of an address. It
                  is only worth saying where the name does not say it. */}
              {o.name.toLowerCase() !== o.org && (
                <span className="text-muted font-mono text-[12.5px]">
                  {o.org}
                </span>
              )}
              {o.admin && (
                <Link
                  to="/$org/settings/members"
                  params={{ org: o.org }}
                  className="icon-btn"
                  aria-label={`Manage ${o.name}`}
                  title="Members, usage and settings"
                >
                  <IconSettings />
                </Link>
              )}
            </header>
            {o.repositories.length === 0 ? (
              <p className="panel text-muted px-4 py-3.5">
                No repositories. An admin moves one in with{' '}
                <code className="text-ink font-mono text-[13px]">
                  thaddeus hub migrate
                </code>
                .
              </p>
            ) : (
              <ul className="panel overflow-hidden">
                {o.repositories.map((repo) => (
                  <li
                    key={repo}
                    className="border-rule border-t first:border-t-0"
                  >
                    <Link
                      to="/$org/$repo/tree/$"
                      params={{ org: o.org, repo, _splat: '' }}
                      className="group hover:bg-fill/70 flex items-center gap-3 px-4 py-2.5"
                    >
                      <span className="glyph text-accent">
                        <IconRepoOn />
                      </span>
                      <span className="min-w-0 flex-1 truncate font-medium">
                        {repo}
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
