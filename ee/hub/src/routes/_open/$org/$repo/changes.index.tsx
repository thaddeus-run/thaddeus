import { createFileRoute, Link } from '@tanstack/react-router';
import { type ReactNode, useEffect, useRef, useState } from 'react';

import { PENDING } from '@/components/loading';
import { RepoHeader } from '@/components/repo-header';
import { Page, Scroller } from '@/components/ui';
import { useHere, When } from '@/components/when';
import { VersionBy } from '@/components/why-records';
import { dayOf, when } from '@/lib/when';
import { getVersionBriefs, getVersions } from '@/server/fns';

// Every version of the repository, newest first, each as one line: which
// version, why it was made, who it is by, how much it changed and when.
export const Route = createFileRoute('/_open/$org/$repo/changes/')({
  head: () => ({ meta: [{ title: 'Changes · ThadHub' }] }),
  loader: ({ params }) =>
    getVersions({ data: { org: params.org, repo: params.repo } }),
  ...PENDING,
  component: Versions,
});

type Loaded = Awaited<ReturnType<typeof getVersions>>;
type Version = Loaded['versions'][number];
type Brief = Loaded['briefs'][number];

// How many versions the page asks about at a time, as the reader reaches
// them. The server reads no more than this in one call (BRIEF_BATCH).
const BATCH = 8;

// The day a line belongs under: Today, Yesterday, then the date. The server
// cannot know the reader's day, so the page it sends says the UTC date, and
// the browser puts the reader's days in once the page runs (`useHere`).
function dayName(at: number, here: boolean): string {
  if (!here) return `${when(at, 'UTC', 'day')} UTC`;
  const day = dayOf(at);
  const now = Date.now();
  if (day === dayOf(now)) return 'Today';
  if (day === dayOf(now - 24 * 60 * 60 * 1000)) return 'Yesterday';
  const date = new Date(at);
  return date.toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'long',
    year:
      date.getFullYear() === new Date(now).getFullYear()
        ? undefined
        : 'numeric',
  });
}

function Versions(): ReactNode {
  const { versions, briefs, public: isPublic } = Route.useLoaderData();
  const { org, repo } = Route.useParams();
  const { me } = Route.useRouteContext();
  const here = useHere();
  // The lines in batches, each with the day to say before a line that is
  // the first of its day.
  const batches: { version: Version; day: string | null }[][] = [];
  let before: string | null = null;
  versions.forEach((version, i) => {
    const day = dayOf(version.at, here ? undefined : 'UTC');
    if (i % BATCH === 0) batches.push([]);
    batches.at(-1)?.push({
      version,
      day: day === before ? null : dayName(version.at, here),
    });
    before = day;
  });
  return (
    <Page>
      <RepoHeader
        org={org}
        repo={repo}
        current="changes"
        public={isPublic}
        visitor={me === null}
      />
      <div className="bar">
        <div className="flex items-baseline gap-x-2.5">
          <h1>Changes</h1>
          <span className="text-muted">
            {`${versions.length} ${versions.length === 1 ? 'version' : 'versions'}`}
          </span>
        </div>
      </div>
      <Scroller>
        <div className="panel overflow-hidden">
          {/* The names of the columns, for the eye. A screen reader gets
              each line as one item of a list, with its own words. */}
          <div className="vers vers-head" aria-hidden="true">
            <span>Version</span>
            <span>Why</span>
            <span>By</span>
            <span className="text-right">Files</span>
            <span className="text-right">Lines</span>
            <span className="text-right">Recorded</span>
          </div>
          <ul>
            {batches.map((lines, i) => (
              <Batch
                key={`${org}/${repo}/${lines[0]?.version.version}`}
                org={org}
                repo={repo}
                lines={lines}
                first={i === 0 ? briefs : undefined}
              />
            ))}
          </ul>
        </div>
      </Scroller>
    </Page>
  );
}

// What the page knows of a batch: nothing yet, what the hub said of each
// version, or that asking failed.
type Known = ReadonlyMap<number, Brief> | 'failed' | null;

const byVersion = (briefs: readonly Brief[]): ReadonlyMap<number, Brief> =>
  new Map(briefs.map((b) => [b.version, b]));

