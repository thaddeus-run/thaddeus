import {
  type Authority,
  AuthorityError,
  type Authorization,
  type KeyCustody,
  type SealedContent,
  type ServiceHeadRecord,
} from '@thaddeus.run/authority';
import { type HeadRecord, verifyHead } from '@thaddeus.run/log';
import {
  address,
  type Backend,
  decodeRecord,
  encodeRecord,
  type EncryptedObject,
} from '@thaddeus.run/store';

import {
  base64url,
  byCodeUnit,
  decodeUtf8,
  digest,
  isRecord,
  pad,
  recordKey,
  utf8,
} from './codec';
import { type Consent, decodeConsent } from './consent';
import { MigrationError, unsupported } from './errors';
import {
  checkGraph,
  checkRecord,
  type Evidence,
  EVIDENCE_KINDS,
  type EvidenceGraph,
  type EvidenceKind,
  type EvidenceRecord,
  evidenceRecords,
  fromRecords,
  type ObjectRef,
  type VerifiedEvidence,
  verifyEvidence,
} from './evidence';
import { changedPaths, type Entry, revisionId } from './history';
import type { TrustedObjectCache } from './objects';
import {
  type FileFacts,
  fileFacts,
  PATCH_EDIT_BUDGET,
  patchFromFacts,
  type PatchLines,
  patchLines,
  patchWork,
  type StoredFilePatch,
  storedPatchFor,
  wholePatchBytes,
} from './patch';
import {
  checkLocalHistory,
  checkReceipt,
  fingerprint,
  readReceipt,
  type Receipt,
  receiptKey,
} from './receipt';
import {
  buildReport,
  evidenceDigest,
  Inventory,
  namesDigest,
  type Report,
  reportWith,
} from './report';
import {
  holder,
  readChunk,
  readHistory,
  readRecord,
  requireMeta,
  type SummaryMeta,
  writeSummary,
} from './summary';
import {
  contentKey,
  factsKey,
  repositoryKey,
  type StoredContent,
  type StoredFacts,
  trustedPrefix,
} from './trusted';
import {
  buildWhy,
  claimText,
  forgetWhy,
  readOp,
  readProvenance,
  readSourceHead,
  readWhyVersion,
  recordedOf,
  type VersionWhy,
  WHY_BYTES,
  WHY_PAGE,
  whyBuilt,
} from './why';

/** The trusted-service repository format a migration writes. */
export const TRUSTED_FORMAT = 'thaddeus.trusted-repo.v1';
export const ARCHIVE_FORMAT = 'thaddeus.migration-archive.v1';

// How far a consent's issue time may be ahead of the service clock.
const SKEW_MS = 5 * 60 * 1000;

export type MigrationPhase =
  | 'receiving'
  | 'importing'
  | 'verified'
  | 'cutover'
  | 'rolled_back';

// The phases of a migration that has not been cut over or rolled back.
const PENDING: readonly MigrationPhase[] = [
  'receiving',
  'importing',
  'verified',
];

/**
 * One entry in a repository's migration state log. The log only grows, and
 * each entry names the consent it acts on and who asked for it.
 */
export interface MigrationState {
  readonly v: 1;
  readonly seq: number;
  readonly state: MigrationPhase;
  readonly consent: string;
  readonly at: number;
  readonly principal: string;
  readonly subject: string;
  readonly credential: string;
  // The report digest a verification established.
  readonly report?: string;
  // The signed transfer this migration must reproduce, if it came from a trusted host.
  readonly portable?: string;
}

/** A file one migrated version holds. */
export interface FileRef {
  readonly path: string;
  readonly contentId: string;
}

export interface FileUpload extends FileRef {
  readonly bytes: Uint8Array;
}

export interface Progress {
  readonly consent: string;
  readonly files: number;
  readonly missing: number;
}

/**
 * Where a verification stands. Until every file is checked it says how many
 * are; the slice that checks the last one returns the report.
 */
export type VerifyProgress =
  | { readonly done: false; readonly checked: number; readonly total: number }
  | { readonly done: true; readonly report: Report };

/**
 * Where building a consent's patches stands: how many (version, changed
 * path) pairs have a stored patch, out of how many in all.
 */
export interface PatchProgress {
  readonly done: boolean;
  readonly built: number;
  readonly total: number;
}

/** How many evidence records a consent has received so far. */
export interface EvidenceProgress {
  readonly consent: string;
  readonly received: number;
}

export interface Cutover {
  readonly views: readonly {
    readonly view: string;
    readonly head: ServiceHeadRecord;
  }[];
}

/** One version of a cut-over view, as a service head record names it. */
export interface MigratedVersion {
  readonly version: number;
  readonly revision: string;
  // When the service recorded this version, in milliseconds.
  readonly at: number;
}

/**
 * One version of a cut-over view as a reader sees it: what identifies the
 * version, the view's head version when it was read, and the files of the
 * version the reader may read.
 */
export interface Snapshot extends MigratedVersion {
  readonly head: number;
  readonly entries: Entry[];
}

/**
 * One path a version changed. `before` and `after` are content ids, null on
 * the side where the file is absent.
 */
export interface FileChange {
  readonly path: string;
  readonly before: string | null;
  readonly after: string | null;
}

/**
 * The paths one version changed that an authorization may read, and how many
 * changed paths it may not.
 */
export interface VersionChanges {
  readonly changed: FileChange[];
  readonly hidden: number;
}

/**
 * What is stored about one changed file beside its patch: the bytes of text
 * the patch serves and its lines. `lines` is null for a patch stored before
 * lines were. `bytes` is null for a file whose lines `countPatchLines`
 * counted where the migration had stored no size.
 */
export interface PatchStats {
  readonly bytes: number | null;
  readonly lines: PatchLines | null;
}

export interface MigratorOptions {
  readonly authority: Authority;
  readonly custody: KeyCustody;
  // The service's durable state, usually the backend the authority uses.
  readonly backend: Backend;
  readonly now?: () => number;
  // The plaintext bytes after which a verify slice ends; VERIFY_BYTES
  // unless a test sets a smaller budget.
  readonly verifyBytes?: number;
  // The plaintext bytes after which a patches slice ends; PATCH_BYTES
  // unless a test sets a smaller budget.
  readonly patchBytes?: number;
  // The bytes of claim text after which a `why` page ends; WHY_BYTES
  // unless a test sets a smaller budget.
  readonly whyBytes?: number;
  // Whether `seedPatches` may run. Only a host that serves test hooks sets
  // it, as the hub does on its test stages; any other migrator refuses.
  readonly testHooks?: boolean;
  // Where reads that serve a caller find sealed content and revisions
  // before the backend: an object cache over `backend` whose verifier is
  // `verifyTrustedObject`. See `TrustedObjectCache`.
  readonly contentCache?: TrustedObjectCache;
}

// Every record a consent received, by `kind/key`, sorted, and their digest.
// `export` reads the evidence back through it.
interface StoredIndex {
  readonly v: 1;
  readonly consent: string;
  readonly keys: readonly string[];
  readonly digest: string;
}

interface StoredEvidence extends EvidenceRecord {
  readonly v: number;
}

// The value of an encrypted object's received marker: the object as one
// consent received it, with its ciphertext left out. The ciphertext is
// stored once per repository under the address that binds it.
interface ReceivedObject {
  readonly v: number;
  readonly object: Omit<EncryptedObject, 'ciphertext'> & {
    readonly ciphertext: null;
  };
}

interface StoredCount {
  readonly v: number;
  readonly received: number;
}

// How far verification of a consent's files has got: the next file to open
// is entry `offset` of file chunk `chunk`, and `checked` files come before
// it in summary order.
interface VerifyCursor {
  readonly v: 1;
  readonly chunk: number;
  readonly offset: number;
  readonly checked: number;
}

// The sizes of the files of one chunk that verification has opened so far,
// in chunk order.
interface StoredSizes {
  readonly v: 1;
  readonly chunk: number;
  readonly sizes: readonly number[];
}

// How far building a consent's patches has got: the next pair is the
// `offset`th changed path of version `version` of the `view`th view of the
// summary, `built` pairs come before it, and there are `total` in all. It
// is done when `built` reaches `total`.
interface PatchCursor {
  readonly v: 1;
  readonly view: number;
  readonly version: number;
  readonly offset: number;
  readonly built: number;
  readonly total: number;
}

// One file's patch in one version of a view. `before` and `after` are the
// bytes of the file on each side, null where it is absent, and `size` the
// bytes of the stored patch text, 0 when there is none, so a part can be
// sized without opening anything. `sealed` holds, sealed under the file's
// path, a PatchHeader line and then the patch text.
interface PatchRecord {
  readonly v: 1;
  readonly before: number | null;
  readonly after: number | null;
  readonly size: number;
  readonly sealed: SealedContent;
}

// How many bytes of patch text one stored patch serves, in a small record
// beside it, so a change page can cut a version's patches into parts without
// reading them: a PatchRecord with text is read from R2 once it is over 32
// KiB. `bytes` is the stored text's size, or for a whole patch what
// `wholePatchBytes` gives from both sides' facts, or 0 for a binary file.
// `additions`, `deletions` and `lines` are the patch's PatchLines, so the
// page can also say how much a version changed; a record written before
// they were stored has none until `countPatchLines` adds them. A record
// that `countPatchLines` wrote for a file with no size stored has lines and
// no `bytes`. `revision` and `previous` are the PatchHeader's,
// so a record left from an earlier consent's history is not used. Nothing in
// it is sealed: it holds no text, and revisions are in the clear in head
// records already.
interface PatchSizeRecord {
  readonly v: 1;
  readonly revision: string;
  readonly previous: string | null;
  readonly bytes?: number;
  readonly additions?: number;
  readonly deletions?: number;
  readonly lines?: number;
}

// What a sealed patch says it is. Sealing it with the text binds the patch
// to its view, version, revision and kind as custody binds it to its path,
// so a record moved to another key is refused. `revision` and `previous`
// are the revisions the version and the version before it held when the
// patch was built (`previous` is null at version 0): a record left from an
// earlier consent whose history differed on either side names another and
// is not served. `form` is `text` for stored patch text, `whole` for a
// patch built from both versions when served, and `binary`.
interface PatchHeader {
  readonly v: 1;
  readonly view: string;
  readonly version: number;
  readonly revision: string;
  readonly previous: string | null;
  readonly kind: StoredFilePatch['kind'];
  readonly form: 'text' | 'whole' | 'binary';
  readonly before: number | null;
  readonly after: number | null;
  readonly size: number;
}

// Where a patch belongs: a version of a view, that version's revision and
// the revision of the version before it, null at version 0.
interface PatchAt {
  readonly view: string;
  readonly version: number;
  readonly revision: string;
  readonly previous: string | null;
}

// One pair's patch and the bytes of each side it was built from.
interface BuiltPatch {
  readonly patch: StoredFilePatch;
  readonly before: number | null;
  readonly after: number | null;
  // What diffing the pair may cost (`patchWork`), or 0 when its facts
  // settled the patch without a diff.
  readonly work: number;
  // The bytes of patch text it serves and the lines it adds, deletes and
  // holds, for its PatchSizeRecord.
  readonly bytes: number;
  readonly lines: PatchLines;
}

// One pair's header and what is sealed: the header line, then the text.
interface PlainPatch {
  readonly header: PatchHeader;
  readonly plaintext: Uint8Array;
  readonly work: number;
  readonly bytes: number;
  readonly lines: PatchLines;
}

// One pair's header and its sealed plaintext.
interface SealedPatch {
  readonly header: PatchHeader;
  readonly sealed: SealedContent;
  readonly work: number;
  readonly bytes: number;
  readonly lines: PatchLines;
}

// A consent with its evidence loaded and checked, for `export`.
interface Loaded {
  readonly token: string;
  readonly consent: Consent;
  readonly records: readonly EvidenceRecord[];
  readonly verified: VerifiedEvidence;
}

// One record of an evidence part that passed its checks, and the value of
// its received marker.
interface Checked {
  readonly record: EvidenceRecord;
  readonly marker: Uint8Array;
}

// How many keys a scan of stored records reads at a time.
const SCAN_PAGE = 1_000;

/** The most files one `putMany` batch holds. */
export const BATCH_FILES = 200;

/**
 * The most plaintext bytes a `putMany` batch of several files holds. One
 * larger file goes in a batch of its own, and the host bounds its size.
 */
export const BATCH_BYTES: number = 8 * 1024 * 1024;

/**
 * The most files a host lists in one answer to `missing`, whatever limit is
 * asked. A client uploads them and asks again until the list is empty.
 */
export const MISSING_LIMIT = 5_000;

/**
 * The most bytes of one evidence part of several records as a host
 * receives it: a header record that lists the records, with each encrypted
 * object's ciphertext replaced by its length, then the raw ciphertexts. A
 * part of one record may be larger, up to the host's own bound.
 */
export const EVIDENCE_PART_BYTES: number = 8 * 1024 * 1024;

/**
 * The most records one evidence part holds, whatever their size. Each is
 * checked as it arrives, signatures included: in process 12,000 small
 * records took about 7 s, past the 5 s a request may use.
 */
export const EVIDENCE_PART_RECORDS = 4_000;

/** The most files one `verifyNext` slice opens; a larger limit is cut to it. */
export const VERIFY_FILES = 500;

/**
 * The plaintext bytes after which a `verifyNext` slice ends. A slice opens
 * at least one file, so it holds at most this plus one file.
 */
export const VERIFY_BYTES: number = 64 * 1024 * 1024;

/**
 * The most (version, changed path) pairs one `patches` slice builds; a
 * larger limit is cut to it.
 */
export const PATCH_FILES = 200;

/**
 * The bytes of files a `patches` slice reads, opened or only looked up,
 * after which it ends. A slice builds at least one pair, so it reads at
 * most this plus one pair's two files.
 */
export const PATCH_BYTES: number = 64 * 1024 * 1024;

// A content id: the hex blake3 address of a file's bytes.
const CONTENT_ID = /^[0-9a-f]{64}$/;

const fileKey = (f: FileRef): string => `${f.path}\0${f.contentId}`;

// `trusted/` holds the repository in the trusted-service format: sealed
// content, the revisions service head records name, and each migrated
// version's patches. `migrate/` holds how it got there: consents, the
// original signed evidence and the state log.
//
// Under `trusted/<tenant>/<repo digest>/`:
//   content/<path digest>/<content id>                 a sealed file
//   content-facts/<path digest>/<content id>           its FileFacts
//   revision/<revision>                                a revision's entries
//   patch/<view digest>/<version>/<path digest>        a file's patch
//   patch-size/<view digest>/<version>/<path digest>   its bytes and lines
//
// Under `migrate/<tenant>/<repo digest>/`:
//   consent/<consent>                 the owner's consent token
//   evidence/<kind>/<key>             each original signed record, once
//   received/<consent>/<kind>/<key>   a record received under a consent;
//                                     for an object, the object as that
//                                     consent received it, no ciphertext
//   count/<consent>                   how many records it has received
//   index/<consent>                   the received records and their digest
//   summary/<consent>/...             what later steps read (see summary.ts)
//   verify/<consent>/cursor           how far verification has got
//   verify/<consent>/sizes/<n>        sizes of the opened files of chunk n
//   patches/<consent>/cursor          how far building patches has got
//   state/<seq>                       the state log
const migratePrefix = (tenant: string, repo: string): string =>
  `migrate/${tenant}/${repositoryKey(repo)}/`;
