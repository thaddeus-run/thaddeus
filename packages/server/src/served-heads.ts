import { blake3 } from '@noble/hashes/blake3';
import { bytesToHex } from '@noble/hashes/utils';
import {
  type HeadRecord,
  type HeadRecordWire,
  type HeadStore,
  isServedHead,
  type ServedHead,
  type ServedHeadSigner,
  signServedHead,
  verifyServedHeadLog,
} from '@thaddeus.run/log';
import {
  type Backend,
  decodeRecord,
  encodeRecord,
  scoped,
} from '@thaddeus.run/store';

export class ServedHeadUnavailable extends Error {}

// Bound the whole page independently of the reader's cursor lifetime. Leave
// time to return a 503 before the CLI server's ten-second idle timeout.
export function signingSignal(
  request: AbortSignal,
  page: AbortSignal
): AbortSignal {
  return AbortSignal.any([request, page, AbortSignal.timeout(8_000)]);
}

// A managed signer may ignore cancellation. Race only the signature, never
// a durable write, so a late reply cannot append after releasing the lock.
async function waitForSignature(
  signing: Promise<ServedHead>,
  signal: AbortSignal
): Promise<ServedHead> {
  const stopped = Promise.withResolvers<never>();
  const abort = () => stopped.reject(new ServedHeadUnavailable());
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  try {
    return await Promise.race([signing, stopped.promise]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

// FileBackend encodes the whole key as one filename. Fixed-length segments
// keep even nested and multibyte names distinct and within that limit.
function storageSegment(name: string): string {
  return bytesToHex(blake3(new TextEncoder().encode(JSON.stringify(name))));
}

export function receiptBackend(backend: Backend, repo: string): Backend {
  return scoped(backend, `served-head/v1/${storageSegment(repo)}/`);
}

interface History {
  readonly byVersion: Map<number, ServedHead>;
  tip?: ServedHead;
}

export interface Receipt {
  // While packing the page, reserve exactly the JSON bytes of a new receipt.
  // Pagination renders again after commit, when only signed records remain.
  readonly current: ServedHead | string;
  at(version: number): ServedHead | string | undefined;
  commit(): Promise<void>;
}

function key(prefix: string, sequence: number): string {
  return prefix + sequence.toString().padStart(16, '0');
}

/** A server can be upgraded after many owner versions. Never invent earlier observations. */
async function load(
  backend: Backend,
  prefix: string,
  heads: HeadStore,
  head: HeadRecord,
  signer: string
): Promise<History> {
  const keys = [...(await backend.list(prefix))].sort();
  const byVersion = new Map<number, ServedHead>();
  const entries: ServedHead[] = [];
  for (const [sequence, name] of keys.entries()) {
    if (name !== key(prefix, sequence)) throw new ServedHeadUnavailable();
    const bytes = await backend.get(name);
    if (bytes === undefined) throw new ServedHeadUnavailable();
    const entry = decodeRecord(bytes);
    if (!isServedHead(entry)) throw new ServedHeadUnavailable();
    entries.push(entry);
  }
  const { repo, view, owner } = head;
  const last = entries.at(-1);
  if (last === undefined) return { byVersion };
  const chain = heads.history(view).slice(0, last.version + 1);
  const verified = verifyServedHeadLog(entries, {
    repo,
    view,
    owner,
    signer,
    chain,
  });
  if (!verified.ok) throw new ServedHeadUnavailable();
  for (const entry of entries) byVersion.set(entry.version, entry);
  return { byVersion, tip: verified.checkpoint };
}

/**
 * Called under the repository lock. The entry itself is the durable commit,
 * so recovery never has to reconcile a separate mutable tip. Evict cached
 * history with the repository or after any uncertain write.
 */
export class ServedHeads {
  readonly #cache = new WeakMap<HeadStore, Map<string, History>>();
  readonly #signer: ServedHeadSigner;
  readonly #now: () => string;

  constructor(signer: ServedHeadSigner, now: () => string) {
    this.#signer = signer;
    this.#now = now;
  }

  // The UTC timestamp and hex Ed25519 signature have fixed wire lengths.
  // A non-null predecessor has the same encoded length as an owner head ID.
  #receiptBytes(head: HeadRecord | HeadRecordWire, sequence: number): number {
    const { repo, view, owner, version, id } = head;
    const fields = {
      repo,
      view,
      owner,
      signer: this.#signer.did,
      sequence,
      previous: sequence === 0 ? null : id,
      version,
      head: id,
      at: '',
      sig: '',
    };
    return Buffer.byteLength(JSON.stringify(fields)) + 24 + 128;
  }

  // Bound how many histories we load. The sequence cannot exceed the owner
  // version. The final fit check uses the actual sequence after loading.
  listItemBytes(wire: HeadRecordWire): number {
    return (
      Buffer.byteLength(JSON.stringify({ [wire.view]: wire })) +
      Buffer.byteLength(JSON.stringify(wire.view)) +
      2 +
      this.#receiptBytes(wire, wire.version)
    );
  }

  async prepare(
    backend: Backend,
    heads: HeadStore,
    head: HeadRecord,
    signal: AbortSignal
  ): Promise<Receipt> {
    const views = this.#cache.get(heads) ?? new Map<string, History>();
    this.#cache.set(heads, views);
    const prefix = `${storageSegment(head.view)}/`;
    try {
      signal.throwIfAborted();
      const log =
        views.get(head.view) ??
        (await load(backend, prefix, heads, head, this.#signer.did));
      views.set(head.view, log);
      const sequence = log.tip === undefined ? 0 : log.tip.sequence + 1;
      // Subtract the two quotes added when JSON serializes the sizing string.
      let current =
        log.tip?.head === head.id
          ? log.tip
          : 'x'.repeat(this.#receiptBytes(head, sequence) - 2);
      return {
        get current() {
          return current;
        },
        at: (version) =>
          version === head.version ? current : log.byVersion.get(version),
        commit: async () => {
          if (signal.aborted) throw new ServedHeadUnavailable();
          if (typeof current !== 'string') return;
          try {
            current = await waitForSignature(
              signServedHead(head, this.#signer, {
                at: this.#now(),
                previous: log.tip,
              }),
              signal
            );
            signal.throwIfAborted();
            const created = await backend.putIfAbsent?.(
              key(prefix, current.sequence),
              encodeRecord(current)
            );
            if (created !== true) throw new ServedHeadUnavailable();
            log.byVersion.set(current.version, current);
            log.tip = current;
          } catch {
            views.delete(head.view);
            throw new ServedHeadUnavailable();
          }
        },
      };
    } catch {
      views.delete(head.view);
      // Managed signer and backend exceptions can contain private identifiers.
      throw new ServedHeadUnavailable();
    }
  }
}
