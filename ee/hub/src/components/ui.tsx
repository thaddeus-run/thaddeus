import { type ReactNode, useEffect, useState } from 'react';

import { IconCheck, IconCopy } from './icons';

// A page under the frame: what it holds, top to bottom, with the gap the
// panels keep between them. The last thing in it takes the room that is
// left, so a page fills the window and its panes scroll, not the window.
// `narrow` keeps a page of lists or forms to one readable column.
export function Page(props: {
  readonly children: ReactNode;
  readonly narrow?: boolean;
}): ReactNode {
  return (
    <div
      className={`flex min-h-0 flex-1 flex-col gap-2 ${props.narrow === true ? 'max-w-[54rem]' : ''}`}
    >
      {props.children}
    </div>
  );
}

// The part of a page that scrolls, as a column of panels.
export function Scroller(props: { readonly children: ReactNode }): ReactNode {
  return (
    <div className="scroller">
      <div className="stack">{props.children}</div>
    </div>
  );
}

// A command to run somewhere else, with a button that copies it and says so.
export function Command(props: { readonly children: string }): ReactNode {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const back = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(back);
  }, [copied]);
  return (
    <div className="cmd">
      <code>{props.children}</code>
      <button
        type="button"
        className="lnk"
        onClick={() => {
          void navigator.clipboard
            .writeText(props.children)
            .then(() => setCopied(true));
        }}
      >
        {copied ? <IconCheck /> : <IconCopy />}
        <span aria-live="polite">{copied ? 'Copied' : 'Copy'}</span>
      </button>
    </div>
  );
}

// A panel that says there is nothing here yet and what to do about it.
export function Empty(props: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly children?: ReactNode;
}): ReactNode {
  return (
    <div className="panel flex flex-col items-start gap-3 p-6">
      <span className="text-accent">{props.icon}</span>
      <div>
        <h2 className="font-semibold">{props.title}</h2>
        {props.children !== undefined && (
          <div className="text-muted mt-1 max-w-prose">{props.children}</div>
        )}
      </div>
    </div>
  );
}
