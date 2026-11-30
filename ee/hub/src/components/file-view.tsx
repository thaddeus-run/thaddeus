import { File, Virtualizer } from '@pierre/diffs/react';
import { type ReactNode, useEffect, useState } from 'react';

export const THEME = { light: 'pierre-light', dark: 'pierre-dark' } as const;

// One file, highlighted in the browser by Pierre's Highlights. Text the page
// did not carry (a large file) is fetched from the raw route.
export function FileView(props: {
  readonly path: string;
  readonly text: string | null;
  readonly rawUrl: string;
}): ReactNode {
  const [text, setText] = useState<string | null>(props.text);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    // A failure belongs to the file that failed; the next one starts clean.
    setFailed(false);
    setText(props.text);
    if (props.text !== null) return;
    let live = true;
    void fetch(props.rawUrl)
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));
        const body = await res.text();
        if (live) setText(body);
      })
      .catch(() => {
        if (live) setFailed(true);
      });
    return () => {
      live = false;
    };
  }, [props.path, props.text, props.rawUrl]);

  if (failed)
    return <p className="text-refuse p-6">The file could not be loaded.</p>;
  if (text === null)
    return <p className="text-muted p-6">Loading {props.path}</p>;
  return (
    <Virtualizer
      className="h-full overflow-auto"
      contentClassName="file-content"
    >
      <File
        file={{
          name: props.path,
          contents: text,
          cacheKey: `${props.rawUrl}:${text.length}`,
        }}
        options={{
          theme: THEME,
          preferredHighlighter: 'highlights',
          overflow: 'scroll',
          disableFileHeader: true,
        }}
      />
    </Virtualizer>
  );
}
