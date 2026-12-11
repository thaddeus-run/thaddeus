import type { SealedContent } from '@thaddeus.run/authority';

import { digest } from './codec';
import type { FileFacts } from './patch';

// Where the trusted-service format (`thaddeus.trusted-repo.v1`) keeps a
// repository's immutable objects, and the records it keeps there. The
// migrator writes them when it moves a repository in; remote workspaces
// (`@thaddeus.run/workspace`) read the same revisions as their base and seal
// the files an agent changes under the same content names, so a file two
// workspaces hold is stored once and a later landing needs no second upload.

// A file by the path it is sealed under and the BLAKE3 address of its bytes.
interface Named {
  readonly path: string;
  readonly contentId: string;
}

/**
 * The digest a repository's records are filed under, from its name: the
 * third segment of every key under `trusted/<tenant>/` and
 * `migrate/<tenant>/`. ThadHub's usage page names a storage count by it.
 */
export const repositoryKey = (repo: string): string =>
  digest('thaddeus.migrate.name', repo);

/** The prefix of every trusted-format record of one repository. */
export const trustedPrefix = (tenant: string, repo: string): string =>
  `trusted/${tenant}/${repositoryKey(repo)}/`;

/** The key of one sealed file: `…/content/<path digest>/<content id>`. */
export const contentKey = (tenant: string, repo: string, f: Named): string =>
  `${trustedPrefix(tenant, repo)}content/${digest('thaddeus.migrate.path', f.path)}/${f.contentId}`;

/** The key of a sealed file's facts record, beside its content. */
export const factsKey = (tenant: string, repo: string, f: Named): string =>
  `${trustedPrefix(tenant, repo)}content-facts/${digest('thaddeus.migrate.path', f.path)}/${f.contentId}`;

/** The key of one revision's entries: `…/revision/<revision>`. */
export const revisionKey = (
  tenant: string,
  repo: string,
  revision: string
): string => `${trustedPrefix(tenant, repo)}revision/${revision}`;

/** A sealed file as stored under `contentKey`. */
export interface StoredContent {
  readonly v: 1;
  readonly path: string;
  readonly contentId: string;
  readonly size: number;
  readonly sealed: SealedContent;
}

// A sealed file's FileFacts, in a small record of its own so the patches
// step can read them without decoding the content record. `putMany` writes
// it before the content record; a file uploaded before facts were recorded
// has none. Verify checks it against the file's bytes.
export interface StoredFacts extends FileFacts {
  readonly v: 1;
  readonly path: string;
  readonly contentId: string;
}

/** A revision as stored under `revisionKey`: every path and its content id. */
export interface StoredRevision {
  readonly v: number;
  readonly id: string;
  readonly entries: readonly (readonly [string, string])[];
}
