import { createFileRoute, Link } from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';

import { Loading, PENDING } from '@/components/loading';
import { RepoHeader } from '@/components/repo-header';
import { Caution, type Shown, TrustMark } from '@/components/trust';
import { Page, Scroller } from '@/components/ui';
import { When } from '@/components/when';
import { SECTION, SECTION_TITLE } from '@/components/why-records';
import { getReleases } from '@/server/fns';
import type { Releases } from '@/server/releases';

// A tag may contain slashes. Keep it in the query and authorize every
// navigation, even one back to a tag the reader has opened before.
export const Route = createFileRoute('/_open/$org/$repo/releases')({
  validateSearch: (search): { tag?: string } =>
    typeof search.tag === 'string' ? { tag: search.tag } : {},
  beforeLoad: async ({ params, search }) => ({
    releases: await getReleases({ data: { ...params, tag: search.tag } }),
  }),
  head: () => ({ meta: [{ title: 'Releases · ThadHub' }] }),
  ...PENDING,
  pendingComponent: () => <Loading>Loading releases…</Loading>,
  component: ReleasePage,
});

type Detail = Extract<Releases, { kind: 'detail' }>;

function signature(entry: Detail['entry']): Shown {
  return {
    record: 'actor-claim',
    state: entry.state,
    signer: entry.state === 'verified' ? entry.signer : null,
    id: entry.state === 'verified' ? entry.id : null,
    verifier: {
      name: 'ThadHub, when it read the release',
      assumption:
        'ThadHub checked the release ID, signature, repository and tag. The source server enforces who can publish. Check artifact bytes against the signed digest yourself.',
    },
  };
}

function ReleasePage(): ReactNode {
  const {
    me,
    releases: { page, public: isPublic },
  } = Route.useRouteContext();
  const params = Route.useParams();
  return (
    <Page>
      <RepoHeader
        {...params}
        current="releases"
        public={isPublic}
        visitor={me === null}
      />
      <div className="bar">
        <h1>Releases</h1>
        {page.kind === 'detail' && (
          <Link
            className="lnk"
            to="/$org/$repo/releases"
            params={params}
            search={{}}
          >
            All tags
          </Link>
        )}
      </div>
      <Scroller>
        {page.kind === 'disabled' && (
          <p className={SECTION}>
            The Hub operator has not enabled releases for this source.
          </p>
        )}
        {page.kind === 'failed' && <LoadFailure />}
        {page.kind === 'list' && (
          <TagList
            key={`${params.org}/${params.repo}/${page.next ?? ''}`}
            first={page}
          />
        )}
        {page.kind === 'detail' && <ReleaseDetails {...page} />}
      </Scroller>
    </Page>
  );
}

function LoadFailure() {
  return (
    <p className={SECTION} role="alert">
      Could not load releases from the source.{' '}
      <button type="button" className="lnk" onClick={() => location.reload()}>
        Try again
      </button>
    </p>
  );
}

// Source cursors are single-use. Keep them out of the URL and authorize
// each continuation like the first page. Drop the list on refusal.
function TagList({ first }: { first: Extract<Releases, { kind: 'list' }> }) {
  const params = Route.useParams();
  const [more, setMore] = useState<typeof first | 'failed'>();
  const [loading, setLoading] = useState(false);
  if (more === 'failed') return <LoadFailure />;
  const page = more ?? first;
  if (page.tags.length === 0)
    return <p className={SECTION}>No releases yet.</p>;

  async function load(cursor: string) {
    setLoading(true);
    try {
      const result = await getReleases({ data: { ...params, cursor } });
      setMore(
        result.page.kind === 'list'
          ? { ...result.page, tags: [...page.tags, ...result.page.tags] }
          : 'failed'
      );
    } catch {
      setMore('failed');
    } finally {
      setLoading(false);
    }
  }

  const next = page.next;
  return (
    <>
      <ul className="panel divide-rule divide-y">
        {page.tags.map((entry) => (
          <li
            key={entry.tag}
            className="flex flex-wrap items-center gap-3 px-5 py-3"
          >
            <Link
              to="/$org/$repo/releases"
              params={params}
              search={{ tag: entry.tag }}
              className="font-mono font-medium wrap-anywhere hover:underline"
            >
              {entry.tag}
            </Link>
            <TrustMark v={signature(entry)} of={`release ${entry.tag}`} />
            {entry.state === 'verified' && (
              <span className="text-muted ml-auto text-[13px] wrap-anywhere">
                {entry.view} · <When at={entry.at} />
              </span>
            )}
          </li>
        ))}
      </ul>
      {next !== null && (
        <button
          className="btn mt-3"
          type="button"
          disabled={loading}
          onClick={() => void load(next)}
        >
          {loading ? 'Loading releases…' : 'More tags'}
        </button>
      )}
    </>
  );
}

function ReleaseDetails({ entry, release }: Detail): ReactNode {
  const mark = signature(entry);
  return (
    <>
      <section className={SECTION}>
        <div className={SECTION_TITLE}>
          <h2 className="font-mono wrap-anywhere">{entry.tag}</h2>
          <TrustMark v={mark} of={`release ${entry.tag}`} />
        </div>
        <Caution v={mark} />
        {release !== null && (
          <>
            <p className="text-muted mb-3 text-[13px] wrap-anywhere">
              {release.view} · <When at={release.at} /> ·{' '}
              {release.commits.length}{' '}
              {release.commits.length === 1 ? 'commit' : 'commits'}
            </p>
            <dl className="facts">
              <dt>Signed by</dt>
              <dd className="font-mono wrap-anywhere">{release.signed_by}</dd>
              <dt>Release ID</dt>
              <dd className="font-mono wrap-anywhere">{release.id}</dd>
            </dl>
            <a
              className="lnk mt-3 inline-block"
              download="release.json"
              href={
                'data:application/json,' +
                encodeURIComponent(JSON.stringify(release))
              }
            >
              Download signed release
            </a>
          </>
        )}
      </section>
      {release !== null && (
        <>
          <section className={SECTION}>
            <h2 className={SECTION_TITLE}>Release notes</h2>
            <p className="wrap-anywhere whitespace-pre-wrap">
              {release.notes ?? 'No release notes.'}
            </p>
          </section>
          <section className={SECTION}>
            <h2 className={SECTION_TITLE}>Artifact manifest</h2>
            {release.artifacts.length === 0 && <p>No artifacts.</p>}
            {release.artifacts.map((artifact, index) => (
              <dl
                key={index}
                className="facts border-rule border-t py-3 font-mono wrap-anywhere"
              >
                <dt>Name</dt>
                <dd>{artifact.name}</dd>
                <dt>URI</dt>
                <dd>{artifact.uri}</dd>
                <dt>SHA-256</dt>
                <dd>{artifact.sha256}</dd>
                <dt>Size</dt>
                <dd>
                  {artifact.size === null
                    ? 'Unknown'
                    : `${artifact.size} bytes`}
                </dd>
                <dt>Media type</dt>
                <dd>{artifact.mediaType ?? 'Unknown'}</dd>
              </dl>
            ))}
          </section>
        </>
      )}
    </>
  );
}
