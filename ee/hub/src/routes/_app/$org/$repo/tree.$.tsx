import { createFileRoute } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { ClientOnly } from '@/components/client-only';
import { FileView, rawUrl } from '@/components/file-view';
import { rawFetchScript } from '@/components/raw-download';
import { RepoHeader } from '@/components/repo-header';
import { RepoTree } from '@/components/repo-tree';
import { getTreePage } from '@/server/fns';

// A repository's files: the tree of everything the viewer may read, and the
// open file. Highlighting happens in the browser. A text file too large to
// travel with the page starts downloading from the raw route in a script in
// the page's head, while the browser is still loading the page's own
// scripts, rather than after hydration.
export const Route = createFileRoute('/_app/$org/$repo/tree/$')({
  loader: ({ params }) =>
    getTreePage({
      data: { org: params.org, repo: params.repo, path: params._splat ?? '' },
    }),
  head: ({ loaderData, params }) => {
    const file = loaderData?.file ?? null;
    return {
      meta: [{ title: 'Files · ThadHub' }],
      scripts:
        file !== null && !file.binary && file.text === null
          ? [
              {
                children: rawFetchScript(
                  rawUrl(params.org, params.repo, file.path)
                ),
              },
            ]
          : [],
    };
  },
  component: Files,
});

function Files(): ReactNode {
  const { paths, file } = Route.useLoaderData();
  const { org, repo, _splat } = Route.useParams();
  const raw = file === null ? '' : rawUrl(org, repo, file.path);
  return (
    <div className="flex h-[calc(100vh-49px)] flex-col">
      <RepoHeader org={org} repo={repo} current="files" />
      <div className="flex min-h-0 flex-1">
        <aside
          className="border-rule w-80 shrink-0 border-r"
          data-testid="tree"
        >
          <ClientOnly
            fallback={<p className="text-muted p-4">{paths.length} files</p>}
          >
            {() => (
              <RepoTree org={org} repo={repo} paths={paths} selected={_splat} />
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
                      contentId={file.contentId}
                      text={file.text}
                      lines={file.lines}
                      rawUrl={raw}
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
