import { blake3 } from '@noble/hashes/blake3';
import { bytesToHex } from '@noble/hashes/utils';

import { digest, utf8 } from './codec';
import type { Consent, ConsentSource } from './consent';
import type { EvidenceRecord, VerifiedEvidence } from './evidence';

export const REPORT_FORMAT = 'thaddeus.migration-report.v1';

export interface ReportVersion {
  readonly version: number;
  // The source head record this version reproduces.
  readonly head: string;
  readonly revision: string;
  readonly files: number;
}

/**
 * What a verification established, with no timestamps or other run-specific
 * fields, so two checks of the same migration produce the same report.
 */
export interface Report {
  readonly format: typeof REPORT_FORMAT;
  readonly consent: string;
  readonly source: ConsentSource;
  readonly target: {
    readonly service: string;
    readonly tenant: string;
    readonly repo: string;
  };
  readonly views: readonly {
    readonly view: string;
    readonly versions: readonly ReportVersion[];
  }[];
  // Distinct (path, content) pairs across every migrated version.
  readonly files: number;
  readonly bytes: number;
  // Digest of every (path, content id, size), sorted.
  readonly inventory: string;
  // Digest of every stored evidence record's kind and content key, sorted.
  readonly evidence: string;
}

/** The digest of an evidence set: every record's kind and content key, sorted. */
export function evidenceDigest(records: readonly EvidenceRecord[]): string {
  return namesDigest(records.map((r) => `${r.kind}/${r.key}`));
}

/** `evidenceDigest` of records named `kind/key`, already sorted. */
export function namesDigest(names: readonly string[]): string {
  return digest('thaddeus.migrate.evidence-index.v1', JSON.stringify(names));
}

/** Builds the deterministic report from checked evidence and file sizes. */
export function buildReport(
  consent: Consent,
  verified: VerifiedEvidence,
  sizes: ReadonlyMap<string, number>,
  evidence: string
): Report {
  return reportFrom(
    consent,
    verified.views.map((view) => ({
      view: view.view,
      versions: view.history.map((v) => ({
        version: v.version,
        head: v.head,
        revision: v.revision,
        files: v.entries.length,
      })),
    })),
    verified.files.map((file) => [
      file.path,
      file.contentId,
      sizes.get(`${file.path}\0${file.contentId}`) ?? -1,
    ]),
    evidence
  );
}

/**
 * The same report from its parts: each view's versions and every (path,
 * content id, size), sorted. A migration builds it from its stored summary
 * without the evidence at hand, and gets the report `buildReport` gives.
 */
export function reportFrom(
  consent: Consent,
  views: readonly {
    readonly view: string;
    readonly versions: readonly ReportVersion[];
  }[],
  inventory: readonly (readonly [string, string, number])[],
  evidence: string
): Report {
  const hashed = new Inventory();
  for (const [path, contentId, size] of inventory) {
    hashed.add(path, contentId, size);
  }
  return reportWith(consent, views, hashed, evidence);
}

/**
 * The report's inventory fields taken one file at a time, in sorted order,
 * so a step can build them without holding every file in memory. The
 * digest is BLAKE3 of the domain, a NUL and the JSON list of every (path,
 * content id, size), fed in pieces: the same digest `digest` gives over the
 * whole list at once.
 */
export class Inventory {
  #files = 0;
  #bytes = 0;
  readonly #hash = blake3.create({});

  constructor() {
    this.#hash.update(utf8('thaddeus.migrate.inventory.v1\0['));
  }

  get files(): number {
    return this.#files;
  }

  get bytes(): number {
    return this.#bytes;
  }

  add(path: string, contentId: string, size: number): void {
    const item = JSON.stringify([path, contentId, size]);
    this.#hash.update(utf8(this.#files === 0 ? item : `,${item}`));
    this.#files += 1;
    this.#bytes += size;
  }

  // The digest of every file added. It ends the hash, so call it once.
  digest(): string {
    this.#hash.update(utf8(']'));
    return bytesToHex(this.#hash.digest());
  }
}

/** The report from each view's versions and an inventory built file by file. */
export function reportWith(
  consent: Consent,
  views: readonly {
    readonly view: string;
    readonly versions: readonly ReportVersion[];
  }[],
  inventory: Inventory,
  evidence: string
): Report {
  return {
    format: REPORT_FORMAT,
    consent: consent.id,
    source: consent.source,
    target: {
      service: consent.service,
      tenant: consent.tenant,
      repo: consent.repo,
    },
    views: views.map((view) => ({
      view: view.view,
      versions: view.versions.map((v) => ({
        version: v.version,
        head: v.head,
        revision: v.revision,
        files: v.files,
      })),
    })),
    files: inventory.files,
    bytes: inventory.bytes,
    inventory: inventory.digest(),
    evidence,
  };
}
