import { createFileRoute, Link } from '@tanstack/react-router';
import type { QueryMatch, SearchCursor } from '@thaddeus.run/workspace';
import { type ReactNode, useEffect, useRef, useState } from 'react';

import { Loading, PENDING } from '@/components/loading';
import { RepoHeader, SegHere } from '@/components/repo-header';
import { Page, Scroller } from '@/components/ui';
import { getSearchScope } from '@/server/fns';
import type { SearchPage } from '@/server/repo';

export const Route = createFileRoute('/_open/$org/$repo/search')({
  validateSearch: (search): { at?: number } => {
    if (search.at === undefined) return {};
    const at = Number(search.at);
    return { at: Number.isSafeInteger(at) && at > 0 ? at : 0 };
  },
  beforeLoad: async ({ params, search }) => ({
    scope: await getSearchScope({ data: { ...params, at: search.at } }),
  }),
  head: () => ({ meta: [{ title: 'Search · ThadHub' }] }),
  ...PENDING,
  component: Search,
});

const scopeLabel = {
  public: 'All public files',
  repository: 'All repository files',
  restricted: 'Only files you can read',
};

function Search(): ReactNode {
  const { org, repo } = Route.useParams();
  const { at } = Route.useSearch();
  const { scope, me } = Route.useRouteContext();
  return (
    <SearchView
      key={JSON.stringify([org, repo, at, me?.id, scope])}
      org={org}
      repo={repo}
      at={at}
      visitor={me === null}
      scope={scope}
    />
  );
}

type Result = SearchPage | 'loading' | { error: string } | null;

