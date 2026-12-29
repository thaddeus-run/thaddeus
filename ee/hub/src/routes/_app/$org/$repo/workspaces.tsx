import { PatchDiff } from '@pierre/diffs/react';
import { createFileRoute, Link } from '@tanstack/react-router';
import type { GraphFile, GraphResult } from '@thaddeus.run/workspace';
import { type ReactNode, useEffect, useState } from 'react';

import { Loading, PENDING } from '@/components/loading';
import { open, RepoHeader, SegHere } from '@/components/repo-header';
import { Review } from '@/components/review';
import { Command, Page, Scroller } from '@/components/ui';
import { When } from '@/components/when';
import { HighlightPool, THEME } from '@/components/worker-pool';
import { useTheme } from '@/lib/theme';
import { getWorkspaceAccess } from '@/server/fns';
import type { WorkspaceDirectory } from '@/server/workspace';
import type { ReviewPage } from '@/trusted/review';
import type { WorkspaceFile } from '@/trusted/workspace-file';
import type { WorkspaceInspection } from '@/trusted/workspace-inspection';

const fields = [
  'workspace',
  'path',
  'from',
  'after',
  'position',
  'checkpointAfter',
  'queueAfter',
  'check',
  'graph',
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
  // Read in `beforeLoad` so a second navigation after revocation cannot reuse
  // an in-flight loader authorized under the old grant.
  beforeLoad: async ({ params }) => ({
    access: await getWorkspaceAccess({ data: params }),
  }),
  ...PENDING,
  component: Workspaces,
});

