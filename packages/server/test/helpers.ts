import { signDelegation } from '@thaddeus.run/agent';
import { Workspace } from '@thaddeus.run/fs';
import type { Identity } from '@thaddeus.run/identity';
import {
  decodeHeadRecord,
  encodeHeadRecord,
  type HeadRecordWire,
  OpLog,
  signHead,
} from '@thaddeus.run/log';
import { MemoryBackend } from '@thaddeus.run/persist';
import { type Provenance, ProvenanceLog } from '@thaddeus.run/provenance';
import {
  type Capability,
  type EncryptedObject,
  MemoryStore,
  type Ref,
} from '@thaddeus.run/store';

import { encodeBundle, encodeDelegation } from '../src/dto';
import type { Server } from '../src/server';
import { signRequest } from '../src/sign';

export const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
export const dec = (b: Uint8Array): string => new TextDecoder().decode(b);
export const status = async (p: Promise<Response>): Promise<number> =>
  (await p).status;
export const text = async (p: Promise<Response>): Promise<string> =>
  (await p).text();
export const json = async <T = Record<string, unknown>>(
  p: Promise<Response>
): Promise<T> => (await (await p).json()) as T;

export interface SignedReqOptions {
  now?: string;
  headers?: Record<string, string>;
  raw?: Uint8Array;
}

export function signedReq(
  method: string,
  path: string,
  signer: Identity,
  body?: unknown,
  nowOrOpts?: string | SignedReqOptions,
  headersArg?: Record<string, string>,
  rawArg?: Uint8Array
): Request {
  const opts: SignedReqOptions =
    typeof nowOrOpts === 'string' || nowOrOpts === undefined
      ? { now: nowOrOpts, headers: headersArg, raw: rawArg }
      : nowOrOpts;
  const raw = opts.raw;
  const bytes =
    raw ?? (body === undefined ? new Uint8Array() : enc(JSON.stringify(body)));
  const h = signRequest(
    method,
    path,
    bytes,
    signer,
    opts.now ?? new Date().toISOString()
  );
  return new Request(`http://t${path}`, {
    method,
    ...(method === 'DELETE' || method === 'GET' ? {} : { body: bytes }),
    headers: {
      ...(raw === undefined && body !== undefined
        ? { 'content-type': 'application/json' }
        : {}),
      'x-thaddeus-did': h.did,
      'x-thaddeus-timestamp': h.timestamp,
      'x-thaddeus-nonce': h.nonce,
      'x-thaddeus-signature': h.signature,
      ...opts.headers,
    },
  });
}

export const post = (
  srv: Server,
  path: string,
  body: unknown,
  signer: Identity,
  nowOrOpts?: string | SignedReqOptions,
  headers?: Record<string, string>
): Promise<Response> =>
  srv.fetch(signedReq('POST', path, signer, body, nowOrOpts, headers));

export const del = (
  srv: Server,
  path: string,
  signer: Identity,
  nowOrOpts?: string | SignedReqOptions
): Promise<Response> =>
  srv.fetch(signedReq('DELETE', path, signer, undefined, nowOrOpts));

export const get = (
  srv: Server,
  path: string,
  headers?: Record<string, string>
): Promise<Response> => srv.fetch(new Request(`http://t${path}`, { headers }));

export const createRepoBody = (
  name: string,
  owner: Identity
): { name: string; head: HeadRecordWire } => ({
  name,
  head: encodeHeadRecord(
    signHead(
      { repo: name, view: 'main', version: 0, previous: null, heads: [] },
      owner
    )
  ),
});

export const createViewBody = (
  name: string,
  view: string,
  heads: readonly string[],
  owner: Identity
): { head: HeadRecordWire } => ({
  head: encodeHeadRecord(
    signHead(
      {
        repo: name,
        view,
        version: 0,
        previous: null,
        heads: [...new Set(heads)].sort(),
      },
      owner
    )
  ),
});

export async function landBody(
  fetchImpl: (request: Request) => Promise<Response>,
  name: string,
  fromHeads: readonly string[],
  owner: Identity,
  into = 'main',
  extra: Record<string, unknown> = {}
): Promise<Record<string, unknown>> {
  const path = `/repos/${encodeURIComponent(name)}/views/${encodeURIComponent(into)}`;
  const res = await fetchImpl(new Request(`http://t${path}`));
  if (!res.ok) throw new Error(`could not read signed head: ${res.status}`);
  const cur = decodeHeadRecord(
    ((await res.json()) as { head: HeadRecordWire }).head
  );
  return {
    fromHeads: [...fromHeads],
    into,
    ...extra,
    head: encodeHeadRecord(
      signHead(
        {
          repo: name,
          view: into,
          version: cur.version + 1,
          previous: cur.id,
          heads: [...new Set([...cur.heads, ...fromHeads])].sort(),
        },
        owner
      )
    ),
  };
}

