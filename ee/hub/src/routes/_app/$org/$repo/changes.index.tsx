import { createFileRoute, Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { RepoHeader } from '@/components/repo-header';
import { getVersions } from '@/server/fns';

// Every version of the repository, newest first.
export const Route = createFileRoute('/_app/$org/$repo/changes/')({
  head: () => ({ meta: [{ title: 'Changes · ThadHub' }] }),
  loader: ({ params }) =>
    getVersions({ data: { org: params.org, repo: params.repo } }),
  component: Versions,
});

function Versions(): ReactNode {
  const versions = Route.useLoaderData();
  const { org, repo } = Route.useParams();
  return (
    <div>
      <RepoHeader org={org} repo={repo} current="changes" />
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
            <span className="text-muted">
              {new Date(v.at).toLocaleString()}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
