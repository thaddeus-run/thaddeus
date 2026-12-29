// The bounds every workspace call keeps. A call that would pass one is
// refused with `too_large` or answers a page with a cursor, so one request
// never costs more than these whatever the repository holds.

const MIB: number = 1024 * 1024;

/** The most files one write or one read names. */
export const CALL_FILES = 200;

/**
 * The most plaintext bytes one write carries, one read answers, and one
 * patch or one query opens.
 */
export const CALL_BYTES: number = 8 * MIB;

/**
 * The most bytes of one file a workspace writes or patches. A request body
 * is base64 inside JSON, and a host such as ThadHub holds the body, the
 * file and its sealed record in one 128 MB isolate at once. A larger file
 * that came in with a migration is read in slices and cannot be replaced
 * through a workspace.
 */
export const FILE_BYTES: number = CALL_BYTES;

/** The most entries one page of a file listing or a change listing holds. */
export const PAGE_ENTRIES = 1000;

/**
 * The most paths one listing page looks at. A caller whose grants reach few
 * paths can get a short or empty page with a cursor to go on from.
 */
export const PAGE_INSPECT = 20_000;

/** The most workspaces one page of a workspace listing holds. */
export const PAGE_WORKSPACES = 100;

/** Each proposal can require a full set of signed evidence and budget reads. */
export const QUEUE_PAGE = 8;

/** The most matches one query page answers. */
export const QUERY_MATCHES = 200;

/** The most characters of a matching line a query answers. */
export const QUERY_LINE = 400;

/** The most characters of a query's search text. */
export const QUERY_TEXT = 1024;

/** The most files one patch changes, and the most edits in one of them. */
export const PATCH_FILES = 50;
export const PATCH_EDITS = 200;

/** The most keys a workspace is shared with besides its owner. */
export const MEMBERS = 64;

/** The most characters of a workspace's name or of a retry id. */
export const NAME_LENGTH = 128;

/**
 * How often a write starts over when another process appended to the
 * workspace first, before it refuses with `conflict`. Starting over costs
 * one read and one create, and never seals a file twice. Of k processes
 * appending to one workspace at once, one wins each round, so a write
 * loses all of these with a chance of ((k - 1) / k) to this power.
 */
export const APPEND_TRIES = 32;
