import type { ReactNode } from 'react';

export function ReleaseLink(): ReactNode {
  return (
    <a
      href="https://thaddeus.run/blog/thaddeus-0-15"
      target="_blank"
      rel="noopener noreferrer"
      className="text-accent inline-flex items-center gap-2 text-[13px] leading-[20px] font-medium underline-offset-2 hover:underline"
    >
      <span className="size-[6px] rounded-full bg-current" />
      <span>
        What&apos;s new in 0.15 <span aria-hidden="true">↗</span>
      </span>
    </a>
  );
}
