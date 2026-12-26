import {
  type AuditRecord,
  type EvidenceRecord,
  type PolicyMember,
  type ServiceHeadRecord,
  type TenantPolicy,
  verifyEvidenceRecord,
  verifyHeadRecord,
} from '@thaddeus.run/authority';
import { type Identity, PublicIdentity } from '@thaddeus.run/identity';
import type { Backend } from '@thaddeus.run/store';

import { base64url, digest, fromBase64url, pad, utf8 } from './codec';
import { type Consent, decodeConsent } from './consent';
import { MigrationError } from './errors';
import type { Entry } from './history';
import { readRecord } from './summary';
import { repositoryKey } from './trusted';

export const PORTABLE_FORMAT = 'thaddeus.portable.v1';

// The workspace package depends on migrate. Its caller supplies the original
// checkpoint records after checking their IDs with the workspace codec.
export interface PortableCheckpoint {
  readonly id: string;
  readonly name: string;
  readonly workspace: string;
  readonly revision: string;
  readonly base: {
    readonly view: string;
    readonly version: number;
    readonly head: string;
    readonly revision: string;
  };
  readonly changes: readonly {
    readonly path: string;
    readonly before: string | null;
    readonly after: string | null;
  }[];
}

// Keep source attribution separate from the destination's new head chain.
// No file bytes, live credentials or key material belong in this record.
export interface Manifest {
  readonly original: string;
  readonly destination: string;
  readonly contents: string;
  readonly heads: readonly (readonly ServiceHeadRecord[])[];
  readonly revisions: readonly (readonly Entry[])[];
  readonly checkpoints: readonly PortableCheckpoint[];
  readonly evidence: readonly EvidenceRecord[];
  readonly policy: Pick<TenantPolicy, 'version' | 'landing'> & {
    readonly members: readonly PolicyMember[];
  };
  readonly audit: readonly AuditRecord[];
  readonly previous: Receipt | null;
}

export interface Receipt {
  readonly manifest: Manifest;
  readonly ownerSignature: string;
  readonly serviceSignature: string;
}

export function receiptKey(consent: Consent): string {
  return `migrate/${consent.tenant}/${repositoryKey(consent.repo)}/portable/${consent.id}`;
}

export function fingerprint(manifest: Manifest): string {
  return digest(PORTABLE_FORMAT, JSON.stringify(manifest));
}

export function signReceipt(
  manifest: Manifest,
  service: Identity,
  owner: Identity
): Receipt {
  const id = fingerprint(manifest);
  return {
    manifest,
    ownerSignature: base64url(
      owner.sign(utf8(`${PORTABLE_FORMAT}/owner\n${id}`))
    ),
    serviceSignature: base64url(
      service.sign(utf8(`${PORTABLE_FORMAT}/service\n${id}`))
    ),
  };
}

export function mismatch(message: string): never {
  throw new MigrationError('mismatch', message);
}

// A trusted service can create views after migration. Its head keys group
// them by hashed name and sort versions numerically within each view.
export async function repositoryHistory(
  backend: Backend,
  service: string,
  tenant: string,
  repo: string
): Promise<Map<string, ServiceHeadRecord[]>> {
  const name = (value: string) => digest('thaddeus.authority.name', value);
  const prefix = `authority/head/${tenant}/${name(repo)}/`;
  const views = new Map<string, ServiceHeadRecord[]>();
  for (const key of [...(await backend.list(prefix))].sort()) {
    const head = await readRecord<ServiceHeadRecord>(backend, key);
    if (head === undefined) mismatch('missing trusted head');
    verifyHeadRecord(head, service);
    const chain = views.get(head.view) ?? [];
    if (
      head.tenant !== tenant ||
      head.repo !== repo ||
      key !== `${prefix}${name(head.view)}/${pad(head.version)}` ||
      head.version !== chain.length ||
      head.previous !== (chain.at(-1)?.id ?? null)
    )
      mismatch('invalid stored trusted history');
    chain.push(head);
    views.set(head.view, chain);
  }
  return views;
}

