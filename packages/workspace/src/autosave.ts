import { blake3 } from '@noble/hashes/blake3';
import { concatBytes } from '@noble/hashes/utils';
import {
  type ConditionalBackend,
  decodeRecord,
  encodeRecord,
  type ExpectedValue,
} from '@thaddeus.run/store';

import { type WorkspaceClient, WorkspaceRefusal } from './client';
import { WorkspaceError } from './errors';
import type { LifecycleResult } from './lifecycle';
import { CALL_BYTES, CALL_FILES } from './limits';
import {
  type CheckpointResult,
  exactPath,
  type FileEdit,
  parseCheckpoint,
} from './protocol';
import { digest } from './records';

export type SaveState = 'unsaved' | 'saving' | 'saved' | 'checkpointed';

export interface AutosaveOptions {
  /** Private local storage for pending file bytes. Reuse it after restart. */
  readonly store: ConditionalBackend;
  /** Time from the first edit to a flush, even if editing continues. */
  readonly delayMs?: number;
}

export interface SavedPosition {
  /** Last acknowledged batch of this client, zero before its first save. */
  readonly clientSeq: number;
  /** The workspace journal position that the next batch must build on. */
  readonly seq: number;
  readonly entry: string | null;
  /** Name of the checkpoint this client made at that position, if any. */
  readonly checkpoint: string | null;
}

export interface Autosave {
  readonly state: SaveState;
  readonly saved: SavedPosition;
  /** Last failed save, including a failure of the timer's flush. */
  readonly error: unknown;
  /** Local changes in order, for inspection or recovery after a conflict. */
  readonly pending: readonly FileEdit[];
  /** Stage a file's latest bytes locally, or null to remove it. */
  edit(path: string, bytes: Uint8Array | null): Promise<void>;
  /** Wait for the service to commit every change made so far. */
  flush(): Promise<void>;
  /** Stop editing, drain this outbox and suspend at the acknowledged position. */
  close(options?: {
    environment?: string | null;
  }): Promise<LifecycleResult<'suspended'>>;
  /** Retire this disposable workspace and clear its local drafts after acknowledgment. */
  discard(): Promise<LifecycleResult<'discarded'>>;
  /** Flush, then name exactly that journal position. */
  checkpoint(name: string): Promise<CheckpointResult>;
}

type PendingRequest =
  | { readonly retry: string; readonly edits: readonly FileEdit[] }
  | { readonly name: string };

// A single local replacement moves a draft to the queue, or retires one
// request together with its acknowledgment. A crash sees either side.
// Only the draft can change. A request may already have reached the server.
interface Outbox {
  readonly key: string;
  readonly client: string;
  readonly saved: SavedPosition;
  readonly queue: readonly PendingRequest[];
  readonly draft: readonly FileEdit[];
}

// Check local bytes before signing them on a restart. A damaged draft
// can still decode as valid JSON and would otherwise become a valid edit.
function encodeOutbox(box: Outbox): Uint8Array {
  const body = encodeRecord(box);
  return concatBytes(blake3(body), body);
}

function decodeOutbox(key: string, record: Uint8Array): Outbox {
  const body = record.subarray(blake3.outputLen);
  if (blake3(body).every((byte, i) => byte === record[i])) {
    const box = decodeRecord(body) as Outbox;
    if (box.key === key) return box;
  }
  throw new WorkspaceError(
    'invalid_record',
    'damaged or misplaced autosave record'
  );
}

function freezeDraft(box: Outbox): Outbox {
  if (box.draft.length === 0) return box;
  const batch = { retry: crypto.randomUUID(), edits: box.draft };
  return { ...box, queue: [...box.queue, batch], draft: [] };
}

// Keep the last value for each path. Roll over to another batch before
// crossing a service limit, even when the previous batch is still in flight.
function stage(box: Outbox, edit: FileEdit): Outbox {
  const draft = box.draft.filter((e) => e.path !== edit.path);
  draft.push(edit);
  const bytes = draft.reduce(
    (sum, e) => sum + (e.kind === 'write' ? e.bytes.length : 0),
    0
  );
  if (draft.length > CALL_FILES || bytes > CALL_BYTES) {
    return { ...freezeDraft(box), draft: [edit] };
  }
  return { ...box, draft };
}

