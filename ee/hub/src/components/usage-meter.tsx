import type { ReactNode } from 'react';

import { duration, shortBytes } from '@/lib/bytes';

/** The UTC day a count started, as 2026-12-04. */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * The whole percent of a limit still left, rounded down so a page never
 * shows more room than there is: 0 at or past the limit, 100 at none used.
 */
export function percentLeft(used: number, limit: number): number {
  if (limit <= 0) return 0;
  return Math.min(100, Math.max(0, Math.floor(((limit - used) / limit) * 100)));
}

/**
 * One usage limit as a row, after the layout the owner supplied: its name,
 * a large "N% left", a bar whose filled part is what is left, and for a
 * transfer limit a chip beside the name with what comes back at the next
 * 00:00 UTC. The chip is left out when nothing leaves that night. The bar
 * is a `meter` with its numbers in words, so it reads without colour and
 * to a screen reader; `data-used` and `data-limit` hold the exact bytes.
 */
export function Meter(props: {
  readonly name: string;
  readonly used: number;
  readonly limit: number;
  readonly back?: { readonly bytes: number; readonly seconds: number };
}): ReactNode {
  const { name, used, limit, back } = props;
  const left = percentLeft(used, limit);
  const amounts = `${shortBytes(used)} of ${shortBytes(limit)} used`;
  const chip =
    back !== undefined && back.bytes > 0
      ? `${shortBytes(back.bytes)} back in ${duration(back.seconds)}`
      : null;
  return (
    <div className="panel flex flex-col gap-2 px-5 py-4">
      <div className="flex min-h-6 items-center gap-3">
        <h2 className="text-[15px] font-semibold tracking-tight">{name}</h2>
        <span className="flex-1" />
        {chip !== null && <span className="tag">{chip}</span>}
      </div>
      <p className="flex items-baseline gap-1.5">
        <span className="text-3xl leading-tight font-semibold tracking-tight tabular-nums">{`${left}%`}</span>
        <span className="text-muted">left</span>
      </p>
      <div className="flex min-w-0 flex-col gap-2">
        <div
          role="meter"
          aria-label={name}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={left}
          aria-valuetext={`${left}% left, ${amounts}${chip === null ? '' : `, ${chip}`}`}
          data-used={used}
          data-limit={limit}
          // The used part is hatched (.meter-track), so it differs from what
          // is left by more than colour.
          className="meter-track"
        >
          <div
            className={`meter-fill ${left <= 10 ? 'bg-refuse' : 'bg-accent'}`}
            style={{ width: `${left}%` }}
          />
        </div>
        <p className="text-muted text-[13px]">{amounts}</p>
      </div>
    </div>
  );
}

/**
 * The columns every usage table shares: a name, then two numbers of one
 * fixed width each, so the numbers of all the tables on a page line up.
 * The table needs `table-fixed`, or the browser sizes columns by content.
 */
export function UsageColumns(): ReactNode {
  return (
    <colgroup>
      <col />
      <col className="w-30 sm:w-36" />
      <col className="w-30 sm:w-36" />
    </colgroup>
  );
}

/**
 * A table cell with a byte amount, rounded, and the exact count as its
 * title.
 */
export function BytesCell(props: { readonly bytes: number }): ReactNode {
  return (
    <td
      className="text-right whitespace-nowrap tabular-nums"
      title={`${props.bytes} bytes`}
    >
      {shortBytes(props.bytes)}
    </td>
  );
}
