export { restoreArchive, verifyArchive } from './archive';
export type { VerifiedArchive } from './archive';
export {
  CONSENT_DOMAIN,
  DEFAULT_CONSENT_MS,
  decodeConsent,
  MAX_CONSENT_MS,
  signConsent,
  TRANSFER,
} from './consent';
export type {
  Consent,
  ConsentInput,
  ConsentSource,
  PinnedView,
} from './consent';
export { MigrationError } from './errors';
export type { MigrationErrorCode } from './errors';
export {
  checkGraph,
  checkRecord,
  EVIDENCE_KINDS,
  evidenceRecords,
  fromRecords,
  graphOf,
  isServicePath,
  verifyEvidence,
} from './evidence';
export type {
  Evidence,
  EvidenceGraph,
  EvidenceKind,
  EvidenceRecord,
  ObjectRef,
  VerifiedEvidence,
  VerifiedView,
} from './evidence';
export {
  changedPaths,
  historyOf,
  REVISION_DOMAIN,
  revisionId,
} from './history';
export type { Entry, Version } from './history';
export {
  ARCHIVE_FORMAT,
  BATCH_BYTES,
  BATCH_FILES,
  EVIDENCE_PART_BYTES,
  EVIDENCE_PART_RECORDS,
  Migrator,
  MISSING_LIMIT,
  PATCH_BYTES,
  PATCH_FILES,
  previousHead,
  TRUSTED_FORMAT,
  VERIFY_BYTES,
  VERIFY_FILES,
} from './migrator';
export type {
  Cutover,
  EvidenceProgress,
  FileChange,
  FileRef,
  FileUpload,
  MigratedVersion,
  MigrationPhase,
  MigrationState,
  MigratorOptions,
  PatchProgress,
  PatchStats,
  Progress,
  Snapshot,
  VerifyProgress,
  VersionChanges,
} from './migrator';
export {
  PATCH_EDIT_BUDGET,
  PATCH_MAX_EDIT_LENGTH,
  PATCH_TEXT_BYTES,
  PATCH_TEXT_LINES,
  patchFor,
  wholeFilePatch,
} from './patch';
export type {
  FileFacts,
  FilePatch,
  PatchLines,
  StoredFilePatch,
} from './patch';
export { fileFacts } from './patch';
export { verifyTrustedObject } from './objects';
export type { TrustedObjectCache } from './objects';
export { buildReport, evidenceDigest, REPORT_FORMAT } from './report';
export type { Report, ReportVersion } from './report';
export { boundTarget, Source, transfer, transferTo } from './source';
export {
  contentKey,
  factsKey,
  repositoryKey,
  revisionKey,
  trustedPrefix,
} from './trusted';
export type { StoredContent, StoredFacts, StoredRevision } from './trusted';
export { WHY_BYTES, WHY_PAGE } from './why';
export type { VersionWhy, WhyOp } from './why';
export type {
  MigrationTarget,
  ReadSourceOptions,
  SourceView,
  TransferOptions,
} from './source';
export { exportPortable, importPortable, verifyPortable } from './portable';
export type { PortableHost, PortableReport } from './portable';
export { PORTABLE_FORMAT, repositoryHistory } from './receipt';
export type { PortableCheckpoint } from './receipt';
