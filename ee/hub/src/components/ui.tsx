import { type ReactNode, useEffect, useId, useRef, useState } from 'react';

import { IconCheck, IconCopy } from './icons';
import { Spinner } from './loading';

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

// Copies a text to the clipboard and remembers having done so for a moment,
// so a button can say "Copied" and then be itself again.
export function useCopy(text: () => string): readonly [boolean, () => void] {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const back = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(back);
  }, [copied]);
  return [
    copied,
    () => {
      // A browser may refuse, or have no clipboard at all on a page that
      // is not served securely. The button then stays as it is.
      const clipboard = (navigator as Partial<Navigator>).clipboard;
      if (clipboard === undefined) return;
      clipboard.writeText(text()).then(
        () => setCopied(true),
        () => undefined
      );
    },
  ];
}

// A command to run somewhere else, with a button that copies it and says so.
export function Command(props: { readonly children: string }): ReactNode {
  const [copied, copy] = useCopy(() => props.children);
  return (
    <div className="cmd">
      <code>{props.children}</code>
      <button type="button" className="lnk" onClick={copy}>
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

// Asks before something that cannot be taken back, and says what it will
// do. On the page such an action is a small button, since it is not what
// the page is for; here it is the one thing to do, so it is the filled one.
// It is the browser's own modal dialog: the keyboard stays in it, Escape
// closes it, and the focus goes back to the button that opened it.
export function Confirm(props: {
  readonly open: boolean;
  readonly title: string;
  // What the button that goes ahead says, such as "Remove key".
  readonly action: string;
  readonly busy?: boolean;
  // What the hub answered when it refused, shown in the dialog, which then
  // stays open: the reader must not take a refusal for the thing done.
  readonly error?: string | null;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
  readonly children: ReactNode;
}): ReactNode {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  useEffect(() => {
    const el = dialog.current;
    if (el === null) return;
    if (props.open && !el.open) el.showModal();
    if (!props.open && el.open) el.close();
  }, [props.open]);
  return (
    <dialog
      ref={dialog}
      className="dialog"
      aria-labelledby={title}
      // Escape does not close it while the answer is on its way: the
      // reader would not see how that went.
      onCancel={(event) => {
        if (props.busy === true) event.preventDefault();
      }}
      onClose={props.onCancel}
    >
      <h2 id={title} className="text-base font-semibold tracking-tight">
        {props.title}
      </h2>
      <div className="text-muted mt-2 flex flex-col gap-2">
        {props.children}
      </div>
      {props.error !== undefined && props.error !== null && (
        <p className="text-refuse mt-3" role="alert">
          {props.error}
        </p>
      )}
      <div className="mt-5 flex justify-end gap-2">
        <button
          type="button"
          className="btn btn-quiet"
          disabled={props.busy}
          onClick={props.onCancel}
        >
          Cancel
        </button>
        <button
          type="button"
          className="btn btn-danger"
          disabled={props.busy}
          onClick={props.onConfirm}
        >
          {props.busy === true && <Spinner className="size-3.5" />}
          {props.action}
        </button>
      </div>
    </dialog>
  );
}
