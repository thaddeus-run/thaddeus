import { processFile } from '@pierre/diffs';
import {
  CodeView,
  type CodeViewHandle,
  type CodeViewItem,
  type CodeViewReactOptions,
  type FileDiffLoadedFiles,
  type FileDiffMetadata,
} from '@pierre/diffs/react';
import {
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';

import {
  type ChangedFile,
  type LoaderStatus,
  PartLoader,
  type PartRange,
} from './change-stream';
import { rawUrl } from './file-view';
import { THEME } from './worker-pool';

type Item = CodeViewItem<undefined>;

/** What the change page's tree asks of the view. */
export interface ChangeViewHandle {
  /** Scrolls to a file's diff, after loading the parts up to it. */
  open(path: string): void;
}

const LAYOUT_KEY = 'thadhub-diff-layout';

function storedLayout(): 'split' | 'unified' {
  try {
    return localStorage.getItem(LAYOUT_KEY) === 'unified' ? 'unified' : 'split';
  } catch {
    return 'split';
  }
}

// A key for a patch's text in the worker pool's cache: its length and two
// 32-bit FNV-1a style hashes of its UTF-16 code units. The pool keeps
// highlighted diffs for the whole session, so the key must change when the
// text does, as after a repository is migrated again; one pass over the
// text costs far less than parsing it.
function textKey(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995);
  }
  return `${text.length.toString(36)}.${(a >>> 0).toString(36)}.${(b >>> 0).toString(36)}`;
}

// A one-line note in a file's place: a binary file, a file too large to
// show, or a patch Pierre could not read.
function noteItem(path: string, note: string): Item {
  return {
    id: path,
    type: 'file',
    file: {
      name: path,
      contents: note,
      lang: 'text',
      cacheKey: `note:${note}`,
    },
  };
}

// What CodeView shows for one line of a part: the file's patch as a partial
// diff, parsed by Pierre, whose context can be expanded through
// loadDiffFiles; or a note. A file too large to show only happens on a
// version migrated without stored patches.
function itemOf(file: ChangedFile, keyBase: string): Item {
  if (file.binary) return noteItem(file.path, `Binary file, ${file.kind}`);
  if (file.patch === null)
    return noteItem(file.path, `Too large to show on this page, ${file.kind}`);
  const fileDiff = processFile(file.patch, {
    cacheKey: `${keyBase}:${file.path}:${textKey(file.patch)}`,
  });
  if (fileDiff === undefined)
    return noteItem(file.path, `Could not show this patch, ${file.kind}`);
  // The patches carry no `new file` or `deleted file` line, so Pierre reads
  // every patch as a change with context left to load. An added or deleted
  // file's patch is already the whole file, so it says so, and Pierre offers
  // no context to expand.
  if (file.kind !== 'modified') {
    fileDiff.type = file.kind === 'added' ? 'new' : 'deleted';
    fileDiff.isPartial = false;
  }
  return { id: file.path, type: 'diff', fileDiff };
}

// Whether the reader is within two screens of the end of what is shown.
function nearEnd(viewer: {
  getHeight(): number;
  getScrollTop(): number;
  getScrollHeight(): number;
}): boolean {
  const height = viewer.getHeight();
  return (
    height > 0 &&
    viewer.getScrollHeight() - (viewer.getScrollTop() + height) < 2 * height
  );
}

// Marks CodeView's scroll container for tests and measurements.
function markScroller(node: HTMLDivElement | null): void {
  node?.setAttribute('data-testid', 'change-scroller');
}

/**
 * A change's diffs in one virtualized CodeView, highlighted in the app's
 * worker pool, in a split or stacked layout the viewer picks once.
 *
 * The parts stream in order (PartLoader): each file is parsed and added as
 * soon as its line arrives, so the first diff shows before its part ends.
 * The next part shows when the reader comes within two screens of the end,
 * and one part past that is always read ahead. Expanding the context around
 * a hunk reads both versions of that one file from the raw route.
 */
