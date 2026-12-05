import { createFileRoute, Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { IconVersion } from '@/components/icons';
import { PENDING } from '@/components/loading';
import { RepoHeader } from '@/components/repo-header';
import { Page, Scroller } from '@/components/ui';
import { getVersions } from '@/server/fns';

// Every version of the repository, newest first.
export const Route = createFileRoute('/_open/$org/$repo/changes/')({
  head: () => ({ meta: [{ title: 'Changes · ThadHub' }] }),
  loader: ({ params }) =>
    getVersions({ data: { org: params.org, repo: params.repo } }),
  ...PENDING,
  component: Versions,
});

function Versions(): ReactNode {
  const { versions, public: isPublic } = Route.useLoaderData();
  const { org, repo } = Route.useParams();
  const { me } = Route.useRouteContext();
  return (
    <Page narrow>
      <RepoHeader
        org={org}
        repo={repo}
        current="changes"
        public={isPublic}
        visitor={me === null}
      />
      <div className="bar">
        <h1>Changes</h1>
        <span className="text-muted">
          {`${versions.length} ${versions.length === 1 ? 'version' : 'versions'}`}
        </span>
      </div>
      <Scroller>
        <ul className="panel">
          {versions.map((v) => (
            <li
              key={v.version}
              className="border-rule flex min-h-11 flex-wrap items-center gap-x-4 border-t px-4 py-1.5 first:border-t-0"
            >
              <Link
                to="/$org/$repo/changes/$version"
                params={{ org, repo, version: String(v.version) }}
                className="inl flex w-28 items-center gap-2"
              >
                <IconVersion color="var(--faint)" />
                {`version ${v.version}`}
              </Link>
              <span className="text-muted flex-1">
                {new Date(v.at).toLocaleString()}
              </span>
              <span className="-mr-2 flex">
                <Link
                  to="/$org/$repo/tree/$"
                  params={{ org, repo, _splat: '' }}
                  search={{ at: v.version }}
                  className="lnk"
                >
                  Files
                </Link>
                <Link
                  to="/$org/$repo/why/$version"
                  params={{ org, repo, version: String(v.version) }}
                  className="lnk"
                >
                  Why
                </Link>
              </span>
            </li>
          ))}
        </ul>
      </Scroller>
    </Page>
  );
}
