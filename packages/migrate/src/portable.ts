import {
  type Authorization,
  effectiveMembers,
  type EvidenceRecord,
} from '@thaddeus.run/authority';
import { type Identity, PublicIdentity } from '@thaddeus.run/identity';
import { address, encodeRecord } from '@thaddeus.run/store';

import { type VerifiedArchive, verifyArchive } from './archive';
import {
  base64url,
  decodeUtf8,
  digest,
  fromBase64url,
  isRecord,
  utf8,
} from './codec';
import { decodeConsent, signConsent } from './consent';
import { MigrationError } from './errors';
import { isServicePath } from './evidence';
import { type Entry, revisionId, sortEntries } from './history';
import { Migrator, type MigratorOptions, PATCH_FILES } from './migrator';
import { verifyTrustedObject } from './objects';
import { fileFacts } from './patch';
import {
  checkLocalHistory,
  checkReceipt,
  fingerprint,
  type Manifest,
  mismatch,
  PORTABLE_FORMAT,
  type PortableCheckpoint,
  readReceipt,
  type Receipt,
  repositoryHistory,
  signReceipt,
} from './receipt';
import { readRecord } from './summary';
import {
  contentKey,
  factsKey,
  revisionKey,
  type StoredContent,
} from './trusted';

export interface PortableHost extends MigratorOptions {
  readonly signer: Identity;
}

export interface PortableReport {
  readonly source: string;
  readonly destination: string;
  readonly fingerprint: string;
  readonly files: number;
  readonly versions: number;
  readonly checkpoints: number;
  readonly audit: number;
  readonly policyVersion: number;
  readonly evidence: string;
  readonly approvalsAndChecks: number;
}

const fileId = (entry: Entry): string => `${entry.path}\0${entry.contentId}`;

function contents(archive: VerifiedArchive): string {
  return digest(
    PORTABLE_FORMAT,
    JSON.stringify([archive.report.evidence, archive.report.inventory])
  );
}

// A checkpoint can name a tree that was never landed. Rebuild that tree
// against the exact signed base, including deleted and overwritten files.
function reconstruct(archive: VerifiedArchive, receipt: Receipt) {
  const trees = new Map<string, readonly Entry[]>();
  for (const view of archive.verified.views) {
    for (const version of view.history)
      trees.set(version.revision, version.entries);
  }
  let checkpoints = 0;
  for (
    let link: Receipt | null = receipt;
    link !== null;
    link = link.manifest.previous
  ) {
    const { manifest } = link;
    if (manifest.contents !== contents(archive))
      mismatch('the original migration records or inventory changed');
    for (const entries of manifest.revisions) {
      if (new Set(entries.map((e) => e.path)).size !== entries.length)
        mismatch('duplicate revision path');
      trees.set(revisionId(entries), entries);
    }
    const heads = new Map(manifest.heads.flat().map((h) => [h.id, h]));
    for (const head of heads.values()) {
      if (!trees.has(head.revision)) mismatch('missing trusted revision');
    }
    for (const checkpoint of manifest.checkpoints) {
      const { base } = checkpoint;
      const head = heads.get(base.head);
      const entries = trees.get(base.revision);
      if (
        entries === undefined ||
        head === undefined ||
        head.view !== base.view ||
        head.version !== base.version ||
        head.revision !== base.revision
      )
        mismatch('checkpoint base differs from trusted history');
      const files = new Map(entries.map((e) => [e.path, e.contentId]));
      for (const { path, before, after } of checkpoint.changes) {
        if ((files.get(path) ?? null) !== before)
          mismatch('checkpoint base content changed');
        if (after === null) files.delete(path);
        else files.set(path, after);
      }
      const tree = sortEntries(
        Array.from(files, ([path, contentId]) => ({ path, contentId }))
      );
      if (revisionId(tree) !== checkpoint.revision)
        mismatch('checkpoint revision changed');
      trees.set(checkpoint.revision, tree);
      checkpoints++;
    }
  }
  const files = new Map<string, Entry>();
  for (const tree of trees.values()) {
    for (const entry of tree) {
      if (!isServicePath(entry.path) || !/^[a-f0-9]{64}$/.test(entry.contentId))
        mismatch('invalid portable file');
      files.set(fileId(entry), entry);
    }
  }
  const { manifest } = receipt;
  const report: PortableReport = {
    source: decodeConsent(manifest.original).service,
    destination: decodeConsent(manifest.destination).service,
    fingerprint: fingerprint(manifest),
    files: files.size,
    versions: manifest.heads.flat().length,
    checkpoints,
    audit: manifest.audit.length,
    policyVersion: manifest.policy.version,
    evidence: archive.report.evidence,
    approvalsAndChecks: manifest.evidence.length,
  };
  return { trees, files, report };
}

