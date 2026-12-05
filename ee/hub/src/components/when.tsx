import { type ReactNode, useSyncExternalStore } from 'react';

import { stamp, when } from '@/lib/when';

// Nothing to listen to: the answer only differs between the server and the
// browser.
const never = (): (() => void) => () => {};

// Whether the page runs in the reader's browser yet. The server does not
// know the reader's time zone or language, so anything that depends on them
// is said in UTC in the page the server sends, and the browser puts the
// reader's in once the page runs. Rendering the reader's time straight away
// would make the first render differ from what the server sent, which React
// answers by throwing the page away and building it again.
export function useHere(): boolean {
  return useSyncExternalStore(
    never,
    () => true,
    () => false
  );
}

// A moment, in the reader's own time and language (see `useHere`). `part`
// shows only its time. A moment that is no date, as a malformed stored
// record can hold, says so and does not stop the page.
export function When(props: {
  readonly at: string | number | Date;
  readonly part?: 'time';
}): ReactNode {
  const here = useHere();
  const at = new Date(props.at);
  if (Number.isNaN(at.getTime())) return <span>at an unreadable time</span>;
  const part = props.part ?? 'both';
  return (
    <time dateTime={at.toISOString()} className="whitespace-nowrap">
      {here ? when(at, part) : stamp(at, part)}
    </time>
  );
}
