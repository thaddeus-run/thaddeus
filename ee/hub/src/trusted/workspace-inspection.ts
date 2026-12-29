import {
  type Authority,
  type Authorization,
  type KeyCustody,
  reaches,
} from '@thaddeus.run/authority';
import type { Migrator } from '@thaddeus.run/migrate';
import { type Backend, decodeRecord } from '@thaddeus.run/store';
import {
  type ChangesResult,
  type CheckpointsResult,
  entryId,
  type GraphResult,
  type JournalEntry,
  journalKey,
  type PageCursor,
  type PathChange,
  WorkspaceError,
  type Workspaces,
  type WorkspaceStatus,
} from '@thaddeus.run/workspace';

import { type InspectedRun, inspectRun } from './run-state';
import { inspectWorkspaceFile, type WorkspaceFile } from './workspace-file';

// How long an inspection waits for the symbol graph before it answers
// without it.
const GRAPH_WAIT_MS = 2_000;

export interface InspectionRequest {
  readonly id: string;
  readonly path: string | null;
  readonly after?: PageCursor;
  readonly run?: string;
  readonly checkpointAfter?: number;
  readonly from: 'base' | 'previous';
  readonly pending?: boolean;
  readonly fileHead?: string;
  // Whether to build and answer the symbol graph. Off unless asked for:
  // the first graph a tenant object builds loads the compiler, which holds
  // the object for seconds.
  readonly graph?: boolean;
}

interface Save {
  readonly kind: JournalEntry['kind'];
  readonly subject: string;
  readonly batch: number | null;
  readonly changes: readonly PathChange[];
}

export interface WorkspaceInspection {
  readonly workspace: Omit<WorkspaceStatus, 'access'>;
  readonly pending: boolean;
  readonly run: InspectedRun | null;
  readonly lastSave: Save | null;
  readonly changes: ChangesResult;
  readonly checkpoints: CheckpointsResult;
  readonly landing: {
    readonly proposal: string;
    readonly version: number;
    readonly evidence: number;
  } | null;
  readonly baseMoved: boolean;
  readonly file: WorkspaceFile | null;
  // The workspace's symbol graph and how fresh it is (THA-36), or how many
  // files keep a reader whose share leaves some out from seeing it.
  // Null when the request did not ask for it.
  readonly graph:
    | GraphResult
    | { readonly state: 'partial'; readonly hidden: number }
    | { readonly state: 'building' }
    | null;
}

// A workspace status pins the last durable transaction. Only return the
// changes both grants cover, never the retry, credential or client label.
async function lastSave(
  backend: Backend,
  auth: Authorization,
  status: WorkspaceStatus
): Promise<Save | null> {
  if (status.head === null) return null;
  const bytes = await backend.get(
    journalKey(auth.tenant, auth.repo, status.id, status.seq)
  );
  const entry =
    bytes === undefined ? null : (decodeRecord(bytes) as JournalEntry);
  if (
    entry === null ||
    entry.id !== status.head ||
    entryId(entry) !== status.head
  ) {
    throw new WorkspaceError(
      'invalid_record',
      'The saved transaction does not match the journal.'
    );
  }
  const { paths, except } = status.access;
  return {
    kind: entry.kind,
    subject: entry.actor.subject,
    batch: entry.batch?.seq ?? null,
    changes: entry.changes
      .filter(({ path }) => auth.allows(path) && reaches(paths, except, path))
      .map(({ path, before, after }) => ({ path, before, after })),
  };
}

// On a cold tenant get() decodes the journal as it folds it. On a warm
// tenant only lastSave needs to decode the latest entry again.
async function readJournal(
  workspaces: Pick<Workspaces, 'get'>,
  backend: Backend,
  auth: Authorization,
  id: string
) {
  try {
    const status = await workspaces.get(auth, id);
    return { status, save: await lastSave(backend, auth, status) };
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError)
      throw new WorkspaceError(
        'invalid_record',
        'Unreadable workspace journal.'
      );
    throw error;
  }
}