/** Export a stopped host's served repository to one named service. */
export async function exportPortable(
  host: PortableHost,
  read: Authorization,
  options: {
    readonly owner: Identity;
    readonly to: string;
    readonly checkpoints: readonly PortableCheckpoint[];
  }
): Promise<{ archive: string; report: PortableReport }> {
  const { tenant, repo } = read;
  const { authority, backend, signer } = host;
  const migrator = new Migrator(host);
  const recipient = PublicIdentity.fromDid(options.to);
  if (options.to === authority.did || signer.did !== authority.did)
    throw new MigrationError(
      'wrong_service',
      'expected two distinct trusted services'
    );
  if ((await migrator.served(tenant, repo)) === null)
    throw new MigrationError(
      'wrong_state',
      'only a served repository can be exported'
    );
  const archive = await migrator.export(read);
  const original = verifyArchive(archive, { service: signer.did });
  if (original.consent.source.owner !== options.owner.did)
    throw new MigrationError(
      'not_owner',
      'the source owner must authorize export'
    );
  const destination = signConsent(options.owner, {
    service: options.to,
    tenant,
    repo,
    source: original.consent.source,
    views: original.consent.views,
  });
  const heads = await repositoryHistory(backend, signer.did, tenant, repo);
  const revisions = new Map<string, Entry[]>();
  for (const [view, chain] of heads) {
    const pinned = original.consent.views.find((v) => v.view === view);
    for (const head of chain) {
      const tree = await migrator.treeAt(read, view, head.version);
      if (revisionId(tree) !== head.revision)
        mismatch('a source revision differs from its signed head');
      if (pinned === undefined || head.version > pinned.version)
        revisions.set(head.revision, tree);
    }
  }
  // Draft approvals and failed checks need not be cited by a landed head.
  const evidence: EvidenceRecord[] = [];
  const prefix = `authority/evidence/${tenant}/`;
  for (const key of [...(await backend.list(prefix))].sort()) {
    const record = await authority.evidence(tenant, key.slice(prefix.length));
    if (record === null) mismatch('missing approval or check');
    if (record.repo === repo) evidence.push(record);
  }
  const policy = await authority.refresh(tenant);
  const manifest: Manifest = {
    original: original.token,
    destination,
    contents: contents(original),
    heads: [...heads.values()],
    revisions: [...revisions.values()],
    checkpoints: options.checkpoints,
    evidence,
    policy: {
      version: policy.version,
      members: effectiveMembers(policy)
        .map((m) => ({ ...m, grants: m.grants.filter((g) => g.repo === repo) }))
        .filter((m) => m.grants.length > 0),
      landing: (policy.landing ?? []).filter((l) => l.repo === repo),
    },
    audit: (await authority.audit(tenant)).filter(
      (a) => a.tenant === tenant && a.repo === repo
    ),
    previous: await readReceipt(
      backend,
      original.consent,
      (await migrator.status(tenant, repo))?.portable
    ),
  };
  const receipt = signReceipt(manifest, signer, options.owner);
  checkReceipt(receipt, decodeConsent(destination), signer.did);
  const { files, report } = reconstruct(original, receipt);
  const extra: Record<string, string> = {};
  for (const [key, file] of files) {
    if (!original.files.has(key))
      extra[key] = base64url(await migrator.readContent(read, file));
  }
  await authority.recheck(read);
  const box = recipient.seal(utf8(JSON.stringify({ archive, receipt, extra })));
  return {
    archive: JSON.stringify({
      format: PORTABLE_FORMAT,
      to: options.to,
      box: base64url(box),
    }),
    report,
  };
}

