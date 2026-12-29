import {
  AuthorityError,
  type Authorization,
  type KeyCustody,
} from '@thaddeus.run/authority';
import {
  contentKey,
  type StoredContent,
  verifyTrustedObject,
} from '@thaddeus.run/migrate';
import { address, type Backend, decodeRecord } from '@thaddeus.run/store';

import {
  type DeliveryRow,
  invalid,
  malformed,
  type ObjectRequest,
  RESPONSE_LIMIT,
} from './delivery';

const EMPTY_ID = address(new Uint8Array());

// This cache belongs to one service. Only immutable seals enter it. A hit
// still goes through audited custody and plaintext verification on every read.
export class DeliveryObjects {
  readonly #sealed = new Map<string, StoredContent>();
  #bytes = 0;

  async #record(
    store: Backend,
    read: Authorization,
    generation: number,
    path: string,
    contentId: string
  ): Promise<StoredContent> {
    const key = contentKey(read.tenant, read.repo, { path, contentId });
    const partition = generation + '/' + key;
    const cached = this.#sealed.get(partition);
    if (cached !== undefined) return cached;
    const bytes = await store.get(key);
    if (bytes === undefined || !verifyTrustedObject(key, bytes)) invalid();
    const record = decodeRecord(bytes) as StoredContent;
    // Empty files never reach parts(), so a false zero would mask a repair.
    if (
      record.path !== path ||
      (record.size === 0) !== (contentId === EMPTY_ID)
    )
      invalid();
    const size = record.sealed.ciphertext.byteLength;
    if (size <= RESPONSE_LIMIT && !this.#sealed.has(partition)) {
      for (const [old, item] of this.#sealed) {
        if (this.#bytes + size <= RESPONSE_LIMIT && this.#sealed.size < 200)
          break;
        this.#bytes -= item.sealed.ciphertext.byteLength;
        this.#sealed.delete(old);
      }
      this.#sealed.set(partition, record);
      this.#bytes += size;
    }
    return record;
  }

  async rows(
    store: Backend,
    read: Authorization,
    generation: number,
    files: ReadonlyMap<string, string>
  ): Promise<DeliveryRow[]> {
    const rows: DeliveryRow[] = [];
    for (const path of read.paths) {
      const id = files.get(path);
      if (id === undefined) rows.push([path, null, null]);
      else
        rows.push([
          path,
          id,
          (await this.#record(store, read, generation, path, id)).size,
        ]);
    }
    return rows;
  }

  async parts(
    store: Backend,
    custody: KeyCustody,
    read: Authorization,
    generation: number,
    rows: DeliveryRow[],
    request: ObjectRequest
  ): Promise<[number, number, string][]> {
    // Refuse the entire batch before opening even its first seal.
    for (const [row, offset, length] of request.want) {
      const size = rows[row][2];
      if (size === null || offset >= size || length > size - offset)
        malformed();
    }
    const parts: [number, number, string][] = [];
    for (const [row, offset, length] of request.want) {
      const [path, id, size] = rows[row];
      if (id === null) malformed();
      const record = await this.#record(store, read, generation, path, id);
      // A repair must be visible on retry. Another read may already have
      // replaced the rejected record while custody was opening it.
      const rejectRecord = (): never => {
        const key = contentKey(read.tenant, read.repo, { path, contentId: id });
        const partition = generation + '/' + key;
        if (this.#sealed.get(partition) === record) {
          this.#sealed.delete(partition);
          this.#bytes -= record.sealed.ciphertext.byteLength;
        }
        return invalid();
      };
      const bytes = await custody
        .open(read, path, record.sealed, store)
        .catch((error: unknown) => {
          if (
            error instanceof AuthorityError &&
            (error.code === 'decrypt_failed' || error.code === 'malformed')
          )
            rejectRecord();
          throw error;
        });
      if (
        bytes.length !== size ||
        record.size !== size ||
        address(bytes) !== id
      )
        rejectRecord();
      parts.push([
        row,
        offset,
        Buffer.from(bytes.subarray(offset, offset + length)).toString(
          'base64url'
        ),
      ]);
    }
    return parts;
  }
}
