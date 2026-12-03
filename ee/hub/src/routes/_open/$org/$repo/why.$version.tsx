import {
  createFileRoute,
  type ErrorComponentProps,
  Link,
  useRouter,
} from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';

import { Loading, Spinner } from '@/components/loading';
import { RepoHeader } from '@/components/repo-header';
import { getWhy } from '@/server/fns';
import type { KeyName, Trust, WhyClaim, WhyOperation } from '@/server/why';

// Why one version changed. ThadHub's record says who asked for the version;
// the owner's record from the keyless server stands behind a version that
// moved in; and each operation the version added may carry signed "why"
// claims by the people and agents who made it. Every signature is checked
// by the hub before the page shows it, and one that does not check out is
// shown marked unverified rather than left out. ThadHub's record is never
// shown as the requester's signature (ADR 0006).
export const Route = createFileRoute('/_open/$org/$repo/why/$version')({
  head: () => ({ meta: [{ title: 'Why · ThadHub' }] }),
  loader: ({ params }) =>
    getWhy({
      data: { org: params.org, repo: params.repo, version: params.version },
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
    <div className="h-[calc(100vh-49px)]" data-testid="why-loading">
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
    <main className="mx-auto max-w-3xl px-6 py-16" data-testid="why-failed">
      <h1 className="mb-2">{`Why version ${version} changed`}</h1>
      <p className="text-refuse mb-4" role="alert">
        The records of this version could not be read.
      </p>
      <button
        type="button"
        className="border-rule hover:border-ink border px-3 py-1"
        onClick={() => {
          props.reset();
          void router.invalidate();
        }}
      >
        Try again
      </button>
    </main>
  );
}

function Why(): ReactNode {
  const page = Route.useLoaderData();
  const { org, repo } = Route.useParams();
  const { me } = Route.useRouteContext();
  return (
    <div>
      <RepoHeader
        org={org}
        repo={repo}
        current="changes"
        public={page.public}
        visitor={me === null}
      />
      <div className="border-rule flex items-baseline gap-4 border-b px-6 py-2">
        <span>{`Version ${page.version}`}</span>
        <Link
          to="/$org/$repo/changes/$version"
          params={{ org, repo, version: String(page.version) }}
          className="text-muted hover:text-ink"
        >
          Changes in this version
        </Link>
        <Link
          to="/$org/$repo/tree/$"
          params={{ org, repo, _splat: '' }}
          search={{ at: page.version }}
          className="text-muted hover:text-ink"
        >
          Files at this version
        </Link>
      </div>
      <main className="mx-auto max-w-3xl space-y-10 px-6 py-8">
        <RecordedBy page={page} />
        <SignedByOwner page={page} />
        {/* One list per repository, version and count of operations, so
            another page, or fresh page data after the viewer's grant
            changed, starts its own list. */}
        <Operations
          key={`${org}/${repo}/${page.version}/${page.total}`}
          org={org}
          repo={repo}
          page={page}
        />
      </main>
    </div>
  );
}

const SECTION_TITLE = 'mb-3 flex items-baseline gap-3';

// [verified] or [unverified], with what the mark means on hover.
function Mark(props: {
  readonly status: Trust;
  readonly of: string;
}): ReactNode {
  return props.status === 'verified' ? (
    <span
      className="text-accent"
      data-trust="verified"
      title={`The ${props.of} checks out against the record it signs.`}
    >
      [verified]
    </span>
  ) : (
    <span
      className="text-refuse"
      data-trust="unverified"
      title={`The ${props.of} does not check out against the record it signs.`}
    >
      [unverified]
    </span>
  );
}

// A did:key cut to its start and end, the whole of it on hover.
function shortDid(did: string): string {
  return did.length > 24 ? `${did.slice(0, 14)}…${did.slice(-6)}` : did;
}

// What the hub knows a key as, then the key itself.
function keyLabel(k: KeyName): string {
  if (k.name !== null) {
    if (k.role === 'web') return `${k.name}, web session`;
    if (k.role === 'machine') return `${k.name}, machine ${k.machine ?? ''}`;
    return k.name;
  }
  switch (k.role) {
    case 'web':
      return 'a member’s web session';
    case 'machine':
      return 'a member’s linked machine';
    case 'public':
      return 'the public reader';
    default:
      return 'a key ThadHub does not know';
  }
}

function Key(props: { readonly k: KeyName }): ReactNode {
  return (
    <span title={props.k.did} data-did={props.k.did}>
      {keyLabel(props.k)}{' '}
      <span className="text-muted">{shortDid(props.k.did)}</span>
    </span>
  );
}

function RecordedBy(props: { readonly page: Page }): ReactNode {
  const { recorded, version } = props.page;
  return (
    <section data-testid="recorded">
      <h2 className={SECTION_TITLE}>
        <span>Recorded by ThadHub</span>
        <span
          className="text-accent"
          data-trust="verified"
          title="ThadHub checks its own signature on this record before it reads it, and refuses a record whose signature does not hold."
        >
          [verified]
        </span>
      </h2>
      <p className="text-muted mb-4">
        {`ThadHub signed this record when it made version ${version} the newest version of main. It names who asked for it. It is not their signature.`}
      </p>
      <dl className="grid grid-cols-[9rem_1fr] gap-y-2">
        <dt className="text-muted">Requested by</dt>
        <dd data-testid="requested-by">
          <Key k={recorded.requestedBy} />
          <span className="text-muted">{` · ${recorded.kind}`}</span>
        </dd>
        {recorded.onBehalfOf !== null && (
          <>
            <dt className="text-muted">On behalf of</dt>
            <dd>
              <Key k={recorded.onBehalfOf} />
            </dd>
          </>
        )}
        <dt className="text-muted">Signed by</dt>
        <dd data-testid="signed-by">
          {recorded.signedBy.length === 0 ? (
            <span>Nobody. No person or agent signed this version.</span>
          ) : (
            <ul>
              {recorded.signedBy.map((k) => (
                <li key={k.did}>
                  <Mark status="verified" of="actor’s signature" />{' '}
                  <Key k={k} />
                </li>
              ))}
            </ul>
          )}
        </dd>
        <dt className="text-muted">Recorded</dt>
        <dd>{new Date(recorded.at).toLocaleString()}</dd>
        <dt className="text-muted">Record</dt>
        <dd className="text-muted" title={recorded.id}>
          {recorded.id.slice(0, 16)}
        </dd>
      </dl>
    </section>
  );
}

function SignedByOwner(props: { readonly page: Page }): ReactNode {
  const { source, version } = props.page;
  if (source === null) {
    return (
      <section data-testid="source">
        <h2 className={SECTION_TITLE}>Signed by the owner</h2>
        <p className="text-muted">
          ThadHub recorded this version after the repository moved in. No
          owner-signed record stands behind it.
        </p>
      </section>
    );
  }
  return (
    <section data-testid="source">
      <h2 className={SECTION_TITLE}>
        <span>Signed by the owner</span>
        <Mark status={source.status} of="owner’s signature" />
      </h2>
      <p className="text-muted mb-4">
        {`The record of version ${version} on the server the repository moved in from, signed by its owner.`}
      </p>
      {source.status === 'unverified' && (
        <p className="text-refuse mb-4" role="alert">
          The owner’s signature on this record does not check out.
        </p>
      )}
      <dl className="grid grid-cols-[9rem_1fr] gap-y-2">
        <dt className="text-muted">Owner</dt>
        <dd>
          <Key k={source.owner} />
        </dd>
        <dt className="text-muted">Record</dt>
        <dd className="text-muted" title={source.id}>
          {source.id.slice(0, 16)}
        </dd>
      </dl>
    </section>
  );
}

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
    <section data-testid="why">
      <h2 className={SECTION_TITLE}>Why</h2>
      {page.total === 0 ? (
        <p data-testid="why-empty">
          {page.unexplained + page.hidden === 0
            ? 'This version added no operations, so nobody signed a why for it.'
            : 'Nobody signed a why for this version.'}
        </p>
      ) : (
        <div className="divide-rule border-rule divide-y border-y">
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
      <div className="text-muted mt-4 space-y-1">
        {page.unexplained > 0 && (
          <p data-testid="unexplained">
            {`${plural(page.unexplained, 'other operation', 'other operations')} in this version ${page.unexplained === 1 ? 'carries' : 'carry'} no why.`}
          </p>
        )}
        {page.hidden > 0 && (
          <p data-testid="why-hidden">
            {`${plural(page.hidden, 'operation', 'operations')} on paths you cannot read ${page.hidden === 1 ? 'is' : 'are'} hidden.`}
          </p>
        )}
      </div>
      {left > 0 && (
        <div className="mt-4 flex items-center gap-3">
          <button
            type="button"
            className="border-rule hover:border-ink border px-3 py-1 disabled:opacity-50"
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
  return (
    <article className="py-4" data-testid="operation" data-path={op.path}>
      <div>
        {op.removed ? (
          <span>{op.path}</span>
        ) : (
          <Link
            to="/$org/$repo/tree/$"
            params={{ org, repo, _splat: op.path }}
            search={{ at: version }}
            className="text-accent hover:underline"
          >
            {op.path}
          </Link>
        )}
      </div>
      {/* The mark sits beside the author, whose signature it is about. */}
      <p className="text-muted" data-testid="author">
        {op.removed ? 'removed by ' : 'written by '}
        <Key k={op.author} />{' '}
        <Mark status={op.status} of="author’s signature" />
        {` · ${new Date(op.at).toLocaleString()}`}
      </p>
      {op.claims.map((claim, i) => (
        <Claim key={i} claim={claim} />
      ))}
    </article>
  );
}

function Claim(props: { readonly claim: WhyClaim }): ReactNode {
  const { claim } = props;
  const verified = claim.status === 'verified';
  return (
    <div
      className={`mt-3 border-l-2 pl-3 ${verified ? 'border-accent' : 'border-refuse'}`}
      data-testid="claim"
      data-trust={claim.status}
    >
      <div className="text-muted flex flex-wrap items-baseline gap-x-2">
        <Mark status={claim.status} of="signature on this why" />
        <span>{claim.actorKind}</span>
        <Key k={claim.actor} />
      </div>
      <p className="mt-1" data-testid="intent">
        {claim.intent}
      </p>
      {claim.reasoning !== null && (
        <p className="text-muted mt-1">{claim.reasoning}</p>
      )}
      {claim.task !== null && (
        <p className="text-muted mt-1">{`task ${claim.task}`}</p>
      )}
      {claim.prompt && (
        <p className="text-muted mt-1">
          A prompt is bound to this why. ThadHub does not show prompts.
        </p>
      )}
      {!verified && (
        <p className="text-refuse mt-1" role="alert">
          This signature does not check out. Nobody vouches for the text above.
        </p>
      )}
    </div>
  );
}
