import type { ReactNode } from 'react';

// A small ring that turns, for anything the page is waiting on.
export function Spinner(props: { readonly className?: string }): ReactNode {
  return (
    <span
      aria-hidden="true"
      className={`border-rule border-t-ink inline-block size-4 shrink-0 animate-spin rounded-full border-2 [animation-duration:1.2s] ${props.className ?? ''}`}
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
      className={`absolute inset-0 z-10 ${props.veil === true ? 'bg-paper/80 appear-late' : 'bg-paper'}`}
      data-testid={props.testId}
    >
      <Loading late={false}>{props.children}</Loading>
    </div>
  );
}
