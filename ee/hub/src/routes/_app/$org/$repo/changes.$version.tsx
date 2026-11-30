import { createFileRoute } from '@tanstack/react-router';
import { type ReactNode, useEffect, useState } from 'react';

import { type ChangedText, ChangeView } from '@/components/change-view';
import { ClientOnly } from '@/components/client-only';
import { RepoHeader } from '@/components/repo-header';
import { RepoTree } from '@/components/repo-tree';
import { getChange } from '@/server/fns';

// What one version changed against the one before it. The page carries the
// list of changed files and the text of the first 50; the browser fetches the
// rest 50 at a time.
export const Route = createFileRoute('/_app/$org/$repo/changes/$version')({
  head: () => ({ meta: [{ title: 'Change · ThadHub' }] }),
  loader: ({ params }) =>
    getChange({
      data: { org: params.org, repo: params.repo, version: params.version },
    }),
  component: Change,
});

function Change(): ReactNode {
  const first = Route.useLoaderData();
  const { org, repo, version } = Route.useParams();
  const [texts, setTexts] = useState<ChangedText[]>(first.texts);

  useEffect(() => {
    setTexts(first.texts);
    let live = true;
    void (async () => {
      for (let page = 1; page < first.pages && live; page++) {
        const res = await fetch(
          `/api/changes/${org}/${repo}/${version}?page=${page}`
        );
        if (!res.ok) return;
        const next = await res.json<{ texts: ChangedText[] }>();
        if (live) setTexts((loaded) => [...loaded, ...next.texts]);
      }
    })();
    return () => {
      live = false;
    };
  }, [first, org, repo, version]);

  const statuses = first.files.map((f) => ({ path: f.path, status: f.kind }));
  return (
    <div className="flex h-[calc(100vh-49px)] flex-col">
      <RepoHeader org={org} repo={repo} current="changes" />
      <div className="border-rule flex items-baseline gap-4 border-b px-6 py-2">
        <span>{`Version ${first.version}`}</span>
        <span className="text-muted">
          {`${first.files.length} ${first.files.length === 1 ? 'file' : 'files'} changed`}
        </span>
        {first.hidden > 0 && (
          <span className="text-muted" data-testid="hidden">
            {`${first.hidden} ${first.hidden === 1 ? 'file' : 'files'} hidden`}
          </span>
        )}
        {texts.length < first.files.length && (
          <span className="text-muted">
            {`loaded ${texts.length} of ${first.files.length}`}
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
                onOpen={(path) =>
                  document
                    .getElementById(`diff-${encodeURIComponent(path)}`)
                    ?.scrollIntoView()
                }
              />
            )}
          </ClientOnly>
        </aside>
        <section className="min-w-0 flex-1" data-testid="diff">
          <ClientOnly
            fallback={<p className="text-muted p-6">Loading the diff</p>}
          >
            {() => <ChangeView files={texts} />}
          </ClientOnly>
        </section>
      </div>
    </div>
  );
}
