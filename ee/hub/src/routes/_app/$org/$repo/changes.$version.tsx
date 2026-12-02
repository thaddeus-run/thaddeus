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

// The files of one part, from its NDJSON lines, checked against what the
// page data says the part holds: `count` lines, for the files from `start`
// in order. A failed request, a stream cut short or a line that does not
// parse throws, and so does a part that holds other files, as when the
// change or the viewer's grant moved on since the page loaded.
async function readPart(
  url: string,
  expected: readonly string[]
): Promise<ChangedFile[]> {
  const short = new Error('This part of the change did not load in full.');
  let text: string;
  try {
    const res = await fetch(url);
    if (!res.ok) throw short;
    text = await res.text();
  } catch {
    throw short;
  }
  let lines: ChangedFile[];
  try {
    lines = text
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as ChangedFile);
  } catch {
    throw short;
  }
  if (lines.some((line, i) => line.path !== expected[i])) {
    throw new Error(
      'This change no longer matches the page. Reload the page to see it.'
    );
  }
  if (lines.length !== expected.length) throw short;
  return lines;
}

function Change(): ReactNode {
  const first = Route.useLoaderData();
  const { org, repo, version } = Route.useParams();
  const [files, setFiles] = useState<ChangedFile[]>([]);
  const [loading, setLoading] = useState(false);
  // Why the last part did not load, until the viewer retries.
  const [failed, setFailed] = useState<string | null>(null);
  // What is loaded, kept outside React's state so a load in progress sees
  // the parts before it.
  const loaded = useRef<{ files: ChangedFile[]; next: number; busy: boolean }>({
    files: [],
    next: 0,
    busy: false,
  });

  // Reads parts in order until `count` files are loaded or none are left.
  // A part that fails stops the load and says why; the files before it stay.
  // A load for a change the page has since left stops without showing it.
  const loadUntil = useCallback(
    async (count: number): Promise<void> => {
      const state = loaded.current;
      if (state.busy) return;
      state.busy = true;
      setLoading(true);
      setFailed(null);
      try {
        while (state.files.length < count && state.next < first.parts.length) {
          const range = first.parts[state.next];
          if (range === undefined) return;
          const part = await readPart(
            `/api/changes/${org}/${repo}/${version}?part=${state.next}`,
            first.files
              .slice(range.start, range.start + range.count)
              .map((f) => f.path)
          );
          if (loaded.current !== state) return;
          state.files = [...state.files, ...part];
          state.next += 1;
          setFiles(state.files);
        }
      } catch (error) {
        if (loaded.current === state) {
          setFailed(
            error instanceof Error ? error.message : 'A part did not load.'
          );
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
    setFailed(null);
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
            {failed !== null && (
              <span role="alert" data-testid="part-failed">
                {failed}
              </span>
            )}
            <button
              type="button"
              disabled={loading}
              onClick={() => void loadUntil(files.length + 1)}
              className="border-rule hover:border-ink border px-3 py-1 disabled:opacity-50"
            >
              {loading
                ? 'Loading…'
                : failed !== null
                  ? 'Retry'
                  : 'Show the next part'}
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
