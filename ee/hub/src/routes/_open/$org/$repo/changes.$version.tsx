import { createFileRoute, Link } from '@tanstack/react-router';
import { type ReactNode, useCallback, useRef, useState } from 'react';

import { ChangeStats } from '@/components/change-stats';
import { ChangeView, type ChangeViewHandle } from '@/components/change-view';
import { ClientOnly } from '@/components/client-only';
import { IconLock } from '@/components/icons';
import { LoadingCover } from '@/components/loading';
import { RepoHeader, VersionViews } from '@/components/repo-header';
import { RepoTree } from '@/components/repo-tree';
import { HighlightPool } from '@/components/worker-pool';
import { getChange } from '@/server/fns';

// What one version changed against the one before it. The page carries the
// list of changed files, the parts their patches come in and the lines of
// those patches added up; the browser streams the parts into one CodeView
// (ChangeView).
//
// The page shows one loading screen from the click that opens it until the
// first files of the change are drawn: the router shows `Pending` while the
// page data loads, and the page keeps the same screen over itself until its
// CodeView holds files (ChangePage). The bars, the tree and the first diff
// then show together, never one after another.
export const Route = createFileRoute('/_open/$org/$repo/changes/$version')({
  head: () => ({ meta: [{ title: 'Change · ThadHub' }] }),
  // Read in `beforeLoad` so a second navigation after revocation cannot reuse
  // an in-flight loader authorized under the old grant.
  beforeLoad: async ({ params }) => ({
    change: await getChange({
      data: { org: params.org, repo: params.repo, version: params.version },
    }),
  }),
  // The loading screen shows at once and for no longer than the data takes:
  // the page goes on with the same screen, so no minimum is needed to keep
  // it from flashing.
  pendingMs: 0,
  pendingMinMs: 0,
  pendingComponent: Pending,
  component: Change,
});

// The page's frame: everything beside the rail, which the loading screen
// covers.
const FRAME = 'relative flex min-h-0 flex-1 flex-col';

function loadingLabel(version: number | string): string {
  return `Loading version ${version}`;
}

function Pending(): ReactNode {
  const { version } = Route.useParams();
  return (
    <div className={FRAME}>
      <LoadingCover testId="change-loading">
        {loadingLabel(version)}
      </LoadingCover>
    </div>
  );
}

function Change(): ReactNode {
  const { me, change: first } = Route.useRouteContext();
  const { org, repo } = Route.useParams();
  // One ChangePage per change, so another version opened on this route
  // starts under its own loading screen.
  return (
    <ChangePage
      key={`${org}/${repo}/${first.version}`}
      org={org}
      repo={repo}
      change={first}
      visitor={me === null}
    />
  );
}

function ChangePage(props: {
  readonly org: string;
  readonly repo: string;
  readonly change: Awaited<ReturnType<typeof getChange>>;
  readonly visitor: boolean;
}): ReactNode {
  const { org, repo, change } = props;
  const view = useRef<ChangeViewHandle>(null);
  // Whether the first files are drawn, or the change has none to wait for.
  // Until then the loading screen covers the page, and nothing under it
  // takes a click or the focus.
  const [shown, setShown] = useState(change.files.length === 0);
  const show = useCallback(() => setShown(true), []);
  const statuses = change.files.map((f) => ({ path: f.path, status: f.kind }));
  return (
    <HighlightPool>
      <div className={FRAME}>
        {!shown && (
          <LoadingCover testId="change-loading">
            {loadingLabel(change.version)}
          </LoadingCover>
        )}
        <div className="flex min-h-0 flex-1 flex-col gap-2" inert={!shown}>
          <RepoHeader
            org={org}
            repo={repo}
            current="changes"
            public={change.public}
            visitor={props.visitor}
          />
          <div className="bar">
            <div className="flex flex-wrap items-baseline gap-x-2.5">
              <h1>{`Version ${change.version}`}</h1>
              <span className="text-muted">
                {`${change.files.length} ${change.files.length === 1 ? 'file' : 'files'} changed`}
              </span>
            </div>
            {change.hidden > 0 && (
              <span className="tag" data-testid="hidden">
                <IconLock size={12} />
                {`${change.hidden} ${change.hidden === 1 ? 'file' : 'files'} hidden`}
              </span>
            )}
            <span className="flex-1" />
            <VersionViews
              org={org}
              repo={repo}
              version={change.version}
              current="diff"
            />
            <Link
              to="/$org/$repo/tree/$"
              params={{ org, repo, _splat: '' }}
              search={{ at: change.version }}
              className="lnk"
            >
              Files at this version
            </Link>
          </div>
          <div className="flex min-h-0 flex-1 gap-2 max-md:flex-col">
            <aside className="panel flex w-80 shrink-0 flex-col overflow-hidden max-md:h-64 max-md:w-auto">
              <div className="min-h-0 flex-1">
                <ClientOnly>
                  {() => (
                    <RepoTree
                      org={org}
                      repo={repo}
                      paths={change.files.map((f) => f.path)}
                      statuses={statuses}
                      onOpen={(path) => view.current?.open(path)}
                    />
                  )}
                </ClientOnly>
              </div>
              <ChangeStats
                org={org}
                repo={repo}
                version={change.version}
                files={change.files.length}
                lines={change.lines}
              />
            </aside>
            <section
              className="panel min-w-0 flex-1 overflow-hidden max-md:min-h-80"
              data-testid="diff"
            >
              <ClientOnly>
                {() => (
                  <ChangeView
                    ref={view}
                    org={org}
                    repo={repo}
                    version={change.version}
                    files={change.files}
                    parts={change.parts}
                    onShown={show}
                  />
                )}
              </ClientOnly>
            </section>
          </div>
        </div>
      </div>
    </HighlightPool>
  );
}
