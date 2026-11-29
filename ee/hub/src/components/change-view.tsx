import { MultiFileDiff, Virtualizer } from '@pierre/diffs/react';
import { type ReactNode, useEffect, useState } from 'react';

import { THEME } from './file-view';

export interface ChangedText {
  readonly path: string;
  readonly kind: 'added' | 'deleted' | 'modified';
  readonly before: string | null;
  readonly after: string | null;
  readonly binary: boolean;
}

const LAYOUT_KEY = 'thadhub-diff-layout';

function storedLayout(): 'split' | 'unified' {
  try {
    return localStorage.getItem(LAYOUT_KEY) === 'unified' ? 'unified' : 'split';
  } catch {
    return 'split';
  }
}

// Every changed file's diff, highlighted by Highlights and virtualized, in a
// split or stacked layout the viewer picks once.
export function ChangeView(props: {
  readonly files: readonly ChangedText[];
  readonly onLayout?: (layout: 'split' | 'unified') => void;
}): ReactNode {
  const [layout, setLayout] = useState<'split' | 'unified'>('split');
  useEffect(() => setLayout(storedLayout()), []);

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
            ) : (
              <MultiFileDiff
                oldFile={{ name: f.path, contents: f.before ?? '' }}
                newFile={{ name: f.path, contents: f.after ?? '' }}
                options={{
                  theme: THEME,
                  preferredHighlighter: 'highlights',
                  diffStyle: layout,
                  overflow: 'scroll',
                }}
              />
            )}
          </section>
        ))}
      </Virtualizer>
    </div>
  );
}
