import {
  createFileRoute,
  Link,
  useRouter,
  useRouterState,
} from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { ClientOnly } from '@/components/client-only';
import { FileView, rawUrl } from '@/components/file-view';
import {
  IconCheck,
  IconDownload,
  IconFile,
  IconLink,
} from '@/components/icons';
import { Loading, LoadingCover } from '@/components/loading';
import { rawFetchScript } from '@/components/raw-download';
import { RepoHeader } from '@/components/repo-header';
import { RepoTree } from '@/components/repo-tree';
import { Page, useCopy } from '@/components/ui';
import { HighlightPool } from '@/components/worker-pool';
import { getTreePage } from '@/server/fns';

// A repository's files at one version: the tree of everything the viewer may
// read, and the open file. Without `?at=` the page shows the newest version;
// with it, that version, so the address keeps showing the same files after
// the repository moves on. Highlighting happens in the browser. A text file
// too large to travel with the page starts downloading from the raw route,
// at the page's version, in a script in the page's head, while the browser
// is still loading the page's own scripts, rather than after hydration.
//
// Opening another file loads the page data again, which can take seconds,
// and the page keeps showing the file it had until that data is here. The
// file's pane says so meanwhile (useOpening): a spinner over the old file,
// with the path that is on its way.
export const Route = createFileRoute('/_open/$org/$repo/tree/$')({
  // An `at` that is no version number becomes 0, which no repository shows,
  // so a mistyped pin is the not-found page and never silently the newest
  // version.
  validateSearch: (search: Record<string, unknown>): { at?: number } => {
    if (search.at === undefined) return {};
    const at = Number(search.at);
    return { at: Number.isSafeInteger(at) && at > 0 ? at : 0 };
  },
  // Read in `beforeLoad` so a second navigation after revocation cannot reuse
  // an in-flight loader authorized under the old grant.
  beforeLoad: async ({ params, search }) => ({
    tree: await getTreePage({
      data: {
        org: params.org,
        repo: params.repo,
        path: params._splat ?? '',
        ...(search.at === undefined ? {} : { at: search.at }),
      },
    }),
  }),
  head: ({ match, params }) => {
    const shown = (
      match.context as
        | { tree?: Awaited<ReturnType<typeof getTreePage>> }
        | undefined
    )?.tree;
    const file = shown?.file ?? null;
    return {
      meta: [{ title: 'Files · ThadHub' }],
      scripts:
        shown !== undefined &&
        file !== null &&
        !file.binary &&
        file.text === null
          ? [
              {
                children: rawFetchScript(
                  versionUrl(
                    rawUrl(params.org, params.repo, file.path),
                    shown.version
                  )
                ),
              },
            ]
          : [],
    };
  },
  component: Files,
});

// The raw route's address for a file at one version. The page reads a large
// file through it, and the head script above starts that same download, so
// both must build the address the same way.
function versionUrl(base: string, version: number): string {
  return `${base}?at=${version}`;
}

// The path this page is loading in place of the one it shows, from the
// click in the tree, or on a link to another version of the same files,
// until its page data is here; '' for the tree with no file open. Null when
// nothing is loading, and when the reader is leaving for another page.
function useOpening(org: string, repo: string): string | null {
  return useRouterState({
    select: (state) => {
      const { location, resolvedLocation } = state;
      if (!state.isLoading || resolvedLocation === undefined) return null;
      if (location.href === resolvedLocation.href) return null;
      const tree = `/${org}/${repo}/tree`;
      if (location.pathname === tree) return '';
      if (!location.pathname.startsWith(`${tree}/`)) return null;
      // The router leaves the escapes of characters such as `$` in the
      // pathname, so `routes/$org` reads `routes/%24org` there.
      const path = location.pathname.slice(tree.length + 1);
      try {
        return decodeURIComponent(path);
      } catch {
        return path;
      }
    },
  });
}

