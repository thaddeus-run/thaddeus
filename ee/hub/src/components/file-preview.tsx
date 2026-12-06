import {
  FileStream,
  type FileStreamOptions,
  getFiletypeFromFileName,
  getHighlighterOptions,
  getSharedHighlighter,
} from '@pierre/diffs';
import { type ReactNode, useEffect, useRef } from 'react';

import type { RawDownload } from './raw-download';
import { THEME } from './worker-pool';
import { useTheme } from '@/lib/theme';

// How much of a file the preview draws: a few screens.
const PREVIEW_LINES = 200;
const PREVIEW_CHARS = 256 * 1024;

// The first lines of a file that is still downloading, highlighted as each
// piece arrives. Pierre's FileStream tokenizes on the main thread and keeps
// every line it draws, so it is given only the first few screens; the whole
// file replaces it once a worker has highlighted all of it (FileView).
// `plain` draws the lines without colours, for a file too long to highlight.
export function FilePreview(props: {
  readonly download: RawDownload;
  readonly path: string;
  readonly plain: boolean;
  // Told where the reader has scrolled to, so the whole file can open there.
  readonly onScroll?: (top: number) => void;
}): ReactNode {
  const theme = useTheme();
  const wrapper = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const element = wrapper.current;
    if (element === null) return;
    const options: FileStreamOptions = {
      theme: THEME,
      themeType: theme,
      lang: props.plain ? 'text' : getFiletypeFromFileName(props.path),
      preferredHighlighter: 'highlights',
      overflow: 'scroll',
    };
    let live = true;
    let stream: FileStream | undefined;
    // FileStream loads the highlighter before it draws and cannot be
    // stopped while it waits, so it is created only once the highlighter is
    // here and this effect is still current.
    void getSharedHighlighter(getHighlighterOptions(options.lang, options))
      .then(() => {
        if (!live) return;
        stream = new FileStream(options);
        return stream.setup(
          props.download.firstLines(PREVIEW_LINES, PREVIEW_CHARS),
          element
        );
      })
      .catch(() => undefined);
    return () => {
      live = false;
      stream?.cleanUp();
      element.replaceChildren();
    };
  }, [props.download, props.path, props.plain, theme]);

  return (
    <div
      ref={wrapper}
      className="h-full overflow-auto"
      data-file-state="preview"
      onScroll={(event) => props.onScroll?.(event.currentTarget.scrollTop)}
    />
  );
}
