import { createFileRoute, Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { RepoHeader } from '@/components/repo-header';
import { getVersions } from '@/server/fns';

// Every version of the repository, newest first.
export const Route = createFileRoute('/_open/$org/$repo/changes/')({
  head: () => ({ meta: [{ title: 'Changes · ThadHub' }] }),
  loader: ({ params }) =>
    getVersions({ data: { org: params.org, repo: params.repo } }),
  component: Versions,
});

function Versions(): ReactNode {
  const { versions, public: isPublic } = Route.useLoaderData();
  const { org, repo } = Route.useParams();
  const { me } = Route.useRouteContext();
  return (
    <div>
      <RepoHeader
        org={org}
        repo={repo}
        current="changes"
        public={isPublic}
        visitor={me === null}
      />
      <ul className="divide-rule mx-auto max-w-3xl divide-y px-6 py-6">
        {versions.map((v) => (
          <li key={v.version} className="flex gap-4 py-2">
            <Link
              to="/$org/$repo/changes/$version"
              params={{ org, repo, version: String(v.version) }}
              className="text-accent w-24 hover:underline"
            >
              {`version ${v.version}`}
            </Link>
            <span className="text-muted flex-1">
              {new Date(v.at).toLocaleString()}
            </span>
            <Link
              to="/$org/$repo/tree/$"
              params={{ org, repo, _splat: '' }}
              search={{ at: v.version }}
              className="text-muted hover:text-ink"
            >
              Files
            </Link>
            <Link
              to="/$org/$repo/why/$version"
              params={{ org, repo, version: String(v.version) }}
              className="text-muted hover:text-ink"
            >
              Why
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
