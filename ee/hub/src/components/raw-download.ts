// Downloads of files too large to travel with the file page, from the raw
// route. The page's head starts the download (rawFetchScript) while the
// browser is still loading the page's scripts; FileView then reads it as it
// arrives, so the first lines can be drawn before the rest is here.

// Where the downloads wait, by URL, on `window`: the head script leaves its
// fetch there, and rawDownload turns it into a RawDownload the first time a
// page asks for it.
const PENDING = '__hubRaw';

declare global {
  interface Window {
    [PENDING]?: Record<string, Promise<Response> | RawDownload>;
  }
}

// An inline script for the file page's head. It starts fetching `url` while
// the browser is still parsing the page and leaves the response under
// PENDING. TanStack Router runs a head script again when a client-side
// navigation adds it; by then the document has finished loading, so the
// script does nothing and rawDownload fetches the file itself. The fetch is
// same-origin, so it carries the session cookie the raw route needs.
export function rawFetchScript(url: string): string {
  // A JSON string literal, with `<` escaped so the URL cannot end the
  // script element.
  const literal = JSON.stringify(url).replaceAll('<', '\\u003c');
  return `(function(w,u){if(document.readyState!=="loading")return;var m=w.${PENDING}=w.${PENDING}||{};if(m[u])return;var p=fetch(u,{credentials:"same-origin"});p.catch(function(){});m[u]=p})(window,${literal});`;
}

// One file's download: its text as it arrives, and all of it once it has.
export class RawDownload {
  // The text so far, decoded, in the pieces it arrived in; once all of it
  // is here, one piece holding the whole text.
  #pieces: string[] = [];
  #state: 'loading' | 'done' | 'failed' = 'loading';
  readonly #listeners = new Set<() => void>();
  readonly text: Promise<string>;

  constructor(response: Promise<Response>) {
    this.text = this.#read(response);
    this.text.catch(() => undefined);
  }

  async #read(response: Promise<Response>): Promise<string> {
    try {
      const res = await response;
      if (!res.ok) throw new Error(`the raw route answered ${res.status}`);
      if (res.body !== null) {
        const reader = res.body
          .pipeThrough(new TextDecoderStream())
          .getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          this.#pieces.push(value);
          this.#notify();
        }
      }
      const text = this.#pieces.join('');
      this.#pieces = [text];
      this.#state = 'done';
      this.#notify();
      return text;
    } catch (error) {
      this.#state = 'failed';
      this.#notify();
      throw error;
    }
  }

  // The start of the text as a stream of its own, up to `lines` lines and
  // `chars` characters: what has arrived so far at once, then each piece as
  // it arrives. A failed download ends the stream early rather than failing
  // it; the page reports the failure from `text`.
  firstLines(lines: number, chars: number): ReadableStream<string> {
    let sent = 0;
    let counted = 0;
    let finished = false;
    let unsubscribe = (): void => undefined;
    return new ReadableStream<string>({
      start: (controller) => {
        const finish = (): void => {
          finished = true;
          unsubscribe();
          controller.close();
        };
        const pump = (): void => {
          if (finished) return;
          let start = 0;
          for (const piece of this.#pieces) {
            const end = start + piece.length;
            if (end > sent) {
              let chunk = piece.slice(sent - start, chars - start);
              let at = -1;
              while (counted < lines) {
                at = chunk.indexOf('\n', at + 1);
                if (at === -1) break;
                counted++;
              }
              if (counted >= lines && at !== -1) chunk = chunk.slice(0, at + 1);
              controller.enqueue(chunk);
              sent += chunk.length;
              if (counted >= lines || sent >= chars) return finish();
            }
            start = end;
          }
          if (this.#state !== 'loading') finish();
        };
        unsubscribe = this.#subscribe(pump);
        pump();
      },
      cancel: () => {
        finished = true;
        unsubscribe();
      },
    });
  }

  #subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #notify(): void {
    for (const listener of [...this.#listeners]) listener();
  }
}

// The download of `url`: the one the head script started, if it is still
// waiting, otherwise a new one. It stays under PENDING until it settles, so
// a second caller meanwhile (React runs effects twice in development) shares
// it rather than downloading the file again, and a later visit downloads
// afresh.
export function rawDownload(url: string): RawDownload {
  const pending = (window[PENDING] ??= {});
  const found = pending[url];
  if (found instanceof RawDownload) return found;
  const download = new RawDownload(
    found ?? fetch(url, { credentials: 'same-origin' })
  );
  pending[url] = download;
  download.text
    .finally(() => {
      if (pending[url] === download) delete pending[url];
    })
    .catch(() => undefined);
  return download;
}
