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
import { IconDiffSplit, IconDiffStacked } from './icons';
import { Spinner } from './loading';
import { SegHere } from './repo-header';
import { THEME } from './worker-pool';
import { useTheme } from '@/lib/theme';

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

// How long the page waits for CodeView to draw the first files it was given
// before it shows itself anyway, so nothing can keep the loading screen up
// for good.
const DRAW_WAIT_MS = 3_000;

// Whether CodeView has drawn a line of code. Pierre renders each file into
// the shadow root of a <diffs-container>, one [data-line] element per line.
function lineDrawn(scroller: HTMLElement | null): boolean {
  for (const host of scroller?.querySelectorAll('diffs-container') ?? []) {
    if (host.shadowRoot?.querySelector('[data-line]') != null) return true;
  }
  return false;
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
 * is read ahead. Scrolling is the only way through the change: the status
 * line says which files show and turns a spinner while more are on their
 * way, and offers a button only to read a part that failed again.
 * Expanding the context around a hunk reads both versions of that one file
 * from the raw route.
 *
 * `onShown` is called once the first files are drawn, or the first part
 * failed, so the page can take its loading screen away. CodeView draws an
 * item a frame or more after it takes it (25 to 320 ms in measurements), so
 * the view looks for a drawn line every frame rather than go by the window.
 */
export function ChangeView(props: {
  readonly org: string;
  readonly repo: string;
  readonly version: number;
  readonly files: readonly { readonly path: string }[];
  readonly parts: readonly PartRange[];
  readonly onShown?: () => void;
  readonly ref?: Ref<ChangeViewHandle>;
}): ReactNode {
  const theme = useTheme();
  const { org, repo, version, onShown } = props;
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
  // CodeView's scroll container, marked for tests and measurements.
  const scroller = useRef<HTMLDivElement | null>(null);
  const markScroller = useCallback((node: HTMLDivElement | null) => {
    scroller.current = node;
    node?.setAttribute('data-testid', 'change-scroller');
  }, []);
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

  // Tells the page once CodeView has drawn a line of the first files, or at
  // once when their part failed and there is nothing to wait for.
  const arrived = status.end > status.first;
  const failed = status.failed !== null;
  useEffect(() => {
    if (onShown === undefined || !(arrived || failed)) return;
    if (failed) {
      onShown();
      return;
    }
    const until = performance.now() + DRAW_WAIT_MS;
    let frame = requestAnimationFrame(function look() {
      if (lineDrawn(scroller.current) || performance.now() > until) onShown();
      else frame = requestAnimationFrame(look);
    });
    return () => cancelAnimationFrame(frame);
  }, [arrived, failed, onShown]);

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
        const res = await fetch(`${rawUrl(org, repo, path)}?at=${at}`);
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
      themeType: theme,
      preferredHighlighter: 'highlights',
      diffStyle: layout,
      overflow: 'scroll',
      loadDiffFiles,
    }),
    [layout, loadDiffFiles, theme]
  );

  const total = files.length;
  const whole = status.first === 0 && status.end === total;
  const below = status.end < total;
  return (
    <div className="flex h-full flex-col">
      <div className="border-rule flex min-h-12 flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-1.5">
        <div
          className="seg"
          role="group"
          aria-label="How the change is laid out"
        >
          <button
            type="button"
            onClick={() => choose('split')}
            aria-pressed={layout === 'split'}
            className="flex items-center gap-1.5"
            {...(layout === 'split' ? { 'data-here': '' } : {})}
          >
            {layout === 'split' && <SegHere id="seg-layout" />}
            <IconDiffSplit />
            Split
          </button>
          <button
            type="button"
            onClick={() => choose('unified')}
            aria-pressed={layout === 'unified'}
            className="flex items-center gap-1.5"
            {...(layout === 'unified' ? { 'data-here': '' } : {})}
          >
            {layout === 'unified' && <SegHere id="seg-layout" />}
            <IconDiffStacked />
            Stacked
          </button>
        </div>
        {!whole && (
          <>
            <span className="text-muted" data-testid="change-window">
              {windowLabel(status.first, status.end, total)}
            </span>
            {status.loading && (
              <span
                role="status"
                aria-label="Loading more of the change"
                className="self-center leading-none"
                data-testid="change-loading-more"
              >
                <Spinner className="size-3" />
              </span>
            )}
            {status.failed !== null && (
              <>
                <span
                  role="alert"
                  className="text-refuse"
                  data-testid="part-failed"
                >
                  {status.failed}
                </span>
                <button
                  type="button"
                  onClick={() => loader.current?.retry()}
                  className="btn btn-quiet btn-sm"
                >
                  Retry
                </button>
              </>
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