// Read the two sides from the authorized change, never from content IDs in
// the URL. A concurrent save or share must not splice two snapshots together.
export async function inspectWorkspace(
  service: {
    workspaces: Pick<
      Workspaces,
      'get' | 'members' | 'changes' | 'checkpoints' | 'graph'
    >;
    authority: Authority;
    custody: KeyCustody;
    migrator: Migrator;
    backend: Backend;
  },
  auth: Authorization,
  request: InspectionRequest,
  saving: () => boolean,
  retries = 2
): Promise<WorkspaceInspection> {
  const { workspaces, authority } = service;
  const { id, path, after, checkpointAfter } = request;
  // Check membership before loading even a damaged journal.
  await workspaces.members(auth, id);
  const { status, save } = await readJournal(
    workspaces,
    service.backend,
    auth,
    id
  );
  const changes = await workspaces.changes(
    auth,
    id,
    after === undefined ? {} : { after }
  );
  const checkpoints = await workspaces.checkpoints(
    auth,
    id,
    checkpointAfter === undefined ? {} : { after: checkpointAfter }
  );
  const paths = request.from === 'previous' ? save?.changes : changes.changes;
  let selected = paths?.find((change) => change.path === path);
  // A save can push the selection past the end of a full page. Check the
  // adjacent page under the same grants without walking an unbounded diff.
  if (
    request.from === 'base' &&
    path !== null &&
    selected === undefined &&
    changes.next !== null &&
    (typeof changes.next !== 'string' || path > changes.next)
  ) {
    const adjacent = await workspaces.changes(auth, id, {
      after: changes.next,
    });
    selected = adjacent.changes.find((change) => change.path === path);
  }
  if (path !== null && selected === undefined)
    throw new WorkspaceError('not_found', 'No readable change.');
  // The reader can reuse this comparison only if the journal still has
  // the same head and this path is still an authorized change.
  const file =
    selected === undefined || request.fileHead === status.head
      ? null
      : await inspectWorkspaceFile(service.migrator, auth, selected);

  // Only the version immediately after this base can have landed a proposal.
  const { base } = status;
  const next = await authority.headAt(
    auth.tenant,
    auth.repo,
    base.view,
    base.version + 1
  );
  const landed =
    next?.v === 2 &&
    next.previous === base.head &&
    checkpoints.checkpoints.some(
      ({ proposal }) =>
        proposal?.id === next.attempt && proposal.revision === next.revision
    );
  const run = await inspectRun(service, auth, status, request.run);
  const { access: _access, ...workspace } = await workspaces.get(auth, id);
  if (
    status.head !== workspace.head ||
    status.membersVersion !== workspace.membersVersion ||
    status.base.head !== workspace.base.head ||
    changes.seq !== workspace.seq
  ) {
    // A watch can wake just before the save commits. Start again with
    // fresh access checks, but bound the work under continuous writes.
    if (retries > 0)
      return inspectWorkspace(service, auth, request, saving, retries - 1);
    throw new WorkspaceError(
      'conflict',
      'Workspace changed during inspection.'
    );
  }
  // The graph describes its own position, so it may trail the head read
  // above; the inspector shows both. Building it can take seconds the first
  // time a tenant object loads the compiler, so the inspection waits for it
  // briefly and otherwise answers `building`; the work goes on, and a later
  // refresh finds it done.
  if (request.graph !== true) {
    return {
      workspace,
      pending: saving(),
      run,
      lastSave: save,
      changes,
      checkpoints,
      file,
      graph: null,
      baseMoved: next !== null,
      landing: landed
        ? {
            proposal: next.attempt,
            version: next.version,
            evidence: next.evidence.length,
          }
        : null,
    };
  }
  const building = workspaces
    .graph(auth, id, path === null ? {} : { path })
    .catch((error: unknown) => {
      const hidden = (error as { details?: { hidden?: unknown } }).details
        ?.hidden;
      if (
        error instanceof WorkspaceError &&
        error.code === 'scope_denied' &&
        typeof hidden === 'number'
      ) {
        return { state: 'partial' as const, hidden };
      }
      throw error;
    });
  building.catch(() => undefined);
  const graph = await Promise.race([
    building,
    new Promise<{ state: 'building' }>((resolve) =>
      setTimeout(() => resolve({ state: 'building' }), GRAPH_WAIT_MS)
    ),
  ]);
  return {
    workspace,
    pending: saving(),
    run,
    lastSave: save,
    changes,
    checkpoints,
    file,
    graph,
    baseMoved: next !== null,
    landing: landed
      ? {
          proposal: next.attempt,
          version: next.version,
          evidence: next.evidence.length,
        }
      : null,
  };
}