const consentKey = (base: string, consent: string): string =>
  `${base}consent/${consent}`;
const evidenceKey = (base: string, name: string): string =>
  `${base}evidence/${name}`;
const countKey = (base: string, consent: string): string =>
  `${base}count/${consent}`;
const receivedPrefix = (base: string, consent: string): string =>
  `${base}received/${consent}/`;
const indexKey = (base: string, consent: string): string =>
  `${base}index/${consent}`;
const summaryPrefix = (base: string, consent: string): string =>
  `${base}summary/${consent}/`;
const cursorKey = (base: string, consent: string): string =>
  `${base}verify/${consent}/cursor`;
const sizesKey = (base: string, consent: string, chunk: number): string =>
  `${base}verify/${consent}/sizes/${pad(chunk)}`;
const patchCursorKey = (base: string, consent: string): string =>
  `${base}patches/${consent}/cursor`;
// View names may hold `/`, so a view is filed under a digest of its name, as
// the summary files its history.
const patchKey = (
  tenant: string,
  repo: string,
  view: string,
  version: number,
  path: string
): string =>
  `${trustedPrefix(tenant, repo)}patch/${digest('thaddeus.migrate.view', view)}/${pad(version)}/${digest('thaddeus.migrate.path', path)}`;
const patchSizeKey = (
  tenant: string,
  repo: string,
  view: string,
  version: number,
  path: string
): string =>
  `${trustedPrefix(tenant, repo)}patch-size/${digest('thaddeus.migrate.view', view)}/${pad(version)}/${digest('thaddeus.migrate.path', path)}`;

function invalid(message: string): never {
  throw new MigrationError('invalid_evidence', message);
}

// Refuses a limit that is not a positive whole number.
function checkLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new MigrationError('malformed', 'a limit is a positive whole number');
  }
}

// A count a record may hold: a whole number from 0.
const isCount = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

// The lines a patch-size record holds, or null for one written before lines
// were stored or whose lines are not counts.
function recordLines(record: PatchSizeRecord): PatchLines | null {
  const { additions, deletions, lines } = record;
  return isCount(additions) && isCount(deletions) && isCount(lines)
    ? { additions, deletions, lines }
    : null;
}

// One pair's PatchHeader and what is sealed for it: the header line, then
// the patch text when it is stored, encoded once. The patches step and
// `seedPatches` both seal what it returns.
function patchPlaintext(at: PatchAt, built: BuiltPatch): PlainPatch {
  const { patch } = built;
  const text = patch.text ?? '';
  const size = Buffer.byteLength(text, 'utf8');
  const header: PatchHeader = {
    v: 1,
    view: at.view,
    version: at.version,
    revision: at.revision,
    previous: at.previous,
    kind: patch.kind,
    form: patch.binary ? 'binary' : patch.whole ? 'whole' : 'text',
    before: built.before,
    after: built.after,
    size,
  };
  const head = utf8(`${JSON.stringify(header)}\n`);
  const plaintext = new Uint8Array(head.length + size);
  plaintext.set(head);
  new TextEncoder().encodeInto(text, plaintext.subarray(head.length));
  return {
    header,
    plaintext,
    work: built.work,
    bytes: built.bytes,
    lines: built.lines,
  };
}

// Every path whose content differs between two trees, sorted, with its
// content id on each side; null where the file is absent.
function fileChanges(
  before: readonly Entry[],
  after: readonly Entry[]
): FileChange[] {
  const idBefore = new Map(before.map((e) => [e.path, e.contentId]));
  const idAfter = new Map(after.map((e) => [e.path, e.contentId]));
  return changedPaths(before, after).map((path) => ({
    path,
    before: idBefore.get(path) ?? null,
    after: idAfter.get(path) ?? null,
  }));
}

/**
 * Follow one link back from a signed head. Browsing and search both need
 * the record its successor names, even if another record at that version
 * also has a valid signature.
 */
export async function previousHead(
  authority: Authority,
  child: ServiceHeadRecord
): Promise<ServiceHeadRecord> {
  const { tenant, repo, view } = child;
  const version = child.version - 1;
  const record = await authority
    .headAt(tenant, repo, view, version)
    .catch((error: unknown) => {
      if (!(error instanceof AuthorityError)) throw error;
      throw new MigrationError(
        'invalid_evidence',
        `the service head record for ${view} version ${version} is not genuine`
      );
    });
  if (record === null) {
    throw new MigrationError(
      'incomplete',
      `the service head record for ${view} version ${version} is missing`
    );
  }
  if (record.id !== child.previous) {
    throw new MigrationError(
      'invalid_evidence',
      `the service head record for ${view} version ${version} is not the one version ${child.version} follows`
    );
  }
  return record;
}

/**
 * Moves keyless repositories into trusted-service storage. Every step names
 * an authorization from the service's `Authority`, and only the repository
 * owner the consent names may run them:
 *
 * 1. `openEvidence` (edit) accepts the owner's consent. `addEvidence` (edit)
 *    takes the original signed records in parts, checks each record as it
 *    arrives and keeps it unchanged. `finishEvidence` (edit) checks how the
 *    records fit together and stores a summary that every later step reads
 *    instead of the evidence. `begin` runs the three in turn.
 * 2. `putMany` (edit) takes a batch of files the owner decrypted on its own
 *    machine, checks each hashes to the content id the owner signed and
 *    seals it under the repository's data key; `put` takes one. `missing`
 *    says what is left, so an interrupted import resumes where it stopped.
 * 3. `patches` (read and edit) builds the patch of every file each version
 *    changed, a slice at a time with a stored cursor: it opens both sides
 *    and seals the patch under the file's path. `patchesAt` serves them
 *    after cutover.
 * 4. `verifyNext` (read) refuses until the patches are built, then opens
 *    the next slice of sealed files again and checks each, keeping a
 *    cursor; the last slice compares the reconstructed history with the
 *    revisions the owner signed. `verify` runs it to the end.
 * 5. `cutover` (integrate) refuses if the source moved, then replays every
 *    source version as a service head record.
 * 6. `rollback` (integrate) withdraws the trusted copy while nothing has
 *    been built on it; the keyless source was never changed.
 * 7. `export` (read) writes a deterministic archive of the evidence and the
 *    files that `verifyArchive` checks offline.
 */
export class Migrator {
  readonly #authority: Authority;
  readonly #custody: KeyCustody;
  readonly #backend: Backend;
  readonly #now: () => number;
  readonly #verifyBytes: number;
  readonly #patchBytes: number;
  readonly #whyBytes: number;
  readonly #testHooks: boolean;
  readonly #contentCache: TrustedObjectCache | undefined;
  readonly #locks = new Map<string, Promise<unknown>>();
  // The newest migration state `served` has read per repository, null when
  // it found none.
  readonly #newest = new Map<string, MigrationState | null>();

  constructor(options: MigratorOptions) {
    if (typeof options.backend.putIfAbsent !== 'function') {
      throw new TypeError('a migrator needs a backend with atomic create');
    }
    this.#authority = options.authority;
    this.#custody = options.custody;
    this.#backend = options.backend;
    this.#now = options.now ?? Date.now;
    this.#verifyBytes = options.verifyBytes ?? VERIFY_BYTES;
    this.#patchBytes = options.patchBytes ?? PATCH_BYTES;
    this.#whyBytes = options.whyBytes ?? WHY_BYTES;
    this.#testHooks = options.testHooks === true;
    this.#contentCache = options.contentCache;
  }

  /** The DID of the service this migrator writes for. */
  get service(): string {
    return this.#authority.did;
  }

