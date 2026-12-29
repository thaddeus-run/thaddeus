// Every refusal names a stable code so an agent can branch on it without
// parsing text. `details` carries what the agent needs to recover, such as
// the paths a stale write lost on and the content they hold now.
export type WorkspaceErrorCode =
  // The request does not have the shape its call takes.
  | 'malformed'
  // No workspace with that id that the caller may reach. One answer for a
  // workspace that does not exist and one the caller is no member of.
  | 'not_found'
  // The view or version named as a base does not exist.
  | 'unknown_base'
  // The repository is not one the trusted service serves (not cut over).
  | 'wrong_state'
  // A path lies outside what the caller's membership or credential reaches.
  | 'scope_denied'
  // Only the workspace's owner changes its membership or updates its base.
  | 'not_owner'
  // A write named content or a sequence the workspace no longer holds.
  | 'stale_write'
  // The client's acknowledged position is not in this workspace's journal.
  | 'missing_state'
  // The selected version changed or the index needs another catch-up step.
  | 'stale_result'
  | 'cancelled'
  // There is no analyzer or it cannot analyze the current workspace.
  | 'index_unavailable'
  // A shared workspace refuses a write that says nothing of what it expects.
  | 'expectation_required'
  // A membership change named a membership version that is no longer current.
  | 'stale_members'
  // A retry id came back with a different request than it first carried.
  | 'retry_reused'
  // An autosave batch is not the next one its client sends: its number was
  // already committed by another request, or batches before it are missing.
  | 'batch_sequence'
  // A text edit could not be applied to the file as it is now.
  | 'patch_failed'
  | 'stale_precondition'
  | 'graph_unavailable'
  | 'incomplete_graph'
  | 'generated_reference'
  | 'ambiguous_reference'
  | 'locator_changed'
  | 'name_conflict'
  // The request passes a bound, such as the bytes of one write.
  | 'too_large'
  // The workspace kept moving under this call; ask again.
  | 'conflict'
  // The view moved past the workspace's base: what it would land was built
  // on a version that is no longer the view's head.
  | 'stale_base'
  // The workspace already has a checkpoint with that name.
  | 'name_taken'
  // No checkpoint with that name or number in the workspace.
  | 'unknown_checkpoint'
  // A landing names a checkpoint nobody proposed.
  | 'not_proposed'
  // The checkpoint holds what its base holds, so there is nothing to land.
  | 'no_changes'
  // A stored record is missing or is not the one its place in the workspace
  // calls for. This is a fault in the store, not something the caller did:
  // a host logs it and answers 500.
  | 'invalid_record';

/** What a refusal carries besides its code, as plain JSON. */
export type WorkspaceErrorDetails = Readonly<Record<string, unknown>>;

/** A refusal from a workspace call. `code` is stable; `message` is for people. */
export class WorkspaceError extends Error {
  readonly code: WorkspaceErrorCode;
  readonly details: WorkspaceErrorDetails | undefined;

  constructor(
    code: WorkspaceErrorCode,
    message: string,
    details?: WorkspaceErrorDetails
  ) {
    super(message);
    this.name = 'WorkspaceError';
    this.code = code;
    this.details = details;
  }
}

const STATUS: Readonly<Record<string, number>> = {
  malformed: 400,
  unsigned: 401,
  not_found: 404,
  unknown_base: 404,
  unknown_tenant: 404,
  wrong_state: 409,
  stale_write: 409,
  missing_state: 409,
  stale_result: 409,
  cancelled: 499,
  index_unavailable: 503,
  stale_members: 409,
  retry_reused: 409,
  batch_sequence: 409,
  conflict: 409,
  stale_base: 409,
  name_taken: 409,
  not_proposed: 409,
  unknown_checkpoint: 404,
  no_changes: 422,
  too_large: 413,
  patch_failed: 422,
  stale_precondition: 409,
  graph_unavailable: 503,
  incomplete_graph: 422,
  generated_reference: 422,
  ambiguous_reference: 422,
  locator_changed: 422,
  name_conflict: 409,
  expectation_required: 428,
  replay_capacity: 429,
  invalid_record: 500,
};

/**
 * Whether a refusal code names a fault in the service or its store, and not
 * something the caller did. A host reports these as it reports any other
 * failure, besides answering with the code.
 */
export function isFault(code: string): boolean {
  return code === 'invalid_record';
}

/**
 * The HTTP status a refusal code answers with, for the codes of this
 * package, the authority and the migrator. Anything it does not list is 403:
 * the caller was understood and refused.
 */
export function statusOf(code: string): number {
  return STATUS[code] ?? 403;
}

/** A refusal from the service, with its stable code and HTTP status. */
export class WorkspaceRefusal extends Error {
  readonly code: string;
  readonly status: number;
  readonly details: WorkspaceErrorDetails | undefined;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: WorkspaceErrorDetails
  ) {
    super(message);
    this.name = 'WorkspaceRefusal';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}
