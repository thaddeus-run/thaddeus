import { PatchDiff } from '@pierre/diffs/react';
import { createFileRoute, Link } from '@tanstack/react-router';
import { type ReactNode, useEffect, useState } from 'react';

import { Loading, PENDING } from '@/components/loading';
import { open, RepoHeader, SegHere } from '@/components/repo-header';
import { Command, Page, Scroller } from '@/components/ui';
import { When } from '@/components/when';
import { HighlightPool, THEME } from '@/components/worker-pool';
import { useTheme } from '@/lib/theme';
import { getWorkspaceAccess } from '@/server/fns';
import type { WorkspaceDirectory } from '@/server/workspace';
import type { WorkspaceFile } from '@/trusted/workspace-file';
import type { WorkspaceInspection } from '@/trusted/workspace-inspection';

const fields = [
  'workspace',
  'path',
  'from',
  'after',
  'position',
  'checkpointAfter',
] as const;
type Search = Partial<Record<(typeof fields)[number], string>>;

export const Route = createFileRoute('/_app/$org/$repo/workspaces')({
  head: () => ({ meta: [{ title: 'Workspaces · ThadHub' }] }),
  validateSearch: (input): Search => {
    const search: Search = {};
    for (const field of fields) {
      const value = input[field];
      if (typeof value === 'string' || typeof value === 'number')
        search[field] = String(value);
    }
    return search;
  },
  loader: ({ params }) => getWorkspaceAccess({ data: params }),
  ...PENDING,
  component: Workspaces,
});

function Workspaces(): ReactNode {
  const params = Route.useParams();
  const search = Route.useSearch();
  const access = Route.useLoaderData();
  const query = new URLSearchParams(search);
  if (search.workspace === undefined) query.set('directory', '1');
  const url = `/api/workspaces/${encodeURIComponent(params.org)}/${encodeURIComponent(params.repo)}?${query}`;
  return (
    <Page>
      <RepoHeader {...params} current="workspaces" public={access.public} />
      <Live key={url} url={url} />
    </Page>
  );
}

type Read =
  | { state: 'loading' }
  | { state: 'error'; message: string }
  | { state: 'ready'; data: WorkspaceDirectory | WorkspaceInspection };