export function ChangeView(props: {
  readonly org: string;
  readonly repo: string;
  readonly version: number;
  readonly files: readonly { readonly path: string }[];
  readonly parts: readonly PartRange[];
  readonly ref?: Ref<ChangeViewHandle>;
}): ReactNode {
  const { org, repo, version, files, parts } = props;
  const [layout, setLayout] = useState<'split' | 'unified'>('split');
  useEffect(() => setLayout(storedLayout()), []);
  const [status, setStatus] = useState<LoaderStatus>({
    shown: 0,
    reading: true,
    loading: true,
    failed: null,
  });
  const codeView = useRef<CodeViewHandle<undefined, undefined>>(null);
  const loader = useRef<PartLoader<Item> | null>(null);
  // The file the reader opened from the tree, until it is shown.
  const opening = useRef<string | null>(null);
  const indexOf = useMemo(
    () => new Map(files.map((f, i) => [f.path, i])),
    [files]
  );

  function choose(next: 'split' | 'unified'): void {
    setLayout(next);
    try {
      localStorage.setItem(LAYOUT_KEY, next);
    } catch {
      // A browser without storage keeps the choice for this page only.
    }
  }

  // Scrolls to the opened file once it is shown.
  const scrollToOpened = useCallback(() => {
    const path = opening.current;
    const index = path === null ? undefined : indexOf.get(path);
    const shown = loader.current?.status().shown ?? 0;
    if (path === null || index === undefined || index >= shown) return;
    opening.current = null;
    codeView.current?.scrollTo({ type: 'item', id: path, align: 'start' });
  }, [indexOf]);

  // Lets the next part show when the reader nears the end of what is shown.
  const checkEnd = useCallback(() => {
    const viewer = codeView.current?.getInstance();
    if (viewer !== undefined && nearEnd(viewer)) loader.current?.more();
  }, []);

  // Reads the change's parts into CodeView, from the first.
  useEffect(() => {
    const keyBase = `${org}/${repo}@${version}`;
    const current = new PartLoader<Item>({
      paths: files.map((f) => f.path),
      parts,
      fetch: (n, signal) =>
        fetch(`/api/changes/${org}/${repo}/${version}?part=${n}`, { signal }),
      parse: (file) => itemOf(file, keyBase),
      show: (items) => {
        codeView.current?.addItems(items);
        scrollToOpened();
      },
      changed: () => setStatus(current.status()),
    });
    loader.current = current;
    current.start();
    return () => {
      current.stop();
      loader.current = null;
    };
  }, [org, repo, version, files, parts, scrollToOpened]);

  // After files show, the end may already be near, as when the first part
  // is shorter than the screen.
  useEffect(() => {
    const frame = requestAnimationFrame(checkEnd);
    return () => cancelAnimationFrame(frame);
  }, [status, checkEnd]);

  useImperativeHandle(
    props.ref,
    () => ({
      open(path) {
        const index = indexOf.get(path);
        const current = loader.current;
        if (index === undefined || current === null) return;
        opening.current = path;
        if (index < current.status().shown) scrollToOpened();
        else current.through(index);
      },
    }),
    [indexOf, scrollToOpened]
  );

  // Both versions of one file, for Pierre to expand the context around its
  // hunks. Only a modified file has collapsed context to expand.
  const loadDiffFiles = useCallback(
    async (fileDiff: FileDiffMetadata): Promise<FileDiffLoadedFiles> => {
      const read = async (path: string, at: number): Promise<string> => {
        const res = await fetch(`${rawUrl(org, repo, path)}?version=${at}`);
        if (!res.ok) throw new Error(`the raw route answered ${res.status}`);
        return res.text();
      };
      const before = fileDiff.prevName ?? fileDiff.name;
      const [oldText, newText] = await Promise.all([
        read(before, version - 1),
        read(fileDiff.name, version),
      ]);
      return {
        oldFile: { name: before, contents: oldText },
        newFile: { name: fileDiff.name, contents: newText },
      };
    },
    [org, repo, version]
  );

  // Highlighting options come from the worker pool (HighlightPool), so
  // word-level marks inside changed lines follow Pierre's default there.
  const options = useMemo<CodeViewReactOptions<undefined, undefined>>(
    () => ({
      theme: THEME,
      preferredHighlighter: 'highlights',
      diffStyle: layout,
      overflow: 'scroll',
      loadDiffFiles,
    }),
    [layout, loadDiffFiles]
  );

  const more = status.shown < files.length;
  return (
    <div className="flex h-full flex-col">
      <div className="border-rule flex items-baseline gap-3 border-b px-4 py-2">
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
        {more && (
          <>
            <span className="text-muted">
              {`showing ${status.shown} of ${files.length}`}
            </span>
            {status.failed !== null && (
              <span role="alert" data-testid="part-failed">
                {status.failed}
              </span>
            )}
            <button
              type="button"
              disabled={status.loading}
              onClick={() =>
                status.failed === null
                  ? loader.current?.more()
                  : loader.current?.retry()
              }
              className="border-rule hover:border-ink border px-3 py-1 disabled:opacity-50"
            >
              {status.failed !== null
                ? 'Retry'
                : status.loading
                  ? 'Loading…'
                  : 'Show the next part'}
            </button>
          </>
        )}
      </div>
      <CodeView
        ref={codeView}
        containerRef={markScroller}
        className="min-h-0 flex-1 overflow-auto"
        options={options}
        onScroll={(_top, viewer) => {
          if (nearEnd(viewer)) loader.current?.more();
        }}
        // Room at the end for the part that comes next, so a reader who
        // scrolls to the end sees it appear there.
        renderCodeViewFooter={() =>
          more ? (
            <p
              className="text-muted px-4 py-3"
              style={{ minHeight: status.failed === null ? 600 : undefined }}
            >
              {status.failed === null
                ? 'Loading the rest of the change…'
                : 'The rest of the change did not load.'}
            </p>
          ) : null
        }
      />
    </div>
  );
}
