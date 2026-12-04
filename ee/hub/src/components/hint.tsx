import type { ReactNode } from 'react';

/**
 * A "?" beside a name that says what the name stands for, on hover and on
 * focus, so a tap or Tab opens it too. The words sit in attributes, not in
 * the page text: the cell around it still reads as the name alone, and a
 * screen reader hears them as the button's name. The cell it sits in needs
 * `relative`, so the words open under the cell and stay on a narrow screen
 * (`.hint` in styles.css).
 */
export function Hint(props: {
  readonly name: string;
  readonly text: string;
}): ReactNode {
  return (
    <button
      type="button"
      className="hint"
      data-hint={props.text}
      aria-label={`What ${props.name} is: ${props.text}`}
    />
  );
}