export const createRepo = (
  srv: Server,
  name: string,
  owner: Identity,
  now?: string
): Promise<Response> =>
  post(srv, '/repos', createRepoBody(name, owner), owner, now);

export const push = (
  srv: Server,
  name: string,
  bundle: unknown,
  signer: Identity,
  now?: string
): Promise<Response> =>
  post(srv, `/repos/${encodeURIComponent(name)}/push`, bundle, signer, now);

export const land = async (
  srv: Server,
  name: string,
  heads: readonly string[],
  owner: Identity,
  extra: Record<string, unknown> = {},
  now?: string
): Promise<Response> =>
  post(
    srv,
    `/repos/${encodeURIComponent(name)}/land`,
    await landBody(srv.fetch, name, heads, owner, 'main', extra),
    owner,
    now
  );

export const grantAgent = (
  srv: Server,
  repo: string,
  agent: Identity,
  owner: Identity,
  opts: {
    paths?: string[];
    maxChanges?: number;
    maxSpend?: number;
    maxChangesPerHour?: number;
    now?: string;
  } = {}
): Promise<Response> =>
  post(
    srv,
    `/repos/${repo}/grants`,
    {
      delegation: encodeDelegation(
        signDelegation(
          {
            agent: agent.did,
            paths: opts.paths ?? ['**'],
            maxChanges: opts.maxChanges ?? 100,
            maxSpend: opts.maxSpend ?? 1000,
            ...(opts.maxChangesPerHour === undefined
              ? {}
              : { maxChangesPerHour: opts.maxChangesPerHour }),
          },
          owner
        )
      ),
    },
    owner,
    opts.now
  );

export async function commitLocal(
  author: Identity,
  path: string,
  opts: {
    content?: string;
    delete?: boolean;
    provenanceKind?: string;
    provenanceActor?: Identity;
  } = {}
): Promise<{
  bundle: ReturnType<typeof encodeBundle>;
  heads: string[];
  ops: ReturnType<OpLog['ops']>;
  store: MemoryStore;
  log: OpLog;
  ref: Ref | null | undefined;
}> {
  const store = new MemoryStore();
  const log = new OpLog(store);
  const ws = Workspace.open(log, store, {
    source: 'main',
    reader: author,
    name: 'feat',
  });
  if (opts.delete === true) ws.rm(path);
  else ws.write(path, enc(opts.content ?? 'x'));
  const committed = await ws.commit(author);
  const prov: Provenance[] = [];
  if (opts.provenanceKind !== undefined) {
    const pl = new ProvenanceLog(store);
    for (const op of committed) {
      prov.push(
        await pl.record(
          op,
          {
            intent: `${opts.provenanceKind} passed`,
            reasoning: 'policy test',
            actorKind: opts.provenanceKind,
          },
          opts.provenanceActor ?? author
        )
      );
    }
  }
  const ops = log.ops();
  const objects: EncryptedObject[] = [];
  const caps: Capability[] = [];
  for (const op of ops) {
    const pid = op.payload?.plaintext_id;
    const cur = pid === undefined ? undefined : store.current(pid);
    if (pid !== undefined && cur !== undefined) {
      objects.push(cur);
      caps.push(...store.caps(pid));
    }
  }
  log.view('feat', log.heads('feat'));
  const ref = log.materialize('feat', author).get(path)?.ref;
  return {
    bundle: encodeBundle(ops, objects, caps, prov),
    heads: [...log.heads('feat')],
    ops,
    store,
    log,
    ref,
  };
}

// MemoryBackend that rejects the first `put` matching `prefix`.
export function failFirstPut(
  prefix: string,
  msg = 'injected write failure'
): MemoryBackend {
  const b = new MemoryBackend();
  const orig = b.put.bind(b);
  let failed = false;
  b.put = (key, bytes) => {
    if (!failed && key.startsWith(prefix)) {
      failed = true;
      return Promise.reject(new Error(msg));
    }
    return orig(key, bytes);
  };
  return b;
}

// Awaits a promise that must reject and returns the Error.
export async function expectRejects(
  promise: Promise<unknown>,
  errorType?: new (...args: never[]) => Error
): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    if (!(err instanceof Error)) throw new Error(`non-Error: ${String(err)}`);
    if (errorType !== undefined && !(err instanceof errorType)) {
      throw new Error(`expected ${errorType.name}, got: ${String(err)}`);
    }
    return err;
  }
  throw new Error('expected promise to reject, but it resolved');
}