/** A renewed credential for the same key can finish a save. No token is stored. */
export async function openAutosave(
  client: WorkspaceClient,
  subject: string,
  workspace: string,
  options: AutosaveOptions
): Promise<Autosave> {
  const { store, delayMs = 250 } = options;
  if (
    !Number.isSafeInteger(delayMs) ||
    delayMs < 0 ||
    delayMs > 2_147_483_647
  ) {
    throw new RangeError('delayMs must be a non-negative timer interval');
  }
  const target = JSON.stringify([
    client.url,
    client.tenant,
    client.repo,
    subject,
    workspace,
  ]);
  const key = 'autosave/' + digest('thaddeus.workspace.autosave.v1', target);
  const record = await store.getVersioned(key);
  let box: Outbox =
    record === undefined
      ? {
          key,
          client: crypto.randomUUID(),
          saved: { seq: 0, entry: null, clientSeq: 0, checkpoint: null },
          queue: [],
          draft: [],
        }
      : decodeOutbox(key, record.bytes);
  const pending = () => box.queue.length > 0 || box.draft.length > 0;
  // A clean reopen starts at the current workspace position. Pending work
  // must still name its original position, even after another writer saved.
  if (!pending()) {
    const { seq, head } = await client.get(workspace, {
      seq: box.saved.seq,
      entry: box.saved.entry,
    });
    if (seq !== box.saved.seq || head !== box.saved.entry) {
      box = {
        ...box,
        saved: { ...box.saved, seq, entry: head, checkpoint: null },
      };
    }
  }
  let expected: ExpectedValue =
    record === undefined ? { absent: true } : { version: record.version };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let error: unknown;
  let closing = false;
  function editable(): void {
    if (closing)
      throw new WorkspaceError(
        'wrong_state',
        'reopen autosave to edit the workspace'
      );
  }
  let saving = false;
  let localFailed = false;
  let staging = 0;
  let local = Promise.resolve();
  let remote = Promise.resolve();
  const taken = (failure: unknown) =>
    failure instanceof WorkspaceRefusal && failure.code === 'name_taken';

  // Serialize local replacements separately from network calls. An edit
  // made while a response is outstanding can reach disk immediately. Stop
  // on a failed local write: reopen to tell whether it took effect.
  function update(change: (current: Outbox) => Outbox): Promise<Outbox> {
    local = local.then(async () => {
      const updated = change(box);
      if (updated === box) return;
      const result = await store.putIf(key, encodeOutbox(updated), expected);
      if (result.status === 'conflict') {
        throw new WorkspaceError(
          'conflict',
          'another client changed the pending edits, reopen autosave'
        );
      }
      expected = { version: result.version };
      box = updated;
    });
    return local.then(
      () => box,
      (failure: unknown) => {
        localFailed = true;
        throw failure;
      }
    );
  }

  // The head request and its starting position survive until the service
  // answers. A retry signs the same payload with a fresh proof.
  async function send(
    request: PendingRequest,
    skipTaken: boolean
  ): Promise<CheckpointResult | undefined> {
    const { saved } = box;
    const expect = { seq: saved.seq, entry: saved.entry };
    let next: SavedPosition;
    let checkpoint: CheckpointResult | undefined;
    if ('edits' in request) {
      const batch = { client: box.client, seq: saved.clientSeq + 1 };
      const answer = await client.write(workspace, request.edits, {
        expect,
        retry: request.retry,
        batch,
      });
      if (
        answer.batch?.client !== batch.client ||
        answer.batch.seq !== batch.seq ||
        answer.seq !== saved.seq + 1
      ) {
        throw new Error('the service did not acknowledge this autosave batch');
      }
      next = {
        seq: answer.seq,
        entry: answer.entry,
        clientSeq: batch.seq,
        checkpoint: null,
      };
    } else {
      // A repeated name at the same position is one attempt, including
      // when two callers ask at once or restart splits their requests.
      const retry = digest(
        'thaddeus.workspace.autosave.checkpoint.v1',
        JSON.stringify([box.client, saved.seq, request.name])
      );
      try {
        checkpoint = await client.checkpoint(workspace, request.name, {
          expect,
          retry,
        });
      } catch (failure) {
        // A taken name can never succeed. Retire only that marker, so the
        // caller can name the already saved content something else.
        if (taken(failure)) {
          await update((current) => ({
            ...current,
            queue: current.queue.slice(1),
          }));
          if (skipTaken) return;
        }
        throw failure;
      }
      if (
        checkpoint.journal.seq !== saved.seq ||
        checkpoint.journal.entry !== saved.entry ||
        checkpoint.name !== request.name
      ) {
        throw new Error('the checkpoint does not name the saved journal entry');
      }
      next = { ...saved, checkpoint: request.name };
    }
    await update((current) => ({
      ...current,
      saved: next,
      queue: current.queue.slice(1),
    }));
    return checkpoint;
  }

  // Freeze at call time, before a later edit can join this flush. Send in
  // order up to that boundary, skipping work a previous flush finished.
  function flushThrough(
    name?: string,
    automatic = false
  ): Promise<CheckpointResult | undefined> {
    clearTimeout(timer);
    timer = undefined;
    const boundary = update((current) => {
      // If the previous save is slow or offline, keep coalescing into
      // the draft until its predecessor succeeds. Explicit calls always
      // fix their boundary immediately.
      if (automatic && current.queue.length > 0) return current;
      const frozen = freezeDraft(current);
      if (name === undefined) return frozen;
      return { ...frozen, queue: [...frozen.queue, { name }] };
    });
    const sending = Promise.all([remote, boundary]).then(async ([, frozen]) => {
      const end = frozen.queue.at(-1);
      if (end === undefined || !box.queue.includes(end)) return;
      saving = true;
      try {
        for (;;) {
          const head = box.queue[0];
          // A new checkpoint reports its own result, even if recovery
          // first encounters a refused name from an earlier call.
          const result = await send(head, name !== undefined && head !== end);
          if (head === end) return result;
        }
      } finally {
        saving = false;
      }
    });
    remote = sending.then(
      () => {
        // An automatic save of later edits must not hide a refused name.
        if (!automatic || !taken(error)) error = undefined;
        if (automatic && box.draft.length > 0) schedule();
      },
      (failure: unknown) => {
        error = failure;
        if (taken(failure) && pending()) schedule();
      }
    );
    return sending;
  }

  function schedule(): void {
    if (closing) return;
    timer ??= setTimeout(() => {
      // The error stays visible and the next flush retries the queue.
      void flushThrough(undefined, true).catch(() => {});
    }, delayMs);
  }

  if (pending()) schedule();
  return {
    get state() {
      if (saving) return 'saving';
      if (staging > 0 || localFailed || pending()) return 'unsaved';
      return box.saved.checkpoint === null ? 'saved' : 'checkpointed';
    },
    get saved() {
      return { ...box.saved };
    },
    get error() {
      return error;
    },
    get pending() {
      return structuredClone([
        ...box.queue.flatMap((r) => ('edits' in r ? r.edits : [])),
        ...box.draft,
      ]);
    },
    async edit(path, bytes) {
      editable();
      exactPath('an edit path', path);
      if (bytes !== null && !(bytes instanceof Uint8Array)) {
        throw new WorkspaceError(
          'malformed',
          'an autosave edit takes bytes or null'
        );
      }
      if (bytes !== null && bytes.length > CALL_BYTES) {
        throw new WorkspaceError(
          'too_large',
          'the file exceeds the autosave batch limit'
        );
      }
      const edit: FileEdit =
        bytes === null
          ? { kind: 'delete', path }
          : { kind: 'write', path, bytes: new Uint8Array(bytes) };
      staging++;
      try {
        schedule();
        await update((current) => stage(current, edit));
      } catch (failure) {
        error = failure;
        throw failure;
      } finally {
        staging--;
      }
    },
    async flush() {
      editable();
      await flushThrough();
    },
    async close({ environment } = {}) {
      editable();
      closing = true;
      try {
        await flushThrough();
        return await client.suspend(workspace, box.saved, environment);
      } catch (failure) {
        closing = false;
        throw failure;
      }
    },
    async discard() {
      editable();
      closing = true;
      clearTimeout(timer);
      timer = undefined;
      try {
        await remote;
        await local;
        const result = await client.discard(workspace, box.saved);
        await update((current) => ({ ...current, queue: [], draft: [] }));
        return result;
      } catch (failure) {
        closing = false;
        throw failure;
      }
    },
    async checkpoint(name) {
      editable();
      parseCheckpoint({ name, retry: name });
      const result = await flushThrough(name);
      if (result === undefined)
        throw new Error('missing checkpoint acknowledgment');
      return result;
    },
  };
}
