// A refusal the hub sends to the browser or a machine, with an HTTP status.
export class HubError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'HubError';
    this.status = status;
    this.code = code;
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

/** The response for a refusal. Every 404 has the same body. */
export function errorResponse(error: HubError): Response {
  const body =
    error.status === 404
      ? NOT_FOUND_BODY
      : JSON.stringify({ error: error.code, message: error.message });
  return new Response(body, {
    status: error.status,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * Logs an error that is about to become a bare 500, with its stack and cause.
 * TanStack's own answer to it names neither, so without this a deployed
 * Worker's logs show only "HTTPError".
 */
export function logUnexpected(where: string, error: unknown): void {
  const describe = (e: unknown): string =>
    e instanceof Error
      ? `${e.name}: ${e.message}${e.stack === undefined ? '' : `\n${e.stack}`}${e.cause === undefined ? '' : `\ncaused by ${describe(e.cause)}`}`
      : String(e);
  console.error(`unexpected error in ${where}: ${describe(error)}`);
}