// One read at a time. Changing the selection unmounts this reader, so even
// a late response from a previous workspace cannot replace the current one.
function Live({ url }: { url: string }): ReactNode {
  const [read, setRead] = useState<Read>({ state: 'loading' });
  const [refresh, setRefresh] = useState(0);
  const search = Route.useSearch();
  const hasPath = search.path !== undefined;
  const navigate = Route.useNavigate();
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let running = false;
    let retryAt = 0;
    let backoff = 5000;
    async function load(previous?: WorkspaceInspection): Promise<void> {
      if (running || document.hidden) return;
      clearTimeout(timer);
      // The transfer window can outlast the browser's maximum timer.
      const remaining = retryAt - Date.now();
      if (remaining > 0) {
        timer = setTimeout(resume, Math.min(remaining, 2_147_483_647));
        return;
      }
      running = true;
      let retry = true;
      let delay = 5000;
      let watch: WorkspaceInspection | undefined;
      try {
        const target = new URL(url, location.origin);
        if (previous !== undefined) {
          target.searchParams.set('pending', previous.pending ? '1' : '0');
          if (previous.file !== null && previous.workspace.head !== null)
            target.searchParams.set('fileHead', previous.workspace.head);
        }
        const res = await fetch(target, {
          cache: 'no-store',
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(15000),
          ]),
        });
        if (res.ok) {
          backoff = 5000;
          let data = await res.json<WorkspaceDirectory | WorkspaceInspection>();
          if ('pending' in data) {
            if (
              previous !== undefined &&
              data.file === null &&
              previous.workspace.head === data.workspace.head
            ) {
              data = { ...data, file: previous.file };
            }
            watch = data;
            delay = 0;
          }
          if (!controller.signal.aborted) setRead({ state: 'ready', data });
        } else if (res.status === 429) {
          // Hub sends Retry-After in seconds. Proof capacity has no ETA.
          const seconds = Number(res.headers.get('Retry-After'));
          retryAt = Date.now() + (seconds > 0 ? seconds * 1000 : backoff);
          backoff = Math.min(backoff * 2, 60_000);
          delay = 0;
          if (!controller.signal.aborted)
            setRead({
              state: 'error',
              message:
                'Workspace request limit reached. Retrying automatically.',
            });
        } else if (res.status === 409) {
          // Keep the last complete view while a run of saves settles.
          delay = 250;
        } else if (
          res.status === 404 &&
          hasPath &&
          !controller.signal.aborted
        ) {
          // A revert or a new save on another path can remove this file
          // from the comparison. Discard its bytes and recheck the workspace.
          retry = false;
          setRead({ state: 'loading' });
          await navigate({
            to: '.',
            search: (old) => ({ ...old, path: undefined }),
            replace: true,
          });
        } else {
          retry = res.status >= 500;
          if (!controller.signal.aborted)
            setRead({
              state: 'error',
              message:
                res.status === 401
                  ? 'Your session ended. Sign in again.'
                  : res.status === 404
                    ? 'Workspace or file unavailable. Check that the owner shared it with your web key.'
                    : retry
                      ? 'Workspace data unavailable. Reconnecting…'
                      : `Refresh refused (${res.status}).`,
            });
        }
      } catch {
        if (!controller.signal.aborted)
          setRead({
            state: 'error',
            message: 'Connection lost. Reconnecting…',
          });
      } finally {
        running = false;
        if (!controller.signal.aborted && retry)
          timer = setTimeout(() => {
            void load(watch);
          }, delay);
      }
    }
    const resume = () => {
      void load();
    };
    resume();
    window.addEventListener('online', resume);
    document.addEventListener('visibilitychange', resume);
    return () => {
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener('online', resume);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [url, refresh, navigate, hasPath]);

  return (
    <>
      <div className="bar">
        <h1>Workspaces</h1>
        {search.path && (
          <Link className="lnk" to="." search={{ workspace: search.workspace }}>
            Workspace
          </Link>
        )}
        {Object.keys(search).length > 0 && (
          <Link className="lnk" to="." search={{}}>
            All workspaces
          </Link>
        )}
        <span className="flex-1" />
        {read.state === 'ready' && (
          <span className="text-muted">Live · every 5s</span>
        )}
        <button
          type="button"
          className="lnk"
          onClick={() => setRefresh((n) => n + 1)}
        >
          Refresh
        </button>
      </div>
      {read.state === 'loading' && <Loading>Loading workspaces</Loading>}
      {read.state === 'error' && (
        <p role="alert" className="panel text-refuse p-4">
          {read.message}
        </p>
      )}
      {read.state === 'ready' && (
        <Scroller>
          {'workspaces' in read.data ? (
            <Directory page={read.data} />
          ) : (
            <Inspection data={read.data} />
          )}
        </Scroller>
      )}
    </>
  );
}

