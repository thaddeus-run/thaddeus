import { File, Virtualizer } from '@pierre/diffs/react';
import { type ReactNode, useEffect, useState } from 'react';

import { THEME, useHighlightPoolReady } from './worker-pool';

// The raw route's URL for one file, each path segment encoded.
export function rawUrl(org: string, repo: string, path: string): string {
  return `/api/raw/${org}/${repo}/${path.split('/').map(encodeURIComponent).join('/')}`;
}

// Where the file page keeps its pending raw downloads, by URL, on `window`.
// The head script (rawFetchScript) and rawText share it, so the download the
// head starts is the one FileView shows.
const PENDING = '__hubRawText';

declare global {
  interface Window {
    [PENDING]?: Record<string, Promise<string>>;
  }
}

// An inline script for the file page's head. It starts downloading `url`
// while the browser is still parsing the page, before the page's own scripts
// have loaded, and leaves the pending text under PENDING. TanStack Router
// runs a head script again when a client-side navigation adds it; by then
// the document has finished loading, so the script does nothing and FileView
// downloads the file itself. The fetch is same-origin, so it carries the
// session cookie the raw route needs.
export function rawFetchScript(url: string): string {
  // A JSON string literal, with `<` escaped so the URL cannot end the
  // script element.
  const literal = JSON.stringify(url).replaceAll('<', '\\u003c');
  return `(function(w,u){if(document.readyState!=="loading")return;var m=w.${PENDING}=w.${PENDING}||{};if(m[u])return;m[u]=fetch(u,{credentials:"same-origin"}).then(function(r){if(!r.ok)throw new Error(String(r.status));return r.text()});m[u].catch(function(){})})(window,${literal});`;
}

// A file's text from the raw route: the download the head script started for
// this URL if there is one, otherwise a new one. Either stays under PENDING
// until it settles, so a second call meanwhile (React runs effects twice in
// development) joins it rather than downloading the file again, and a later
// visit downloads afresh.
function rawText(url: string): Promise<string> {
  const pending = (window[PENDING] ??= {});
  let text = pending[url];
  if (text === undefined) {
    text = fetch(url, { credentials: 'same-origin' }).then(async (res) => {
      if (!res.ok) throw new Error(String(res.status));
      return res.text();
    });
    pending[url] = text;
  }
  const settling = text;
  settling
    .finally(() => {
      if (pending[url] === settling) delete pending[url];
    })
    .catch(() => undefined);
  return settling;
}

// The most lines a file may have and still be highlighted; past it, Pierre
// shows plain text. Pierre's own default is 100,000 lines, counting the empty
// line after a final newline, so a 100,000-line file, the size the design
// requires highlighted, would show plain. The highlighting runs in a worker,
// so this bounds that worker's time and memory, not the page's.
const HIGHLIGHT_MAX_LINES = 200_000;

// One file, highlighted in the browser by Pierre's Highlights, in the app's
// worker pool (HighlightPool) when there is one. Text the page did not carry
// (a large file) comes from the raw route.
export function FileView(props: {
  readonly path: string;
  readonly text: string | null;
  readonly rawUrl: string;
}): ReactNode {
  const [text, setText] = useState<string | null>(props.text);
  const [failed, setFailed] = useState(false);
  const poolReady = useHighlightPoolReady();

  useEffect(() => {
    // A failure belongs to the file that failed; the next one starts clean.
    setFailed(false);
    setText(props.text);
    if (props.text !== null) return;
    let live = true;
    void rawText(props.rawUrl)
      .then((body) => {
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
  if (text === null || !poolReady)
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
          tokenizeMaxLength: HIGHLIGHT_MAX_LINES,
          overflow: 'scroll',
          disableFileHeader: true,
        }}
      />
    </Virtualizer>
  );
}
