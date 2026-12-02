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
  anchoredTop,
  ChangeWindow,
  itemLines,
  itemOf,
  type PartRange,
  screenRange,
  windowLabel,
  type WindowStatus,
  type WindowView,
} from './change-stream';
import { rawUrl } from './file-view';
import { THEME } from './worker-pool';

type Item = CodeViewItem<undefined>;
type Viewer = NonNullable<
  ReturnType<CodeViewHandle<undefined, undefined>['getInstance']>
>;

/** What the change page's tree asks of the view. */
export interface ChangeViewHandle {
  /** Scrolls to a file's diff, after loading a window around it. */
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

// Whether the reader is within two screens of the top of what is shown.
function nearTop(viewer: { getHeight(): number; getScrollTop(): number }) {
  const height = viewer.getHeight();
  return height > 0 && viewer.getScrollTop() < 2 * height;
}

// Marks CodeView's scroll container for tests and measurements.
function markScroller(node: HTMLDivElement | null): void {
  node?.setAttribute('data-testid', 'change-scroller');
}

// Whether two statuses say the same, so the view does not draw again, and
// look for an edge again, when nothing changed.
function sameStatus(a: WindowStatus, b: WindowStatus): boolean {
  return (
    a.first === b.first &&
    a.end === b.end &&
    a.reading === b.reading &&
    a.loading === b.loading &&
    a.failed === b.failed
  );
}

// The offsets of the first and last of `items` on CodeView's screen, from
// their tops; null when none are shown.
function itemsOnScreen(
  viewer: Viewer,
  items: readonly Item[]
): { first: number; last: number } | null {
  return screenRange(
    items.map((item) => viewer.getTopForItem(item.id) ?? 0),
    viewer.getScrollTop(),
    viewer.getHeight()
  );
}

/**
 * A change's diffs in one virtualized CodeView, highlighted in the app's
 * worker pool, in a split or stacked layout the viewer picks once.
 *
 * CodeView holds a window of consecutive files (ChangeWindow), never more
 * than WINDOW_LINES lines except for what is on screen. The parts stream
 * in: each file is parsed and added as soon as its line arrives, so the
 * first diff shows before its part ends. Near the end of the window the
 * next files show, and files above the screen go; near the top the files
 * before it are read again and go above, and files below the screen go.
 * What is on screen stays in place through both. One part past what shows
 * is read ahead. Expanding the context around a hunk reads both versions of
 * that one file from the raw route.
 */
export function ChangeView(props: {
  readonly org: string;
  readonly repo: string;
  readonly version: number;
  readonly files: readonly { readonly path: string }[];
  readonly parts: readonly PartRange[];
  readonly ref?: Ref<ChangeViewHandle>;
}): ReactNode {
  const { org, repo, version } = props;
  // The files and parts this view reads, as the page data first gave them.
  // The page keys the view by org, repo and version, so another change
  // mounts a new view. Page data loaded again for the same version, as after
  // router.invalidate() or a navigation to the same URL, keeps this view and
  // what its CodeView holds; a CodeView that already holds a file cannot
  // take it again.
  const [{ files, parts }] = useState(() => ({
    files: props.files,
    parts: props.parts,
  }));
  const [layout, setLayout] = useState<'split' | 'unified'>('split');
  useEffect(() => setLayout(storedLayout()), []);
  const [status, setStatus] = useState<WindowStatus>({
    first: 0,
    end: 0,
    reading: true,
    loading: true,
    failed: null,
  });
  const codeView = useRef<CodeViewHandle<undefined, undefined>>(null);
  const loader = useRef<ChangeWindow<Item> | null>(null);
  // What CodeView holds, in order, as the window last gave it.
  const held = useRef<Item[]>([]);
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

  // Scrolls to the opened file once it is shown, at once, so a change of
  // the window right after works from where the file is.
  const scrollToOpened = useCallback(() => {
    const path = opening.current;
    const viewer = codeView.current?.getInstance();
    if (path === null || viewer === undefined) return;
    if (!held.current.some((item) => item.id === path)) return;
    opening.current = null;
    viewer.scrollTo({ type: 'item', id: path, align: 'start' });
    viewer.render(true);
  }, []);

  // The next files, for the status line's button. It scrolls to the end of
  // the window first, as a reader who scrolls down would, so the files above
  // the screen can go as the next ones come; from the top of the window
  // they could not, and the window would stop short of the next files.
  const showNext = useCallback(() => {
    const viewer = codeView.current?.getInstance();
    if (viewer !== undefined) {
      viewer.scrollTo({ type: 'position', position: Number.MAX_SAFE_INTEGER });
      viewer.render(true);
    }
    loader.current?.more();
  }, []);

  // Moves the window when the reader nears either end of it.
  const checkEdges = useCallback(() => {
    const viewer = codeView.current?.getInstance();
    if (viewer === undefined) return;
    if (nearEnd(viewer)) loader.current?.more();
    if (nearTop(viewer)) loader.current?.back();
  }, []);

  // Reads the change's parts into CodeView, from the first.
  useEffect(() => {
    const keyBase = `${org}/${repo}@${version}`;
    const view: WindowView<Item> = {
      append(items) {
        const handle = codeView.current;
        if (handle === null) return;
        held.current.push(...items);
        handle.addItems(items);
        // Pierre 1.6.4's addItems skips drawing when the new items start
        // below the range it last drew, and that range ends where the old
        // items end even when the screen reaches past them into the footer.
        // So files added while the reader was at the end were not drawn
        // until the next scroll. Drawing again works the range out anew.
        handle.getInstance()?.render();
        scrollToOpened();
      },
      replace(items) {
        const viewer = codeView.current?.getInstance();
        if (viewer === undefined) return;
        // The first file on screen that stays, and where it is.
        const before = held.current;
        const kept = new Set(items.map((item) => item.id));
        const screen = itemsOnScreen(viewer, before);
        let anchor: { id: string; top: number; scrollTop: number } | null =
          null;
        for (
          let i = screen?.first ?? 0;
          screen !== null && i <= screen.last;
          i++
        ) {
          const id = before[i]?.id;
          const top = id === undefined ? undefined : viewer.getTopForItem(id);
          if (id !== undefined && top !== undefined && kept.has(id)) {
            anchor = { id, top, scrollTop: viewer.getScrollTop() };
            break;
          }
        }
        held.current = [...items];
        viewer.setItems(items);
        viewer.render(true);
        const top =
          anchor === null ? undefined : viewer.getTopForItem(anchor.id);
        if (anchor !== null && top !== undefined) {
          const want = anchoredTop(anchor, top);
          if (Math.abs(viewer.getScrollTop() - want) >= 1) {
            viewer.scrollTo({ type: 'position', position: want });
            viewer.render(true);
          }
        }
        scrollToOpened();
      },
      onScreen() {
        const viewer = codeView.current?.getInstance();
        return viewer === undefined
          ? null
          : itemsOnScreen(viewer, held.current);
      },
    };
    const current = new ChangeWindow<Item>({
      paths: files.map((f) => f.path),
      parts,
      fetch: (n, signal) =>
        fetch(`/api/changes/${org}/${repo}/${version}?part=${n}`, { signal }),
      parse: (file) => itemOf(file, keyBase),
      lines: itemLines,
      view,
      changed: () => {
        const next = current.status();
        setStatus((last) => (sameStatus(last, next) ? last : next));
      },
    });
    loader.current = current;
    current.start();
    return () => {
      current.stop();
      loader.current = null;
    };
  }, [org, repo, version, files, parts, scrollToOpened]);

  // After the window changes, the reader may already be near an end, as
  // when the first part is shorter than the screen.
  useEffect(() => {
    const frame = requestAnimationFrame(checkEdges);
    return () => cancelAnimationFrame(frame);
  }, [status, checkEdges]);

  useImperativeHandle(
    props.ref,
    () => ({
      open(path) {
        const index = indexOf.get(path);
        const current = loader.current;
        if (index === undefined || current === null) return;
        opening.current = path;
        const { first, end } = current.status();
        if (index >= first && index < end) scrollToOpened();
        else current.jump(index);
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

  const total = files.length;
  const whole = status.first === 0 && status.end === total;
  const below = status.end < total;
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
        {!whole && (
          <>
            <span className="text-muted" data-testid="change-window">
              {windowLabel(status.first, status.end, total)}
            </span>
            {status.failed !== null && (
              <span role="alert" data-testid="part-failed">
                {status.failed}
              </span>
            )}
            {(below || status.failed !== null) && (
              <button
                type="button"
                disabled={status.loading}
                onClick={() =>
                  status.failed === null ? showNext() : loader.current?.retry()
                }
                className="border-rule hover:border-ink border px-3 py-1 disabled:opacity-50"
              >
                {status.failed !== null
                  ? 'Retry'
                  : status.loading
                    ? 'Loading…'
                    : 'Show the next part'}
              </button>
            )}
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
          if (nearTop(viewer)) loader.current?.back();
        }}
        // Room above the window for the files before it, while there are
        // any, so a reader who scrolls up sees them come in there.
        renderCodeViewHeader={() =>
          status.first > 0 ? (
            <p className="text-muted px-4 py-3" style={{ minHeight: 600 }}>
              {status.failed === null
                ? 'Loading the files before these…'
                : 'The files before these did not load.'}
            </p>
          ) : null
        }
        // Room at the end for the files that come next, so a reader who
        // scrolls to the end sees them appear there.
        renderCodeViewFooter={() =>
          below ? (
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
