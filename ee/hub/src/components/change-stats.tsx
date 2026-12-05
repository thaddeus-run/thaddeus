import { type ReactNode, useEffect, useState } from 'react';

import { Spinner } from '@/components/loading';

interface Lines {
  readonly additions: number;
  readonly deletions: number;
  readonly lines: number;
}

const count = (n: number): string => n.toLocaleString('en-US');

function Row(props: {
  readonly label: string;
  readonly value: ReactNode;
  readonly tone?: string;
  readonly title?: string;
}): ReactNode {
  return (
    <div
      className="flex h-9 items-center justify-between px-4"
      title={props.title}
    >
      <dt className="text-muted">{props.label}</dt>
      <dd className={`tabular-nums ${props.tone ?? ''}`}>{props.value}</dd>
    </div>
  );
}

// The lines of a change, and whether they are still being counted. A change
// whose page data has none was migrated before lines were stored with each
// patch: the hub counts them on request, a bounded slice a call, and stores
// them, so the page asks, each call from where the one before it ended,
// until none is left. Only the first reader of such a change waits. `lines`
// stays null when a call fails or a file could not be counted. Lines the
// page data brings later, as when the router loads it again, take over.
function useLines(
  address: string,
  files: number,
  first: Lines | null
): { readonly lines: Lines | null; readonly counting: boolean } {
  const [state, setState] = useState<{
    readonly lines: Lines | null;
    readonly counting: boolean;
  }>({ lines: null, counting: true });
  useEffect(() => {
    if (first !== null) return;
    const stop = new AbortController();
    const run = async (): Promise<Lines | null> => {
      let last = files;
      for (;;) {
        const res = await fetch(`${address}?from=${files - last}`, {
          method: 'POST',
          signal: stop.signal,
        });
        if (!res.ok) return null;
        const slice = await res.json<{
          readonly lines: Lines | null;
          readonly left: number;
        }>();
        // A slice that reached no further than the one before it would
        // never end.
        const stuck = slice.left >= last || slice.left < 0;
        if (slice.lines !== null || slice.left === 0 || stuck) {
          return slice.lines;
        }
        last = slice.left;
      }
    };
    void run()
      .catch(() => null)
      .then((lines) => {
        if (!stop.signal.aborted) setState({ lines, counting: false });
      });
    return () => stop.abort();
  }, [address, files, first]);
  return first === null ? state : { lines: first, counting: false };
}

// How much one version changed, under the change page's tree: the files the
// viewer may read, the lines their patches add and delete, and the lines the
// patches hold in all. While the lines are counted the three rows turn a
// spinner. When they cannot be counted the rows show a dash, since a count
// of some files would read as the whole change.
export function ChangeStats(props: {
  readonly org: string;
  readonly repo: string;
  readonly version: number;
  readonly files: number;
  readonly lines: Lines | null;
}): ReactNode {
  const { lines, counting } = useLines(
    `/api/changes/${props.org}/${props.repo}/${props.version}`,
    props.files,
    props.lines
  );
  const missing = counting
    ? 'Counting the lines of this change'
    : lines === null
      ? 'The lines of this change could not be counted.'
      : undefined;
  const shown = (n: number | undefined): ReactNode =>
    n !== undefined ? (
      count(n)
    ) : counting ? (
      <Spinner className="size-3" />
    ) : (
      '–'
    );
  return (
    <dl
      className="border-rule divide-rule divide-y border-t text-[13px]"
      data-testid="change-stats"
      data-counting={counting ? '' : undefined}
    >
      <Row label="Files" value={count(props.files)} />
      <Row
        label="Additions"
        value={shown(lines?.additions)}
        tone={lines === null ? 'text-muted' : 'text-gain'}
        title={missing}
      />
      <Row
        label="Deletions"
        value={shown(lines?.deletions)}
        tone={lines === null ? 'text-muted' : 'text-refuse'}
        title={missing}
      />
      <Row
        label="Lines"
        value={shown(lines?.lines)}
        tone={lines === null ? 'text-muted' : ''}
        title={
          missing ??
          'The lines of every patch in this change, with the context around each edit'
        }
      />
    </dl>
  );
}