// During import or rollback, every retained local version must belong to
// this transfer. After cutover, the local history may have advanced.
export async function checkLocalHistory(
  backend: Backend,
  service: string,
  tenant: string,
  repo: string,
  receipt: Receipt,
  served: boolean
): Promise<void> {
  const local = await repositoryHistory(backend, service, tenant, repo);
  const incoming = new Map(
    receipt.manifest.heads.map((chain) => [chain[0].view, chain])
  );
  const prefix = served ? incoming : local;
  const full = served ? local : incoming;
  for (const [view, chain] of prefix) {
    const other = full.get(view);
    if (chain.some((head, i) => head.revision !== other?.[i]?.revision))
      throw new MigrationError(
        'diverged',
        `${view} has a different trusted history`
      );
  }
}

// A service signature attests to the snapshot. Only the owner's separate
// signature authorizes carrying this exact history to the next service.
export function checkReceipt(
  receipt: Receipt,
  destination: Consent,
  source?: string
): void {
  const { manifest, serviceSignature, ownerSignature } = receipt;
  const original = decodeConsent(manifest.original);
  const target = decodeConsent(manifest.destination);
  if (source !== undefined && original.service !== source) {
    throw new MigrationError('wrong_service', 'unexpected source service');
  }
  const owner = destination.source.owner;
  const id = fingerprint(manifest);
  if (
    JSON.stringify(target) !== JSON.stringify(destination) ||
    original.tenant !== target.tenant ||
    original.repo !== target.repo ||
    JSON.stringify(original.source) !== JSON.stringify(target.source) ||
    JSON.stringify(original.views) !== JSON.stringify(target.views) ||
    !PublicIdentity.fromDid(owner).verify(
      utf8(`${PORTABLE_FORMAT}/owner\n${id}`),
      fromBase64url(ownerSignature)
    ) ||
    !PublicIdentity.fromDid(original.service).verify(
      utf8(`${PORTABLE_FORMAT}/service\n${id}`),
      fromBase64url(serviceSignature)
    )
  ) {
    mismatch('invalid portable transfer signatures or destination');
  }
  if (manifest.previous !== null) checkReceipt(manifest.previous, original);
  const { tenant, repo } = original;
  const pinnedViews = new Map(original.views.map((v) => [v.view, v]));
  const seen = new Set<string>();
  const cited = new Set<string>();
  for (const chain of manifest.heads) {
    const view = chain[0]?.view;
    if (view === undefined || seen.has(view))
      mismatch('empty or duplicate view');
    seen.add(view);
    const pinned = pinnedViews.get(view);
    if (pinned !== undefined && chain.length <= pinned.version)
      mismatch('missing trusted versions');
    let previous = null;
    for (const [version, head] of chain.entries()) {
      verifyHeadRecord(head, original.service);
      if (
        head.tenant !== tenant ||
        head.repo !== repo ||
        head.view !== view ||
        head.version !== version ||
        head.previous !== previous ||
        (pinned !== undefined &&
          version <= pinned.version &&
          head.revision !== pinned.revisions[version])
      ) {
        mismatch('the trusted history does not extend the signed migration');
      }
      previous = head.id;
      if (head.v === 2) for (const key of head.evidence) cited.add(key);
    }
  }
  if (original.views.some((v) => !seen.has(v.view)))
    mismatch('missing migrated view');
  const ids = new Set<string>();
  for (const record of manifest.evidence) {
    verifyEvidenceRecord(record, original.service);
    if (record.tenant !== tenant || record.repo !== repo || ids.has(record.id))
      mismatch('unexpected landing evidence');
    ids.add(record.id);
    cited.delete(record.id);
  }
  if (cited.size !== 0) mismatch('missing landing evidence');
}

// Rollback needs the imported tips even after an interrupted rollback has
// deleted the trusted content. Keep the receipt beside the original consent.
export async function readReceipt(
  backend: Backend,
  consent: Consent,
  expected: string | undefined
): Promise<Receipt | null> {
  if (expected === undefined) return null;
  const receipt = await readRecord<Receipt>(backend, receiptKey(consent));
  if (receipt === undefined || fingerprint(receipt.manifest) !== expected)
    mismatch('the portable receipt is missing or changed');
  checkReceipt(receipt, consent);
  return receipt;
}
