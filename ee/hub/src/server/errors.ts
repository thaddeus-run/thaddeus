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
