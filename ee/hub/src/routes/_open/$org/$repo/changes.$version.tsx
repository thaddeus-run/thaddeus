import { createFileRoute, Link } from '@tanstack/react-router';
import { type ReactNode, useEffect, useRef, useState } from 'react';

import { type ChangedText, ChangeView } from '@/components/change-view';
import { ClientOnly } from '@/components/client-only';
import { RepoHeader } from '@/components/repo-header';
import { RepoTree } from '@/components/repo-tree';
import { getChange } from '@/server/fns';

// What one version changed against the one before it. The page carries the
// list of changed files and the text of the first 50; the browser fetches the
// rest 50 at a time.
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
  const { org, repo, version } = Route.useParams();
  const { me } = Route.useRouteContext();
  const [texts, setTexts] = useState<ChangedText[]>(first.texts);
  const [loading, setLoading] = useState(false);
  // What is loaded, kept outside React's state so a load in progress sees
  // the pages before it.
  const loaded = useRef<{ texts: ChangedText[]; next: number; busy: boolean }>({
    texts: first.texts,
    next: 1,
    busy: false,
  });
  useEffect(() => {
    loaded.current = { texts: first.texts, next: 1, busy: false };
    setTexts(first.texts);
  }, [first]);

  // Loads pages of 50 files until `count` files are loaded or none are left.
  // The page arrives with only its first 50: laying out every changed file at
  // once kept a 200-file change busy for minutes, so the rest come on request.
  async function loadUntil(count: number): Promise<void> {
    const state = loaded.current;
    if (state.busy) return;
    state.busy = true;
    setLoading(true);
    try {
      while (state.texts.length < count && state.next < first.pages) {
        const res = await fetch(
          `/api/changes/${org}/${repo}/${version}?page=${state.next}`
        );
        if (!res.ok) return;
        const next = await res.json<{ texts: ChangedText[] }>();
        state.texts = [...state.texts, ...next.texts];
        state.next += 1;
        setTexts(state.texts);
      }
    } finally {
      state.busy = false;
      setLoading(false);
    }
  }

  // Opens a file from the tree, loading the pages up to it first.
  async function openFile(path: string): Promise<void> {
    const index = first.files.findIndex((f) => f.path === path);
    if (index >= loaded.current.texts.length) await loadUntil(index + 1);
    requestAnimationFrame(() =>
      document
        .getElementById(`diff-${encodeURIComponent(path)}`)
        ?.scrollIntoView()
    );
  }

  const statuses = first.files.map((f) => ({ path: f.path, status: f.kind }));
  return (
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
        {texts.length < first.files.length && (
          <>
            <span className="text-muted">
              {`showing ${texts.length} of ${first.files.length}`}
            </span>
            <button
              type="button"
              disabled={loading}
              onClick={() => void loadUntil(texts.length + 1)}
              className="border-rule hover:border-ink border px-3 py-1 disabled:opacity-50"
            >
              {loading
                ? 'Loading…'
                : `Show the next ${Math.min(50, first.files.length - texts.length)}`}
            </button>
          </>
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
                onOpen={(path) => void openFile(path)}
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
