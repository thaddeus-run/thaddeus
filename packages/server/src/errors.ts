// Stable error codes for the keyless server's HTTP refusals. Every error body
// is `{ error, code, ...details }`: `error` stays the human message older
// clients read, `code` is what a program branches on. Browser-safe, so the
// client imports it through `@thaddeus.run/server/protocol`.

/**
 * The code a refusal carries when its route names none: one per HTTP status.
 * A server older than these codes sends none, and clients fall back to this
 * mapping, so they see a code either way, but a coarser one where a current
 * server names its own (`conflict` where it says `exists`).
 */
export function defaultErrorCode(status: number): string {
  switch (status) {
    case 400:
      return 'malformed';
    case 401:
      return 'unsigned';
    case 403:
      return 'forbidden';
    case 404:
      return 'not_found';
    case 409:
      return 'conflict';
    case 410:
      return 'gone';
    case 413:
      return 'too_large';
    case 422:
      return 'unprocessable';
    case 426:
      return 'protocol_mismatch';
    case 428:
      return 'precondition_required';
    case 429:
      return 'rate_limited';
    case 500:
      return 'internal';
    case 503:
      return 'unavailable';
    default:
      return status >= 500 ? 'internal' : 'refused';
  }
}

/**
 * Adds the default `code` to an error body that has an `error` message and no
 * code of its own. Success bodies and bodies that already name a code pass
 * through unchanged.
 */
export function withErrorCode(status: number, body: unknown): unknown {
  if (
    status < 400 ||
    body === null ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    !('error' in body) ||
    ('code' in body && typeof body.code === 'string')
  ) {
    return body;
  }
  return { ...body, code: defaultErrorCode(status) };
}

/**
 * Every code the keyless server sends in an error body, with the HTTP
 * statuses it comes with. The per-status defaults come first; the rest are
 * named where a caller has a reason to branch. docs/cli-json.md explains each.
 */
export const SERVER_ERROR_CODES: Readonly<Record<string, readonly number[]>> = {
  // Per-status defaults (see defaultErrorCode).
  malformed: [400],
  unsigned: [401],
  forbidden: [403],
  not_found: [404],
  conflict: [409],
  gone: [410],
  too_large: [413],
  unprocessable: [422],
  protocol_mismatch: [426],
  precondition_required: [428],
  rate_limited: [429],
  internal: [500],
  unavailable: [503],
  refused: [],
  // Authority and races, named at their routes.
  not_owner: [403],
  owner_signature_required: [403],
  exists: [409],
  stale: [409],
  bootstrap_required: [428],
  revoked: [403, 409],
  not_yet_valid: [403],
  expired: [403],
  unverified_spend: [400],
  budget_storage_unavailable: [503],
  clock_skew: [503],
  stale_counter: [503],
  corrupt_state: [503],
  unknown_heads: [400],
  // Signed head records: the log's head verification codes. A record the
  // server cannot decode or that fails a snapshot check answers 400; a chain
  // that does not follow the server's current head answers 409.
  malformed_record: [400],
  bad_signature: [400, 409],
  bad_id: [400, 409],
  wrong_repo: [400, 409],
  wrong_view: [400, 409],
  wrong_owner: [400, 403, 409],
  rollback: [400, 409],
  fork: [400, 409],
  gap: [400, 409],
  broken_previous: [400, 409],
  dropped_heads: [400, 409],
  invalid_operation: [400, 409],
  duplicate_operation: [400, 409],
  missing_operation: [400, 409],
  extra_operation: [400, 409],
  // Replay protection for signed requests.
  replay_capacity_exceeded: [429],
  replay_store_unavailable: [503],
  // Input limits.
  archive_too_large: [413],
  contribution_limit_exceeded: [413],
  field_too_large: [413],
  veto_limit_exceeded: [413],
  // Pagination.
  invalid_pagination: [400],
  pagination_cursor_invalid: [410],
  pagination_snapshot_changed: [409],
  pagination_capacity_exceeded: [429],
  page_item_too_large: [422],
  // Quotas and creation windows; the body names the quota and its limit.
  repository_quota_exceeded: [403],
  object_quota_exceeded: [403],
  object_bytes_quota_exceeded: [403],
  repository_creation_rate_limited: [429],
  object_creation_rate_limited: [429],
  quota_batch_too_large: [413],
  quota_storage_unavailable: [503],
  repository_not_found: [404],
  repository_exists: [409],
  // Review authority (veto, reviewer grant and revocation, withdrawal).
  malformed_review: [400],
  unexpected_review_payload: [400],
  signer_mismatch: [403],
  active_limit: [403],
  clock_regressed: [403],
  corrupt: [403],
  grant_mismatch: [403],
  invalid: [403],
  invalid_signature: [403],
  missing_review_authority: [403],
  out_of_scope: [403],
  rate_limit: [403],
  unauthorized: [403],
  unknown_target: [403],
  withdrawn: [403],
};
