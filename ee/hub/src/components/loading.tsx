import type { ReactNode } from 'react';

// A small ring that turns, for anything the page is waiting on.
export function Spinner(props: { readonly className?: string }): ReactNode {
  return (
    <span
      aria-hidden="true"
      className={`border-rule-strong border-t-accent inline-block size-4 shrink-0 animate-spin rounded-full border-2 [animation-duration:0.9s] ${props.className ?? ''}`}
    />
  );
}

// A spinner with what is loading beside it, in the middle of whatever holds
// it. It stays unseen for a moment (`appear-late`), so something that loads
// at once never flashes it; `late={false}` shows it from its first frame.
export function Loading(props: {
  readonly children: ReactNode;
  readonly late?: boolean;
}): ReactNode {
  return (
    <p
      role="status"
      className={`text-muted flex h-full items-center justify-center gap-3 p-6 ${props.late === false ? '' : 'appear-late'}`}
    >
      <Spinner />
      <span>{props.children}</span>
    </p>
  );
}

// `Loading` over everything else in the nearest positioned element, which
// it hides until the page takes it away. With `veil` what is under it shows
// through, dimmed, as when a pane keeps its old content while the next
// loads, and the veil comes a moment late, so a fast load never flashes it.
// Without it the spinner shows at once: a cover that takes over from
// another one like it, as the change page's does from the router's, then
// shows no gap between the two.
export function LoadingCover(props: {
  readonly children: ReactNode;
  readonly veil?: boolean;
  readonly testId?: string;
}): ReactNode {
  return (
    <div
      className={`absolute inset-0 z-10 rounded-xl ${props.veil === true ? 'bg-surface/80 appear-late' : 'bg-paper'}`}
      data-testid={props.testId}
    >
      <Loading late={false}>{props.children}</Loading>
    </div>
  );
}

// The shape of a page that is on its way: a bar and a panel of rows, where
// the real ones will be. The router shows it when a page's data takes longer
// than a moment (`PENDING`, below), so the frame stays and only the page
// waits.
export function PagePending(): ReactNode {
  return (
    <div
      className="appear-late flex min-h-0 flex-1 flex-col gap-2"
      role="status"
      aria-label="Loading the page"
    >
      <div className="bar">
        <span className="skeleton h-4 w-40" />
      </div>
      <div className="panel flex flex-col gap-5 p-4">
        {[72, 56, 64, 40].map((width) => (
          <div key={width} className="flex items-center gap-3">
            <span className="skeleton size-8 rounded-lg" />
            <span className="skeleton h-3.5" style={{ width: `${width}%` }} />
          </div>
        ))}
      </div>
    </div>
  );
}

// What a page with a loader shows while its data is on the way: its shape
// (PagePending), once the wait is longer than a moment and then for long
// enough not to flash. A route spreads this into its options. The file page
// does not: it keeps the file it shows and says what is coming over it.
export const PENDING = {
  pendingComponent: PagePending,
  pendingMs: 250,
  pendingMinMs: 300,
} as const;
