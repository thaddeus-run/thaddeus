import { blake3 } from '@noble/hashes/blake3';
import { bytesToHex } from '@noble/hashes/utils';
import type { PrincipalKind, ReviewAssessment } from '@thaddeus.run/authority';
import { trustedPrefix } from '@thaddeus.run/migrate';

import type { Integration } from './integration';
import type { TransactionRecord } from './transaction';

// What a workspace stores, and where. Everything lives under the
// repository's own trusted-format prefix, so a host counts it as that
// repository's storage and a rollback of the repository removes it:
//
//   trusted/<tenant>/<repo digest>/workspace/<id>/meta              create once
//   trusted/<tenant>/<repo digest>/workspace/<id>/journal/<seq>     log
//   trusted/<tenant>/<repo digest>/workspace/<id>/journal-parent/<seq> index
//   trusted/<tenant>/<repo digest>/workspace/<id>/members/<version> log
//   trusted/<tenant>/<repo digest>/workspace/<id>/checkpoint/<seq>  log
//   trusted/<tenant>/<repo digest>/workspace/<id>/proposal/<seq>    log
//   trusted/<tenant>/<repo digest>/workspace-of/<key digest>/<id>   index
//
// A log is a run of keys numbered from 1, each created once with an atomic
// create, as the authority keeps its policy versions and revocations
// (THA-68). Appending is the compare-and-swap: of two writers creating the
// same number, one wins and the other reads what won. A process that has
// read a log to `n` learns whether anything changed with one read of
// `n + 1`. The file contents a workspace changes are not kept here: they are
// sealed under the repository's content names, where every workspace and
// every later landing finds them.

const encoder = new TextEncoder();

/** Hex BLAKE3 of a domain-tagged string, for ids and backend keys. */
export function digest(domain: string, value: string): string {
  return bytesToHex(blake3(encoder.encode(`${domain}\0${value}`)));
}

/** Orders strings by UTF-16 code unit, the same on every machine. */
export function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const pad = (n: number): string => String(n).padStart(12, '0');

/** One immutable version of the workspace's view. */
export interface WorkspaceBase {
  readonly view: string;
  readonly version: number;
  readonly revision: string;
  readonly head: string;
}

/** One explicit boundary. A paused attempt leaves the workspace on `from`. */
export interface BaseUpdate {
  readonly state: 'current' | 'advanced' | 'paused';
  readonly from: WorkspaceBase;
  readonly to: WorkspaceBase;
}

/** Who a record was written for: the credential's member, key and kind. */
export interface WorkspaceActor {
  // The policy member whose authority the credential was cut from.
  readonly principal: string;
  // The key that signed the request. It owns what it creates.
  readonly subject: string;
  readonly kind: PrincipalKind;
  readonly credential: string;
}

/** A workspace's fixed facts, written once when it is created. */
export interface WorkspaceMeta {
  /** A resolution is retried through its original proposals, never as a new source. */
  readonly resolution?: string;
  readonly sourceAuthors?: readonly string[] | null;
  // A v2 writer records each journal parent before publishing its successor.
  // A v1 service refuses this metadata, so it cannot bypass that index.
  readonly v: 1 | 2;
  readonly id: string;
  readonly tenant: string;
  readonly repo: string;
  // The cutover of the repository the workspace was opened under. A
  // rollback removes the repository's workspaces, and one opened after the
  // repository was moved in again belongs to another cutover.
  readonly generation: number;
  readonly name: string | null;
  readonly base: WorkspaceBase;
  readonly owner: WorkspaceActor;
  readonly createdAt: number;
  // The creating request's retry id and a digest of what it asked for, so
  // the same request sent again returns this workspace.
  readonly retry: RetryMark;
}

/** A client's retry id with a digest of the request it first carried. */
export interface RetryMark {
  readonly id: string;
  readonly digest: string;
}

/**
 * Where a write stands in one client's run of autosave batches. `client`
 * names the run, such as one editor session, and `seq` counts its batches
 * from 1 with no gaps. Runs are kept apart per workspace and per key, so
 * two keys, or two clients of one key, never share a count.
 */
export interface BatchSequence {
  readonly client: string;
  readonly seq: number;
}

/**
 * One path a transaction changed: the content id it held before and after,
 * null on the side where the path holds no file.
 */
export interface PathChange {
  readonly path: string;
  readonly before: string | null;
  readonly after: string | null;
}

/** A suspend point uses the journal itself, without consuming a checkpoint name.
 * The definition's bytes are sealed with the other files in this revision. */
export interface SuspendPoint {
  readonly journal: { readonly seq: number; readonly entry: string | null };
  readonly revision: string;
  readonly base: WorkspaceBase;
  readonly environment: {
    readonly path: string;
    readonly contentId: string;
  } | null;
}

export type Lifecycle =
  | {
      readonly state: 'suspended' | 'active';
      readonly checkpoint: SuspendPoint;
    }
  | { readonly state: 'discarded' };

