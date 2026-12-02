import { createFileRoute, Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { ClientOnly } from '@/components/client-only';
import { FileView } from '@/components/file-view';
import { RepoHeader } from '@/components/repo-header';
import { RepoTree } from '@/components/repo-tree';
import { getTreePage } from '@/server/fns';

// A repository's files at one version: the tree of everything the viewer may
// read, and the open file. Without `?at=` the page shows the newest version;
// with it, that version, so the address keeps showing the same files after
// the repository moves on. Highlighting happens in the browser.
export const Route = createFileRoute('/_open/$org/$repo/tree/$')({
  head: () => ({ meta: [{ title: 'Files · ThadHub' }] }),
  // An `at` that is no version number becomes 0, which no repository shows,
  // so a mistyped pin is the not-found page and never silently the newest
  // version.
  validateSearch: (search: Record<string, unknown>): { at?: number } => {
    if (search.at === undefined) return {};
    const at = Number(search.at);
    return { at: Number.isSafeInteger(at) && at > 0 ? at : 0 };
  },
  loaderDeps: ({ search }) => ({ at: search.at }),
  loader: ({ params, deps }) =>
    getTreePage({
      data: {
        org: params.org,
        repo: params.repo,
        path: params._splat ?? '',
        ...(deps.at === undefined ? {} : { at: deps.at }),
      },
    }),
  component: Files,
});

function Files(): ReactNode {
  const shown = Route.useLoaderData();
  const { paths, file, version, head } = shown;
  const { org, repo, _splat } = Route.useParams();
  const { at } = Route.useSearch();
  const { me } = Route.useRouteContext();
  const pinned = at !== undefined;
  const base =
    file === null
      ? ''
      : `/api/raw/${org}/${repo}/${file.path.split('/').map(encodeURIComponent).join('/')}`;
  // The page reads a large file from the raw route at the version it shows.
  // The link a reader copies names a version only when the page does.
  const exact = `${base}?at=${version}`;
  const raw = pinned ? exact : base;
  return (
    <div className="flex h-[calc(100vh-49px)] flex-col">
      <RepoHeader
        org={org}
        repo={repo}
        current="files"
        public={shown.public}
        visitor={me === null}
      />
      <div
        className="border-rule flex items-baseline gap-4 border-b px-6 py-2"
        data-testid="version"
      >
        <Link
          to="/$org/$repo/changes/$version"
          params={{ org, repo, version: String(version) }}
          className="hover:underline"
        >
          {`version ${version}`}
        </Link>
        <span className="text-muted" title={shown.revision}>
          {shown.revision.slice(0, 10)}
        </span>
        {pinned && version < head && (
          <>
            <span className="text-muted">{`the latest is version ${head}`}</span>
            <Link
              to="/$org/$repo/tree/$"
              params={{ org, repo, _splat: _splat ?? '' }}
              className="text-accent hover:underline"
            >
              Open the latest
            </Link>
          </>
        )}
        {!pinned && (
          <Link
            to="/$org/$repo/tree/$"
            params={{ org, repo, _splat: _splat ?? '' }}
            search={{ at: version }}
            className="text-muted hover:text-ink"
            title="An address that keeps showing this version"
          >
            Link to this version
          </Link>
        )}
      </div>
      <div className="flex min-h-0 flex-1">
        <aside
          className="border-rule w-80 shrink-0 border-r"
          data-testid="tree"
        >
          <ClientOnly
            fallback={<p className="text-muted p-4">{paths.length} files</p>}
          >
            {() => (
              <RepoTree
                key={version}
                org={org}
                repo={repo}
                paths={paths}
                selected={_splat}
                {...(pinned ? { at: version } : {})}
              />
            )}
          </ClientOnly>
        </aside>
        <section className="min-w-0 flex-1" data-testid="file">
          {file === null && <p className="text-muted p-6">Choose a file.</p>}
          {file?.binary === true && (
            <div className="p-6">
              <p className="mb-2">Binary file, {file.size} bytes.</p>
              <a href={raw} className="text-accent hover:underline">
                Download
              </a>
            </div>
          )}
          {file !== null && !file.binary && (
            <div className="flex h-full flex-col">
              <div className="border-rule flex items-center gap-4 border-b px-4 py-2">
                <span className="flex-1">{file.path}</span>
                <a href={raw} className="text-muted hover:text-ink">
                  Raw
                </a>
              </div>
              <div className="min-h-0 flex-1">
                <ClientOnly
                  fallback={
                    <p className="text-muted p-6">Loading {file.path}</p>
                  }
                >
                  {() => (
                    <FileView
                      path={file.path}
                      text={file.text}
                      rawUrl={exact}
                    />
                  )}
                </ClientOnly>
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