function Directory({ page }: { page: WorkspaceDirectory }): ReactNode {
  return (
    <>
      <section className="panel">
        <ul className="rows">
          {page.workspaces.map((w) => {
            const owner = 'key' in w.owner ? w.owner.key : w.owner.subject;
            const member =
              'member' in w.owner ? w.owner.member : w.owner.principal;
            return (
              <li key={w.id} className="flex-wrap">
                <div className="min-w-0 flex-1 wrap-anywhere">
                  <Link
                    className="inl font-semibold"
                    to="."
                    search={{ workspace: w.id }}
                  >
                    {w.name ?? w.id}
                  </Link>
                  <span className="text-muted ml-3">
                    {w.base.view} v{w.base.version}
                  </span>
                  <p className="text-muted mt-1 text-[13px]">
                    {w.owner.kind} <code>{owner}</code>
                  </p>
                  {member !== owner && (
                    <p className="text-muted text-[13px]">
                      For <code>{member}</code>
                    </p>
                  )}
                </div>
                {'seq' in w && (
                  <div>
                    <div>
                      {w.seq} durable {w.seq === 1 ? 'save' : 'saves'} ·{' '}
                      {w.changed} changed {w.changed === 1 ? 'file' : 'files'}
                    </div>
                    <span className="text-muted text-[13px]">
                      <When at={w.updatedAt} />
                    </span>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        {page.workspaces.length === 0 && (
          <p className="p-4">
            {page.admin
              ? 'No workspaces yet.'
              : 'No workspaces shared with your web key yet.'}
          </p>
        )}
      </section>
      {page.next !== null && (
        <Link className="lnk self-start" to="." search={{ after: page.next }}>
          Next workspaces
        </Link>
      )}
      <section className="panel space-y-2 p-4" data-testid="web-key">
        <h2 className="font-semibold">Your web key</h2>
        <p className="text-muted">
          Ask the agent to share read access with this key to inspect
          checkpoints and diffs.
          {page.admin &&
            ' Admins can see the list before an agent shares its files.'}
        </p>
        <Command>{page.webKey}</Command>
      </section>
    </>
  );
}

function Inspection({ data }: { data: WorkspaceInspection }): ReactNode {
  const { workspace: w, changes, lastSave, checkpoints, landing, file } = data;
  const search = Route.useSearch();
  const previous = search.from === 'previous';
  const filePage = { workspace: w.id, checkpointAfter: search.checkpointAfter };
  const paths = previous ? (lastSave?.changes ?? []) : changes.changes;
  const next = changes.next;
  return (
    <>
      <section className="panel space-y-2 p-4 wrap-anywhere">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-base font-semibold">{w.name ?? w.id}</h2>
          <span className="tag">
            {w.base.view} v{w.base.version}
          </span>
          {data.baseMoved && (
            <span className="text-muted">Base has advanced</span>
          )}
          <span className="tag tag-accent">
            {w.head === null ? 'No saves' : `Saved · #${w.seq}`}
          </span>
          {data.pending && <span className="tag">Save pending</span>}
          <When at={w.updatedAt} />
        </div>
        <p>
          {w.owner.kind} <code>{w.owner.subject}</code>
        </p>
        {w.owner.principal !== w.owner.subject && (
          <p>
            For <code>{w.owner.principal}</code>
          </p>
        )}
        <p className="text-muted">
          Base revision <code>{w.base.revision}</code>
        </p>
        {lastSave !== null && (
          <p>
            Last save ·{' '}
            {lastSave.kind === 'patch'
              ? 'Text patch'
              : lastSave.batch === null
                ? 'File write'
                : `Autosave batch ${lastSave.batch}`}{' '}
            by <code>{lastSave.subject}</code>
          </p>
        )}
        <p className="text-muted text-[13px]">
          Only saves sent to ThadHub appear here. Unsent drafts stay on the
          agent&apos;s machine.
        </p>
      </section>
      <section className="panel p-4 wrap-anywhere">
        <h2 className="mb-2 font-semibold">Checkpoints</h2>
        {checkpoints.checkpoints.length === 0 && (
          <p className="text-muted">No checkpoints on this page.</p>
        )}
        {checkpoints.checkpoints.map((c) => (
          <div
            key={c.id}
            className="flex flex-wrap items-baseline gap-x-3 py-1"
          >
            <strong>{c.name}</strong>
            <span>Save #{c.journal.seq}</span>
            <code title={c.revision}>{c.revision.slice(0, 12)}</code>
            <When at={c.createdAt} />
            {c.proposal !== null && (
              <span title={c.proposal.id}>
                {landing?.proposal === c.proposal.id
                  ? `Landed in v${landing.version} · ${landing.evidence} evidence records`
                  : data.baseMoved
                    ? 'Stale proposal'
                    : 'Proposed'}{' '}
                · <code>{c.proposal.id.slice(0, 12)}</code>
              </span>
            )}
          </div>
        ))}
        {checkpoints.next !== null && (
          <Link
            to="."
            className="lnk"
            search={{ ...search, checkpointAfter: String(checkpoints.next) }}
          >
            Next checkpoints
          </Link>
        )}
        {search.checkpointAfter && (
          <Link
            to="."
            className="lnk"
            search={{ ...search, checkpointAfter: undefined }}
          >
            First checkpoints
          </Link>
        )}
      </section>
      <section className="panel space-y-2 p-4">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="font-semibold">File changes</h2>
          <nav className="seg" aria-label="Compare changes">
            <Link to="." search={{ workspace: w.id }} {...open(!previous)}>
              {!previous && <SegHere id="compare" />}Since base
            </Link>
            <Link
              to="."
              search={{ workspace: w.id, from: 'previous' }}
              {...open(previous)}
            >
              {previous && <SegHere id="compare" />}Last save
            </Link>
          </nav>
        </div>
        {paths.map((change) => (
          <div key={change.path} className="wrap-anywhere">
            <Link
              to="."
              className="inl font-mono"
              search={{ ...search, path: change.path }}
            >
              {change.path}
            </Link>
            <span className="text-muted ml-3">
              {change.before === null
                ? 'Added'
                : change.after === null
                  ? 'Deleted'
                  : 'Modified'}
            </span>
          </div>
        ))}
        {paths.length === 0 && (
          <p className="text-muted">No visible changes on this page.</p>
        )}
        {!previous && changes.hidden > 0 && (
          <p className="text-muted">
            {changes.hidden} {changes.hidden === 1 ? 'change' : 'changes'}{' '}
            hidden by permissions
          </p>
        )}
        {!previous && next !== null && (
          <Link
            to="."
            className="lnk"
            search={{
              ...filePage,
              ...(typeof next === 'string'
                ? { after: next }
                : { position: String(next.position) }),
            }}
          >
            Next files
          </Link>
        )}
        {(search.after !== undefined || search.position !== undefined) && (
          <Link to="." className="lnk" search={filePage}>
            First files
          </Link>
        )}
      </section>
      {file !== null && <FileChange file={file} seq={w.seq} />}
    </>
  );
}

function FileChange({
  file,
  seq,
}: {
  file: WorkspaceFile;
  seq: number;
}): ReactNode {
  const theme = useTheme();
  return (
    <>
      <section className="panel space-y-1 p-4 wrap-anywhere">
        <h2 className="font-mono font-semibold">{file.path}</h2>
        <div>
          Before <code>{file.before ?? 'Absent'}</code>
        </div>
        <div>
          After <code>{file.after ?? 'Absent'}</code>
        </div>
        {file.status === 'text' && file.symbols !== null && (
          <>
            <h3 className="mt-3 font-semibold">
              Symbols · {file.symbols.analyzer}
            </h3>
            <p className="text-muted">
              Computed for these file versions at save #{seq}. IDs depend on
              path, name and kind. Same-name functions can share an ID. A rename
              changes it.
            </p>
            {(['before', 'after'] as const).map((side) => (
              <div key={side}>
                {file.symbols?.[side].map((s) => (
                  <p key={s.line} className="font-mono text-[13px]">
                    {side} · L{s.line} · <strong>{s.name}</strong> · {s.id}
                  </p>
                ))}
              </div>
            ))}
            {file.symbols.truncated && (
              <p>Only the first 500 definitions per side are shown.</p>
            )}
          </>
        )}
        {file.status === 'text' &&
          file.path.endsWith('.rs') &&
          file.symbols === null && (
            <p>Outline unavailable because a line exceeds 1,000 characters.</p>
          )}
        <p className="text-muted text-[13px]">
          This workspace has no indexed symbol graph or recorded structured-edit
          intent.
        </p>
      </section>
      {file.status === 'text' ? (
        <section className="panel overflow-hidden">
          <HighlightPool>
            <PatchDiff
              patch={file.patch}
              options={{
                theme: THEME,
                themeType: theme,
                diffStyle: 'unified',
                overflow: 'scroll',
              }}
            />
          </HighlightPool>
        </section>
      ) : (
        <p className="panel p-4">
          {file.status === 'binary'
            ? 'Binary or non-UTF-8 file.'
            : 'The two versions exceed the 512 KiB diff limit.'}
        </p>
      )}
    </>
  );
}