function unpack(
  host: PortableHost,
  text: string,
  from: string,
  read: Authorization
) {
  let outer: unknown;
  try {
    outer = JSON.parse(text);
  } catch {
    throw new MigrationError('malformed', 'the portable archive is not JSON');
  }
  if (
    !isRecord(outer) ||
    outer.format !== PORTABLE_FORMAT ||
    typeof outer.box !== 'string'
  )
    throw new MigrationError(
      'unsupported_format',
      'expected a portable archive'
    );
  if (outer.to !== host.authority.did || host.signer.did !== outer.to)
    throw new MigrationError(
      'wrong_service',
      'this archive is sealed for another service'
    );
  let payload: unknown;
  try {
    payload = JSON.parse(
      decodeUtf8(host.signer.unseal(fromBase64url(outer.box)))
    );
  } catch {
    mismatch('cannot open the portable archive');
  }
  if (
    !isRecord(payload) ||
    typeof payload.archive !== 'string' ||
    !isRecord(payload.extra) ||
    !isRecord(payload.receipt) ||
    !isRecord(payload.receipt.manifest) ||
    typeof payload.receipt.manifest.destination !== 'string'
  )
    mismatch('invalid portable archive');
  const target = decodeConsent(payload.receipt.manifest.destination);
  if (
    target.service !== outer.to ||
    target.repo !== read.repo ||
    target.tenant !== read.tenant
  )
    throw new MigrationError(
      'wrong_target',
      'the consent names a different destination'
    );
  if (target.source.owner !== read.principal)
    throw new MigrationError('not_owner', 'only the owner can import');
  const receipt = payload.receipt as unknown as Receipt;
  checkReceipt(receipt, target, from);
  const original = verifyArchive(payload.archive, { service: from });
  if (receipt.manifest.original !== original.token)
    mismatch('wrong original consent');
  const snapshot = reconstruct(original, receipt);
  const extra = new Map<Entry, Uint8Array>();
  for (const [key, file] of snapshot.files) {
    if (original.files.has(key)) continue;
    const data = payload.extra[key];
    if (typeof data !== 'string')
      mismatch('missing checkpoint or trusted content');
    const bytes = fromBase64url(data);
    if (address(bytes) !== file.contentId) mismatch('incorrect content hash');
    extra.set(file, bytes);
  }
  return { original, target, receipt, extra, ...snapshot };
}

// Check the destination backend directly, including trees and files that
// the keyless migration's own verifier does not know about.
async function checkStored(
  host: PortableHost,
  read: Authorization,
  from: string,
  served: boolean
) {
  const { tenant, repo } = read;
  const { backend, custody } = host;
  const migrator = new Migrator(host);
  if (served && (await migrator.served(tenant, repo)) === null)
    throw new MigrationError('wrong_state', 'the repository is not served');
  const archive = verifyArchive(await migrator.export(read), {
    service: host.authority.did,
  });
  const receipt = await readReceipt(
    backend,
    archive.consent,
    (await migrator.status(tenant, repo))?.portable
  );
  if (
    receipt === null ||
    decodeConsent(receipt.manifest.original).service !== from
  )
    mismatch('no matching import receipt');
  const { trees, files, report } = reconstruct(archive, receipt);
  for (const revision of trees.keys()) {
    const key = revisionKey(tenant, repo, revision);
    const bytes = await backend.get(key);
    if (bytes === undefined || !verifyTrustedObject(key, bytes))
      mismatch('missing or changed destination revision');
  }
  for (const [key, file] of files) {
    if (archive.files.has(key)) continue;
    const record = await readRecord<StoredContent>(
      backend,
      contentKey(tenant, repo, file)
    );
    if (
      record === undefined ||
      record.v !== 1 ||
      record.path !== file.path ||
      record.contentId !== file.contentId
    )
      mismatch('missing or changed destination content');
    const bytes = await custody.open(read, file.path, record.sealed);
    if (bytes.length !== record.size || address(bytes) !== file.contentId)
      mismatch('destination content hash changed');
  }
  await checkLocalHistory(
    backend,
    host.authority.did,
    tenant,
    repo,
    receipt,
    served
  );
  await host.authority.recheck(read);
  return report;
}

