// A refusal the hub sends to the browser or a machine, with an HTTP status.
// `retryAfter`, in whole seconds, is sent as Retry-After when it is set.
export class HubError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfter: number | undefined;

  constructor(
    status: number,
    code: string,
    message: string,
    retryAfter?: number
  ) {
    super(message);
    this.name = 'HubError';
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

/**
 * A member asked for their organization under a handle it has since left.
 * `handle` is the one it has now. A browser's GET goes to the same address
 * under that handle; anything else gets the shared 404.
 */
export class OrgMoved extends HubError {
  readonly handle: string;

  constructor(handle: string) {
    super(308, 'moved', `the organization is now ${handle}`);
    this.name = 'OrgMoved';
    this.handle = handle;
  }
}

// One answer for everything a viewer may not see: a path outside their grant,
// a repository or organization they do not belong to, and one that does not
// exist. The body is the same bytes every time, so a refusal never tells them
// which it was.
export const NOT_FOUND_BODY = '{"error":"not_found"}';

export function notFound(): HubError {
  return new HubError(404, 'not_found', 'not found');
}

/**
 * The answer to a request that needs a signed-in user and has none. Thrown
 * as it is; the route wrappers pass a thrown Response on.
 */
export function signInFirst(): Response {
  return Response.json({ error: 'sign in first' }, { status: 401 });
}

/** The response for a refusal. Every 404 has the same body. */
export function errorResponse(error: HubError): Response {
  const body =
    error.status === 404
      ? NOT_FOUND_BODY
      : JSON.stringify({ error: error.code, message: error.message });
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };
  if (error.retryAfter !== undefined) {
    headers['retry-after'] = String(error.retryAfter);
  }
  return new Response(body, { status: error.status, headers });
}

/**
 * Logs an error that is about to become a bare 500, with its stack and cause.
 * TanStack's own answer to it names neither, so without this a deployed
 * Worker's logs show only "HTTPError". A failed query is logged by its SQL
 * alone: Drizzle's message also lists the bound values, which can be emails
 * and session tokens.
 */
export function logUnexpected(where: string, error: unknown): void {
  const describe = (e: unknown): string => {
    if (!(e instanceof Error)) return String(e);
    const query = (e as { query?: unknown }).query;
    const message =
      typeof query === 'string' ? `failed query: ${query}` : e.message;
    // The stack's first line repeats the message; keep only the frames.
    const frames = (e.stack ?? '')
      .split('\n')
      .filter((line) => line.trimStart().startsWith('at '))
      .join('\n');
    const cause =
      e.cause === undefined ? '' : `\ncaused by ${describe(e.cause)}`;
    return `${e.name}: ${message}${frames === '' ? '' : `\n${frames}`}${cause}`;
  };
  console.error(`unexpected error in ${where}: ${describe(error)}`);
}
