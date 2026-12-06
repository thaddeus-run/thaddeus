import {
  File,
  type FileContents,
  useWorkerPool,
  Virtualizer,
} from '@pierre/diffs/react';
import { type ReactNode, useEffect, useRef, useState } from 'react';

import { FilePreview } from './file-preview';
import { Loading } from './loading';
import { type RawDownload, rawDownload } from './raw-download';
import { THEME, useHighlightPoolReady } from './worker-pool';
import { useTheme } from '@/lib/theme';

// The raw route's URL for one file, each path segment encoded.
export function rawUrl(org: string, repo: string, path: string): string {
  return `/api/raw/${org}/${repo}/${path.split('/').map(encodeURIComponent).join('/')}`;
}

// The most lines a file may have and still be highlighted; past it, Pierre
// shows plain text. Pierre's own default is 100,000 lines, counting the empty
// line after a final newline, so a 100,000-line file, the size the design
// requires highlighted, would show plain. The highlighting runs in a worker,
// so this bounds that worker's time and memory, not the page's.
const HIGHLIGHT_MAX_LINES = 200_000;

// One file, highlighted in the browser by Pierre's Highlights, in the app's
// worker pool (HighlightPool) when there is one. Text the page carried is
// drawn at once. A larger file comes from the raw route: its first lines are
// drawn highlighted as they arrive (FilePreview), and the whole file, which
// a worker highlights once all of it is here, replaces them, so the page
// never goes back to plain text. `lines` is the file's line count from the
// facts stored at upload; `contentId` names its bytes.
export function FileView(props: {
  readonly path: string;
  readonly contentId: string;
  readonly text: string | null;
  readonly lines: number;
  readonly rawUrl: string;
}): ReactNode {
  const theme = useTheme();
  const pool = useWorkerPool();
  const poolReady = useHighlightPoolReady();
  const [download, setDownload] = useState<RawDownload | null>(null);
  // The whole file, once its text is here.
  const [file, setFile] = useState<FileContents | null>(null);
  // The file the page draws in full: once it is highlighted, or at once when
  // it was sent with the page or will not be highlighted.
  const [shown, setShown] = useState<FileContents | null>(null);
  const [failed, setFailed] = useState(false);
  // Where the reader scrolled the first lines to, and the whole file's
  // wrapper, so the whole file opens at the same place.
  const previewTop = useRef(0);
  const fullView = useRef<HTMLDivElement>(null);
  // Pierre counts one line more than the facts for a file that ends in a
  // line break.
  const plain = props.lines + 1 > HIGHLIGHT_MAX_LINES;

  useEffect(() => {
    // A failure belongs to the file that failed; the next one starts clean.
    setFailed(false);
    setShown(null);
    setDownload(null);
    previewTop.current = 0;
    // The pool's cache matches on this key alone and never compares the
    // text, so it names the bytes, and the path, which picks the language.
    const named = (contents: string): FileContents => ({
      name: props.path,
      contents,
      cacheKey: `${props.rawUrl}@${props.contentId}`,
    });
    if (props.text !== null) {
      setFile(named(props.text));
      return;
    }
    setFile(null);
    let live = true;
    const started = rawDownload(props.rawUrl);
    setDownload(started);
    started.text.then(
      (body) => {
        if (live) setFile(named(body));
      },
      () => {
        if (live) setFailed(true);
      }
    );
    return () => {
      live = false;
    };
  }, [props.path, props.contentId, props.text, props.rawUrl]);

  useEffect(() => {
    if (file === null || !poolReady) return;
    if (
      props.text !== null ||
      plain ||
      pool === undefined ||
      !pool.isWorkingPool()
    ) {
      setShown(file);
      return;
    }
    // The worker highlights the whole file into the pool's cache; the File
    // below then draws from that cache, highlighted from its first frame.
    let live = true;
    const show = (): void => {
      if (live) setShown(file);
    };
    pool.primeFileHighlightCache(file).then(show, show);
    return () => {
      live = false;
    };
  }, [file, poolReady, pool, plain, props.text]);

  // A whole highlighted file can take hundreds of MB, so the pool's copy goes
  // once the page stops showing it.
  const shownKey = shown?.cacheKey;
  useEffect(() => {
    if (shownKey === undefined || pool === undefined) return;
    return () => {
      pool.evictFileFromCache(shownKey);
    };
  }, [shownKey, pool]);

  // The whole file replaces the first lines where the reader left them. The
  // Virtualizer's scrolling element is its first child, and the File has
  // its full height one frame after it mounts.
  useEffect(() => {
    const top = previewTop.current;
    if (shown === null || top === 0) return;
    const frame = requestAnimationFrame(() => {
      const scroller = fullView.current?.firstElementChild;
      if (scroller instanceof HTMLElement) scroller.scrollTop = top;
    });
    return () => cancelAnimationFrame(frame);
  }, [shown]);

  if (failed)
    return <p className="text-refuse p-6">The file could not be loaded.</p>;
  if (shown !== null)
    return (
      <div ref={fullView} className="h-full" data-file-state="full">
        <Virtualizer
          className="h-full overflow-auto"
          contentClassName="file-content"
        >
          <File
            file={shown}
            options={{
              theme: THEME,
              themeType: theme,
              preferredHighlighter: 'highlights',
              tokenizeMaxLength: HIGHLIGHT_MAX_LINES,
              overflow: 'scroll',
              disableFileHeader: true,
            }}
          />
        </Virtualizer>
      </div>
    );
  if (download !== null)
    return (
      <FilePreview
        download={download}
        path={props.path}
        plain={plain}
        onScroll={(top) => {
          previewTop.current = top;
        }}
      />
    );
  return <Loading>Loading {props.path}</Loading>;
}