function Workspaces(): ReactNode {
  const params = Route.useParams();
  const search = Route.useSearch();
  const { access } = Route.useRouteContext();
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

type PageData = WorkspaceDirectory | WorkspaceInspection | ReviewPage;
type Read =
  | { state: 'loading' }
  | { state: 'error'; message: string }
  | { state: 'ready'; data: PageData };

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
          let data = await res.json<PageData>();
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
        {(search.path !== undefined || search.queueAfter !== undefined) && (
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
          ) : 'queue' in read.data ? (
            <>
              <h2 className="font-semibold">Review queue</h2>
              {read.data.queue.length === 0 && (
                <p>No proposals visible on this page.</p>
              )}
              {read.data.queue.map((item) => (
                <Review
                  key={
                    item.proposal.id +
                    ('policyVersion' in item.state
                      ? item.state.policyVersion
                      : item.state.kind)
                  }
                  item={item}
                  url={url}
                  refresh={() => setRefresh((n) => n + 1)}
                />
              ))}
              {read.data.next !== null && (
                <Link
                  className="lnk self-start"
                  to="."
                  search={{
                    workspace: search.workspace,
                    queueAfter: String(read.data.next),
                  }}
                >
                  Next proposals
                </Link>
              )}
            </>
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
  const params = Route.useParams();
  const { run } = data;
  const output = (artifact?: string) =>
    `/api/workspaces/${encodeURIComponent(params.org)}/${encodeURIComponent(params.repo)}?` +
    new URLSearchParams({
      workspace: w.id,
      run: run?.id ?? '',
      execution: run?.execution ?? '',
      ...(artifact === undefined ? { logAfter: '0' } : { artifact }),
    });
  const filePage = {
    workspace: w.id,
    checkpointAfter: search.checkpointAfter,
    graph: search.graph,
  };
  const paths = previous ? (lastSave?.changes ?? []) : changes.changes;
  const next = changes.next;
  return (
    <>
      <section className="panel space-y-2 p-4 wrap-anywhere">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-base font-semibold">{w.name ?? w.id}</h2>
          <Link
            className="lnk"
            to="."
            search={{ workspace: w.id, queueAfter: '0' }}
          >
            Review queue
          </Link>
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
            {__HUB_LOCAL__ &&
              (['build', 'test'] as const).map((kind) => (
                <Link
                  key={kind}
                  className="lnk"
                  to="."
                  search={{ ...search, check: kind + '-' + c.id }}
                >
                  {kind === 'build' ? 'Build' : 'Test'}
                </Link>
              ))}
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
        {__HUB_LOCAL__ &&
          search.check &&
          (run === null ? (
            <p className="text-muted">No visible check for this checkpoint.</p>
          ) : (
            <div className="mt-3 space-y-2 border-t pt-3" aria-live="polite">
              <div className="flex flex-wrap items-center gap-3">
                <strong>
                  {run.kind === 'build' ? 'Build' : 'Test'} ·{' '}
                  {run.checkpoint.slice(0, 12)}
                </strong>
                <span className="tag">{run.status}</span>
                <span>Attempt {Math.max(1, run.attempt)}</span>
                {run.exitCode !== undefined && <span>Exit {run.exitCode}</span>}
                {run.execution && run.status !== 'starting' && (
                  <a className="lnk" href={output()} download="check.ndjson">
                    Log and artifact list
                  </a>
                )}
                {run.artifacts?.map(({ name }) => (
                  <a
                    key={name}
                    className="lnk"
                    href={output(name)}
                    download={name}
                  >
                    {name}
                  </a>
                ))}
              </div>
              <p className="text-muted">
                Revision <code>{run.revision}</code>
              </p>
              <p className="text-muted">
                Environment <code>{run.environment}</code>
              </p>
              {run.evidence !== undefined && (
                <details>
                  <summary className="cursor-pointer">Signed evidence</summary>
                  <a
                    className="lnk"
                    download="check.json"
                    href={
                      'data:application/json,' +
                      encodeURIComponent(JSON.stringify(run.evidence))
                    }
                  >
                    Download JSON
                  </a>
                  <pre className="text-xs whitespace-pre-wrap">
                    {JSON.stringify(run.evidence, null, 2)}
                  </pre>
                </details>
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
            <Link
              to="."
              search={{ workspace: w.id, graph: search.graph }}
              {...open(!previous)}
            >
              {!previous && <SegHere id="compare" />}Since base
            </Link>
            <Link
              to="."
              search={{
                workspace: w.id,
                from: 'previous',
                graph: search.graph,
              }}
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
      {data.graph === null
        ? // Only local stages offer workspace graphs.
          __HUB_LOCAL__ && (
            <section className="panel flex flex-wrap items-center gap-3 p-4">
              <h2 className="font-semibold">Symbol graph</h2>
              <Link
                to="."
                className="lnk"
                search={{ ...search, graph: '1' }}
                data-testid="show-graph"
              >
                Show symbol graph
              </Link>
              <span className="text-muted text-[13px]">
                The first one loads the analyzer, which takes a few seconds.
              </span>
            </section>
          )
        : !noAnalyzer(data.graph) && <GraphPanel graph={data.graph} />}
      {file !== null && (
        <FileChange
          file={file}
          seq={w.seq}
          graph={
            data.graph !== null && 'at' in data.graph && !noAnalyzer(data.graph)
              ? data.graph
              : null
          }
        />
      )}
    </>
  );
}

// A hub built without the analyzer, as a deploy is: the page shows what it
// showed before graphs existed.
function noAnalyzer(graph: NonNullable<WorkspaceInspection['graph']>): boolean {
  return (
    'at' in graph && graph.state === 'unavailable' && graph.analyzer === null
  );
}

const STATE: Record<GraphResult['state'], string> = {
  ready: 'Current',
  behind: 'Catching up',
  unavailable: 'Unavailable',
  failed: 'Analyzer failed',
};

const UNANALYZED: Record<string, string> = {
  syntax: 'syntax error',
  encoding: 'not UTF-8',
  'too-large': 'over the size bound',
  bounds: 'the workspace is over the analyzer bounds',
};

// Ends `text` with a full stop unless the compiler's message already does.
function sentence(text: string): string {
  return text.endsWith('.') ? text : `${text}.`;
}

// "the base" or "save #n": the journal position a graph describes.
function saveName(seq: number): string {
  return seq === 0 ? 'the base' : `save #${seq}`;
}

// The workspace's symbol graph (THA-36): which save it describes against the
// newest one, how complete it is, and what the last refresh analyzed.
function GraphPanel({
  graph,
}: {
  graph: NonNullable<WorkspaceInspection['graph']>;
}): ReactNode {
  if (graph.state === 'building') {
    return (
      <section className="panel space-y-2 p-4" data-testid="graph">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="font-semibold">Symbol graph</h2>
          <span className="tag">Building</span>
        </div>
        <p className="text-muted">
          The service is analyzing this workspace. A later refresh shows the
          graph.
        </p>
      </section>
    );
  }
  if (!('at' in graph)) {
    return (
      <section className="panel space-y-2 p-4" data-testid="graph">
        <h2 className="font-semibold">Symbol graph</h2>
        <p className="text-muted">
          The graph is built from every file, and your share leaves out{' '}
          {graph.hidden} {graph.hidden === 1 ? 'file' : 'files'}. Ask the owner
          to share read access to every path.
        </p>
      </section>
    );
  }
  const { at, coverage, update } = graph;
  const changes = [...graph.identity]
    .reverse()
    .filter((c) => c.born.length + c.ended.length + c.declared.length > 0)
    .slice(0, 5);
  return (
    <section className="panel space-y-2 p-4 wrap-anywhere" data-testid="graph">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="font-semibold">Symbol graph</h2>
        <span className={graph.state === 'ready' ? 'tag tag-accent' : 'tag'}>
          {STATE[graph.state]}
        </span>
        {at !== null && (
          <span>
            Describes {saveName(at.seq)}
            {at.seq !== graph.head.seq &&
              `, ${graph.head.seq - at.seq} behind save #${graph.head.seq}`}
          </span>
        )}
      </div>
      {graph.reason !== null && (
        <p className={graph.state === 'failed' ? 'text-refuse' : 'text-muted'}>
          {graph.reason}
        </p>
      )}
      {graph.analyzer !== null && (
        <p className="text-muted">
          Analyzer <code>{graph.analyzer.version}</code>
          {at !== null && (
            <>
              {' '}
              · revision{' '}
              <code title={at.revision}>{at.revision.slice(0, 12)}</code>
            </>
          )}
        </p>
      )}
      {coverage !== null && graph.counts !== null && (
        <>
          <p>
            {coverage.analyzed} of {coverage.supported} TypeScript and
            JavaScript files analyzed · {graph.counts.symbols} symbols ·{' '}
            {graph.counts.references} references · {graph.counts.calls} calls ·{' '}
            {coverage.unsupported} other files not analyzed
          </p>
          {coverage.unanalyzed.map((u) => (
            <p key={u.path}>
              Not analyzed · <code>{u.path}</code> · {UNANALYZED[u.reason]}
              {u.diagnostics[0] !== undefined &&
                ` at line ${u.diagnostics[0].line}: ${u.diagnostics[0].message}`}
            </p>
          ))}
          {coverage.generated.length > 0 && (
            <p className="text-muted">
              Generated, analyzed but never edited by the service:{' '}
              {coverage.generated.map((path, i) => (
                <span key={path}>
                  {i > 0 && ', '}
                  <code>{path}</code>
                </span>
              ))}
            </p>
          )}
          {coverage.excluded.length > 0 && (
            <p className="text-muted">
              Excluded by <code>.gitattributes</code>:{' '}
              {coverage.excluded.map((path, i) => (
                <span key={path}>
                  {i > 0 && ', '}
                  <code>{path}</code>
                </span>
              ))}
            </p>
          )}
          <p className="text-muted">
            {coverage.ambiguities} places that may refer to a symbol but cannot
            be resolved statically · {coverage.unresolved} that resolve to
            nothing and name no symbol here
            {coverage.ambiguousLocators.length > 0 &&
              ` · ${coverage.ambiguousLocators.length} ${coverage.ambiguousLocators.length === 1 ? 'name' : 'names'} declared twice, with no id`}
            {coverage.unverified > 0 &&
              ` · ${coverage.unverified} ${coverage.unverified === 1 ? 'symbol' : 'symbols'} held from ${coverage.unverified === 1 ? "its file's" : "their files'"} last analyzed save`}
          </p>
        </>
      )}
      {update !== null && (
        <p className="text-muted text-[13px]">
          Last refresh ·{' '}
          {update.rebuilt
            ? `rebuilt from the base and ${update.entries} ${update.entries === 1 ? 'save' : 'saves'}`
            : update.entries === 0
              ? 'nothing new'
              : `applied ${update.entries} ${update.entries === 1 ? 'save' : 'saves'}`}
          {(update.rebuilt || update.entries > 0) &&
            ` · parsed ${update.parsed}, re-resolved ${update.resolved}, kept ${update.reused} files`}{' '}
          · {update.ms} ms
        </p>
      )}
      {changes.length > 0 && (
        <div>
          <h3 className="font-semibold">Identity changes</h3>
          {changes.map((c) => (
            <p key={c.at.seq} className="text-[13px]">
              {saveName(c.at.seq)}
              {c.born.map((b) => (
                <span key={`b${b.id}`}>
                  {' '}
                  · new <code>{b.display}</code>
                </span>
              ))}
              {c.ended.map((e) => (
                <span key={`e${e.id}`}>
                  {' '}
                  · ended <code>{e.display}</code> ({e.reason})
                </span>
              ))}
              {c.declared.map((d) => (
                <span key={`d${d.id}${d.to}`}>
                  {' '}
                  · <code>{d.from}</code> renamed to <code>{d.to}</code>
                </span>
              ))}
            </p>
          ))}
        </div>
      )}
    </section>
  );
}

// The selected file's symbols with their stable ids, its imports and the
// code in it the analyzer cannot resolve.
function FileGraph({ file }: { file: GraphFile }): ReactNode {
  return (
    <>
      <h3 className="mt-3 font-semibold">Symbols · graph</h3>
      {file.status === 'unsupported' && (
        <p className="text-muted">Not a TypeScript or JavaScript file.</p>
      )}
      {file.status === 'excluded' && (
        <p className="text-muted">
          Excluded from analysis by <code>.gitattributes</code>.
        </p>
      )}
      {file.status === 'unanalyzed' && (
        <p>
          {sentence(
            `Not analyzed: ${UNANALYZED[file.reason ?? 'syntax']}${
              file.diagnostics[0] === undefined
                ? ''
                : ` at line ${file.diagnostics[0].line}: ${file.diagnostics[0].message}`
            }`
          )}{' '}
          Its symbols keep the ids from its last analyzed save.
        </p>
      )}
      {file.generated && <p className="text-muted">Generated file.</p>}
      {file.symbols.map((s, i) => (
        <p
          key={`${s.display}:${s.locator.kind}:${i}`}
          className="font-mono text-[13px]"
        >
          L{s.line} · <strong>{s.display}</strong> · {s.locator.kind} ·{' '}
          {s.id === null ? (
            'no id, declared twice'
          ) : (
            <span title={s.id}>{s.id.slice(0, 12)}</span>
          )}{' '}
          · {s.references} refs · {s.callers} callers
          {s.ambiguities > 0 && ` · ${s.ambiguities} unresolved uses`}
          {s.unverified && ' · unverified'}
          {s.born !== null && ` · since ${saveName(s.born.seq)}`}
        </p>
      ))}
      {file.imports.length > 0 && (
        <p className="text-muted text-[13px]">
          Imports:{' '}
          {file.imports.map((i, n) => (
            <span key={`${i.specifier}:${i.start}`}>
              {n > 0 && ', '}
              <code>{i.specifier}</code>{' '}
              {i.resolved !== null
                ? `→ ${i.resolved}`
                : i.external
                  ? '(package, not read)'
                  : '(not found)'}
            </span>
          ))}
        </p>
      )}
      {file.ambiguities.map((a) => (
        <p key={`${a.start}:${a.reason}`} className="text-[13px]">
          L{a.line} · cannot resolve statically: {a.reason}
          {a.name !== null && (
            <>
              {' '}
              <code>{a.name}</code>
            </>
          )}
          {a.candidates.length + a.more > 0 &&
            ` · may refer to ${a.candidates.length + a.more} ${a.candidates.length + a.more === 1 ? 'symbol' : 'symbols'}`}
        </p>
      ))}
      {file.omitted > 0 && (
        <p className="text-[13px]">
          and {file.omitted} more {file.omitted === 1 ? 'place' : 'places'} that
          cannot be resolved statically
        </p>
      )}
    </>
  );
}

function FileChange({
  file,
  seq,
  graph,
}: {
  file: WorkspaceFile;
  seq: number;
  graph: GraphResult | null;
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
        {graph?.file?.path === file.path && <FileGraph file={graph.file} />}
        <p className="text-muted text-[13px]">
          {__HUB_LOCAL__
            ? 'No structured-edit intent is recorded yet.'
            : 'This workspace has no indexed symbol graph or recorded structured-edit intent.'}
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
