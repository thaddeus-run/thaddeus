import {
  createFileRoute,
  type ErrorComponentProps,
  Link,
  useRouter,
} from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';

import { Loading, Spinner } from '@/components/loading';
import { RepoHeader, VersionViews } from '@/components/repo-header';
import { Caution, CHECKED_BY, type Shown, TrustMark } from '@/components/trust';
import { Page } from '@/components/ui';
import { When } from '@/components/when';
import {
  Claim,
  Key,
  RecordedBy,
  SignedByOwner,
} from '@/components/why-records';
import { getWhy } from '@/server/fns';
import type { WhyOperation } from '@/server/why';

// Why one version changed. ThadHub's record says who asked for the version;
// the owner's record from the keyless server stands behind a version that
// moved in; and each operation the version added may carry signed "why"
// claims by the people and agents who made it. Every signature is checked
// by the hub before the page shows it, and one that does not check out is
// shown marked unverified rather than left out. ThadHub's record is never
// shown as the requester's signature (ADR 0006). Every mark comes from
// @/components/trust, which says who signed, who checked and what is left
// to trust.
export const Route = createFileRoute('/_open/$org/$repo/why/$version')({
  head: () => ({ meta: [{ title: 'Why · ThadHub' }] }),
  // Read in `beforeLoad` so a second navigation after revocation cannot reuse
  // an in-flight loader authorized under the old grant.
  beforeLoad: async ({ params }) => ({
    why: await getWhy({
      data: { org: params.org, repo: params.repo, version: params.version },
    }),
  }),
  // The loading note shows from the first frame of a navigation, and
  // `Loading` keeps it unseen for a moment so a fast load never flashes it.
  pendingMs: 0,
  pendingMinMs: 0,
  pendingComponent: Pending,
  errorComponent: Failed,
  component: Why,
});

type Page = Awaited<ReturnType<typeof getWhy>>;

function Pending(): ReactNode {
  const { version } = Route.useParams();
  return (
    <div className="min-h-0 flex-1" data-testid="why-loading">
      <Loading>{`Loading why version ${version} changed`}</Loading>
    </div>
  );
}

// The page data could not be read, for a reason other than the shared 404,
// which the root's not-found page answers.
function Failed(props: ErrorComponentProps): ReactNode {
  const { version } = Route.useParams();
  const router = useRouter();
  return (
    <div className="panel max-w-[54rem] p-5" data-testid="why-failed">
      <h1 className="mb-2 text-base font-semibold tracking-tight">{`Why version ${version} changed`}</h1>
      <p className="text-refuse mb-4" role="alert">
        The records of this version could not be read.
      </p>
      <button
        type="button"
        className="btn btn-quiet"
        onClick={() => {
          props.reset();
          void router.invalidate();
        }}
      >
        Try again
      </button>
    </div>
  );
}

function Why(): ReactNode {
  const { me, why: page } = Route.useRouteContext();
  const { org, repo } = Route.useParams();
  return (
    <Page>
      <RepoHeader
        org={org}
        repo={repo}
        current="changes"
        public={page.public}
        visitor={me === null}
      />
      <div className="bar">
        <div className="flex flex-wrap items-baseline gap-x-2.5">
          <h1>{`Version ${page.version}`}</h1>
          <span className="text-muted">why it changed</span>
        </div>
        <span className="flex-1" />
        <VersionViews
          org={org}
          repo={repo}
          version={page.version}
          current="why"
        />
        <Link
          to="/$org/$repo/tree/$"
          params={{ org, repo, _splat: '' }}
          search={{ at: page.version }}
          className="lnk"
        >
          Files at this version
        </Link>
      </div>
      {/* The whys are the page, so they take the wide column; the two
          records that back them stand beside it, and under it on a narrow
          screen. */}
      <div className="scroller">
        <div className="grid items-start gap-2 lg:grid-cols-[minmax(0,46rem)_20rem]">
          {/* One list per repository, version and count of operations, so
              another page, or fresh page data after the viewer's grant
              changed, starts its own list. */}
          <Operations
            key={`${org}/${repo}/${page.version}/${page.total}`}
            org={org}
            repo={repo}
            page={page}
          />
          <div className="stack">
            <RecordedBy recorded={page.recorded} version={page.version} />
            <SignedByOwner source={page.source} version={page.version} />
          </div>
        </div>
      </div>
    </Page>
  );
}

// Operations on paths the viewer may not read never leave the tenant
// object, so neither they nor their signatures are shown.
const HIDDEN: Shown = {
  state: 'omitted',
  record: 'operation',
  id: null,
  signer: null,
  verifier: null,
};

