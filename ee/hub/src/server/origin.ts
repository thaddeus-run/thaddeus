// Refuses a state-changing request that a page on another site could have
// sent with the user's cookie. Every request that is not a GET or HEAD must
// carry an Origin header equal to the site's own origin; GET routes change
// nothing. Routes that authenticate by a signature instead of a cookie skip
// this (see needsSameOrigin).
export function assertSameOrigin(request: Request, siteOrigin: string): void {
  if (request.method === 'GET' || request.method === 'HEAD') return;
  if (request.headers.get('origin') !== siteOrigin) {
    throw new Response('cross-origin request refused', { status: 403 });
  }
}

// Paths whose requests carry a holder's signature and no cookie: a machine's
// signed trusted-service calls and the two ends of linking a machine. The
// test hooks only exist on test stages.
const SIGNED_PATHS = [
  '/api/trusted/',
  '/api/hub/link/start',
  '/api/hub/link/complete',
  '/__test/',
];

/** Whether a request to this path must pass assertSameOrigin. */
export function needsSameOrigin(pathname: string): boolean {
  return !SIGNED_PATHS.some((p) => pathname === p || pathname.startsWith(p));
}