// Keep the query and only the current page in memory. An edit, a different
// mode or a refusal drops the old rows before any new response can arrive.
function SearchView({
  org,
  repo,
  at,
  visitor,
  scope,
}: {
  org: string;
  repo: string;
  at?: number;
  visitor: boolean;
  scope: SearchPage['scope'];
}): ReactNode {
  const [kind, setKind] = useState<SearchPage['kind']>('code');
  const [text, setText] = useState('');
  const [result, setResult] = useState<Result>(null);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const clear = () => {
    pending.current?.abort();
    setResult(null);
  };
  const page =
    result !== null && result !== 'loading' && !('error' in result)
      ? result
      : null;
  const [shown, setShown] = useState<SearchPage['scope'] | null>(scope);
  const code = kind === 'code';

  async function search(after?: SearchCursor) {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setResult('loading');
    try {
      const response = await fetch(
        `/api/search/${encodeURIComponent(org)}/${encodeURIComponent(repo)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ kind, text, at, after, limit: 50 }),
          signal: controller.signal,
        }
      );
      const data = await response.json<
        SearchPage | { error: string; message?: string }
      >();
      if (controller.signal.aborted) return;
      if ('error' in data) {
        if ([401, 404, 409].includes(response.status)) setShown(null);
        setResult({
          error:
            data.message ??
            'ThadHub could not open this repository. Check your access and try again.',
        });
      } else {
        setShown(data.scope);
        setResult(data);
      }
    } catch {
      if (!controller.signal.aborted)
        setResult({ error: 'ThadHub did not answer. Search again.' });
    }
  }

  return (
    <Page>
      <RepoHeader
        org={org}
        repo={repo}
        current="search"
        visitor={visitor}
        public={shown === 'public'}
        at={at}
      />
      <div className="repo-search mx-auto flex min-h-0 w-full max-w-[1152px] flex-1 flex-col gap-[8px]">
        <div className="bar">
          <h1>Search</h1>
          {shown !== null && (
            <span className="text-muted">{scopeLabel[shown]}</span>
          )}
          {at !== undefined && <span className="text-muted">Version {at}</span>}
        </div>
        <Scroller>
          <form
            role="search"
            className="panel flex flex-wrap items-center gap-[12px] p-[16px]"
            onSubmit={(event) => {
              event.preventDefault();
              void search();
            }}
          >
            <div className="seg" role="group" aria-label="Search mode">
              {(['code', 'symbols'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={kind === mode}
                  data-here={kind === mode ? '' : undefined}
                  onClick={() => {
                    if (mode === kind) return;
                    clear();
                    setKind(mode);
                  }}
                >
                  {kind === mode && (
                    <SegHere id={`search-mode:${org}/${repo}`} />
                  )}
                  {mode === 'code' ? 'Code' : 'Symbols'}
                </button>
              ))}
            </div>
            <label className="flex min-w-[min(100%,240px)] flex-1 items-center gap-[12px] font-medium">
              <span className="shrink-0">{code ? 'Text' : 'Symbol name'}</span>
              <input
                required
                type="search"
                autoComplete="off"
                spellCheck={false}
                maxLength={1024}
                placeholder={code ? 'readSession(request)' : 'readSession'}
                className="input min-w-0 font-mono text-[13px] font-normal"
                value={text}
                onChange={(event) => {
                  clear();
                  setText(event.target.value);
                }}
              />
            </label>
            <button
              type="submit"
              className="btn"
              disabled={text.length === 0 || result === 'loading'}
            >
              {code ? 'Search code' : 'Find symbol'}
            </button>
          </form>
          {result === null && (
            <p className="text-muted px-[16px] py-[8px]">
              {code
                ? 'Search for literal text. Case matters.'
                : 'Enter an exact symbol name to find its declarations.'}
            </p>
          )}
          {result === 'loading' && <Loading>Searching {repo}</Loading>}
          {result !== null && result !== 'loading' && 'error' in result && (
            <p className="text-refuse p-[16px]" role="alert">
              {result.error}
            </p>
          )}
          {page !== null && (
            <Results
              page={page}
              text={text}
              org={org}
              repo={repo}
              more={(cursor) => void search(cursor)}
            />
          )}
        </Scroller>
      </div>
    </Page>
  );
}

function snippet(row: QueryMatch, text: string): ReactNode {
  const start = row.column - 1 - (row.textOffset ?? 0);
  return (
    <>
      {row.textOffset !== undefined && '…'}
      {row.text.slice(0, start)}
      <span className="text-accent">
        {row.text.slice(start, start + text.length)}
      </span>
      {start + text.length > row.text.length && '…'}
      {row.text.slice(start + text.length)}
    </>
  );
}

function Results({
  page,
  org,
  repo,
  text,
  more,
}: {
  page: SearchPage;
  org: string;
  repo: string;
  text: string;
  more: (cursor: SearchCursor) => void;
}): ReactNode {
  const { version, revision, head, rows, next } = page;
  return (
    <section className="panel overflow-hidden" aria-label="Search results">
      <div className="flex flex-col gap-[8px] p-[16px]">
        <div
          className="text-muted flex flex-wrap items-center gap-x-[12px] gap-y-[4px]"
          role="status"
        >
          <span className="search-count bg-tint rounded-full px-[8px] py-[4px] text-[12px] leading-[16px] font-medium">
            {rows.length} {rows.length === 1 ? 'match' : 'matches'}
            {next !== null && ' on this page'}
          </span>
          {page.kind === 'code' ? (
            <span>
              Direct scan · {page.scanned.files}{' '}
              {page.scanned.files === 1 ? 'file' : 'files'} searched
            </span>
          ) : (
            <>
              <span className="text-gain font-medium">Index current</span>
              <span>
                {page.coverage.analyzed} of {page.coverage.supported} supported
                files analyzed · {page.coverage.unsupported} unsupported
              </span>
            </>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-[8px] font-medium">
          <code>{page.view}</code>
          <span>Version {version}</span>
          {version !== head && (
            <span className="text-muted">Latest version {head}</span>
          )}
          <span>Revision</span>
          <code className="text-muted break-all">{revision}</code>
        </div>
        {page.kind === 'code' && page.skipped.length > 0 && (
          <p className="text-caution">
            ThadHub skipped {page.skipped.length} oversized{' '}
            {page.skipped.length === 1 ? 'file' : 'files'} on this page.
          </p>
        )}
      </div>
      <ul>
        {rows.map((row) => (
          <li
            key={JSON.stringify([
              row.path,
              row.line,
              'start' in row ? row.start : row.column,
            ])}
            className="border-rule border-t"
          >
            <Link
              to="/$org/$repo/tree/$"
              params={{ org, repo, _splat: row.path }}
              search={{ at: version }}
              className="hover:bg-fill flex flex-col gap-[4px] p-[16px] focus-visible:-outline-offset-2"
            >
              <span className="flex flex-wrap items-center gap-[8px]">
                <code className="text-accent break-all">{row.path}</code>
                <span className="text-muted text-[12px] leading-[16px]">
                  Line {row.line}
                </span>
              </span>
              <code className="wrap-anywhere whitespace-pre-wrap">
                {'locator' in row ? (
                  <>
                    <span className="text-accent">
                      {[...row.locator.container, row.locator.name].join('.')}
                    </span>
                    {'    '}
                    {row.locator.kind}
                    {row.exported && ' · exported'}
                    {row.ambiguous && ' · ambiguous'}
                  </>
                ) : (
                  snippet(row, text)
                )}
              </code>
            </Link>
          </li>
        ))}
      </ul>
      {next !== null && (
        <div className="border-rule border-t p-[16px]">
          <button
            type="button"
            className="btn btn-quiet"
            onClick={() => more(next)}
          >
            Next page
          </button>
        </div>
      )}
    </section>
  );
}