  /** The newest migration state for a repository, or null before any. */
  async status(tenant: string, repo: string): Promise<MigrationState | null> {
    const keys = await this.#backend.list(
      `${migratePrefix(tenant, repo)}state/`
    );
    const newest = [...keys].sort(byCodeUnit).at(-1);
    if (newest === undefined) return null;
    const state = await this.#read<MigrationState>(newest);
    if (state === undefined) return null;
    if (state.v !== 1) unsupported('migration state version', state.v);
    return state;
  }

  /**
   * The cutover a repository is served under right now, as the sequence of
   * that state in its migration state log, or null when it is not served:
   * never migrated, still being moved in, or rolled back. A rollback and a
   * new cutover give another sequence, so a caller that keeps anything
   * about a served repository, as remote workspaces do, can tell that the
   * repository it knew was withdrawn and written again.
   *
   * It is for a caller that asks on every request. `status` lists the state
   * log each time, which a backend without ordered keys answers by walking
   * the whole store. This lists it once per repository, also when it finds
   * no state, and then reads the log forward from the newest state it has
   * seen. Rollback removes the format record before deleting any files, so
   * even a rollback interrupted before its final state stops cached reads.
   */
  async served(tenant: string, repo: string): Promise<number | null> {
    const key = `${tenant}\n${repo}`;
    let newest = this.#newest.get(key);
    if (newest === undefined) newest = await this.status(tenant, repo);
    for (;;) {
      const next: MigrationState | undefined = await this.#read<MigrationState>(
        `${migratePrefix(tenant, repo)}state/${pad(newest === null ? 0 : newest.seq + 1)}`
      );
      if (next === undefined) break;
      if (next.v !== 1) unsupported('migration state version', next.v);
      newest = next;
    }
    this.#newest.set(key, newest);
    if (newest?.state !== 'cutover') return null;
    const format = await this.#backend.get(
      `${trustedPrefix(tenant, repo)}format`
    );
    return format === undefined ? null : newest.seq;
  }

  /**
   * Runs `work` while the repository stays served under the cutover
   * `generation` (as `served` answers it): under this migrator's lock for
   * the repository, which `cutover` and `rollback` take too, after reading
   * the migration state log forward. Answers null without running `work`
   * when the repository is no longer served under that cutover. Remote
   * workspaces land inside it, so a rollback in this process waits for a
   * landing that began, and a landing waits for a rollback that began and
   * then finds the repository withdrawn. The lock is this process's own.
   */
  whileServed<T>(
    tenant: string,
    repo: string,
    generation: number,
    work: () => Promise<T>
  ): Promise<T | null> {
    return this.#lock(tenant, repo, async () =>
      (await this.served(tenant, repo)) === generation ? work() : null
    );
  }

  /**
   * Accepts the owner's consent and the original signed records in one
   * call, for a caller that holds the whole evidence in memory. It checks
   * the whole evidence before anything is stored, so evidence that would be
   * refused leaves nothing behind, then does what `openEvidence`,
   * `addEvidence` and `finishEvidence` do in turn. It records only the move
   * to `importing`, as it did before evidence came in parts. Running it
   * again with the same consent resumes.
   */
  async begin(
    authorization: Authorization,
    token: string,
    evidence: Evidence,
    receipt?: Receipt
  ): Promise<Progress> {
    const { tenant, repo } = await this.#target(authorization, 'edit', true);
    const consent = decodeConsent(token);
    this.#accept(consent, tenant, repo, authorization);
    verifyEvidence(evidence, consent);
    if (receipt !== undefined) checkReceipt(receipt, consent);
    return this.#lock(tenant, repo, async () => {
      const { state, fresh } = await this.#start(tenant, repo, consent, token);
      if (fresh || state?.state === 'receiving') {
        await this.#add(
          migratePrefix(tenant, repo),
          consent.id,
          evidenceRecords(evidence)
        );
        if (receipt !== undefined)
          await this.#create(receiptKey(consent), encodeRecord(receipt));
        return this.#finish(
          tenant,
          repo,
          authorization,
          state,
          consent,
          receipt
        );
      }
      return this.#progress(tenant, repo, consent.id);
    });
  }

  /**
   * Accepts the owner's consent and starts receiving its evidence. Running
   * it again with the same consent changes nothing and reports how many
   * records arrived. A newer consent from the same owner for a source that
   * moved replaces the pending one and keeps the files already sealed.
   * Another source cannot take over a pending migration.
   */
  async openEvidence(
    authorization: Authorization,
    token: string
  ): Promise<EvidenceProgress> {
    const { tenant, repo } = await this.#target(authorization, 'edit', true);
    return this.#lock(tenant, repo, async () => {
      const consent = decodeConsent(token);
      this.#accept(consent, tenant, repo, authorization);
      const { state, fresh } = await this.#start(tenant, repo, consent, token);
      if (fresh) {
        await this.#transition(
          tenant,
          repo,
          state,
          'receiving',
          consent.id,
          authorization
        );
      }
      return {
        consent: consent.id,
        received: await this.#count(migratePrefix(tenant, repo), consent.id),
      };
    });
  }

  /**
   * Takes one part of the evidence: original signed records, each filed
   * under its kind and the key its content gives it. Every record is
   * checked on its own (signatures, address and key) before any is stored,
   * so a part with one bad record stores nothing. A record that arrives
   * twice is kept once. How the records fit together is checked by
   * `finishEvidence`.
   */
  async addEvidence(
    authorization: Authorization,
    records: readonly EvidenceRecord[]
  ): Promise<EvidenceProgress> {
    const { tenant, repo } = await this.#target(authorization, 'edit', true);
    return this.#lock(tenant, repo, async () => {
      const { state } = await this.#owned(tenant, repo, authorization, [
        'receiving',
      ]);
      return {
        consent: state.consent,
        received: await this.#add(
          migratePrefix(tenant, repo),
          state.consent,
          records
        ),
      };
    });
  }

  /**
   * Checks how the records received under the consent fit together and
   * against the consent, then stores the summary later steps read and moves
   * the migration to `importing`. It reads every received record except
   * ciphertext: the one step whose memory grows with the repository, by
   * about 1 KB per operation. Refused evidence stays received, so the
   * owner can send what was missing and finish again.
   */
  async finishEvidence(authorization: Authorization): Promise<Progress> {
    const { tenant, repo } = await this.#target(authorization, 'edit', true);
    return this.#lock(tenant, repo, async () => {
      const { state, consent } = await this.#owned(
        tenant,
        repo,
        authorization,
        PENDING
      );
      if (state.state !== 'receiving') {
        return this.#progress(tenant, repo, state.consent);
      }
      return this.#finish(tenant, repo, authorization, state, consent);
    });
  }

  /**
   * Files the current consent needs that are not sealed yet, sorted, at
   * most `limit` of them. It reads the stored summary a chunk at a time and
   * stops once it has `limit`.
   */
  async missing(
    authorization: Authorization,
    limit?: number
  ): Promise<FileRef[]> {
    const { tenant, repo } = await this.#target(authorization, 'edit', true);
    if (limit !== undefined) checkLimit(limit);
    const { state } = await this.#owned(tenant, repo, authorization, [
      'importing',
      'verified',
    ]);
    const prefix = summaryPrefix(migratePrefix(tenant, repo), state.consent);
    const meta = await requireMeta(this.#backend, prefix);
    return this.#missing(tenant, repo, prefix, meta, limit);
  }

  /**
   * Seals one file the owner decrypted, as a batch of one. A file that is
   * already sealed is left as it is.
   */
  async put(
    authorization: Authorization,
    file: FileUpload
  ): Promise<'stored' | 'present'> {
    const { stored } = await this.putMany(authorization, [file]);
    return stored === 1 ? 'stored' : 'present';
  }

  /**
   * Seals a batch of files the owner decrypted, under one authorization.
   * A batch holds at most BATCH_FILES files and, when it holds more than
   * one, at most BATCH_BYTES of plaintext; a larger batch is refused as
   * `malformed`. Each file's bytes must hash to the content id the owner's
   * signed operations name, at a path some migrated version holds. Every
   * file is checked before any is sealed, so a batch with one bad file
   * seals nothing. A file already sealed, or sent twice in the batch,
   * counts as present.
   */
  async putMany(
    authorization: Authorization,
    files: readonly FileUpload[]
  ): Promise<{ stored: number; present: number }> {
    const { tenant, repo } = await this.#target(authorization, 'edit', true);
    if (!Array.isArray(files) || files.some((file) => !isRecord(file))) {
      throw new MigrationError('malformed', 'a batch is a list of files');
    }
    if (files.length > BATCH_FILES) {
      throw new MigrationError(
        'malformed',
        `a batch holds at most ${BATCH_FILES} files`
      );
    }
    let bytes = 0;
    for (const file of files) {
      if (file.bytes instanceof Uint8Array) bytes += file.bytes.length;
    }
    if (files.length > 1 && bytes > BATCH_BYTES) {
      throw new MigrationError(
        'malformed',
        `a batch of several files holds at most ${BATCH_BYTES} bytes`
      );
    }
    return this.#lock(tenant, repo, async () => {
      const { state, consent } = await this.#owned(
        tenant,
        repo,
        authorization,
        ['importing', 'verified']
      );
      const prefix = summaryPrefix(migratePrefix(tenant, repo), state.consent);
      const meta = await requireMeta(this.#backend, prefix);
      this.#live(consent);
      const belongs = holder(this.#backend, prefix, meta);
      for (const file of files) {
        if (!(await belongs(file))) {
          throw new MigrationError(
            'not_in_evidence',
            `no migrated version holds ${file.contentId} at ${file.path}`
          );
        }
        if (
          !(file.bytes instanceof Uint8Array) ||
          address(file.bytes) !== file.contentId
        ) {
          throw new MigrationError(
            'content_mismatch',
            `the bytes for ${file.path} do not hash to ${file.contentId}`
          );
        }
      }
      let stored = 0;
      for (const file of files) {
        const key = contentKey(tenant, repo, file);
        if ((await this.#backend.get(key)) !== undefined) continue;
        // The facts go first, so no content is sealed without them; a
        // batch stopped between the two writes leaves the file missing,
        // and sending it again writes both.
        const facts: StoredFacts = {
          v: 1,
          path: file.path,
          contentId: file.contentId,
          ...fileFacts(file.bytes),
        };
        await this.#backend.put(
          factsKey(tenant, repo, file),
          encodeRecord(facts)
        );
        const sealed = await this.#custody.seal(
          authorization,
          file.path,
          file.bytes
        );
        const record: StoredContent = {
          v: 1,
          path: file.path,
          contentId: file.contentId,
          size: file.bytes.length,
          sealed,
        };
        if (await this.#create(key, encodeRecord(record))) stored += 1;
      }
      return { stored, present: files.length - stored };
    });
  }

  /**
   * Builds the patch of every file each migrated version changed, a slice at
   * a time, after the uploads and before `verifyNext`. Each call takes the
   * (version, changed path) pairs after a stored cursor, in summary order:
   * it works out the patch and seals it under the file's path with `edit`.
   * The facts `putMany` stored with each file decide a binary or whole
   * patch without opening anything; a change within PATCH_TEXT_BYTES and
   * PATCH_TEXT_LINES is opened through key custody with `read` and diffed.
   * Only a modified text file within those bounds and the edit cap stores
   * patch text; every other change stores a sealed header that says what
   * it is. The cursor is stored after every pair. A slice ends after
   * `limit` pairs (at most PATCH_FILES), once it has opened PATCH_BYTES of
   * plaintext or once the pairs it diffed add up to PATCH_EDIT_BUDGET of
   * work (`patchWork`), and builds at least one. Refuses with `incomplete`
   * at the first file that is not sealed yet, keeping the patches built
   * before it. Both authorizations must cover the whole repository and be
   * the migrating owner's.
   */
  async patches(
    read: Authorization,
    edit: Authorization,
    limit: number
  ): Promise<PatchProgress> {
    const { tenant, repo } = await this.#target(edit, 'edit', true);
    const target = await this.#target(read, 'read', true);
    if (target.tenant !== tenant || target.repo !== repo) {
      throw new MigrationError(
        'wrong_target',
        `the read authorization is for ${target.tenant}/${target.repo}, not ${tenant}/${repo}`
      );
    }
    checkLimit(limit);
    const most = Math.min(limit, PATCH_FILES);
    return this.#lock(tenant, repo, async () => {
      const { state, consent } = await this.#owned(tenant, repo, edit, [
        'importing',
        'verified',
      ]);
      this.#owner(consent, read);
      this.#live(consent);
      const prefix = summaryPrefix(migratePrefix(tenant, repo), state.consent);
      const meta = await requireMeta(this.#backend, prefix);
      const cursor = await this.#patchSlice(
        tenant,
        repo,
        { read, edit },
        prefix,
        meta,
        state.consent,
        most
      );
      return {
        done: cursor.built >= cursor.total,
        built: cursor.built,
        total: cursor.total,
      };
    });
  }

  /**
   * Compares the trusted copy with the source before cutover, a slice at a
   * time. Each call opens sealed files after a stored cursor through key
   * custody, checks each hash and stores its size, until it has opened
   * `limit` files (at most VERIFY_FILES) or VERIFY_BYTES of plaintext. The
   * call that checks the last file also checks every file is still sealed
   * and every evidence record the consent received is still stored, builds
   * the report from the stored summary and sizes, and moves the migration to
   * `verified`. Refuses with `incomplete` until `patches` is done, and at
   * the first file that is not sealed yet, keeping what it checked before
   * it. Refuses with `malformed` once the chunks run out before the files
   * the summary counts. Once every file is checked, calling again rebuilds
   * the same report without opening a file.
   */
  async verifyNext(
    authorization: Authorization,
    limit: number
  ): Promise<VerifyProgress> {
    const { tenant, repo } = await this.#target(authorization, 'read', true);
    checkLimit(limit);
    const most = Math.min(limit, VERIFY_FILES);
    return this.#lock(tenant, repo, async () => {
      const { state, consent } = await this.#owned(
        tenant,
        repo,
        authorization,
        ['importing', 'verified']
      );
      const base = migratePrefix(tenant, repo);
      const prefix = summaryPrefix(base, state.consent);
      const meta = await requireMeta(this.#backend, prefix);
      if (!(await this.#patched(base, state.consent))) {
        throw new MigrationError('incomplete', 'patches are not built yet');
      }
      const { checked, chunk } = await this.#verifySlice(
        tenant,
        repo,
        authorization,
        prefix,
        meta,
        state.consent,
        most
      );
      if (checked < meta.files) {
        // Past the last chunk no slice can check another file, so asking
        // again would answer the same forever.
        if (chunk >= meta.chunks.length) {
          throw new MigrationError(
            'malformed',
            `verify stopped at ${checked} of ${meta.files} files: the stored summary names files its chunks do not hold`
          );
        }
        return { done: false, checked, total: meta.files };
      }
      // A file an earlier slice checked may have been lost since, and the
      // cursor is past it.
      const [lost] = await this.#missing(tenant, repo, prefix, meta, 1);
      if (lost !== undefined) {
        // Dropping the cursor makes the next verification start at the first
        // file, so the re-uploaded record is opened, not skipped. The stored
        // sizes are not reused: a cursor at the start reads none.
        await this.#backend.delete(cursorKey(base, state.consent));
        throw new MigrationError(
          'incomplete',
          `${lost.path} is no longer sealed; upload it again and verify again`
        );
      }
      await this.#checkStored(base, state.consent, meta);
      const report = reportWith(
        consent,
        meta.views,
        await this.#inventory(base, prefix, meta, state.consent),
        meta.evidence
      );
      const reportDigest = digest(
        'thaddeus.migrate.report.v1',
        JSON.stringify(report)
      );
      if (state.state !== 'verified' || state.report !== reportDigest) {
        await this.#transition(
          tenant,
          repo,
          state,
          'verified',
          state.consent,
          authorization,
          reportDigest
        );
      }
      return { done: true, report };
    });
  }

  /**
   * Runs `verifyNext` to the end, 500 files a slice, and returns the
   * report. Refuses with `incomplete` while files are missing or patches
   * are not built. A slice that checks no file is refused as `malformed`
   * instead of being asked again: it happens only when the stored summary
   * names more files than its chunks hold.
   */
  async verify(authorization: Authorization): Promise<Report> {
    let checked = -1;
    while (true) {
      const progress = await this.verifyNext(authorization, VERIFY_FILES);
      if (progress.done) return progress.report;
      if (progress.checked <= checked) {
        throw new MigrationError(
          'malformed',
          `verify stopped at ${progress.checked} of ${progress.total} files: the stored summary names files its chunks do not hold`
        );
      }
      checked = progress.checked;
    }
  }

  /**
   * Makes the verified copy the repository's history in the trusted service.
   * `latest` are the source's current signed head records, which the host
   * reads from the keyless server just before; if any pinned view has moved
   * the cutover is refused. Each source version becomes one service head
   * record at the same version, so an interrupted cutover resumes from the
   * last record it wrote. It reads one version's stored history at a time.
   */
  async cutover(
    authorization: Authorization,
    latest: readonly HeadRecord[]
  ): Promise<Cutover> {
    const { tenant, repo } = await this.#target(
      authorization,
      'integrate',
      true
    );
    return this.#lock(tenant, repo, async () => {
      const { state, consent } = await this.#owned(
        tenant,
        repo,
        authorization,
        ['verified', 'cutover']
      );
      const prefix = summaryPrefix(migratePrefix(tenant, repo), state.consent);
      if (state.state === 'verified') {
        const meta = await requireMeta(this.#backend, prefix);
        for (const pinned of consent.views) {
          const record = latest.find((r) => r.view === pinned.view);
          if (record === undefined) {
            throw new MigrationError(
              'malformed',
              `the current source head for ${pinned.view} is missing`
            );
          }
          const checked = verifyHead(record);
          if (
            !checked.ok ||
            record.owner !== consent.source.owner ||
            record.repo !== consent.source.repo
          ) {
            throw new MigrationError(
              'invalid_evidence',
              `the current source head for ${pinned.view} is not the owner's`
            );
          }
          if (record.id !== pinned.head) {
            throw new MigrationError(
              'source_moved',
              `${pinned.view} is at version ${record.version}, not the migrated version ${pinned.version}; migrate again with a new consent`
            );
          }
        }
        for (const view of meta.views) {
          for (const { version } of view.versions) {
            const current = await readHistory(
              this.#backend,
              prefix,
              view.view,
              version
            );
            await this.#create(
              `${trustedPrefix(tenant, repo)}revision/${current.revision}`,
              encodeRecord({
                v: 1,
                id: current.revision,
                entries: current.entries.map((e) => [e.path, e.contentId]),
              })
            );
          }
        }
      }
      const views: { view: string; head: ServiceHeadRecord }[] = [];
      const receipt = await readReceipt(this.#backend, consent, state.portable);
      const histories =
        receipt?.manifest.heads.map((chain) => ({
          view: chain[0].view,
          revisions: chain.map((h) => h.revision),
        })) ?? consent.views;
      for (const { view, revisions } of histories) {
        // A trusted host may have landed checkpoints since the original
        // migration. Replay those trees under this host's own authority.
        const entriesAt = async (
          version: number
        ): Promise<readonly Entry[]> => {
          if (receipt === null)
            return (await readHistory(this.#backend, prefix, view, version))
              .entries;
          const revision = revisions[version];
          if (revision === undefined)
            throw new MigrationError('incomplete', 'missing portable version');
          const entries = await this.#entries(tenant, repo, { revision });
          if (revisionId(entries) !== revision)
            throw new MigrationError('mismatch', 'portable revision changed');
          return entries;
        };
        let tip = await this.#tip(tenant, repo, view, revisions);
        let before: readonly Entry[] | undefined;
        for (
          let i = tip === null ? 0 : tip.version + 1;
          i < revisions.length;
          i++
        ) {
          const current = await entriesAt(i);
          before ??= i === 0 ? [] : await entriesAt(i - 1);
          tip = await this.#authority.advance(authorization, {
            view,
            expectedVersion: i === 0 ? null : i - 1,
            revision: revisions[i],
            changedPaths: changedPaths(before, current),
          });
          before = current;
        }
        if (tip === null) {
          throw new MigrationError('wrong_state', `${view} has no versions`);
        }
        views.push({ view, head: tip });
      }
      if (state.state === 'verified') {
        await this.#transition(
          tenant,
          repo,
          state,
          'cutover',
          state.consent,
          authorization
        );
      }
      return { views };
    });
  }

  /**
   * Withdraws the trusted copy and hands authority back to the keyless
   * source, which the migration never changed. Allowed while no service
   * history goes beyond what was migrated, so nothing is lost. It reads only
   * the stored consent, whose pinned revisions say what was migrated, so a
   * migration an older hub cut over rolls back too. The sealed content and
   * revisions are deleted; the consent, evidence and state log stay as the
   * record of what happened.
   */
  async rollback(authorization: Authorization): Promise<MigrationState> {
    const { tenant, repo } = await this.#target(
      authorization,
      'integrate',
      true
    );
    return this.#lock(tenant, repo, async () => {
      const { state, consent } = await this.#owned(
        tenant,
        repo,
        authorization,
        [...PENDING, 'cutover']
      );
      const receipt = await readReceipt(this.#backend, consent, state.portable);
      if (receipt !== null) {
        await checkLocalHistory(
          this.#backend,
          this.#authority.did,
          tenant,
          repo,
          receipt,
          false
        );
        if (
          (await this.#backend.list(`${trustedPrefix(tenant, repo)}workspace/`))
            .length > 0
        )
          throw new MigrationError(
            'diverged',
            'rollback would discard local workspaces'
          );
      } else {
        for (const pinned of consent.views)
          await this.#tip(tenant, repo, pinned.view, pinned.revisions);
      }
      // Withdraw cached reads first. A retry can delete the marker again.
      const prefix = trustedPrefix(tenant, repo);
      if (state.state === 'cutover')
        await this.#backend.delete(`${prefix}format`);
      for (const key of await this.#backend.list(prefix)) {
        await this.#backend.delete(key);
      }
      return this.#transition(
        tenant,
        repo,
        state,
        'rolled_back',
        state.consent,
        authorization
      );
    });
  }

  /**
   * A deterministic archive of the verified migration: the consent, every
   * original signed record and every migrated file. The same migration
   * always exports the same text, and `verifyArchive` checks it with no
   * service at hand. It is the one step that loads the whole evidence.
   */
  async export(authorization: Authorization): Promise<string> {
    const { tenant, repo } = await this.#target(authorization, 'read', true);
    return this.#lock(tenant, repo, async () => {
      const { state } = await this.#owned(tenant, repo, authorization, [
        'verified',
        'cutover',
      ]);
      const loaded = await this.#load(tenant, repo, state.consent);
      const sizes = new Map<string, number>();
      const files: { path: string; contentId: string; data: string }[] = [];
      for (const file of loaded.verified.files) {
        const bytes = await this.#openFile(tenant, repo, authorization, file);
        if (bytes === undefined) {
          throw new MigrationError('incomplete', `${file.path} is not sealed`);
        }
        sizes.set(fileKey(file), bytes.length);
        files.push({
          path: file.path,
          contentId: file.contentId,
          data: base64url(bytes),
        });
      }
      const report = buildReport(
        loaded.consent,
        loaded.verified,
        sizes,
        evidenceDigest(loaded.records)
      );
      return JSON.stringify({
        format: ARCHIVE_FORMAT,
        consent: loaded.token,
        evidence: loaded.records.map((r) => ({
          kind: r.kind,
          key: r.key,
          record: base64url(encodeRecord(r.record)),
        })),
        files,
        report,
      });
    });
  }

  /**
   * The files at a cut-over view's current head that `authorization` may
   * read, from the trusted-service format alone.
   */
  async tree(authorization: Authorization, view: string): Promise<Entry[]> {
    const { head } = await this.#served(authorization, view);
    return this.treeAt(authorization, view, head.version);
  }

  /** One file at a cut-over view's current head, opened through key custody. */
  async read(
    authorization: Authorization,
    view: string,
    path: string
  ): Promise<Uint8Array> {
    const { head } = await this.#served(authorization, view);
    return this.readAt(authorization, view, head.version, path);
  }

  /**
   * The size, line count and type of one file at a cut-over view's current
   * head, or at `version` when one is given, from the facts record stored
   * with it, so a page can tell a large or binary file without opening it.
   * Refuses as `read` and `readAt` do when that version holds no file at
   * `path` that `authorization` may read. A file uploaded before facts were
   * recorded has no record and is opened to learn them.
   */
  async facts(
    authorization: Authorization,
    view: string,
    path: string,
    version?: number
  ): Promise<FileFacts> {
    const { tenant, repo, head } = await this.#served(authorization, view);
    const wanted = version ?? head.version;
    const entry = (await this.treeAt(authorization, view, wanted)).find(
      (e) => e.path === path
    );
    if (entry === undefined) {
      throw new MigrationError(
        'not_in_evidence',
        `${view} has no readable ${path} at version ${wanted}`
      );
    }
    const stored = await this.#facts(tenant, repo, entry);
    if (stored !== undefined) return stored;
    const bytes = await this.#openFile(
      tenant,
      repo,
      authorization,
      entry,
      true
    );
    if (bytes === undefined) {
      throw new MigrationError('incomplete', `${path} is not sealed`);
    }
    return fileFacts(bytes);
  }

  /**
   * Every version of a cut-over view, oldest first: one per service head
   * record, from version 0 to the current head. Any read authorization for
   * the repository may list them, whatever paths it covers.
   */
  async versions(
    authorization: Authorization,
    view: string
  ): Promise<MigratedVersion[]> {
    const { head } = await this.#served(authorization, view);
    const records = await this.#chain(head, 0);
    return records.reverse().map((r) => ({
      version: r.version,
      revision: r.revision,
      at: r.at,
    }));
  }

  /**
   * The files at one version of a cut-over view that `authorization` may
   * read. Refuses with `not_in_evidence` for a version the view does not
   * have.
   */
  async treeAt(
    authorization: Authorization,
    view: string,
    version: number
  ): Promise<Entry[]> {
    return (await this.snapshot(authorization, view, version)).entries;
  }

  /**
   * One version of a cut-over view with what identifies it: its number, its
   * revision, when the service recorded it, and the view's head version at
   * this read. `version` null means the head. A page that shows files uses
   * this to say which version it shows and whether a newer one exists.
   * Refuses with `not_in_evidence` for a version the view does not have.
   */
  async snapshot(
    authorization: Authorization,
    view: string,
    version: number | null
  ): Promise<Snapshot> {
    const { tenant, repo, head } = await this.#served(authorization, view);
    const wanted = version ?? head.version;
    this.#has(view, head, wanted);
    const records = await this.#chain(head, wanted);
    const record = records.at(-1) ?? head;
    const entries = await this.#entries(tenant, repo, record, true);
    return {
      version: record.version,
      revision: record.revision,
      at: record.at,
      head: head.version,
      entries: entries.filter((e) => authorization.allows(e.path)),
    };
  }

  /**
   * One file at one version of a cut-over view, opened through key custody,
   * including a file a later version deleted. Refuses with `not_in_evidence`
   * when that version holds no file at `path` that `authorization` may read.
   */
  async readAt(
    authorization: Authorization,
    view: string,
    version: number,
    path: string
  ): Promise<Uint8Array> {
    const { tenant, repo } = await this.#target(authorization, 'read', false);
    const entry = (await this.treeAt(authorization, view, version)).find(
      (e) => e.path === path
    );
    if (entry === undefined) {
      throw new MigrationError(
        'not_in_evidence',
        `${view} has no readable ${path} at version ${version}`
      );
    }
    const bytes = await this.#openFile(
      tenant,
      repo,
      authorization,
      entry,
      true
    );
    if (bytes === undefined) {
      throw new MigrationError('incomplete', `${path} is not sealed`);
    }
    return bytes;
  }

  /**
   * One file of a cut-over repository by its path and the content id a
   * caller already holds, such as one side of a change from `changes`,
   * opened through key custody and checked against that id as `readAt`
   * checks it, without reading any version's file list. A change part
   * builds an added or deleted file's patch this way, so a part of many
   * such files reads the version's files once, in `changes`, and not once
   * per file. Refuses a path `authorization` may not read with
   * `scope_denied` before reading anything, a repository that is not cut
   * over with `wrong_state`, and an id never sealed under that path with
   * `not_in_evidence`.
   *
   * Take the id from a verified tree, such as `changes`, never from a
   * client. This method does not check that the id belongs to a version the
   * view serves, so a client-supplied id could open content sealed under
   * that path by an earlier consent that no version holds any more, and
   * with a `contentCache`, content a rollback deleted that the cache still
   * holds.
   */
  async readContent(
    authorization: Authorization,
    file: FileRef
  ): Promise<Uint8Array> {
    const { tenant, repo } = await this.#target(authorization, 'read', false);
    if (
      !isRecord(file) ||
      typeof file.path !== 'string' ||
      typeof file.contentId !== 'string' ||
      !CONTENT_ID.test(file.contentId)
    ) {
      throw new MigrationError('malformed', 'a file is a path and content id');
    }
    if (!authorization.allows(file.path)) {
      throw new MigrationError(
        'scope_denied',
        `${file.path} is outside the authorized paths`
      );
    }
    await this.#require(tenant, repo, ['cutover']);
    const bytes = await this.#openFile(
      tenant,
      repo,
      authorization,
      { path: file.path, contentId: file.contentId },
      true
    );
    if (bytes === undefined) {
      throw new MigrationError(
        'not_in_evidence',
        `no content ${file.contentId} is sealed at ${file.path}`
      );
    }
    return bytes;
  }

  /**
   * The facts `putMany` stored for each of `files`, by path and the content
   * id a caller already holds, as `readContent` takes them, in the order
   * asked: size, whether binary and line count, from each file's facts
   * record, without opening any content. A change part checks a whole
   * patch's size this way before it opens either side. Null where no facts
   * were stored, as for a file uploaded before they were. Refuses as
   * `readContent` does, before reading anything, and a facts record that
   * names another file as `invalid_evidence`. Take the ids from a verified
   * tree, as for `readContent`.
   */
  async contentFacts(
    authorization: Authorization,
    files: readonly FileRef[]
  ): Promise<(FileFacts | null)[]> {
    const { tenant, repo } = await this.#target(authorization, 'read', false);
    if (
      !Array.isArray(files) ||
      files.some(
        (file) =>
          !isRecord(file) ||
          typeof file.path !== 'string' ||
          typeof file.contentId !== 'string' ||
          !CONTENT_ID.test(file.contentId)
      )
    ) {
      throw new MigrationError('malformed', 'files are paths and content ids');
    }
    for (const file of files) {
      if (!authorization.allows(file.path)) {
        throw new MigrationError(
          'scope_denied',
          `${file.path} is outside the authorized paths`
        );
      }
    }
    await this.#require(tenant, repo, ['cutover']);
    const out: (FileFacts | null)[] = [];
    for (const file of files) {
      out.push((await this.#facts(tenant, repo, file)) ?? null);
    }
    return out;
  }

  /**
   * Why one version of a cut-over view changed (see `VersionWhy`): how the
   * service recorded it (`Recorded`, from its service head record, without
   * the paths that record names), the owner-signed source head record it
   * reproduces, and, from the `from`th on, the operations it added on paths
   * `authorization` may read that carry a provenance claim, each with its
   * claims. A page holds at most `limit` (up to WHY_PAGE) of them, and ends
   * early once their claims hold WHY_BYTES of text, after at least one; the
   * reader asks for the next page from where it ended. An operation on a path the
   * authorization may not read is only counted in `hidden`, so neither its
   * path nor its claims leave the service. A version the service recorded
   * after the migration has no source record and no operations.
   *
   * Nothing is verified here beyond what every read checks: the records are
   * returned as stored, and the reader checks each signature. The first
   * call for a migration builds the index this reads (`buildWhy`), under
   * the repository's migration lock; what it writes holds operation ids,
   * paths and record keys, which the evidence already holds in the clear.
   */
  async why(
    authorization: Authorization,
    view: string,
    version: number,
    from = 0,
    limit: number = WHY_PAGE
  ): Promise<VersionWhy> {
    checkLimit(limit);
    if (!Number.isSafeInteger(from) || from < 0) {
      throw new MigrationError('malformed', 'from is a whole number from 0');
    }
    const { tenant, repo, head } = await this.#served(authorization, view);
    this.#has(view, head, version);
    const records = await this.#chain(head, version);
    const record = records.at(-1);
    if (record?.version !== version) {
      throw new MigrationError(
        'incomplete',
        `the service head record for ${view} version ${version} is missing`
      );
    }
    const state = await this.#require(tenant, repo, ['cutover']);
    const base = migratePrefix(tenant, repo);
    if (!(await whyBuilt(this.#backend, base, state.consent))) {
      await this.#lock(tenant, repo, async () => {
        if (await whyBuilt(this.#backend, base, state.consent)) return;
        // A rollback since the state was read leaves nothing to index.
        await this.#require(tenant, repo, ['cutover']);
        const consent = await this.#consent(tenant, repo, state.consent);
        await buildWhy(this.#backend, base, consent);
      });
    }
    const indexed = await readWhyVersion(
      this.#backend,
      base,
      state.consent,
      view,
      version
    );
    if (indexed === undefined) {
      return {
        version,
        recorded: recordedOf(record),
        source: null,
        ops: [],
        total: 0,
        unexplained: 0,
        hidden: 0,
      };
    }
    const readable = indexed.ops.filter((op) => authorization.allows(op.path));
    const explained = readable.filter((op) => op.provenance.length > 0);
    const page = explained.slice(from, from + Math.min(limit, WHY_PAGE));
    const ops = [];
    // The claim text this page holds. A page ends once it passes the
    // budget, after at least one operation, so a page of long claims stays
    // far inside what one Workers RPC value carries (32 MiB); the reader
    // asks for the next page from where this one ended.
    let text = 0;
    for (const entry of page) {
      if (ops.length > 0 && text >= this.#whyBytes) break;
      const op = await readOp(this.#backend, base, entry.id);
      // The path the index filtered on must be the operation's own.
      if (op.path !== entry.path) {
        throw new MigrationError(
          'invalid_evidence',
          `the why index files operation ${entry.id} under another path`
        );
      }
      const provenance = [];
      for (const key of entry.provenance) {
        const p = await readProvenance(this.#backend, base, key);
        if (p.op !== entry.id) {
          throw new MigrationError(
            'invalid_evidence',
            `the why index files a claim on ${p.op} under ${entry.id}`
          );
        }
        provenance.push(p);
        text += claimText(p);
      }
      ops.push({ op, provenance });
    }
    const source = await readSourceHead(this.#backend, base, indexed.head);
    if (source.view !== view || source.version !== version) {
      throw new MigrationError(
        'invalid_evidence',
        `the why index files ${source.view} version ${source.version} under ${view} version ${version}`
      );
    }
    return {
      version,
      recorded: recordedOf(record),
      source,
      ops,
      total: explained.length,
      unexplained: readable.length - explained.length,
      hidden: indexed.ops.length - readable.length,
    };
  }

  /**
   * What one version of a cut-over view changed against the version before
   * it, compared by path and content id. Version 0 has nothing before it, so
   * every file in it is added. Paths `authorization` may not read are left
   * out and only counted in `hidden`.
   */
  async changes(
    authorization: Authorization,
    view: string,
    version: number
  ): Promise<VersionChanges> {
    const { tenant, repo, head } = await this.#served(authorization, view);
    this.#has(view, head, version);
    const records = await this.#chain(head, Math.max(0, version - 1));
    const at = (v: number): ServiceHeadRecord | undefined =>
      records.find((r) => r.version === v);
    const after = await this.#entries(tenant, repo, at(version), true);
    const before =
      version === 0
        ? []
        : await this.#entries(tenant, repo, at(version - 1), true);
    const all = fileChanges(before, after);
    const changed = all.filter((c) => authorization.allows(c.path));
    return { changed, hidden: all.length - changed.length };
  }

  /**
   * The stored patches of `paths` at one version of a cut-over view, in the
   * order asked, each opened through key custody. A `whole` patch has no
   * text: build it with `wholeFilePatch` from both versions of the file,
   * which `readContent` opens by the ids `changes` gives.
   * Null where that version stored no patch for a path: the path did not
   * change, or the repository was migrated before patches were built. Every
   * path must be one `authorization` may read: a call that names another is
   * refused with `scope_denied` before anything is opened, never answered
   * without it. A patch whose sealed header names another view, version or
   * size than where it is stored is refused with `invalid_evidence`. One
   * sealed for another revision of that version or of the version before
   * it, left from an earlier consent whose history differed, is treated as
   * absent: null.
   */
  async patchesAt(
    authorization: Authorization,
    view: string,
    version: number,
    paths: readonly string[]
  ): Promise<(StoredFilePatch | null)[]> {
    const { tenant, repo, at } = await this.#patchesOf(
      authorization,
      view,
      version,
      paths
    );
    const out: (StoredFilePatch | null)[] = [];
    for (const path of paths) {
      out.push(await this.#openPatch(tenant, repo, authorization, at, path));
    }
    return out;
  }

  /**
   * How many bytes of patch text each of `paths` serves at one version of a
   * cut-over view, in the order asked, read from a small record stored with
   * each patch, so a page can cut a change into parts without reading any
   * patch. A whole patch counts the text `wholeFilePatch` builds, from both
   * sides' facts, and a binary file 0. Null where no patch is stored for
   * this version's revisions: as `patchesAt` answers null, or a patch built
   * before these records were. Refuses every path outside `authorization`
   * as `patchesAt` does, before reading anything.
   */
  async patchSizes(
    authorization: Authorization,
    view: string,
    version: number,
    paths: readonly string[]
  ): Promise<(number | null)[]> {
    const stats = await this.patchStats(authorization, view, version, paths);
    return stats.map((s) => s?.bytes ?? null);
  }

  /**
   * What `patchSizes` reads, with each patch's lines beside its bytes: how
   * many it adds, deletes and holds in all, so a page can say how much a
   * version changed without reading any patch. `lines` is null for a patch
   * whose record was written before lines were stored, until
   * `countPatchLines` counts it. `bytes` is null where `patchSizes` answers
   * null and `countPatchLines` has stored lines. Null where neither is
   * stored, and refused exactly as `patchSizes` is.
   */
  async patchStats(
    authorization: Authorization,
    view: string,
    version: number,
    paths: readonly string[]
  ): Promise<(PatchStats | null)[]> {
    const { tenant, repo, at } = await this.#patchesOf(
      authorization,
      view,
      version,
      paths
    );
    const out: (PatchStats | null)[] = [];
    for (const path of paths) {
      const record = await this.#patchSize(tenant, repo, at, path);
      const bytes =
        record !== undefined && isCount(record.bytes) ? record.bytes : null;
      const lines = record === undefined ? null : recordLines(record);
      out.push(bytes === null && lines === null ? null : { bytes, lines });
    }
    return out;
  }

  /**
   * Counts the lines of the changed files of `paths` whose record holds
   * none, as a repository migrated before lines were stored holds them,
   * and writes them into the record, so `patchStats` answers them from then
   * on. Each file is counted as the patches step counts it:
   *
   * - a stored patch with text is opened through key custody and its text
   *   counted;
   * - a stored whole patch is counted from the facts of its two sides;
   * - a file with no stored patch, as before patches were built, gets the
   *   patch the patches step would build, from facts where they settle it
   *   and from a diff of both sides otherwise. The patch is counted and not
   *   stored: sealing one needs the owner's edit authorization.
   *
   * Only lines are written. A size the migration stored stays as it is and
   * a file without one gets none, so the parts a page cut from the sizes do
   * not move under a reader.
   *
   * A call looks into at most `limit.patches` files that have no lines, and
   * ends once the bytes it opened (patch text, the sides of a diff, and
   * files opened to learn facts they were uploaded without) add up to
   * `limit.bytes`, or its diffs to PATCH_EDIT_BUDGET of work, after at
   * least one such file. `left` is how many of `paths` it did not reach:
   * call again with those until it is 0. A path the version did not
   * change, or with a side that is not sealed, is passed over; what was
   * opened for it counts toward the call's limits all the same. Refused as
   * `patchStats` is, before anything is opened. It runs under the
   * repository's migration lock, so it never writes into a repository that
   * a rollback is withdrawing.
   */
  async countPatchLines(
    authorization: Authorization,
    view: string,
    version: number,
    paths: readonly string[],
    limit: { readonly patches: number; readonly bytes: number }
  ): Promise<{ counted: number; left: number }> {
    checkLimit(limit.patches);
    const target = await this.#target(authorization, 'read', false);
    return this.#lock(target.tenant, target.repo, async () => {
      const { tenant, repo, at, records } = await this.#patchesOf(
        authorization,
        view,
        version,
        paths
      );
      // The content ids of each changed path, read once and only when a
      // file needs the facts or the bytes of its sides.
      let sides: Map<string, FileChange> | undefined;
      const changeOf = async (
        path: string
      ): Promise<FileChange | undefined> => {
        if (sides === undefined) {
          const entriesAt = (v: number) =>
            this.#entries(
              tenant,
              repo,
              records.find((r) => r.version === v)
            );
          const all = fileChanges(
            version === 0 ? [] : await entriesAt(version - 1),
            await entriesAt(version)
          );
          sides = new Map(all.map((c) => [c.path, c]));
        }
        return sides.get(path);
      };
      let counted = 0;
      // The files without lines this call looked into, counted or passed
      // over: the limits go by them, since a file passed over may have been
      // opened first.
      let tried = 0;
      // The bytes this call opened: patch text, the sides of a diff, and
      // any file opened to learn the facts it was uploaded without.
      const opened = { bytes: 0 };
      let work = 0;
      for (const [i, path] of paths.entries()) {
        const spent = opened.bytes >= limit.bytes || work >= PATCH_EDIT_BUDGET;
        if (tried >= limit.patches || (tried > 0 && spent)) {
          return { counted, left: paths.length - i };
        }
        const record = await this.#patchSize(tenant, repo, at, path);
        if (record !== undefined && recordLines(record) !== null) continue;
        tried += 1;
        const patch = await this.#openPatch(
          tenant,
          repo,
          authorization,
          at,
          path
        );
        let lines: PatchLines;
        if (patch !== null && !patch.whole) {
          lines = patchLines(patch, null, null);
          opened.bytes += Buffer.byteLength(patch.text ?? '', 'utf8');
        } else {
          const change = await changeOf(path);
          if (change === undefined) continue;
          if (patch !== null) {
            const of = { tenant, repo, read: authorization, path, opened };
            const before = await this.#factsOrOpen(of, change.before);
            const after = await this.#factsOrOpen(of, change.after);
            if (before === undefined || after === undefined) continue;
            lines = patchLines(patch, before, after);
          } else {
            const built = await this.#buildPatch(
              tenant,
              repo,
              authorization,
              change,
              opened
            );
            if (built === undefined) continue;
            lines = built.lines;
            // A diff opens both sides, after any opened for their facts.
            if (built.work > 0) {
              opened.bytes += (built.before ?? 0) + (built.after ?? 0);
            }
            work += built.work;
          }
        }
        const size: PatchSizeRecord = {
          ...(record ?? { v: 1, revision: at.revision, previous: at.previous }),
          ...lines,
        };
        await this.#backend.put(
          patchSizeKey(tenant, repo, view, version, path),
          encodeRecord(size)
        );
        counted += 1;
      }
      return { counted, left: 0 };
    });
  }

  // The record stored beside one patch, or undefined when there is none for
  // this version's revisions: none was stored, or the one stored is left
  // from an earlier consent's history.
  async #patchSize(
    tenant: string,
    repo: string,
    at: PatchAt,
    path: string
  ): Promise<PatchSizeRecord | undefined> {
    const record = await this.#read<PatchSizeRecord>(
      patchSizeKey(tenant, repo, at.view, at.version, path)
    );
    if (record === undefined) return undefined;
    if (record.v !== 1) unsupported('patch size version', record.v);
    return record.revision === at.revision && record.previous === at.previous
      ? record
      : undefined;
  }

  // Where the patches of one version of a cut-over view belong, for
  // `patchesAt`, `patchStats` and `countPatchLines`: the version must
  // exist, and every path must be one `authorization` may read, or the call
  // is refused with `scope_denied` before anything is read. The revisions
  // come from the service head records, which are returned with them.
  async #patchesOf(
    authorization: Authorization,
    view: string,
    version: number,
    paths: readonly string[]
  ): Promise<{
    tenant: string;
    repo: string;
    at: PatchAt;
    records: ServiceHeadRecord[];
  }> {
    const { tenant, repo, head } = await this.#served(authorization, view);
    this.#has(view, head, version);
    if (!Array.isArray(paths) || paths.some((p) => typeof p !== 'string')) {
      throw new MigrationError('malformed', 'paths is a list of paths');
    }
    for (const path of paths) {
      if (!authorization.allows(path)) {
        throw new MigrationError(
          'scope_denied',
          `${path} is outside the authorized paths`
        );
      }
    }
    const { at, records } = await this.#versionAt(head, version);
    return { tenant, repo, at, records };
  }

  // Where one version of a view stands in its service history: the
  // revisions it and the version before it hold, which a patch of it is
  // sealed for, and the head records back to the version before it.
  async #versionAt(
    head: ServiceHeadRecord,
    version: number
  ): Promise<{ at: PatchAt; records: ServiceHeadRecord[] }> {
    const { view } = head;
    const records = await this.#chain(head, Math.max(0, version - 1));
    const revisionAt = (at: number): string => {
      const revision = records.find((r) => r.version === at)?.revision;
      if (revision === undefined) {
        throw new MigrationError(
          'incomplete',
          `the service head record for ${view} version ${at} is missing`
        );
      }
      return revision;
    };
    return {
      records,
      at: {
        view,
        version,
        revision: revisionAt(version),
        previous: version === 0 ? null : revisionAt(version - 1),
      },
    };
  }

  /**
   * For measurements only, through the hub's test hook: replaces the stored
   * patch of the changed paths from `offset` of one version of a cut-over
   * view with `storedPatchFor` of the two sides `sides` makes for each,
   * sealed under the file's path with `edit` as the patches step seals it,
   * with the record of the bytes it serves beside it. The sides need not be
   * the file's versions, so a page that serves these patches shows text the
   * repository never held. Refused with `scope_denied` unless the migrator
   * was made with `testHooks`, and `edit` must cover the whole repository.
   *
   * Every patch of a call takes the path a real one of that size takes: a
   * side pair that `storedPatchFor` would store whole (an added or deleted
   * file, or a change past the text bounds or the edit cap) refuses the
   * call with `malformed` before anything is sealed. A call builds at most
   * `limit` patches and, as a `patches` slice does, ends once the pairs it
   * diffed add up to PATCH_EDIT_BUDGET of work, building at least one.
   * Returns how many paths it replaced and how many the version changed.
   */
  async seedPatches(
    edit: Authorization,
    view: string,
    version: number,
    slice: { readonly offset: number; readonly limit: number },
    sides: (change: FileChange) => {
      readonly before: Uint8Array | null;
      readonly after: Uint8Array | null;
    }
  ): Promise<{ seeded: number; total: number }> {
    if (!this.#testHooks) {
      throw new MigrationError(
        'scope_denied',
        'seeding patches is a test hook, and this migrator serves none'
      );
    }
    const { tenant, repo } = await this.#target(edit, 'edit', true);
    checkLimit(slice.limit);
    if (!Number.isSafeInteger(slice.offset) || slice.offset < 0) {
      throw new MigrationError('malformed', 'an offset is a whole number');
    }
    await this.#require(tenant, repo, ['cutover']);
    const head = await this.#authority.head(tenant, repo, view);
    if (head === null) {
      throw new MigrationError('wrong_state', `${view} has no trusted history`);
    }
    this.#has(view, head, version);
    const { at, records } = await this.#versionAt(head, version);
    const entriesAt = (v: number) =>
      this.#entries(
        tenant,
        repo,
        records.find((r) => r.version === v)
      );
    const all = fileChanges(
      version === 0 ? [] : await entriesAt(version - 1),
      await entriesAt(version)
    );
    // Every patch is built before any is sealed, so a call refused for a
    // whole patch changes nothing.
    const built: { path: string; plain: PlainPatch }[] = [];
    let work = 0;
    for (const change of all.slice(slice.offset, slice.offset + slice.limit)) {
      const { before, after } = sides(change);
      const patch = storedPatchFor(change.path, before, after);
      if (patch.whole) {
        throw new MigrationError(
          'malformed',
          `the seeded patch of ${change.path} would be stored whole, as an added or deleted file or a change past the text bounds or the edit cap is`
        );
      }
      const diffed = before !== null && after !== null && !patch.binary;
      const cost = diffed
        ? patchWork(fileFacts(before).lines, fileFacts(after).lines)
        : 0;
      built.push({
        path: change.path,
        plain: patchPlaintext(at, {
          patch,
          before: before?.length ?? null,
          after: after?.length ?? null,
          work: cost,
          bytes: patch.binary ? 0 : Buffer.byteLength(patch.text ?? '', 'utf8'),
          lines: patchLines(
            patch,
            before === null ? null : fileFacts(before),
            after === null ? null : fileFacts(after)
          ),
        }),
      });
      work += cost;
      if (work >= PATCH_EDIT_BUDGET) break;
    }
    for (const { path, plain } of built) {
      await this.#storePatch(tenant, repo, at, path, {
        header: plain.header,
        sealed: await this.#custody.seal(edit, path, plain.plaintext),
        work: plain.work,
        bytes: plain.bytes,
        lines: plain.lines,
      });
    }
    return { seeded: built.length, total: all.length };
  }

  // Checks the authorization is genuine and live for this step's scope. Steps
  // that act on the whole repository need it to cover every path.
  async #target(
    authorization: Authorization,
    scope: 'edit' | 'read' | 'integrate',
    whole: boolean
  ): Promise<{ tenant: string; repo: string }> {
    // Against what every process over the backend has written, so a
    // revocation acknowledged anywhere stops the step (THA-68).
    await this.#authority.recheck(authorization);
    if (authorization.scope !== scope) {
      throw new MigrationError(
        'scope_denied',
        `this step needs a ${scope} authorization, not ${authorization.scope}`
      );
    }
    if (whole && !authorization.whole) {
      throw new MigrationError(
        'scope_denied',
        'a migration step needs an authorization over the whole repository (**)'
      );
    }
    return { tenant: authorization.tenant, repo: authorization.repo };
  }

  // The consent must be for this service and target, signed by the owner
  // that is asking, and current.
  #accept(
    consent: Consent,
    tenant: string,
    repo: string,
    authorization: Authorization
  ): void {
    if (consent.service !== this.#authority.did) {
      throw new MigrationError(
        'wrong_service',
        `the consent is for ${consent.service}, not this service`
      );
    }
    if (consent.tenant !== tenant || consent.repo !== repo) {
      throw new MigrationError(
        'wrong_target',
        `the consent is for ${consent.tenant}/${consent.repo}, not ${tenant}/${repo}`
      );
    }
    this.#owner(consent, authorization);
    this.#live(consent);
  }

  #owner(consent: Consent, authorization: Authorization): void {
    if (authorization.principal !== consent.source.owner) {
      throw new MigrationError(
        'not_owner',
        `only the source owner ${consent.source.owner} may migrate ${consent.source.repo}`
      );
    }
  }

  // Plaintext moves only while the owner's consent is current.
  #live(consent: Consent): void {
    const now = this.#now();
    if (consent.issuedAt > now + SKEW_MS) {
      throw new MigrationError(
        'invalid_consent',
        'the consent is from the future'
      );
    }
    if (now >= consent.expiresAt) {
      throw new MigrationError('expired', 'the consent has expired');
    }
  }

  // The newest state, which must be one of `allowed`.
  async #require(
    tenant: string,
    repo: string,
    allowed: readonly MigrationPhase[]
  ): Promise<MigrationState> {
    const state = await this.status(tenant, repo);
    if (state === null || !allowed.includes(state.state)) {
      throw new MigrationError(
        'wrong_state',
        `${repo} is ${state?.state ?? 'not being migrated'}; this step needs ${allowed.join(' or ')}`
      );
    }
    return state;
  }

  // The newest state, which must be one of `allowed`, and its consent, which
  // the principal that is asking must have signed. It reads the state and
  // the stored consent and nothing else.
  async #owned(
    tenant: string,
    repo: string,
    authorization: Authorization,
    allowed: readonly MigrationPhase[]
  ): Promise<{ state: MigrationState; consent: Consent }> {
    const state = await this.#require(tenant, repo, allowed);
    const consent = await this.#consent(tenant, repo, state.consent);
    this.#owner(consent, authorization);
    return { state, consent };
  }

  // A consent stored by `openEvidence` or `begin`, decoded and checked.
  async #consent(
    tenant: string,
    repo: string,
    consentId: string
  ): Promise<Consent> {
    const bytes = await this.#backend.get(
      consentKey(migratePrefix(tenant, repo), consentId)
    );
    if (bytes === undefined) {
      throw new MigrationError(
        'incomplete',
        `the consent ${consentId} is missing`
      );
    }
    return decodeConsent(decodeUtf8(bytes));
  }

  // The checks `openEvidence` and `begin` share before they accept a
  // consent: nothing is cut over, a pending migration has the summary this
  // hub keeps, and only the owner of the pending source may replace its
  // consent. `fresh` is true when the consent is not the pending one, in
  // which case it is stored here.
  async #start(
    tenant: string,
    repo: string,
    consent: Consent,
    token: string
  ): Promise<{ state: MigrationState | null; fresh: boolean }> {
    const state = await this.status(tenant, repo);
    if (state?.state === 'cutover') {
      throw new MigrationError(
        'wrong_state',
        `${repo} is already cut over; roll it back before migrating again`
      );
    }
    const base = migratePrefix(tenant, repo);
    const pending = state !== null && PENDING.includes(state.state);
    if (pending && state.state !== 'receiving') {
      // A migration an older hub began has no summary to resume from.
      await requireMeta(this.#backend, summaryPrefix(base, state.consent));
    }
    if (pending && state.consent !== consent.id) {
      const current = (await this.#consent(tenant, repo, state.consent)).source;
      if (
        current.owner !== consent.source.owner ||
        current.repo !== consent.source.repo
      ) {
        throw new MigrationError(
          'wrong_state',
          `${repo} is being migrated from ${current.repo} by ${current.owner}; that owner must roll it back first`
        );
      }
    }
    const fresh = !(pending && state.consent === consent.id);
    if (fresh) {
      await this.#writeFormat(tenant, repo);
      await this.#create(consentKey(base, consent.id), utf8(token));
    }
    return { state, fresh };
  }

  // Checks every record of a part, then stores each one and marks it
  // received under the consent. Nothing is stored unless every record
  // passed. Returns how many records the consent has received in all.
  async #add(
    base: string,
    consentId: string,
    records: readonly EvidenceRecord[]
  ): Promise<number> {
    const part = await this.#checkPart(base, consentId, records);
    const received = receivedPrefix(base, consentId);
    let added = 0;
    for (const { record, marker } of part) {
      const name = `${record.kind}/${record.key}`;
      // Only the checked fields, so a field the client added cannot replace
      // the storage version.
      const stored: StoredEvidence = {
        v: 1,
        kind: record.kind,
        key: record.key,
        record: record.record,
      };
      await this.#create(evidenceKey(base, name), encodeRecord(stored));
      // The marker goes last, so a record counts as received only once it
      // is stored.
      if (await this.#create(`${received}${name}`, marker)) added += 1;
    }
    const count = (await this.#count(base, consentId)) + added;
    if (added > 0) await this.#setCount(base, consentId, count);
    return count;
  }

  // Runs `checkRecord` on every record of a part, which also checks each is
  // filed under the key its content gives it, and gives each the value of
  // its received marker: empty, or for an encrypted object the object as
  // this consent received it without its ciphertext. An object's address
  // covers its ciphertext and nothing else, so its plaintext id, algorithm
  // and nonce are kept per consent: an object received twice under one
  // consent must not change them, and another consent's copy has no say.
  async #checkPart(
    base: string,
    consentId: string,
    records: readonly EvidenceRecord[]
  ): Promise<Checked[]> {
    if (!Array.isArray(records)) invalid('an evidence part is not a list');
    const empty = new Uint8Array();
    const claims = new Map<string, string>();
    const out: Checked[] = [];
    for (const record of records) {
      const raw: unknown = record;
      if (!isRecord(raw) || typeof raw.key !== 'string') {
        invalid('an evidence record is malformed');
      }
      checkRecord(record);
      if (record.kind !== 'object') {
        out.push({ record, marker: empty });
        continue;
      }
      const object = record.record as EncryptedObject;
      if (typeof object.plaintext_id !== 'string') {
        invalid(`encrypted object ${object.id} names no plaintext id`);
      }
      const received: ReceivedObject = {
        v: 1,
        object: { ...object, ciphertext: null },
      };
      const claim = recordKey('object', received.object);
      let earlier = claims.get(object.id);
      if (earlier === undefined) {
        const marked = await this.#receivedObject(base, consentId, object.id);
        earlier = marked === undefined ? claim : recordKey('object', marked);
        claims.set(object.id, earlier);
      }
      if (earlier !== claim) {
        invalid(
          `encrypted object ${object.id} was already received under this consent with other fields`
        );
      }
      out.push({ record, marker: encodeRecord(received) });
    }
    return out;
  }

  // An encrypted object as a consent received it, without its ciphertext,
  // or undefined when the consent has not received it.
  async #receivedObject(
    base: string,
    consentId: string,
    id: string
  ): Promise<ReceivedObject['object'] | undefined> {
    const marked = await this.#read<ReceivedObject>(
      `${receivedPrefix(base, consentId)}object/${id}`
    );
    if (marked === undefined) return undefined;
    if (marked.v !== 1) unsupported('received object version', marked.v);
    const object: unknown = marked.object;
    if (
      !isRecord(object) ||
      object.id !== id ||
      typeof object.plaintext_id !== 'string'
    ) {
      invalid(
        `the encrypted object ${id} received under ${consentId} is malformed`
      );
    }
    return marked.object;
  }

  // How many records a consent has received: a counter each part adds to,
  // so no step counts the received records one by one. A crash between a
  // part's markers and the counter leaves it low, never high, and
  // `finishEvidence` sets it to the true count.
  async #count(base: string, consentId: string): Promise<number> {
    const stored = await this.#read<StoredCount>(countKey(base, consentId));
    if (stored === undefined) return 0;
    if (stored.v !== 1) unsupported('received count version', stored.v);
    return stored.received;
  }

  async #setCount(
    base: string,
    consentId: string,
    received: number
  ): Promise<void> {
    const count: StoredCount = { v: 1, received };
    await this.#backend.put(countKey(base, consentId), encodeRecord(count));
  }

  // Every record received under a consent, as sorted `kind/key` names.
  async #names(base: string, consentId: string): Promise<string[]> {
    const prefix = receivedPrefix(base, consentId);
    const names: string[] = [];
    await this.#scan(prefix, (key) => {
      names.push(key.slice(prefix.length));
    });
    return names.sort(byCodeUnit);
  }

  // The graph `checkGraph` reads, built from the records received under a
  // consent as they were stored after `checkRecord` passed on them. Each
  // object's ObjectRef comes from its received marker, so no ciphertext is
  // read and no other consent's copy of the object is used.
  async #graph(
    base: string,
    consentId: string,
    names: readonly string[]
  ): Promise<EvidenceGraph> {
    const records: EvidenceRecord[] = [];
    const objects: ObjectRef[] = [];
    for (const name of names) {
      const slash = name.indexOf('/');
      const kind = name.slice(0, slash) as EvidenceKind;
      const key = name.slice(slash + 1);
      if (slash < 0 || !EVIDENCE_KINDS.includes(kind)) {
        invalid(`received evidence ${name} has no kind`);
      }
      if (kind === 'object') {
        const object = await this.#receivedObject(base, consentId, key);
        if (object === undefined) {
          invalid(`encrypted object ${key} is missing`);
        }
        objects.push({ id: object.id, plaintext_id: object.plaintext_id });
        continue;
      }
      const stored = await this.#read<StoredEvidence>(evidenceKey(base, name));
      if (stored === undefined) invalid(`evidence ${name} is missing`);
      if (stored.v !== 1) unsupported('evidence version', stored.v);
      if (stored.kind !== kind || stored.key !== key) {
        invalid(`evidence ${name} is stored as ${stored.kind}/${stored.key}`);
      }
      records.push({ kind, key, record: stored.record });
    }
    return { ...fromRecords(records), objects };
  }

  // Checks the received evidence as a whole, then writes the index of every
  // received record and the summary later steps read, and moves to
  // `importing`. `prior` is the state it moves from.
  async #finish(
    tenant: string,
    repo: string,
    authorization: Authorization,
    prior: MigrationState | null,
    consent: Consent,
    receipt?: Receipt
  ): Promise<Progress> {
    const base = migratePrefix(tenant, repo);
    const names = await this.#names(base, consent.id);
    await this.#setCount(base, consent.id, names.length);
    const verified = checkGraph(
      await this.#graph(base, consent.id, names),
      consent
    );
    const evidence = namesDigest(names);
    const index: StoredIndex = {
      v: 1,
      consent: consent.id,
      keys: names,
      digest: evidence,
    };
    await this.#backend.put(indexKey(base, consent.id), encodeRecord(index));
    // A rollback since an earlier verification under this consent withdrew
    // the files it checked and the patches it built, so both start over.
    await this.#backend.delete(cursorKey(base, consent.id));
    await this.#backend.delete(patchCursorKey(base, consent.id));
    // Evidence received again may hold claims the why index lacks, so the
    // next read builds it again.
    await forgetWhy(this.#backend, base, consent.id);
    await writeSummary(
      this.#backend,
      summaryPrefix(base, consent.id),
      consent.id,
      verified,
      evidence
    );
    await this.#transition(
      tenant,
      repo,
      prior,
      'importing',
      consent.id,
      authorization,
      undefined,
      receipt === undefined ? undefined : fingerprint(receipt.manifest)
    );
    const sealed = await this.#sealed(tenant, repo);
    return {
      consent: consent.id,
      files: verified.files.length,
      missing: verified.files.filter(
        (f) => !sealed.has(contentKey(tenant, repo, f))
      ).length,
    };
  }

  // Where a migration past its evidence step stands, from its summary.
  async #progress(
    tenant: string,
    repo: string,
    consentId: string
  ): Promise<Progress> {
    const prefix = summaryPrefix(migratePrefix(tenant, repo), consentId);
    const meta = await requireMeta(this.#backend, prefix);
    const missing = await this.#missing(tenant, repo, prefix, meta);
    return { consent: consentId, files: meta.files, missing: missing.length };
  }

  // Checks that every record the index names is still stored and that the
  // index is the one the summary was built from. A record lost from
  // storage after it was checked fails here.
  async #checkStored(
    base: string,
    consentId: string,
    meta: SummaryMeta
  ): Promise<void> {
    const index = await this.#read<StoredIndex>(indexKey(base, consentId));
    if (index === undefined) {
      invalid(`the evidence index for ${consentId} is missing`);
    }
    if (index.v !== 1) unsupported('evidence index version', index.v);
    if (
      index.consent !== consentId ||
      index.digest !== meta.evidence ||
      namesDigest(index.keys) !== index.digest
    ) {
      invalid('the stored evidence no longer matches its index');
    }
    const wanted = new Set(index.keys);
    const prefix = `${base}evidence/`;
    await this.#scan(prefix, (key) => {
      wanted.delete(key.slice(prefix.length));
    });
    for (const name of wanted) invalid(`evidence ${name} is missing`);
  }

  // Opens and checks files after the stored cursor, in summary order, until
  // it has opened `limit` files or the byte budget of plaintext, then stores
  // their sizes and the cursor after them. It opens at least one file. A
  // file that is not sealed yet ends the slice with `incomplete` once what
  // came before it is stored. Returns the cursor it ends on.
  async #verifySlice(
    tenant: string,
    repo: string,
    authorization: Authorization,
    prefix: string,
    meta: SummaryMeta,
    consentId: string,
    limit: number
  ): Promise<VerifyCursor> {
    const base = migratePrefix(tenant, repo);
    let cursor = await this.#cursor(base, consentId);
    let opened = 0;
    let bytesOpened = 0;
    while (
      opened < limit &&
      bytesOpened < this.#verifyBytes &&
      cursor.chunk < meta.chunks.length
    ) {
      const entries = await readChunk(this.#backend, prefix, cursor.chunk);
      const sizes = await this.#sizes(base, consentId, cursor);
      if (cursor.offset >= entries.length) {
        throw new MigrationError(
          'malformed',
          `the verification cursor is past the end of file chunk ${cursor.chunk}`
        );
      }
      let absent = false;
      for (const file of entries.slice(
        cursor.offset,
        cursor.offset + limit - opened
      )) {
        const bytes = await this.#openFile(tenant, repo, authorization, file);
        if (bytes === undefined) {
          absent = true;
          break;
        }
        await this.#checkFacts(tenant, repo, file, bytes);
        sizes.push(bytes.length);
        bytesOpened += bytes.length;
        if (bytesOpened >= this.#verifyBytes) break;
      }
      const done = sizes.length - cursor.offset;
      if (done > 0) {
        opened += done;
        const ended = sizes.length === entries.length;
        const stored: StoredSizes = { v: 1, chunk: cursor.chunk, sizes };
        await this.#backend.put(
          sizesKey(base, consentId, cursor.chunk),
          encodeRecord(stored)
        );
        cursor = {
          v: 1,
          chunk: ended ? cursor.chunk + 1 : cursor.chunk,
          offset: ended ? 0 : sizes.length,
          checked: cursor.checked + done,
        };
        // The cursor goes after the sizes, so it never points past a size
        // that was not stored.
        await this.#backend.put(
          cursorKey(base, consentId),
          encodeRecord(cursor)
        );
      }
      if (absent) {
        const missing = await this.#missing(tenant, repo, prefix, meta);
        throw new MigrationError(
          'incomplete',
          `${missing.length} of ${meta.files} files are not sealed yet`
        );
      }
    }
    return cursor;
  }

  // The stored verification cursor of a consent, or the start when it has
  // none.
  async #cursor(base: string, consentId: string): Promise<VerifyCursor> {
    const cursor = await this.#read<VerifyCursor>(cursorKey(base, consentId));
    if (cursor === undefined) return { v: 1, chunk: 0, offset: 0, checked: 0 };
    if (cursor.v !== 1) unsupported('verification cursor version', cursor.v);
    return cursor;
  }

  // The sizes verification stored for the cursor's chunk, up to the cursor.
  // A slice that stopped between storing sizes and moving the cursor left
  // sizes past it, which are dropped and checked again.
  async #sizes(
    base: string,
    consentId: string,
    cursor: VerifyCursor
  ): Promise<number[]> {
    if (cursor.offset === 0) return [];
    const stored = await this.#read<StoredSizes>(
      sizesKey(base, consentId, cursor.chunk)
    );
    if (stored === undefined) {
      throw new MigrationError(
        'incomplete',
        `the verified sizes of file chunk ${cursor.chunk} are missing`
      );
    }
    if (stored.v !== 1) unsupported('verified sizes version', stored.v);
    if (stored.chunk !== cursor.chunk || stored.sizes.length < cursor.offset) {
      throw new MigrationError(
        'malformed',
        `the verified sizes of file chunk ${cursor.chunk} do not reach the cursor`
      );
    }
    return stored.sizes.slice(0, cursor.offset);
  }

  // The report's inventory, from the stored summary and the sizes
  // verification stored, one chunk at a time.
  async #inventory(
    base: string,
    prefix: string,
    meta: SummaryMeta,
    consentId: string
  ): Promise<Inventory> {
    const inventory = new Inventory();
    for (let index = 0; index < meta.chunks.length; index++) {
      const entries = await readChunk(this.#backend, prefix, index);
      const stored = await this.#read<StoredSizes>(
        sizesKey(base, consentId, index)
      );
      if (stored === undefined) {
        throw new MigrationError(
          'incomplete',
          `the verified sizes of file chunk ${index} are missing`
        );
      }
      if (stored.v !== 1) unsupported('verified sizes version', stored.v);
      if (stored.chunk !== index || stored.sizes.length !== entries.length) {
        throw new MigrationError(
          'malformed',
          `the verified sizes of file chunk ${index} do not match it`
        );
      }
      for (const [at, file] of entries.entries()) {
        inventory.add(file.path, file.contentId, stored.sizes[at]);
      }
    }
    if (inventory.files !== meta.files) {
      throw new MigrationError(
        'malformed',
        `the file chunks hold ${inventory.files} files, not ${meta.files}`
      );
    }
    return inventory;
  }

  // Builds patches after the stored cursor, in summary order (each view,
  // each version oldest first, each changed path sorted), and stores the
  // cursor after every pair, so a slice that is stopped part way keeps what
  // it built. It ends once it has built `limit`, opened the byte budget of
  // plaintext or diffed PATCH_EDIT_BUDGET of work, and builds at least one.
  // The work is counted from line counts, not read from the clock: a
  // Worker's clock moves only on I/O, and diffing does none. A side that
  // is not sealed yet ends the slice with `incomplete`. Where a slice ends
  // changes no patch. Returns the cursor it ends on.
  async #patchSlice(
    tenant: string,
    repo: string,
    auth: { readonly read: Authorization; readonly edit: Authorization },
    prefix: string,
    meta: SummaryMeta,
    consentId: string,
    limit: number
  ): Promise<PatchCursor> {
    const base = migratePrefix(tenant, repo);
    const save = (next: PatchCursor): Promise<void> =>
      this.#backend.put(patchCursorKey(base, consentId), encodeRecord(next));
    let cursor = await this.#patchCursor(base, prefix, meta, consentId);
    let built = 0;
    let opened = 0;
    let work = 0;
    let ended = false;
    while (!ended && cursor.built < cursor.total) {
      const view = meta.views[cursor.view];
      if (view === undefined) {
        throw new MigrationError(
          'malformed',
          `the patches cursor counts ${cursor.total} pairs, but the history ends after ${cursor.built}`
        );
      }
      const current = view.versions[cursor.version];
      if (current === undefined) {
        cursor = { ...cursor, view: cursor.view + 1, version: 0, offset: 0 };
        continue;
      }
      const changes = await this.#changed(prefix, view.view, cursor.version);
      if (changes.length === 0) {
        cursor = { ...cursor, version: cursor.version + 1, offset: 0 };
        continue;
      }
      if (cursor.offset >= changes.length) {
        throw new MigrationError(
          'malformed',
          `the patches cursor is past the changes of ${view.view} version ${cursor.version}`
        );
      }
      const at: PatchAt = {
        view: view.view,
        version: cursor.version,
        revision: current.revision,
        previous: view.versions[cursor.version - 1]?.revision ?? null,
      };
      for (const change of changes.slice(cursor.offset)) {
        const made = await this.#sealPatch(tenant, repo, auth, at, change);
        if (made === undefined) {
          await save(cursor);
          throw new MigrationError(
            'incomplete',
            `${change.path} is not sealed yet; patches are built once every file is uploaded`
          );
        }
        const { header } = made;
        await this.#storePatch(tenant, repo, at, change.path, made);
        const last = cursor.offset + 1 >= changes.length;
        cursor = {
          ...cursor,
          version: last ? cursor.version + 1 : cursor.version,
          offset: last ? 0 : cursor.offset + 1,
          built: cursor.built + 1,
        };
        await save(cursor);
        built += 1;
        opened += (header.before ?? 0) + (header.after ?? 0);
        work += made.work;
        if (
          built >= limit ||
          opened >= this.#patchBytes ||
          work >= PATCH_EDIT_BUDGET
        ) {
          ended = true;
          break;
        }
      }
    }
    // Views and versions with nothing left to build, skipped after the last
    // pair, are not built again.
    await save(cursor);
    return cursor;
  }

  // Stores one sealed patch under its version and path, and beside it the
  // record of the bytes it serves. Replaces any earlier copy, so a pair
  // built again after a crash leaves one patch.
  async #storePatch(
    tenant: string,
    repo: string,
    at: PatchAt,
    path: string,
    made: SealedPatch
  ): Promise<void> {
    const { header } = made;
    const record: PatchRecord = {
      v: 1,
      before: header.before,
      after: header.after,
      size: header.size,
      sealed: made.sealed,
    };
    await this.#backend.put(
      patchKey(tenant, repo, at.view, at.version, path),
      encodeRecord(record)
    );
    const size: PatchSizeRecord = {
      v: 1,
      revision: at.revision,
      previous: at.previous,
      bytes: made.bytes,
      ...made.lines,
    };
    await this.#backend.put(
      patchSizeKey(tenant, repo, at.view, at.version, path),
      encodeRecord(size)
    );
  }

  // Builds one pair's patch and seals it under the file's path. Each stage
  // returns only what the next needs, so the sides are gone before the text
  // is encoded, the text before it is sealed, and the plaintext before the
  // record is encoded. Undefined when a side is not sealed yet.
  async #sealPatch(
    tenant: string,
    repo: string,
    auth: { readonly read: Authorization; readonly edit: Authorization },
    at: PatchAt,
    change: FileChange
  ): Promise<SealedPatch | undefined> {
    const plain = await this.#plainPatch(tenant, repo, auth.read, at, change);
    if (plain === undefined) return undefined;
    return {
      header: plain.header,
      sealed: await this.#custody.seal(auth.edit, change.path, plain.plaintext),
      work: plain.work,
      bytes: plain.bytes,
      lines: plain.lines,
    };
  }

  // One pair's PatchHeader and sealed plaintext: the header line, then the
  // patch text when it is stored, encoded once.
  async #plainPatch(
    tenant: string,
    repo: string,
    read: Authorization,
    at: PatchAt,
    change: FileChange
  ): Promise<PlainPatch | undefined> {
    const built = await this.#buildPatch(tenant, repo, read, change);
    if (built === undefined) return undefined;
    return patchPlaintext(at, built);
  }

  // Works out one change's patch, opening as little as it can. Each side's
  // facts come from its facts record, without reading the content record;
  // a file uploaded before facts were recorded is opened alone to learn
  // them and released before the other side is opened. When the facts
  // settle a binary or whole patch, that is all. A change of two text
  // sides within both bounds is then opened, both sides at once, for the
  // diff. Undefined when a side is not sealed yet. `opened`, when given,
  // grows by the bytes of each file opened to learn its facts.
  async #buildPatch(
    tenant: string,
    repo: string,
    read: Authorization,
    change: FileChange,
    opened?: { bytes: number }
  ): Promise<BuiltPatch | undefined> {
    const of = { tenant, repo, read, path: change.path, opened };
    const before = await this.#factsOrOpen(of, change.before);
    const after = await this.#factsOrOpen(of, change.after);
    if (before === undefined || after === undefined) return undefined;
    const sizes = { before: before?.size ?? null, after: after?.size ?? null };
    // The bytes of text the patch serves: none for a binary file, the
    // stored text, or the whole patch the hub builds from both sides.
    const served = (patch: StoredFilePatch): number =>
      patch.binary
        ? 0
        : patch.whole
          ? wholePatchBytes(change.path, before, after)
          : Buffer.byteLength(patch.text ?? '', 'utf8');
    const known = patchFromFacts(change.path, before, after);
    if (known !== null) {
      return {
        patch: known,
        ...sizes,
        work: 0,
        bytes: served(known),
        lines: patchLines(known, before, after),
      };
    }
    const patch = await this.#diffSides(tenant, repo, read, change);
    if (patch === undefined) return undefined;
    // Both sides are text files here: patchFromFacts settles an added,
    // deleted or binary one.
    const work = patchWork(before?.lines ?? 0, after?.lines ?? 0);
    return {
      patch,
      ...sizes,
      work,
      bytes: served(patch),
      lines: patchLines(patch, before, after),
    };
  }

  // The facts of one side of a change: null when the file is absent on
  // that side, and undefined when it is not sealed yet. They come from the
  // facts record; a file uploaded before facts were recorded is opened to
  // learn them, and its bytes are added to `of.opened` when one is given.
  async #factsOrOpen(
    of: {
      readonly tenant: string;
      readonly repo: string;
      readonly read: Authorization;
      readonly path: string;
      readonly opened?: { bytes: number };
    },
    contentId: string | null
  ): Promise<FileFacts | null | undefined> {
    if (contentId === null) return null;
    const file = { path: of.path, contentId };
    const stored = await this.#facts(of.tenant, of.repo, file);
    if (stored !== undefined) return stored;
    const bytes = await this.#openFile(of.tenant, of.repo, of.read, file);
    if (bytes === undefined) return undefined;
    if (of.opened !== undefined) of.opened.bytes += bytes.length;
    return fileFacts(bytes);
  }

  // Opens both sides of a change within the text bounds and works out its
  // patch with `storedPatchFor`; the sides are held only for that.
  // Undefined when a side is not sealed yet.
  async #diffSides(
    tenant: string,
    repo: string,
    read: Authorization,
    change: FileChange
  ): Promise<StoredFilePatch | undefined> {
    const side = (contentId: string | null) =>
      contentId === null
        ? Promise.resolve(null)
        : this.#openFile(tenant, repo, read, { path: change.path, contentId });
    const before = await side(change.before);
    const after = await side(change.after);
    if (before === undefined || after === undefined) return undefined;
    return storedPatchFor(change.path, before, after);
  }

  // The facts `putMany` stored for a file, read from their own record and
  // never from the content record. Undefined when there is none: the file
  // was uploaded before facts were recorded, or is not uploaded yet. A
  // record that names another file or holds facts of the wrong types is
  // refused as `invalid_evidence`.
  async #facts(
    tenant: string,
    repo: string,
    file: FileRef
  ): Promise<FileFacts | undefined> {
    const record = await this.#read<StoredFacts>(factsKey(tenant, repo, file));
    if (record === undefined) return undefined;
    if (record.v !== 1) unsupported('content facts version', record.v);
    const { size, binary, lines } = record;
    if (
      record.path !== file.path ||
      record.contentId !== file.contentId ||
      !Number.isSafeInteger(size) ||
      typeof binary !== 'boolean' ||
      !Number.isSafeInteger(lines)
    ) {
      throw new MigrationError(
        'invalid_evidence',
        `the facts stored for ${file.path} are not facts of ${file.contentId}`
      );
    }
    return { size, binary, lines };
  }

  // Refuses a facts record that does not describe the bytes of the file it
  // was stored for. Verify runs it on every file it opens, so the facts
  // that patch headers and part sizes rely on are checked before cutover.
  // A file uploaded before facts were recorded has none to check.
  async #checkFacts(
    tenant: string,
    repo: string,
    file: FileRef,
    bytes: Uint8Array
  ): Promise<void> {
    const stored = await this.#facts(tenant, repo, file);
    if (stored === undefined) return;
    const actual = fileFacts(bytes);
    if (
      stored.size !== actual.size ||
      stored.binary !== actual.binary ||
      stored.lines !== actual.lines
    ) {
      throw new MigrationError(
        'invalid_evidence',
        `the facts stored for ${file.path} do not match its content`
      );
    }
  }

  // The stored patches cursor of a consent. The first slice has none: it
  // counts every (version, changed path) pair in the stored history, two
  // versions' histories in memory at a time, and stores a cursor at the
  // first, so a slice stopped during its first pair does not count again.
  async #patchCursor(
    base: string,
    prefix: string,
    meta: SummaryMeta,
    consentId: string
  ): Promise<PatchCursor> {
    const stored = await this.#read<PatchCursor>(
      patchCursorKey(base, consentId)
    );
    if (stored !== undefined) {
      if (stored.v !== 1) unsupported('patches cursor version', stored.v);
      return stored;
    }
    let total = 0;
    for (const view of meta.views) {
      let before: readonly Entry[] = [];
      for (let version = 0; version < view.versions.length; version++) {
        const { entries } = await readHistory(
          this.#backend,
          prefix,
          view.view,
          version
        );
        total += changedPaths(before, entries).length;
        before = entries;
      }
    }
    const first: PatchCursor = {
      v: 1,
      view: 0,
      version: 0,
      offset: 0,
      built: 0,
      total,
    };
    await this.#backend.put(
      patchCursorKey(base, consentId),
      encodeRecord(first)
    );
    return first;
  }

  // True once `patches` has built every pair of the consent's history.
  async #patched(base: string, consentId: string): Promise<boolean> {
    const cursor = await this.#read<PatchCursor>(
      patchCursorKey(base, consentId)
    );
    if (cursor === undefined) return false;
    if (cursor.v !== 1) unsupported('patches cursor version', cursor.v);
    return cursor.built >= cursor.total;
  }

  // What one version of a view changed against the version before it, from
  // the stored history. Version 0 adds every file it holds.
  async #changed(
    prefix: string,
    view: string,
    version: number
  ): Promise<FileChange[]> {
    const after = await readHistory(this.#backend, prefix, view, version);
    const before =
      version === 0
        ? []
        : (await readHistory(this.#backend, prefix, view, version - 1)).entries;
    return fileChanges(before, after.entries);
  }

  // One stored patch, opened through key custody; null when none is stored
  // or the one stored was sealed for another revision of this version or of
  // the version before it. Its sealed header must name this view and
  // version and agree with the record's sizes, or the record was moved or
  // changed in storage.
  async #openPatch(
    tenant: string,
    repo: string,
    authorization: Authorization,
    at: PatchAt,
    path: string
  ): Promise<StoredFilePatch | null> {
    const { view, version } = at;
    const record = await this.#read<PatchRecord>(
      patchKey(tenant, repo, view, version, path)
    );
    if (record === undefined) return null;
    if (record.v !== 1) unsupported('patch version', record.v);
    const plaintext = await this.#custody.open(
      authorization,
      path,
      record.sealed
    );
    const newline = plaintext.indexOf(10);
    let header: Partial<PatchHeader> = {};
    try {
      header = JSON.parse(
        decodeUtf8(plaintext.subarray(0, Math.max(0, newline)))
      ) as Partial<PatchHeader>;
    } catch {
      // Refused below as a header that names nothing.
    }
    const textBytes = plaintext.length - newline - 1;
    if (
      newline < 0 ||
      header.v !== 1 ||
      header.view !== view ||
      header.version !== version ||
      header.before !== record.before ||
      header.after !== record.after ||
      header.size !== record.size ||
      textBytes !== record.size ||
      (header.form !== 'text' && record.size !== 0) ||
      !['added', 'deleted', 'modified'].includes(header.kind ?? '') ||
      !['text', 'whole', 'binary'].includes(header.form ?? '')
    ) {
      throw new MigrationError(
        'invalid_evidence',
        `the patch stored for ${path} at ${view} version ${version} was sealed for another`
      );
    }
    // Sealed for this view and version, but for the history of an earlier
    // consent: not a patch of the version served now.
    if (header.revision !== at.revision || header.previous !== at.previous) {
      return null;
    }
    const kind = header.kind as StoredFilePatch['kind'];
    return {
      path,
      kind,
      binary: header.form === 'binary',
      whole: header.form === 'whole',
      text:
        header.form === 'text'
          ? decodeUtf8(plaintext.subarray(newline + 1))
          : null,
    };
  }

  // Every sealed content key of a repository.
  async #sealed(tenant: string, repo: string): Promise<Set<string>> {
    return new Set(
      await this.#backend.list(`${trustedPrefix(tenant, repo)}content/`)
    );
  }

  // Files the summary names that are not sealed yet, sorted, at most
  // `limit`. It reads the file chunks in order and stops at `limit`.
  async #missing(
    tenant: string,
    repo: string,
    prefix: string,
    meta: SummaryMeta,
    limit = Number.POSITIVE_INFINITY
  ): Promise<FileRef[]> {
    const sealed = await this.#sealed(tenant, repo);
    const out: FileRef[] = [];
    for (let index = 0; index < meta.chunks.length; index++) {
      for (const file of await readChunk(this.#backend, prefix, index)) {
        if (sealed.has(contentKey(tenant, repo, file))) continue;
        out.push({ path: file.path, contentId: file.contentId });
        if (out.length >= limit) return out;
      }
    }
    return out;
  }

  // Visits every key under `prefix` a page at a time.
  async #scan(prefix: string, visit: (key: string) => void): Promise<void> {
    const scan = await this.#backend.openScan(prefix);
    try {
      while (true) {
        const page = await scan.read(SCAN_PAGE);
        for (const key of page.keys) visit(key);
        if (page.done) return;
      }
    } finally {
      await scan.close();
    }
  }

  // Opens one sealed file and checks it is the content the owner signed.
  // Undefined when the file was never sealed. A `served` read, one that
  // answers a caller, takes the sealed record from the content cache when
  // there is one. Steps that must prove what the backend holds read the
  // backend. A cached record that does not open or does not match is
  // evicted and read once more from the backend, which covers a record the
  // backend replaced after the cache took it; a second failure is thrown.
  async #openFile(
    tenant: string,
    repo: string,
    authorization: Authorization,
    file: FileRef,
    served = false
  ): Promise<Uint8Array | undefined> {
    const key = contentKey(tenant, repo, file);
    const cache = served ? this.#contentCache : undefined;
    if (cache !== undefined) {
      try {
        const cached = await this.#fromCache<StoredContent>(cache, key);
        if (cached !== null) {
          return await this.#openRecord(authorization, file, cached);
        }
      } catch (error) {
        if (!fromStorage(error)) throw error;
        // A cache that cannot evict still must not stop the backend read.
        await cache.evict(key).catch(() => undefined);
      }
    }
    return this.#openRecord(
      authorization,
      file,
      await this.#read<StoredContent>(key)
    );
  }

  // A stored content record opened through key custody and checked against
  // the file it should hold.
  async #openRecord(
    authorization: Authorization,
    file: FileRef,
    record: StoredContent | undefined
  ): Promise<Uint8Array | undefined> {
    if (record === undefined) return undefined;
    if (record.v !== 1) unsupported('content version', record.v);
    if (record.path !== file.path || record.contentId !== file.contentId) {
      throw new MigrationError(
        'content_mismatch',
        `the record stored for ${file.path} names other content`
      );
    }
    const bytes = await this.#custody.open(
      authorization,
      file.path,
      record.sealed
    );
    if (address(bytes) !== file.contentId || bytes.length !== record.size) {
      throw new MigrationError(
        'content_mismatch',
        `${file.path} does not decrypt to ${file.contentId}`
      );
    }
    return bytes;
  }

  // The service head of a view, checked against the revisions the owner
  // pinned: it is either absent or exactly the record for one migrated
  // version. Anything else means history was built on the trusted copy.
  async #tip(
    tenant: string,
    repo: string,
    view: string,
    revisions: readonly string[]
  ): Promise<ServiceHeadRecord | null> {
    const tip = await this.#authority.head(tenant, repo, view);
    if (tip === null) return null;
    if (revisions[tip.version] !== tip.revision) {
      throw new MigrationError(
        'diverged',
        `${view} has trusted history beyond what was migrated (version ${tip.version})`
      );
    }
    return tip;
  }

  // The current service head of a view the trusted service serves. Checks
  // first that `authorization` is a read authorization and that the
  // repository is cut over, so a rolled-back repository is never served.
  async #served(
    authorization: Authorization,
    view: string
  ): Promise<{ tenant: string; repo: string; head: ServiceHeadRecord }> {
    const { tenant, repo } = await this.#target(authorization, 'read', false);
    await this.#require(tenant, repo, ['cutover']);
    const head = await this.#authority.head(tenant, repo, view);
    if (head === null) {
      throw new MigrationError('wrong_state', `${view} has no trusted history`);
    }
    return { tenant, repo, head };
  }

  // Refuses a version number outside 0 to the current head.
  #has(view: string, head: ServiceHeadRecord, version: number): void {
    if (
      !Number.isSafeInteger(version) ||
      version < 0 ||
      version > head.version
    ) {
      throw new MigrationError(
        'not_in_evidence',
        `${view} has no version ${version}; its versions are 0 to ${head.version}`
      );
    }
  }

  // The verified records from head back to oldest, newest first.
  async #chain(
    head: ServiceHeadRecord,
    oldest: number
  ): Promise<ServiceHeadRecord[]> {
    const records = [head];
    let child = head;
    while (child.version > oldest) {
      child = await previousHead(this.#authority, child);
      records.push(child);
    }
    return records;
  }

  // Every file in the revision a head record names, before any path filter.
  // A `served` read takes the revision from the content cache when there
  // is one, and from the backend if the cache fails.
  async #entries(
    tenant: string,
    repo: string,
    record: Pick<ServiceHeadRecord, 'revision'> | undefined,
    served = false
  ): Promise<Entry[]> {
    if (record === undefined) {
      throw new MigrationError(
        'incomplete',
        'a service head record is missing'
      );
    }
    const key = `${trustedPrefix(tenant, repo)}revision/${record.revision}`;
    type StoredRevision = {
      v: number;
      id: string;
      entries: [string, string][];
    };
    const cached =
      served && this.#contentCache !== undefined
        ? await this.#fromCache<StoredRevision>(this.#contentCache, key)
        : null;
    const revision =
      cached === null ? await this.#read<StoredRevision>(key) : cached;
    if (revision === undefined) {
      throw new MigrationError(
        'incomplete',
        `revision ${record.revision} is missing`
      );
    }
    if (revision.v !== 1) unsupported('revision version', revision.v);
    return revision.entries.map(([path, contentId]) => ({ path, contentId }));
  }

  // Loads a consent and its whole evidence from storage and checks it all
  // again. Only `export` uses it, because an archive holds every record.
  async #load(
    tenant: string,
    repo: string,
    consentId: string
  ): Promise<Loaded> {
    const base = migratePrefix(tenant, repo);
    const tokenBytes = await this.#backend.get(consentKey(base, consentId));
    const index = await this.#read<StoredIndex>(indexKey(base, consentId));
    if (tokenBytes === undefined || index === undefined) {
      throw new MigrationError(
        'incomplete',
        `the consent or evidence index for ${consentId} is missing`
      );
    }
    if (index.v !== 1) unsupported('evidence index version', index.v);
    const token = decodeUtf8(tokenBytes);
    const consent = decodeConsent(token);
    const records: EvidenceRecord[] = [];
    for (const name of index.keys) {
      const stored = await this.#read<StoredEvidence>(evidenceKey(base, name));
      if (stored === undefined) invalid(`evidence ${name} is missing`);
      if (stored.v !== 1) unsupported('evidence version', stored.v);
      records.push({
        kind: stored.kind,
        key: stored.key,
        record:
          stored.kind === 'object'
            ? await this.#objectFor(base, consentId, stored)
            : stored.record,
      });
    }
    const evidence = fromRecords(records);
    const recomputed = evidenceRecords(evidence);
    if (evidenceDigest(recomputed) !== index.digest) {
      invalid('the stored evidence no longer matches its index');
    }
    return {
      token,
      consent,
      records: recomputed,
      verified: verifyEvidence(evidence, consent),
    };
  }

  // An encrypted object as a consent received it: its own fields from the
  // consent's received marker and the ciphertext from the one stored record
  // for its address, which another consent may have written. A migration an
  // older hub began has no markers, and its stored records are used as
  // they are.
  async #objectFor(
    base: string,
    consentId: string,
    stored: StoredEvidence
  ): Promise<unknown> {
    const object = await this.#receivedObject(base, consentId, stored.key);
    if (object === undefined) return stored.record;
    const value: unknown = stored.record;
    if (
      !isRecord(value) ||
      !(value.ciphertext instanceof Uint8Array) ||
      address(value.ciphertext) !== stored.key
    ) {
      invalid(`the ciphertext stored for ${stored.key} is not addressed by it`);
    }
    return { ...object, ciphertext: value.ciphertext };
  }

  async #writeFormat(tenant: string, repo: string): Promise<void> {
    const key = `${trustedPrefix(tenant, repo)}format`;
    const existing = await this.#read<{ format: string }>(key);
    if (existing !== undefined) {
      if (existing.format !== TRUSTED_FORMAT) {
        unsupported('repository format', existing.format);
      }
      return;
    }
    await this.#create(
      key,
      encodeRecord({ format: TRUSTED_FORMAT, tenant, repo })
    );
  }

  // Appends the next state. Two migrators racing on one repository cannot
  // both append the same sequence number.
  async #transition(
    tenant: string,
    repo: string,
    prior: MigrationState | null,
    next: MigrationPhase,
    consent: string,
    authorization: Authorization,
    report?: string,
    portable = prior?.consent === consent ? prior.portable : undefined
  ): Promise<MigrationState> {
    const seq = prior === null ? 0 : prior.seq + 1;
    const state: MigrationState = {
      v: 1,
      seq,
      state: next,
      consent,
      at: this.#now(),
      principal: authorization.principal,
      subject: authorization.subject,
      credential: authorization.credential,
      ...(report === undefined ? {} : { report }),
      ...(portable === undefined ? {} : { portable }),
    };
    const created = await this.#backend.putIfAbsent?.(
      `${migratePrefix(tenant, repo)}state/${pad(seq)}`,
      encodeRecord(state)
    );
    if (created !== true) {
      throw new MigrationError(
        'conflict',
        `another migrator changed ${repo}'s migration state`
      );
    }
    return state;
  }

  #read<T>(key: string): Promise<T | undefined> {
    return readRecord<T>(this.#backend, key);
  }

  // A record through the content cache: the decoded record, undefined when
  // the backend does not hold it, or null when the cache itself failed (its
  // disk, or a verifier that refused what the backend holds), so the caller
  // reads the backend and gets the backend's own answer.
  async #fromCache<T>(
    cache: TrustedObjectCache,
    key: string
  ): Promise<T | undefined | null> {
    let bytes: Uint8Array | undefined;
    try {
      bytes = await cache.get(key);
    } catch {
      return null;
    }
    if (bytes === undefined) return undefined;
    try {
      return decodeRecord(bytes) as T;
    } catch {
      return null;
    }
  }

  // Content-addressed records are written once; a second write of the same
  // key is the same record and is skipped. True when this call wrote it.
  async #create(key: string, bytes: Uint8Array): Promise<boolean> {
    return (await this.#backend.putIfAbsent?.(key, bytes)) === true;
  }

  // Runs `work` after every earlier step for the same repository.
  #lock<T>(tenant: string, repo: string, work: () => Promise<T>): Promise<T> {
    const key = `${tenant}\n${repo}`;
    const previous = this.#locks.get(key) ?? Promise.resolve();
    const result = previous.then(work, work);
    const settled = result.then(
      () => undefined,
      () => undefined
    );
    this.#locks.set(key, settled);
    void settled.then(() => {
      if (this.#locks.get(key) === settled) this.#locks.delete(key);
    });
    return result;
  }
}

// Whether opening a cached content record failed because of the record
// itself, so reading it again from the backend may succeed: it does not
// decrypt, its seal is malformed, or it names or holds other content. A
// refused authorization is not, and is thrown as it is.
function fromStorage(error: unknown): boolean {
  if (error instanceof AuthorityError) {
    return error.code === 'decrypt_failed' || error.code === 'malformed';
  }
  if (error instanceof MigrationError) {
    return (
      error.code === 'content_mismatch' || error.code === 'unsupported_format'
    );
  }
  return false;
}
