import type { ReactNode } from 'react';

const count = (n: number): string => n.toLocaleString('en-US');

function Row(props: {
  readonly label: string;
  readonly value: string;
  readonly tone?: string;
  readonly title?: string;
}): ReactNode {
  return (
    <div
      className="flex items-baseline justify-between px-4 py-2"
      title={props.title}
    >
      <dt className="text-muted">{props.label}</dt>
      <dd className={`tabular-nums ${props.tone ?? ''}`}>{props.value}</dd>
    </div>
  );
}

// How much one version changed, under the change page's tree: the files the
// viewer may read, the lines their patches add and delete, and the lines the
// patches hold in all. `lines` is null for a repository migrated before the
// line counts were stored with each patch; the rows then show a dash, since
// a count of some files would read as the whole change.
export function ChangeStats(props: {
  readonly files: number;
  readonly lines: {
    readonly additions: number;
    readonly deletions: number;
    readonly lines: number;
  } | null;
}): ReactNode {
  const { lines } = props;
  const missing =
    lines === null
      ? 'This repository was migrated before line counts were stored.'
      : undefined;
  const shown = (n: number | undefined): string =>
    n === undefined ? '–' : count(n);
  return (
    <dl
      className="border-rule divide-rule divide-y border-t"
      data-testid="change-stats"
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
