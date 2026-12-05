// A clock for data a layout loads once and its pages share. The router asks
// a route for its data again when the route is entered, and a layout is not
// entered again while the reader moves between its pages, so its data would
// never be asked for twice. The layout marks when it asked (`asked`) and
// tells the router to ask again once that is longer ago than `ms` (`stale`).
// The router then loads it beside the page, which shows what it has until
// the new data is here. A layout that is not stale gives the router no
// answer, not a no (see the layouts' `shouldReload`).
export function keptFor(ms: number): {
  readonly asked: () => void;
  readonly stale: () => boolean;
} {
  // In the browser this starts when the page does, which is when the server
  // loaded what the page came with.
  let at = Date.now();
  return {
    asked: () => {
      at = Date.now();
    },
    stale: () => Date.now() - at >= ms,
  };
}
