import type { Authorization, KeyCustody } from '@thaddeus.run/authority';
import {
  address,
  type ConditionalBackend,
  encodeRecord,
} from '@thaddeus.run/store';
import { WorkspaceError } from '@thaddeus.run/workspace';

import {
  type Artifact,
  artifactPrefix,
  type Output,
} from '../src/trusted/run-output';
import {
  outputPath,
  type RunRecord,
  type RunState,
} from '../src/trusted/run-state';

const DAY = 86_400_000;
const LOG_BYTES = 16 * 1024;
export const ARTIFACT_BYTES = 4 * 1024 * 1024;

export function validateArtifacts(
  names: readonly string[],
  secrets: readonly string[]
) {
  if (
    names.length > 16 ||
    (names.length > 0 && secrets.length > 0) ||
    new Set(names).size !== names.length ||
    names.some(
      (name) =>
        typeof name !== 'string' ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(name)
    )
  )
    throw new WorkspaceError('malformed', 'Invalid worker artifacts');
}

async function* chunks(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) return;
      yield part.value;
    }
  } finally {
    reader.releaseLock();
  }
}

// The sandbox is not trusted to frame files correctly. Drain even after
// overflow so a noisy command cannot block teardown on a full pipe.
export async function receiveArtifacts(
  stream: ReadableStream<Uint8Array> | undefined,
  names: readonly string[]
) {
  if (stream === undefined) return { exitCode: undefined, files: null };
  const buffer = Buffer.alloc(1 + ARTIFACT_BYTES + names.length * 4);
  let length = 0;
  for await (const part of chunks(stream)) {
    if (length + part.length <= buffer.length) buffer.set(part, length);
    length += part.length;
  }
  const exitCode = length === 0 ? undefined : buffer[0];
  const partial = { exitCode, files: null };
  if (length > buffer.length || length === 0) return partial;
  let offset = 1;
  const files = [];
  for (const name of names) {
    if (offset + 4 > length) return partial;
    const size = buffer.readUInt32BE(offset);
    offset += 4;
    if (offset + size > length) return partial;
    files.push({
      name,
      bytes: new Uint8Array(buffer.subarray(offset, offset + size)),
    });
    offset += size;
  }
  return { exitCode, files: offset === length ? files : null };
}

// A bounded prefix keeps offsets stable for reconnects. Decode across pipe
// writes and strip terminal controls, bidi overrides and markup delimiters
// before storage. Only jobs with no credentials get a capture.
export class Capture {
  #log = '';
  #truncated = false;
  #saved?: RunRecord['output'];
  #version = 0;
  #savedVersion = -1;

  snapshot() {
    return { log: this.#log, truncated: this.#truncated };
  }

  restore({ log, truncated }: Pick<Output, 'log' | 'truncated'>) {
    if (this.#log !== log || this.#truncated !== truncated) this.#version++;
    this.#log = log;
    this.#truncated = truncated;
  }

  async drain(stream: ReadableStream<Uint8Array>) {
    const decoder = new TextDecoder();
    let remaining = LOG_BYTES;
    const append = (text: string) => {
      // oxlint-disable-next-line no-control-regex
      this.#log += text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\p{Cf}<>]/gu, '�');
      this.#version++;
    };
    for await (const part of chunks(stream)) {
      if (this.#truncated) continue;
      this.#truncated = part.length > remaining;
      append(
        decoder.decode(part.subarray(0, remaining), {
          stream: !this.#truncated,
        })
      );
      remaining -= Math.min(remaining, part.length);
    }
    append(decoder.decode());
  }

  // Blobs are immutable within a workspace and expiry bucket. An interrupted
  // upload leaves no readable reference. Only the terminal run CAS can
  // publish the sealed list, and a sweep can drop a whole expired bucket.
  async save(
    {
      backend,
      custody,
      retentionMs = 7 * DAY,
    }: {
      backend: ConditionalBackend;
      custody: KeyCustody;
      retentionMs?: number;
    },
    edit: Authorization,
    workspace: string,
    key: string,
    state: RunState,
    files?: NonNullable<Awaited<ReturnType<typeof receiveArtifacts>>['files']>
  ) {
    const bucket = Math.min(DAY, retentionMs);
    const expiresAt = Math.ceil((Date.now() + retentionMs) / bucket) * bucket;
    if (
      files === undefined &&
      this.#saved?.expiresAt === expiresAt &&
      this.#savedVersion === this.#version
    )
      return this.#saved;
    const artifacts: Artifact[] = [];
    const output: Output = {
      log: this.#log,
      truncated: this.#truncated,
      artifacts,
    };
    const version = this.#version;
    for (const { name, bytes } of files ?? []) {
      const digest = address(bytes);
      const path = artifactPrefix(edit, workspace) + expiresAt + '/' + digest;
      const sealed = await custody.seal(edit, path, bytes);
      await backend.putIf(path, encodeRecord(sealed), { absent: true });
      artifacts.push({ name, digest, size: bytes.length });
    }
    const sealed = await custody.seal(
      edit,
      outputPath(key, state, expiresAt),
      encodeRecord(output)
    );
    // A heartbeat may run while the upload is in progress. Never let it
    // reuse the sealed list intended for the terminal write.
    if (files === undefined) {
      this.#savedVersion = version;
      this.#saved = { expiresAt, sealed };
    }
    return { expiresAt, sealed };
  }
}
