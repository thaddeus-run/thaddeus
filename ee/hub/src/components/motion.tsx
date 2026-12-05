import { domMax, LazyMotion, MotionConfig } from 'motion/react';
import type { ReactNode } from 'react';

export { AnimatePresence, m } from 'motion/react';

// How a thing that moves from one place to another travels: quick, and
// settling without a bounce.
export const GLIDE = { type: 'spring', stiffness: 520, damping: 44 } as const;

// The hub's small animations, from Motion (motion.dev). Pages use `m.span`
// and the like under this root; it loads the layout feature once, which is
// what lets the panel behind the current place glide from one link to the
// next. Anyone who asked their system for less motion gets none of it.
export function MotionRoot(props: { readonly children: ReactNode }): ReactNode {
  return (
    <LazyMotion features={domMax} strict>
      <MotionConfig reducedMotion="user">{props.children}</MotionConfig>
    </LazyMotion>
  );
}
