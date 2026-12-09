import { decodeRecord } from '@thaddeus.run/store';

import { digest, isRecord } from './codec';
import { revisionId } from './history';

/**
 * A read-through cache for the trusted format's immutable objects, such as
 * `ObjectCache` from `@thaddeus.run/cache` built over the migrator's backend
 * with `verifyTrustedObject`. The migrator asks it only for sealed content
 * and revision records, and only on reads that serve a caller; steps that
 * must prove what the backend holds read the backend.
 */
export interface TrustedObjectCache {
  get(name: string): Promise<Uint8Array | undefined>;
  evict(name: string): Promise<void>;
}

const HEX = '[0-9a-f]{64}';
// trusted/<tenant>/<repo digest>/content/<path digest>/<content id>
const CONTENT_NAME = new RegExp(
  `^trusted/[a-z0-9-]{1,63}/${HEX}/content/(${HEX})/(${HEX})$`
);
// trusted/<tenant>/<repo digest>/revision/<revision>
const REVISION_NAME = new RegExp(
  `^trusted/[a-z0-9-]{1,63}/${HEX}/revision/(${HEX})$`
);
const CONTENT_ID = new RegExp(`^${HEX}$`);

/**
 * Whether `bytes` are the immutable trusted-format object `name` names, as
 * an object cache's verifier. Two kinds pass, and nothing else:
 *
 * - A sealed file at `.../content/<path digest>/<content id>`: a version 1
 *   content record whose path hashes to the name's path digest and whose
 *   content id is the name's. Key custody's seal binds the tenant,
 *   repository and path, and the migrator checks the opened bytes against
 *   the content id, so a record that passes here and was swapped in storage
 *   still fails when it is opened.
 * - A revision at `.../revision/<revision>`: a version 1 revision record
 *   whose entries hash to the revision id.
 *
 * Every other key is mutable or bookkeeping (state, cursors, consents,
 * heads, policy) and is refused, so a cache built with this verifier can
 * never keep it.
 */
export function verifyTrustedObject(name: string, bytes: Uint8Array): boolean {
  const content = CONTENT_NAME.exec(name);
  if (content !== null) return isContent(bytes, content[1], content[2]);
  const revision = REVISION_NAME.exec(name);
  if (revision !== null) return isRevision(bytes, revision[1]);
  return false;
}

function decoded(bytes: Uint8Array): unknown {
  try {
    return decodeRecord(bytes);
  } catch {
    return undefined;
  }
}

function isContent(
  bytes: Uint8Array,
  pathDigest: string | undefined,
  contentId: string | undefined
): boolean {
  const record = decoded(bytes);
  if (!isRecord(record) || record.v !== 1) return false;
  const { path, size, sealed } = record;
  return (
    typeof path === 'string' &&
    digest('thaddeus.migrate.path', path) === pathDigest &&
    record.contentId === contentId &&
    typeof size === 'number' &&
    Number.isSafeInteger(size) &&
    size >= 0 &&
    isRecord(sealed) &&
    sealed.v === 1 &&
    Number.isSafeInteger(sealed.keyVersion) &&
    sealed.nonce instanceof Uint8Array &&
    sealed.ciphertext instanceof Uint8Array
  );
}

function isRevision(bytes: Uint8Array, id: string | undefined): boolean {
  const record = decoded(bytes);
  if (!isRecord(record) || record.v !== 1 || record.id !== id) return false;
  const { entries } = record;
  if (
    !Array.isArray(entries) ||
    !entries.every(
      (e: unknown) =>
        Array.isArray(e) &&
        e.length === 2 &&
        typeof e[0] === 'string' &&
        typeof e[1] === 'string' &&
        CONTENT_ID.test(e[1])
    )
  ) {
    return false;
  }
  const pairs = entries as [string, string][];
  return (
    revisionId(pairs.map(([path, contentId]) => ({ path, contentId }))) === id
  );
}