function Files(): ReactNode {
  const { me, tree: shown } = Route.useRouteContext();
  const { paths, file, version, head } = shown;
  const { org, repo, _splat } = Route.useParams();
  const { at } = Route.useSearch();
  const opening = useOpening(org, repo);
  const router = useRouter();
  const pinned = at !== undefined;
  // The pinned address in full, as the reader would paste it.
  const [copied, copy] = useCopy(
    () =>
      new URL(
        router.buildLocation({
          to: '/$org/$repo/tree/$',
          params: { org, repo, _splat: _splat ?? '' },
          search: { at: version },
        }).href,
        window.location.origin
      ).href
  );
  const base = file === null ? '' : rawUrl(org, repo, file.path);
  // The page reads a large file from the raw route at the version it shows.
  // The link a reader copies names a version only when the page does.
  const exact = versionUrl(base, version);
  const raw = pinned ? exact : base;
  return (
    <HighlightPool>
      <Page>
        <RepoHeader
          org={org}
          repo={repo}
          current="files"
          at={at}
          public={shown.public}
          visitor={me === null}
        />
        <div className="bar" data-testid="version">
          <Link
            to="/$org/$repo/changes/$version"
            params={{ org, repo, version: String(version) }}
            className="font-semibold first-letter:uppercase hover:underline"
            title="What this version changed"
          >
            {`version ${version}`}
          </Link>
          <span
            className="text-muted font-mono text-[13px]"
            title={shown.revision}
          >
            {shown.revision.slice(0, 10)}
          </span>
          {pinned && version < head && (
            <>
              <span className="text-muted">{`the latest is version ${head}`}</span>
              <Link
                to="/$org/$repo/tree/$"
                params={{ org, repo, _splat: _splat ?? '' }}
                className="inl"
              >
                Open the latest
              </Link>
            </>
          )}
          {pinned && (
            <span
              className="tag"
              title="This address keeps showing this version"
            >
              pinned
            </span>
          )}
          <span className="flex-1" />
          {/* The address that keeps showing this version. The link opens
              it, copies it for the reader to take along, says so, and
              stays: it used to vanish once the page was pinned, which told
              the reader nothing. */}
          <Link
            to="/$org/$repo/tree/$"
            params={{ org, repo, _splat: _splat ?? '' }}
            search={{ at: version }}
            className="lnk"
            title="Opens the address that keeps showing this version, and copies it"
            onClick={copy}
          >
            {copied ? <IconCheck /> : <IconLink />}
            <span aria-live="polite">
              {copied ? 'Copied' : 'Link to this version'}
            </span>
          </Link>
        </div>
        <div className="flex min-h-0 flex-1 gap-2 max-md:flex-col">
          <aside
            className="panel w-80 shrink-0 overflow-hidden max-md:h-56 max-md:w-auto"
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
          <section
            className="panel relative min-w-0 flex-1 overflow-hidden max-md:min-h-80"
            data-testid="file"
          >
            {opening !== null && (
              <LoadingCover veil testId="file-loading">
                {opening === '' ? 'Loading the files' : `Loading ${opening}`}
              </LoadingCover>
            )}
            {file === null && (
              <div className="text-muted flex h-full flex-col items-center justify-center gap-3 p-6">
                <IconFile size={24} color="var(--faint)" />
                <p>Choose a file.</p>
              </div>
            )}
            {file?.binary === true && (
              <div className="p-5">
                <p className="mb-3">Binary file, {file.size} bytes.</p>
                <a href={raw} className="btn btn-quiet">
                  <IconDownload />
                  Download
                </a>
              </div>
            )}
            {file !== null && !file.binary && (
              <div className="flex h-full flex-col">
                <div className="border-rule flex min-h-12 items-center gap-3 border-b px-4">
                  <span className="min-w-0 flex-1 truncate font-mono text-[13px]">
                    {file.path}
                  </span>
                  <span className="text-muted text-[13px] whitespace-nowrap max-sm:hidden">
                    {`${file.lines.toLocaleString('en-US')} ${file.lines === 1 ? 'line' : 'lines'}`}
                  </span>
                  <a href={raw} className="lnk">
                    Raw
                  </a>
                </div>
                <div className="min-h-0 flex-1">
                  <ClientOnly fallback={<Loading>Loading {file.path}</Loading>}>
                    {() => (
                      <FileView
                        path={file.path}
                        contentId={file.contentId}
                        text={file.text}
                        lines={file.lines}
                        rawUrl={exact}
                      />
                    )}
                  </ClientOnly>
                </div>
              </div>
            )}
          </section>
        </div>
      </Page>
    </HighlightPool>
  );
}