/**
 * One committed transaction. Entries are numbered from 1 with no gaps, and
 * each names the one before it, so an entry's id fixes the workspace's
 * whole content given its base: the base revision with every entry's
 * changes applied in order.
 */
export interface JournalEntry {
  // Older processes must refuse a lifecycle boundary they cannot enforce.
  readonly v: 1 | 2 | 3;
  readonly lifecycle?: Lifecycle;
  readonly workspace: string;
  readonly seq: number;
  // The id of entry `seq - 1`, or null for the first.
  readonly previous: string | null;
  readonly kind: 'write' | 'patch' | 'update-base' | 'lifecycle';
  // The immutable revisions hold the shared changes. Only dirty paths that
  // now match the new base need a record, under unchanged.
  readonly baseUpdate?: BaseUpdate;
  readonly integration?: Integration;
  readonly transaction?: TransactionRecord;
  // The accepted head whose changed paths this write inverted.
  readonly reverts?: string;
  // The paths whose content changed, sorted. A transaction that changed
  // nothing still commits, so its retry is answered from the journal.
  readonly changes: readonly PathChange[];
  // The paths the request named that already held what it asked for, with
  // what they held, sorted. Left out when there are none. With `changes` it
  // says what every path of the request held once the entry committed, so
  // a retry is answered from the entry alone, whatever came after.
  readonly unchanged?: readonly {
    readonly path: string;
    readonly contentId: string | null;
  }[];
  readonly retry: RetryMark;
  // Recorded by the service for the credential that sent the request. It is
  // never that actor's signature (ADR 0006).
  readonly actor: WorkspaceActor;
  readonly at: number;
  // The autosave batch a write was sent as, for `actor.subject`. Left out
  // of entries that were not sent as one, and of every entry written before
  // batches existed.
  readonly batch?: BatchSequence;
  // Hex BLAKE3 over every field above.
  readonly id: string;
}

/** One key a workspace is shared with, and what it may do there. */
export interface WorkspaceMember {
  readonly did: string;
  // `read` lets the key list and read, `edit` lets it write and patch.
  // Neither implies the other, as with a credential's scopes.
  readonly scopes: readonly ('read' | 'edit')[];
  // Path patterns: `**`, `dir/**` or one exact path.
  readonly paths: readonly string[];
  // Patterns left out of `paths`. Absent when nothing is left out.
  readonly except?: readonly string[];
}

/** One version of who a workspace is shared with. */
export interface MembersRecord {
  readonly v: 1;
  readonly workspace: string;
  // 1 for the first change; a workspace nobody shared has no record.
  readonly version: number;
  readonly members: readonly WorkspaceMember[];
  readonly changedBy: WorkspaceActor;
  readonly at: number;
}

/**
 * A named, durable binding of a workspace's exact content to the journal
 * entry that produced it. It names the revision, which hashes every path,
 * and lists the paths that differ from the base, so a landing needs nothing
 * but the base and this record. Checkpoints are numbered from 1 with no gaps,
 * and a name is used once in a workspace.
 */
export interface CheckpointRecord {
  // Writers through this journal position, including batch sources. An
  // absent list means the service cannot establish review independence.
  readonly authors?: readonly string[];
  readonly v: 1;
  readonly workspace: string;
  readonly seq: number;
  readonly name: string;
  // The journal entry whose content this is: its sequence and id, 0 and null
  // for a workspace that has committed nothing.
  readonly journal: { readonly seq: number; readonly entry: string | null };
  readonly base: WorkspaceBase;
  // The revision id of the workspace's content (`revisionId` of
  // @thaddeus.run/migrate): the base with `changes` applied.
  readonly revision: string;
  // Every path whose content differs from the base, sorted, with what the
  // base holds and what the workspace holds.
  readonly changes: readonly PathChange[];
  readonly retry: RetryMark;
  readonly actor: WorkspaceActor;
  readonly at: number;
  // Hex BLAKE3 over every field above.
  readonly id: string;
}

/**
 * A checkpoint offered for landing on the view its workspace's base came
 * from. It fixes the candidate a landing puts on that view: the base's head
 * record, the checkpoint's revision and the paths it changes. Its id is the
 * attempt a landing names, so a landing sent again never lands twice.
 */
export interface ProposalRecord {
  readonly v: 1;
  readonly assessment?: ReviewAssessment;
  readonly workspace: string;
  readonly seq: number;
  readonly checkpoint: { readonly seq: number; readonly id: string };
  readonly view: string;
  // The head record the candidate was built on and its version: the
  // workspace's base.
  readonly base: string;
  readonly baseVersion: number;
  readonly revision: string;
  readonly paths: readonly string[];
  readonly actor: WorkspaceActor;
  readonly at: number;
  readonly id: string;
}

export const workspacePrefix = (
  tenant: string,
  repo: string,
  id: string
): string => `${trustedPrefix(tenant, repo)}workspace/${id}/`;

