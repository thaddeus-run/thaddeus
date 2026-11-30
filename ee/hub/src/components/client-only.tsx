import { type ReactNode, useEffect, useState } from 'react';

// Renders its children only in the browser, after hydration. The Pierre
// components highlight and measure in the browser, and a large file should
// never pass through server rendering, so the server sends a placeholder.
export function ClientOnly(props: {
  readonly children: () => ReactNode;
  readonly fallback?: ReactNode;
}): ReactNode {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  return mounted ? props.children() : (props.fallback ?? null);
}
