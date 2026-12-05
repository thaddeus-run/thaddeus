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
 * transfer limit a chip at the bar's end with what comes back at the next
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
    <div className="border-rule bg-surface flex flex-col gap-3 border px-5 py-4 sm:flex-row sm:items-center sm:gap-8">
      <div className="shrink-0 sm:w-48">
        <h2>{name}</h2>
        <p className="flex items-baseline gap-2">
          <span className="text-4xl leading-tight">{`${left}%`}</span>
          <span className="text-muted">left</span>
        </p>
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div
          role="meter"
          aria-label={name}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={left}
          aria-valuetext={`${left}% left, ${amounts}${chip === null ? '' : `, ${chip}`}`}
          data-used={used}
          data-limit={limit}
          className="border-rule relative h-9 border"
          // The used part is hatched, so it differs from what is left by
          // more than colour.
          style={{
            backgroundImage:
              'repeating-linear-gradient(135deg, var(--rule) 0 1px, transparent 1px 6px)',
          }}
        >
          <div
            className={`h-full ${left <= 10 ? 'bg-refuse' : 'bg-accent'}`}
            style={{ width: `${left}%` }}
          />
          {chip !== null && (
            <span className="border-rule bg-paper absolute top-1/2 right-1.5 -translate-y-1/2 border px-2 py-0.5 text-xs whitespace-nowrap">
              {chip}
            </span>
          )}
        </div>
        <p className="text-muted text-xs">{amounts}</p>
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
      className="py-2 pl-3 text-right whitespace-nowrap"
      title={`${props.bytes} bytes`}
    >
      {shortBytes(props.bytes)}
    </td>
  );
}
