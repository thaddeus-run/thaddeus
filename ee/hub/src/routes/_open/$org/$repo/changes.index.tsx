import {
  createFileRoute,
  isRedirect,
  Link,
  useRouter,
} from '@tanstack/react-router';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';

import { PENDING } from '@/components/loading';
import { RepoHeader } from '@/components/repo-header';
import { Page, Scroller } from '@/components/ui';
import { useHere, When } from '@/components/when';
import { VersionBy } from '@/components/why-records';
import { dayOf, stamp } from '@/lib/when';
import { getVersionBriefs, getVersions } from '@/server/fns';

// Every version of the repository, newest first, each as one line: which
// version, why it was made, who it is by, how much it changed and when.
export const Route = createFileRoute('/_open/$org/$repo/changes/')({
  head: () => ({ meta: [{ title: 'Changes · ThadHub' }] }),
  // Read in `beforeLoad` so a second navigation after revocation cannot reuse
  // an in-flight loader authorized under the old grant.
  beforeLoad: async ({ params }) => ({
    versions: await getVersions({
      data: { org: params.org, repo: params.repo },
    }),
  }),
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
  if (!here) return `${stamp(at, 'day')} UTC`;
  const day = dayOf(at);
  const now = Date.now();
  if (day === dayOf(now)) return 'Today';
  // The day before on the calendar, not 24 hours back: a day is 23 or 25
  // hours long when the clocks change.
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (day === dayOf(yesterday.getTime())) return 'Yesterday';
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
  const {
    me,
    versions: { versions, briefs, public: isPublic },
  } = Route.useRouteContext();
  const { org, repo } = Route.useParams();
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

// One request for lines at a time, in the order the reader reached them. A
// fast scroll down a long list then waits its turn, where it would
// otherwise open a request, and a database connection behind it, for every
// batch it passed. The line is shared by every list the reader opens, so a
// request holds its place for HOLD_MS at most: one that never ends, from a
// page the reader has left, must not keep every later batch from asking.
// Whoever asked still gets its answer whenever that comes.
const HOLD_MS = 15_000;
let turn: Promise<void> = Promise.resolve();
function inTurn<T>(job: () => Promise<T>): Promise<T> {
  const mine = turn.then(job);
  const ended = mine.then(
    () => undefined,
    () => undefined
  );
  turn = turn.then(() => {
    let late: ReturnType<typeof setTimeout> | undefined;
    const held = new Promise<void>((pass) => {
      late = setTimeout(pass, HOLD_MS);
    });
    return Promise.race([ended.finally(() => clearTimeout(late)), held]);
  });
  return mine;
}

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
  const router = useRouter();
  // The first batch is what the page's data says now, so a reload of that
  // data shows. Any other batch keeps what it asked for itself.
  const [asking, setKnown] = useState<Known>(null);
  const first = props.first;
  const known = useMemo(
    () => (first === undefined ? asking : byVersion(first)),
    [first, asking]
  );
  const start = useRef<HTMLLIElement>(null);
  const waiting = known === null;
  // The versions as one string: the list is built again on every render,
  // and a new list that says the same must not start the asking over.
  const asked = lines.map((l) => l.version.version).join(',');
  useEffect(() => {
    const el = start.current;
    if (!waiting || el === null) return undefined;
    let live = true;
    const watch = new IntersectionObserver(
      (seen) => {
        if (!seen.some((s) => s.isIntersecting)) return;
        watch.disconnect();
        inTurn(async () =>
          live
            ? getVersionBriefs({
                data: { org, repo, versions: asked.split(',').map(Number) },
              })
            : null
        )
          .then((briefs) => {
            if (live && briefs !== null) setKnown(byVersion(briefs));
          })
          .catch((error: unknown) => {
            if (!live) return;
            // A reader over a limit, or no longer signed in, is sent to the
            // page that says so, as a page's own data would send them.
            if (isRedirect(error)) void router.navigate({ ...error.options });
            else setKnown('failed');
          });
      },
      // The list scrolls inside its pane, so the pane is what a line comes
      // near: asking starts a screen before the reader gets there.
      { root: el.closest('.scroller'), rootMargin: '400px 0px' }
    );
    watch.observe(el);
    return () => {
      live = false;
      watch.disconnect();
    };
  }, [waiting, org, repo, asked, router]);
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
                ? 'failed'
                : (known.get(v.version) ?? null)
          }
        />
      ))}
      {known === 'failed' && (
        <li className="border-rule text-muted flex items-center gap-3 border-t px-4 py-2.5 text-[13px]">
          These lines could not be loaded.
          <button type="button" className="lnk" onClick={() => setKnown(null)}>
            Try again
          </button>
        </li>
      )}
    </>
  );
}

// One version. The line is a link to what the version changed, and the why
// in it is a link to why. `brief` is what the hub said of the version,
// `waiting` while that is on its way, `failed` when asking did not work, or
// null when the hub could not read the version.
function Line(props: {
  readonly ref: React.Ref<HTMLLIElement> | undefined;
  readonly org: string;
  readonly repo: string;
  readonly version: Version;
  readonly day: string | null;
  readonly brief: Brief | 'waiting' | 'failed' | null;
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
          ) : brief === 'failed' ? null : brief === null ? (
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
            brief !== null && brief !== 'failed' && <VersionBy brief={brief} />
          )}
        </span>
        <span className="vers-files text-right tabular-nums">
          {/* Files the reader may not read are in the count of all, never
              by name: "1 of 3". */}
          {brief !== 'waiting' && brief !== 'failed' && brief !== null && (
            <>
              {brief.files}
              {brief.hidden > 0 && (
                <span className="text-muted">{` of ${brief.files + brief.hidden}`}</span>
              )}
              <span className="sr-only">
                {brief.files === 1 ? ' file changed' : ' files changed'}
                {brief.hidden > 0 && `, and ${brief.hidden} you may not read`}
              </span>
            </>
          )}
        </span>
        <span className="vers-lines text-right tabular-nums">
          {brief !== 'waiting' &&
            brief !== 'failed' &&
            brief !== null &&
            brief.lines !== null && (
              <>
                <span className="text-gain">{`+${brief.lines.additions}`}</span>{' '}
                <span className="text-refuse">{`\u2212${brief.lines.deletions}`}</span>
                <span className="sr-only"> lines</span>
              </>
            )}
        </span>
        {/* The eye has the day from the heading over the lines. A screen
            reader does not, so it gets the day with the time. */}
        <span className="vers-when text-muted text-right text-[13px]">
          <span className="sr-only">
            <When at={props.version.at} />
          </span>
          <span aria-hidden="true">
            <When at={props.version.at} part="time" />
          </span>
        </span>
      </li>
    </>
  );
}
