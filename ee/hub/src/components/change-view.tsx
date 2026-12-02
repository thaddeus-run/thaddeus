import { PatchDiff, Virtualizer } from '@pierre/diffs/react';
import { type ReactNode, useEffect, useState } from 'react';

import { THEME, useHighlightPoolReady } from './worker-pool';

/**
 * One line of a change part: a file's patch in git's format, or null for a
 * binary file and, on a version without stored patches, for a file past
 * the part's read budget.
 */
export interface ChangedFile {
  readonly path: string;
  readonly kind: 'added' | 'deleted' | 'modified';
  readonly binary: boolean;
  readonly patch: string | null;
}

const LAYOUT_KEY = 'thadhub-diff-layout';

function storedLayout(): 'split' | 'unified' {
  try {
    return localStorage.getItem(LAYOUT_KEY) === 'unified' ? 'unified' : 'split';
  } catch {
    return 'split';
  }
}

// A patch longer than this many characters.
const LARGE_PATCH_CHARS = 20_000;

// Every loaded file's patch, highlighted by Highlights in the app's worker
// pool and virtualized, in a split or stacked layout the viewer picks once.
// The diffs render once the pool has started (useHighlightPoolReady).
export function ChangeView(props: {
  readonly files: readonly ChangedFile[];
  readonly onLayout?: (layout: 'split' | 'unified') => void;
}): ReactNode {
  const [layout, setLayout] = useState<'split' | 'unified'>('split');
  useEffect(() => setLayout(storedLayout()), []);
  const poolReady = useHighlightPoolReady();

  function choose(next: 'split' | 'unified'): void {
    setLayout(next);
    try {
      localStorage.setItem(LAYOUT_KEY, next);
    } catch {
      // A browser without storage keeps the choice for this page only.
    }
  }

  return (
    <div className="flex h-full flex-col">
      <div className="border-rule flex gap-3 border-b px-4 py-2">
        <button
          type="button"
          onClick={() => choose('split')}
          className={layout === 'split' ? 'text-ink' : 'text-muted'}
        >
          Split
        </button>
        <button
          type="button"
          onClick={() => choose('unified')}
          className={layout === 'unified' ? 'text-ink' : 'text-muted'}
        >
          Stacked
        </button>
      </div>
      {!poolReady && <p className="text-muted p-6">Loading the diffs</p>}
      {poolReady && (
        <Virtualizer className="flex-1 overflow-auto">
          {props.files.map((f) => (
            <section
              key={f.path}
              id={`diff-${encodeURIComponent(f.path)}`}
              data-path={f.path}
            >
              {f.binary ? (
                <p className="border-rule text-muted border-b px-4 py-3">
                  {f.path}: binary file {f.kind}
                </p>
              ) : f.patch === null ? (
                <p className="border-rule text-muted border-b px-4 py-3">
                  {f.path}: {f.kind}, too large to show on this page
                </p>
              ) : (
                <PatchDiff
                  patch={f.patch}
                  options={{
                    theme: THEME,
                    preferredHighlighter: 'highlights',
                    diffStyle: layout,
                    overflow: 'scroll',
                    // Word-level marks inside changed lines cost most on big
                    // diffs, so a large patch shows whole-line changes only.
                    ...(f.patch.length > LARGE_PATCH_CHARS
                      ? { lineDiffType: 'none' as const }
                      : {}),
                  }}
                />
              )}
            </section>
          ))}
        </Virtualizer>
      )}
    </div>
  );
}
