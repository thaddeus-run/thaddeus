import { assertPath } from '@thaddeus.run/authority';
import { revisionId } from '@thaddeus.run/migrate';

import { WorkspaceError } from './errors';
import { CALL_BYTES, CALL_FILES } from './limits';
import { digest, WORKSPACE_ID } from './records';

export type DeliveryPin =
  | readonly ['view' | 'latest', string, number]
  | readonly ['workspace', string, number, string | null, number]
  | readonly ['checkpoint', string, number, string, number];
export type DeliveryTarget =
  | DeliveryPin
  | readonly ['latest', string, null]
  | readonly ['checkpoint', string, number];
export type DeliveryRow = [string, string, number] | [string, null, null];
export type RangeRequest = [row: number, offset: number, length: number];
export interface Selection {
  tenant: string;
  repo: string;
  paths: readonly string[];
  at: DeliveryTarget;
}
export interface ObjectRequest extends Selection {
  at: DeliveryPin;
  id: string;
  want: RangeRequest[];
}
export type Manifest = [
  1,
  string,
  string,
  string,
  number,
  string,
  string,
  number,
  DeliveryPin,
  string,
  DeliveryRow[],
];

export const REQUEST_LIMIT: number = 4 * 1024 * 1024;
export const RESPONSE_LIMIT: number = 16 * 1024 * 1024;

export function malformed(): never {
  throw new WorkspaceError('malformed', 'invalid delivery request');
}
export function invalid(): never {
  throw new WorkspaceError('invalid_record', 'delivery verification failed');
}
export function staleDelivery(): never {
  throw new WorkspaceError('stale_result', 'delivery snapshot changed');
}
export function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
export function hash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}
function name(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    // oxlint-disable-next-line no-control-regex
    !/[\x00-\x1f\x7f]/.test(value)
  );
}
export function fields(
  value: unknown,
  keys: string[]
): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((k) => Object.hasOwn(value, k))
  );
}

// JSON.parse keeps the last duplicate. Count member separators outside
// strings before parsing and compare with the surviving object keys.
export function parseJson(bytes: Uint8Array): unknown {
  try {
    const source = new TextDecoder('utf-8', {
      fatal: true,
      ignoreBOM: true,
    }).decode(bytes);
    let members = 0;
    let quoted = false;
    for (let i = 0; i < source.length; i++) {
      if (source[i] === '"') quoted = !quoted;
      else if (quoted && source[i] === '\\') i++;
      else if (!quoted && source[i] === ':') members++;
    }
    const result: unknown = JSON.parse(
      source,
      (key: string, value: unknown) => {
        if (
          /[\uD800-\uDFFF]/u.test(key) ||
          (typeof value === 'string' && /[\uD800-\uDFFF]/u.test(value)) ||
          (typeof value === 'number' && !integer(value))
        )
          malformed();
        if (
          typeof value === 'object' &&
          value !== null &&
          !Array.isArray(value)
        )
          members -= Object.keys(value).length;
        return value;
      }
    );
    if (members !== 0) malformed();
    return result;
  } catch {
    return malformed();
  }
}

export function pin(value: unknown, discovery: false): DeliveryPin;
export function pin(value: unknown, discovery: boolean): DeliveryTarget;
export function pin(value: unknown, discovery: boolean): DeliveryTarget {
  if (!Array.isArray(value)) malformed();
  const [kind, source, seq, entry, members]: unknown[] = value;
  if (kind === 'view' || kind === 'latest') {
    if (value.length !== 3 || !name(source)) malformed();
    if (discovery && kind === 'latest' && seq === null)
      return [kind, source, null];
    if (!integer(seq)) malformed();
    return [kind, source, seq];
  }
  if (typeof source !== 'string' || !WORKSPACE_ID.test(source) || !integer(seq))
    malformed();
  if (kind === 'checkpoint' && discovery && value.length === 3 && seq > 0)
    return [kind, source, seq];
  if (value.length !== 5 || !integer(members)) malformed();
  if (kind === 'checkpoint' && seq > 0 && hash(entry))
    return [kind, source, seq, entry, members];
  if (kind === 'workspace') {
    if (seq === 0 && entry === null) return [kind, source, seq, null, members];
    if (seq > 0 && hash(entry)) return [kind, source, seq, entry, members];
  }
  return malformed();
}

export function parseDelivery(
  value: unknown,
  objects: boolean
): Selection | ObjectRequest {
  if (
    !fields(value, [
      'tenant',
      'repo',
      'at',
      'paths',
      ...(objects ? ['id', 'want'] : []),
    ])
  )
    malformed();
  const { tenant, repo, paths, at, id, want } = value;
  if (
    typeof tenant !== 'string' ||
    !/^[a-z0-9][a-z0-9-]{0,62}$/.test(tenant) ||
    !name(repo) ||
    !Array.isArray(paths) ||
    paths.length === 0 ||
    paths.length > CALL_FILES
  )
    malformed();
  let last = '';
  for (const path of paths) {
    assertPath(path);
    if (path <= last) malformed();
    last = path;
  }
  if (!objects) return { tenant, repo, paths, at: pin(at, true) };
  if (
    !hash(id) ||
    !Array.isArray(want) ||
    want.length === 0 ||
    want.length > CALL_FILES
  )
    malformed();
  let prior = -1;
  let left = CALL_BYTES;
  const ranges = want.map((range: unknown): RangeRequest => {
    if (!Array.isArray(range) || range.length !== 3) malformed();
    const [row, offset, length]: unknown[] = range;
    if (
      !integer(row) ||
      row <= prior ||
      row >= paths.length ||
      !integer(offset) ||
      !integer(length) ||
      length === 0
    )
      malformed();
    if (length > left)
      throw new WorkspaceError(
        'too_large',
        'delivery batch exceeds byte limit'
      );
    left -= length;
    prior = row;
    return [row, offset, length];
  });
  return { tenant, repo, paths, at: pin(at, false), id, want: ranges };
}

export function selectionRevision(rows: DeliveryRow[]): string {
  const sizes = new Map<string, number>();
  const entries = [];
  for (const [path, id, size] of rows) {
    if (id === null) continue;
    if (sizes.has(id) && sizes.get(id) !== size) invalid();
    sizes.set(id, size);
    entries.push({ path, contentId: id });
  }
  return revisionId(entries);
}
export function manifestId(manifest: Manifest): string {
  return digest('thaddeus.delivery.manifest.v1', JSON.stringify(manifest));
}
export function decode64(value: unknown, length?: number): Uint8Array {
  if (typeof value !== 'string') invalid();
  const bytes = Buffer.from(value, 'base64url');
  if (
    (length !== undefined && bytes.length !== length) ||
    bytes.toString('base64url') !== value
  )
    invalid();
  return bytes;
}

// Reads a body, refusing one over the limit without reading all of it.
export async function boundedBody(
  request: Request | Response,
  limit: number
): Promise<Uint8Array> {
  const tooLarge = () =>
    new WorkspaceError('too_large', `the body is over ${limit} bytes`, {
      limit,
    });
  if (Number(request.headers.get('content-length') ?? '0') > limit) {
    throw tooLarge();
  }
  const reader = request.body?.getReader();
  if (reader === undefined) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}