/** Reopen the import and verify retained signatures, every version and checkpoint. */
export function verifyPortable(
  host: PortableHost,
  read: Authorization,
  from: string
): Promise<PortableReport> {
  return checkStored(host, read, from, true);
}

/** Resume only the same transfer. Nothing is served until all records reopen. */
export async function importPortable(
  host: PortableHost,
  auth: {
    readonly read: Authorization;
    readonly edit: Authorization;
    readonly integrate: Authorization;
  },
  text: string,
  from: string
): Promise<PortableReport & { stored: number }> {
  const { authority, backend, custody } = host;
  const { edit, read, integrate } = auth;
  const { tenant, repo, principal } = read;
  for (const scope of ['read', 'edit', 'integrate'] as const) {
    const grant = auth[scope];
    await authority.recheck(grant);
    if (
      !grant.whole ||
      grant.scope !== scope ||
      grant.principal !== principal ||
      grant.tenant !== tenant ||
      grant.repo !== repo
    )
      throw new MigrationError(
        'scope_denied',
        'import requires whole-repository read, edit and integrate for the same owner'
      );
  }
  const { original, target, receipt, extra, trees, report } = unpack(
    host,
    text,
    from,
    read
  );
  const migrator = new Migrator(host);
  const state = await migrator.status(tenant, repo);
  if (
    state !== null &&
    state.state !== 'rolled_back' &&
    state.consent !== target.id
  )
    throw new MigrationError(
      'conflict',
      'another migration already occupies the destination'
    );
  if (state?.state === 'cutover') {
    if (state.portable !== report.fingerprint)
      mismatch('a different snapshot is served');
    return { ...(await verifyPortable(host, read, from)), stored: 0 };
  }
  if (state?.state === 'rolled_back' && state.consent === target.id)
    throw new MigrationError(
      'wrong_state',
      'this transfer was rolled back. Export a fresh archive'
    );
  // Rollback keeps signed heads. Reject an incompatible snapshot before
  // writing any migration state so a compatible one can still be imported.
  await checkLocalHistory(backend, authority.did, tenant, repo, receipt, false);
  await migrator.begin(
    edit,
    receipt.manifest.destination,
    original.evidence,
    receipt
  );
  let stored = 0;
  for (const file of await migrator.missing(edit)) {
    const bytes = original.files.get(fileId(file));
    if (bytes === undefined) mismatch('missing original content');
    if ((await migrator.put(edit, { ...file, bytes })) === 'stored') stored++;
  }
  for (const [file, bytes] of extra) {
    const key = contentKey(tenant, repo, file);
    if ((await backend.get(key)) !== undefined) continue;
    const sealed = await custody.seal(edit, file.path, bytes);
    await backend.put(
      factsKey(tenant, repo, file),
      encodeRecord({ v: 1, ...file, ...fileFacts(bytes) })
    );
    if (
      (await backend.putIfAbsent?.(
        key,
        encodeRecord({ v: 1, ...file, size: bytes.length, sealed })
      )) === true
    )
      stored++;
  }
  for (const [id, entries] of trees) {
    await backend.putIfAbsent?.(
      revisionKey(tenant, repo, id),
      encodeRecord({
        v: 1,
        id,
        entries: entries.map((e) => [e.path, e.contentId]),
      })
    );
  }
  while (!(await migrator.patches(read, edit, PATCH_FILES)).done) {
    // Each batch persists its cursor.
  }
  await migrator.verify(read);
  const staged = await checkStored(host, read, from, false);
  if (staged.fingerprint !== report.fingerprint)
    mismatch('a different snapshot is staged');
  await migrator.cutover(
    integrate,
    original.evidence.heads.filter((h) =>
      target.views.some((v) => v.head === h.id)
    )
  );
  return { ...(await verifyPortable(host, read, from)), stored };
}
