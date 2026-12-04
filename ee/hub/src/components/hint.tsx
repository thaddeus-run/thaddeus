import { type ReactNode, useEffect, useRef, useState } from 'react';

/**
 * A "?" beside a name that says what the name stands for, on hover and on
 * focus, so a tap or Tab opens it too. The words sit in attributes, not in
 * the page text: the cell around it still reads as the name alone, and a
 * screen reader hears them as the button's name. The cell it sits in needs
 * `relative`, so the words open under the cell and stay on a narrow screen
 * (`.hint` in styles.css).
 *
 * The words cover the rows under them, so Escape closes them without moving
 * focus, and they stay closed until the pointer and focus have both left
 * the "?" (WCAG 1.4.13).
 */
export function Hint(props: {
  readonly name: string;
  readonly text: string;
}): ReactNode {
  const ref = useRef<HTMLButtonElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const active = hovered || focused;
  // Escape reaches the document wherever focus is, as a hover leaves it.
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setDismissed(true);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [active]);

  // The words open from the cell's left edge, at most 22rem wide. When a
  // long name puts the "?" past them, they move right just enough to sit
  // under it, so the strip above them reaches it, but never past the
  // screen's right gutter. styles.css reads the offset as --hint-left.
  function place(): void {
    const button = ref.current;
    const cell = button?.parentElement;
    if (button === null || cell === null || cell === undefined) return;
    const rem = Number.parseFloat(
      getComputedStyle(document.documentElement).fontSize
    );
    const width = Math.min(22 * rem, window.innerWidth - 3 * rem);
    const cellLeft = cell.getBoundingClientRect().left;
    const end = button.getBoundingClientRect().right - cellLeft + 0.5 * rem;
    const room = window.innerWidth - 1.5 * rem - cellLeft - width;
    const left = Math.max(0, Math.min(end - width, room));
    button.style.setProperty('--hint-left', `${left}px`);
  }

  return (
    <button
      ref={ref}
      type="button"
      className="hint"
      data-hint={props.text}
      data-dismissed={dismissed ? '' : undefined}
      aria-label={`What ${props.name} is: ${props.text}`}
      onMouseEnter={() => {
        place();
        setHovered(true);
      }}
      onMouseLeave={() => {
        setHovered(false);
        if (!focused) setDismissed(false);
      }}
      onFocus={() => {
        place();
        setFocused(true);
      }}
      onBlur={() => {
        setFocused(false);
        if (!hovered) setDismissed(false);
      }}
    />
  );
}
