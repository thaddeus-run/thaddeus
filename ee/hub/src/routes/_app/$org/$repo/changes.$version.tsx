import { createFileRoute } from '@tanstack/react-router';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';

import { type ChangedFile, ChangeView } from '@/components/change-view';
import { ClientOnly } from '@/components/client-only';
import { RepoHeader } from '@/components/repo-header';
import { RepoTree } from '@/components/repo-tree';
import { getChange } from '@/server/fns';

// What one version changed against the one before it. The page carries the
// list of changed files and how many parts their patches come in; the
// browser reads the first part, and the rest one part at a time on request.
export const Route = createFileRoute('/_app/$org/$repo/changes/$version')({
  head: () => ({ meta: [{ title: 'Change · ThadHub' }] }),
  loader: ({ params }) =>
    getChange({
      data: { org: params.org, repo: params.repo, version: params.version },
    }),
  component: Change,
});

// The files of one part, from its NDJSON lines.
async function readPart(url: string): Promise<ChangedFile[] | null> {
  const res = await fetch(url);
  if (!res.ok) return null;
  return (await res.text())
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as ChangedFile);
}

function Change(): ReactNode {
  const first = Route.useLoaderData();
  const { org, repo, version } = Route.useParams();
  const [files, setFiles] = useState<ChangedFile[]>([]);
  const [loading, setLoading] = useState(false);
  // What is loaded, kept outside React's state so a load in progress sees
  // the parts before it.
  const loaded = useRef<{ files: ChangedFile[]; next: number; busy: boolean }>({
    files: [],
    next: 0,
    busy: false,
  });

  // Reads parts in order until `count` files are loaded or none are left.
  // A load for a change the page has since left stops without showing it.
  const loadUntil = useCallback(
    async (count: number): Promise<void> => {
      const state = loaded.current;
      if (state.busy) return;
      state.busy = true;
      setLoading(true);
      try {
        while (state.files.length < count && state.next < first.parts) {
          const part = await readPart(
            `/api/changes/${org}/${repo}/${version}?part=${state.next}`
          );
          if (part === null || loaded.current !== state) return;
          state.files = [...state.files, ...part];
          state.next += 1;
          setFiles(state.files);
        }
      } finally {
        state.busy = false;
        setLoading(false);
      }
    },
    [first, org, repo, version]
  );

  // A new change starts empty and reads its first part.
  useEffect(() => {
    loaded.current = { files: [], next: 0, busy: false };
    setFiles([]);
    void loadUntil(1);
  }, [loadUntil]);

  // Opens a file from the tree, loading the parts up to it first.
  async function openFile(path: string): Promise<void> {
    const index = first.files.findIndex((f) => f.path === path);
    if (index >= loaded.current.files.length) await loadUntil(index + 1);
    requestAnimationFrame(() =>
      document
        .getElementById(`diff-${encodeURIComponent(path)}`)
        ?.scrollIntoView()
    );
  }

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
        {files.length < first.files.length && (
          <>
            <span className="text-muted">
              {`showing ${files.length} of ${first.files.length}`}
            </span>
            <button
              type="button"
              disabled={loading}
              onClick={() => void loadUntil(files.length + 1)}
              className="border-rule hover:border-ink border px-3 py-1 disabled:opacity-50"
            >
              {loading ? 'Loading…' : 'Show the next part'}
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
            {() => <ChangeView files={files} />}
          </ClientOnly>
        </section>
      </div>
    </div>
  );
}
