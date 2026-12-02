import { createFileRoute, Link } from '@tanstack/react-router';
import { type ReactNode, useRef } from 'react';

import { ChangeView, type ChangeViewHandle } from '@/components/change-view';
import { ClientOnly } from '@/components/client-only';
import { RepoHeader } from '@/components/repo-header';
import { RepoTree } from '@/components/repo-tree';
import { HighlightPool } from '@/components/worker-pool';
import { getChange } from '@/server/fns';

// What one version changed against the one before it. The page carries the
// list of changed files and the parts their patches come in; the browser
// streams the parts into one CodeView (ChangeView).
export const Route = createFileRoute('/_open/$org/$repo/changes/$version')({
  head: () => ({ meta: [{ title: 'Change · ThadHub' }] }),
  loader: ({ params }) =>
    getChange({
      data: { org: params.org, repo: params.repo, version: params.version },
    }),
  component: Change,
});

function Change(): ReactNode {
  const first = Route.useLoaderData();
  const { org, repo } = Route.useParams();
  const { me } = Route.useRouteContext();
  const view = useRef<ChangeViewHandle>(null);
  const statuses = first.files.map((f) => ({ path: f.path, status: f.kind }));
  return (
    <HighlightPool>
      <div className="flex h-[calc(100vh-49px)] flex-col">
        <RepoHeader
          org={org}
          repo={repo}
          current="changes"
          public={first.public}
          visitor={me === null}
        />
        <div className="border-rule flex items-baseline gap-4 border-b px-6 py-2">
          <span>{`Version ${first.version}`}</span>
          <Link
            to="/$org/$repo/tree/$"
            params={{ org, repo, _splat: '' }}
            search={{ at: first.version }}
            className="text-muted hover:text-ink"
          >
            Files at this version
          </Link>
          <span className="text-muted">
            {`${first.files.length} ${first.files.length === 1 ? 'file' : 'files'} changed`}
          </span>
          {first.hidden > 0 && (
            <span className="text-muted" data-testid="hidden">
              {`${first.hidden} ${first.hidden === 1 ? 'file' : 'files'} hidden`}
            </span>
          )}
        </div>
        <div className="flex min-h-0 flex-1">
          <aside className="border-rule w-80 shrink-0 border-r">
            <ClientOnly>
              {() => (
                <RepoTree
                  org={org}
                  repo={repo}
                  paths={first.files.map((f) => f.path)}
                  statuses={statuses}
                  onOpen={(path) => view.current?.open(path)}
                />
              )}
            </ClientOnly>
          </aside>
          <section className="min-w-0 flex-1" data-testid="diff">
            <ClientOnly
              fallback={<p className="text-muted p-6">Loading the diff</p>}
            >
              {() => (
                <ChangeView
                  key={`${org}/${repo}/${first.version}`}
                  ref={view}
                  org={org}
                  repo={repo}
                  version={first.version}
                  files={first.files}
                  parts={first.parts}
                />
              )}
            </ClientOnly>
          </section>
        </div>
      </div>
    </HighlightPool>
  );
}