// A few lines of the list. The first batch comes with the page. Any other
// asks the hub about its versions once the reader has scrolled near it, so
// a repository of thousands of versions costs what the reader looks at.
function Batch(props: {
  readonly org: string;
  readonly repo: string;
  readonly lines: readonly { version: Version; day: string | null }[];
  readonly first: readonly Brief[] | undefined;
}): ReactNode {
  const { org, repo, lines } = props;
  const [known, setKnown] = useState<Known>(
    props.first === undefined ? null : byVersion(props.first)
  );
  const start = useRef<HTMLLIElement>(null);
  const waiting = known === null;
  useEffect(() => {
    const el = start.current;
    if (!waiting || el === null) return undefined;
    let live = true;
    const watch = new IntersectionObserver(
      (seen) => {
        if (!seen.some((s) => s.isIntersecting)) return;
        watch.disconnect();
        getVersionBriefs({
          data: { org, repo, versions: lines.map((l) => l.version.version) },
        })
          .then((briefs) => live && setKnown(byVersion(briefs)))
          .catch(() => live && setKnown('failed'));
      },
      { rootMargin: '400px' }
    );
    watch.observe(el);
    return () => {
      live = false;
      watch.disconnect();
    };
  }, [waiting, org, repo, lines]);
  return (
    <>
      {lines.map(({ version: v, day }, i) => (
        <Line
          key={v.version}
          ref={i === 0 ? start : undefined}
          org={org}
          repo={repo}
          version={v}
          day={day}
          brief={
            known === null
              ? 'waiting'
              : known === 'failed'
                ? null
                : (known.get(v.version) ?? null)
          }
        />
      ))}
    </>
  );
}

// One version. The line is a link to what the version changed, and the why
// in it is a link to why. `brief` is what the hub said of the version,
// `waiting` while that is on its way, or null when it could not be read.
function Line(props: {
  readonly ref: React.Ref<HTMLLIElement> | undefined;
  readonly org: string;
  readonly repo: string;
  readonly version: Version;
  readonly day: string | null;
  readonly brief: Brief | 'waiting' | null;
}): ReactNode {
  const { org, repo, brief } = props;
  const version = String(props.version.version);
  return (
    <>
      {props.day !== null && (
        <li className="vers-day" aria-hidden="true">
          {props.day}
        </li>
      )}
      <li ref={props.ref} className="vers vers-line">
        <Link
          to="/$org/$repo/changes/$version"
          params={{ org, repo, version }}
          className="vers-v after:absolute after:inset-0"
          aria-label={`version ${version}`}
        >
          {/* The words are for a reader who cannot see the column's name. */}
          <span className="sr-only">{`version ${version}`}</span>
          <span aria-hidden="true">{version}</span>
        </Link>
        <Link
          to="/$org/$repo/why/$version"
          params={{ org, repo, version }}
          className="vers-why relative z-10 truncate hover:underline"
          title="Why this version changed"
        >
          <span className="sr-only">Why: </span>
          {brief === 'waiting' ? (
            <span className="skeleton inline-block h-3.5 w-3/5 align-middle" />
          ) : brief === null ? (
            <span className="text-muted">
              The records of this version could not be read.
            </span>
          ) : brief.why === null ? (
            <span className="text-muted">
              Nobody signed a why for this version.
            </span>
          ) : (
            <>
              {brief.why.intent}
              {brief.more > 0 && (
                <span className="text-muted">{` and ${brief.more} more`}</span>
              )}
            </>
          )}
        </Link>
        <span className="vers-by">
          {brief === 'waiting' ? (
            <span className="skeleton inline-block h-3.5 w-32 align-middle" />
          ) : (
            brief !== null && <VersionBy brief={brief} />
          )}
        </span>
        <span className="vers-files text-right tabular-nums">
          {brief !== 'waiting' && brief !== null && (
            <span
              title={
                brief.hidden > 0
                  ? `and ${brief.hidden} you may not read`
                  : undefined
              }
            >
              {brief.files}
              <span className="sr-only">
                {brief.files === 1 ? ' file changed' : ' files changed'}
              </span>
            </span>
          )}
        </span>
        <span className="vers-lines text-right tabular-nums">
          {brief !== 'waiting' && brief !== null && brief.lines !== null && (
            <>
              <span className="text-gain">{`+${brief.lines.additions}`}</span>{' '}
              <span className="text-refuse">{`\u2212${brief.lines.deletions}`}</span>
              <span className="sr-only"> lines</span>
            </>
          )}
        </span>
        <span className="vers-when text-muted text-right text-[13px]">
          <When at={props.version.at} part="time" />
        </span>
      </li>
    </>
  );
}