export const metaKey = (tenant: string, repo: string, id: string): string =>
  `${workspacePrefix(tenant, repo, id)}meta`;

export const journalKey = (
  tenant: string,
  repo: string,
  id: string,
  seq: number
): string => `${workspacePrefix(tenant, repo, id)}journal/${pad(seq)}`;

export const membersKey = (
  tenant: string,
  repo: string,
  id: string,
  version: number
): string => `${workspacePrefix(tenant, repo, id)}members/${pad(version)}`;

export const checkpointKey = (
  tenant: string,
  repo: string,
  id: string,
  seq: number
): string => `${workspacePrefix(tenant, repo, id)}checkpoint/${pad(seq)}`;

export const proposalKey = (
  tenant: string,
  repo: string,
  id: string,
  seq: number
): string => `${workspacePrefix(tenant, repo, id)}proposal/${pad(seq)}`;

/** The prefix of the index entries for the workspaces one key reaches. */
export const indexPrefix = (
  tenant: string,
  repo: string,
  did: string
): string =>
  `${trustedPrefix(tenant, repo)}workspace-of/${digest('thaddeus.workspace.key', did)}/`;

export const indexKey = (
  tenant: string,
  repo: string,
  did: string,
  id: string
): string => `${indexPrefix(tenant, repo, did)}${id}`;

export const WORKSPACE_ID: RegExp = /^[0-9a-f]{32}$/;

/**
 * A workspace's id, from the cutover it was opened under, who created it
 * and the retry id of the request. The same request sent again names the
 * same workspace, two keys can never name each other's, and a workspace
 * opened after a rollback and a new cutover never takes the id of one from
 * before.
 */
export function workspaceId(
  tenant: string,
  repo: string,
  generation: number,
  subject: string,
  retry: string
): string {
  return digest(
    'thaddeus.workspace.id.v1',
    JSON.stringify([tenant, repo, generation, subject, retry])
  ).slice(0, 32);
}

/**
 * The id of a journal entry: a digest of every field but the id itself. A
 * batch is hashed only where an entry carries one, so an entry without one
 * keeps the id it had before batches existed.
 */
export function entryId(entry: Omit<JournalEntry, 'id'>): string {
  return digest(
    'thaddeus.workspace.entry.v1',
    JSON.stringify([
      entry.v,
      entry.workspace,
      entry.seq,
      entry.previous,
      entry.kind,
      entry.changes.map((c) => [c.path, c.before, c.after]),
      (entry.unchanged ?? []).map((u) => [u.path, u.contentId]),
      [entry.retry.id, entry.retry.digest],
      [
        entry.actor.principal,
        entry.actor.subject,
        entry.actor.kind,
        entry.actor.credential,
      ],
      entry.at,
      ...(entry.transaction === undefined ? [] : [entry.transaction]),
      ...(entry.batch === undefined
        ? []
        : [[entry.batch.client, entry.batch.seq]]),
      ...(entry.baseUpdate === undefined ? [] : [entry.baseUpdate]),
      ...(entry.integration === undefined ? [] : [entry.integration]),
      ...(entry.lifecycle === undefined ? [] : [entry.lifecycle]),
      ...(entry.reverts === undefined ? [] : [{ reverts: entry.reverts }]),
    ])
  );
}

/** The id of a checkpoint: a digest of every field but the id itself. */
export function checkpointId(record: Omit<CheckpointRecord, 'id'>): string {
  return digest(
    'thaddeus.workspace.checkpoint.v1',
    JSON.stringify([
      record.v,
      record.workspace,
      record.seq,
      record.name,
      [record.journal.seq, record.journal.entry],
      [
        record.base.view,
        record.base.version,
        record.base.revision,
        record.base.head,
      ],
      record.revision,
      record.changes.map((c) => [c.path, c.before, c.after]),
      [record.retry.id, record.retry.digest],
      [
        record.actor.principal,
        record.actor.subject,
        record.actor.kind,
        record.actor.credential,
      ],
      record.at,
      ...(record.authors === undefined ? [] : [record.authors]),
    ])
  );
}

/**
 * Bind the assessment to the same immutable proposal as its approvals.
 * Proposals without a semantic rule retain their original ids.
 */
export function proposalId(
  record: Pick<
    ProposalRecord,
    | 'workspace'
    | 'checkpoint'
    | 'view'
    | 'base'
    | 'baseVersion'
    | 'assessment'
    | 'revision'
    | 'paths'
  >
): string {
  return digest(
    'thaddeus.workspace.proposal.v1',
    JSON.stringify([
      record.workspace,
      [record.checkpoint.seq, record.checkpoint.id],
      record.view,
      record.base,
      record.baseVersion,
      record.revision,
      record.paths,
      ...(record.assessment === undefined ? [] : [record.assessment]),
    ])
  ).slice(0, 32);
}
