import {
  useWorkerPool,
  type WorkerInitializationRenderOptions,
  WorkerPoolContextProvider,
  type WorkerPoolOptions,
} from '@pierre/diffs/react';
// Vite's worker import: it bundles the worker and default-exports a class
// that starts it. The import rule cannot see through the `?worker` query.
// oxlint-disable-next-line import/default
import HighlightWorker from '@pierre/diffs/worker/worker.js?worker';
import { type ReactNode, useEffect, useState } from 'react';

// Pierre's light and dark themes, for the pool and every Pierre component.
export const THEME = { light: 'pierre-light', dark: 'pierre-dark' } as const;

// Up to four workers, leaving one core for the page itself. One file takes
// one worker; a change's many files spread across them. The pool keeps the
// last four highlighted files and diffs for the session: a highlighted file
// of 100,000 lines costs hundreds of MB, and Pierre's default is 100.
const poolOptions: WorkerPoolOptions = {
  workerFactory: () => new HighlightWorker(),
  totalASTLRUCacheSize: 4,
  poolSize: Math.min(
    4,
    Math.max(1, (globalThis.navigator?.hardwareConcurrency ?? 2) - 1)
  ),
};

const highlighterOptions: WorkerInitializationRenderOptions = {
  theme: THEME,
  preferredHighlighter: 'highlights',
};

// One pool of Pierre's highlight workers, so highlighting a large file or
// change runs off the main thread. The file page and the change page each
// wrap themselves in it, for members and visitors alike, and every Pierre
// component below picks it up from context. Pierre keeps one pool for the
// tab: moving between those two pages keeps it, and it stops once no page
// that needs it is open, so the dashboard and the settings start no Worker.
// Pierre creates the pool only where `window` exists, so server rendering
// passes no pool and starts no Worker.
export function HighlightPool(props: {
  readonly children: ReactNode;
}): ReactNode {
  return (
    <WorkerPoolContextProvider
      poolOptions={poolOptions}
      highlighterOptions={highlighterOptions}
    >
      {props.children}
    </WorkerPoolContextProvider>
  );
}

// Whether a Pierre component may render yet: once the pool has started, or
// failed to (Pierre then highlights on the main thread), or when there is no
// pool. Until the pool starts, a file renders empty, because the pool draws
// its plain-text first pass with the main thread's highlighter, which loads
// as the pool starts. Pierre 1.6.4's Virtualizer anchors an empty file by its
// bottom edge, so when the text then appears it scrolls to the file's last
// line. Waiting costs no highlighting time: the workers that highlight are
// the ones being started.
export function useHighlightPoolReady(): boolean {
  const pool = useWorkerPool();
  const [ready, setReady] = useState(
    () => pool === undefined || pool.isInitialized()
  );
  useEffect(() => {
    if (pool === undefined) return;
    return pool.subscribeToStatChanges((stats) => {
      if (stats.managerState === 'initialized' || stats.workersFailed)
        setReady(true);
    });
  }, [pool]);
  return ready;
}