const plural = (n: number, one: string, many: string): string =>
  `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

// The operations with a why, a page at a time: the page data brings the
// first, and "Show more" reads the next from the why route. A page that
// fails to load says so and offers to try again, and what was shown stays.
// An answer that counts another total means the viewer's grant changed
// since the list began, so the offsets no longer line up: the page data is
// loaded again and the list starts over.
function Operations(props: {
  readonly org: string;
  readonly repo: string;
  readonly page: Page;
}): ReactNode {
  const { org, repo, page } = props;
  const router = useRouter();
  const [more, setMore] = useState<WhyOperation[]>([]);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const shown = [...page.operations, ...more];
  const left = page.total - shown.length;

  async function showMore(): Promise<void> {
    setLoading(true);
    setFailed(false);
    try {
      const res = await fetch(
        `/api/why/${org}/${repo}/${page.version}?from=${shown.length}`
      );
      if (!res.ok) throw new Error(`the why route answered ${res.status}`);
      const next = await res.json<{
        operations: WhyOperation[];
        total: number;
      }>();
      if (next.total !== page.total) {
        await router.invalidate();
        return;
      }
      setMore((before) => [...before, ...next.operations]);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }

  return (
    <section data-testid="why" className="panel overflow-hidden">
      {/* The bar over the page already says what this is. */}
      <h2 className="sr-only">Why</h2>
      {page.total === 0 ? (
        <p className="px-5 py-4" data-testid="why-empty">
          {page.unexplained + page.hidden === 0
            ? 'This version added no operations, so nobody signed a why for it.'
            : 'Nobody signed a why for this version.'}
        </p>
      ) : (
        <div className="divide-rule divide-y">
          {shown.map((op) => (
            <Operation
              key={op.id}
              org={org}
              repo={repo}
              version={page.version}
              op={op}
            />
          ))}
        </div>
      )}
      <div className="text-muted border-rule space-y-1 border-t px-5 py-3 text-[13px] empty:hidden">
        {page.unexplained > 0 && (
          <p data-testid="unexplained">
            {`${plural(page.unexplained, 'other operation', 'other operations')} in this version ${page.unexplained === 1 ? 'carries' : 'carry'} no why.`}
          </p>
        )}
        {page.hidden > 0 && (
          <p className="flex items-baseline gap-2">
            <TrustMark v={HIDDEN} of="the operations you cannot read" />
            <span data-testid="why-hidden">
              {`${plural(page.hidden, 'operation', 'operations')} on paths you cannot read ${page.hidden === 1 ? 'is' : 'are'} hidden.`}
            </span>
          </p>
        )}
      </div>
      {left > 0 && (
        <div className="border-rule flex items-center gap-3 border-t px-5 py-3">
          <button
            type="button"
            className="btn btn-quiet btn-sm"
            disabled={loading}
            onClick={() => void showMore()}
            data-testid="why-more"
          >
            {failed
              ? 'Try again'
              : `Show more (${left.toLocaleString('en-US')} left)`}
          </button>
          {loading && <Spinner />}
          {failed && (
            <span className="text-refuse" role="alert">
              The next operations could not be read.
            </span>
          )}
        </div>
      )}
    </section>
  );
}

function Operation(props: {
  readonly org: string;
  readonly repo: string;
  readonly version: number;
  readonly op: WhyOperation;
}): ReactNode {
  const { org, repo, version, op } = props;
  const signed: Shown = {
    state: op.status,
    record: 'operation',
    id: op.id,
    signer: <Key k={op.author} />,
    verifier: CHECKED_BY.server,
  };
  return (
    <article className="px-5 py-4" data-testid="operation" data-path={op.path}>
      {/* The path names the operation, with when it was made at the far
          end of its line; who wrote it is the small print under it. */}
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
        <span className="min-w-0 flex-1 font-mono text-[13px] font-medium wrap-anywhere">
          {op.removed ? (
            <span>{op.path}</span>
          ) : (
            <Link
              to="/$org/$repo/tree/$"
              params={{ org, repo, _splat: op.path }}
              search={{ at: version }}
              className="hover:underline"
            >
              {op.path}
            </Link>
          )}
        </span>
        <span className="text-muted text-[12.5px]">
          <When at={op.at} />
        </span>
      </div>
      {/* The mark sits beside the author, whose signature it is about. */}
      <p className="text-muted mt-0.5 text-[12.5px]" data-testid="author">
        {op.removed ? 'removed by ' : 'written by '}
        <Key k={op.author} />{' '}
        <TrustMark v={signed} of={`the author’s signature on ${op.path}`} />
      </p>
      <Caution v={signed} />
      {op.claims.map((claim, i) => (
        <Claim key={i} claim={claim} path={op.path} />
      ))}
    </article>
  );
}
