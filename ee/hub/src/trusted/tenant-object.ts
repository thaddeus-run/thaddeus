import { DurableObject } from 'cloudflare:workers';

import type { HubEnv } from '../env';
import { DurableBackend } from './durable-backend';

// One request to the backend, sent by the /__test/backend hook. Values travel
// as base64, or as `fill` to have the object generate `size` bytes itself so
// a test can store a large value without sending it.
export interface BackendProbe {
  readonly op:
    | 'put'
    | 'putIfAbsent'
    | 'get'
    | 'list'
    | 'delete'
    | 'consumeNonce'
    | 'racePutIfAbsent'
    | 'inspect';
  readonly key?: string;
  readonly value?: string;
  readonly fill?: { readonly size: number; readonly seed: number };
  readonly prefix?: string;
  readonly count?: number;
  readonly nonce?: {
    readonly key: string;
    readonly expiresAt: number;
    readonly now: number;
    readonly capacity: number;
  };
}

// One trusted-service tenant. Cloudflare runs exactly one instance of this
// object per name at a time, which the authority's in-memory per-tenant lock
// requires, and keeps its SQLite storage across restarts.
export class TenantObject extends DurableObject<HubEnv> {
  readonly #tenant: string;
  readonly #backend: DurableBackend;

  constructor(ctx: DurableObjectState, env: HubEnv) {
    super(ctx, env);
    const name = ctx.id.name;
    if (name === undefined) {
      throw new Error('a TenantObject is addressed by its tenant name');
    }
    this.#tenant = name;
    this.#backend = new DurableBackend(ctx.storage, env.CONTENT, name);
  }

  // Test hook: runs one backend operation inside the object and returns its
  // result as JSON text.
  async testBackend(probe: BackendProbe): Promise<string> {
    return JSON.stringify((await this.#probe(probe)) ?? null);
  }

  async #probe(probe: BackendProbe): Promise<unknown> {
    const b = this.#backend;
    const key = probe.key ?? '';
    const bytes = (): Uint8Array =>
      probe.fill !== undefined
        ? fill(probe.fill.size, probe.fill.seed)
        : Uint8Array.from(atob(probe.value ?? ''), (c) => c.charCodeAt(0));
    switch (probe.op) {
      case 'put':
        await b.put(key, bytes());
        return null;
      case 'putIfAbsent':
        return b.putIfAbsent(key, bytes());
      case 'racePutIfAbsent': {
        const results = await Promise.all(
          Array.from({ length: probe.count ?? 2 }, (_, i) =>
            b.putIfAbsent(
              key,
              probe.fill !== undefined
                ? fill(probe.fill.size, probe.fill.seed + i)
                : bytes()
            )
          )
        );
        return results.filter(Boolean).length;
      }
      case 'get': {
        const value = await b.get(key);
        if (value === undefined) return null;
        return {
          size: value.byteLength,
          sha256: await sha256(value),
          value:
            value.byteLength <= 4096
              ? btoa(String.fromCharCode(...value))
              : undefined,
        };
      }
      case 'list':
        return b.list(probe.prefix ?? '');
      case 'delete':
        await b.delete(key);
        return null;
      case 'consumeNonce':
        if (probe.nonce === undefined) throw new Error('nonce missing');
        return b.consumeNonce(probe.nonce);
      case 'inspect': {
        const row = this.ctx.storage.sql
          .exec<{ r2: string | null }>('SELECT r2 FROM kv WHERE k = ?', key)
          .toArray()[0];
        const objects = await this.env.CONTENT.list({
          prefix: `${this.#tenant}/`,
        });
        return { r2: row?.r2 ?? null, r2Objects: objects.objects.length };
      }
    }
  }
}

// Deterministic test bytes, so the test can hash the same content itself.
export function fill(size: number, seed: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = (i * 31 + seed) & 0xff;
  return out;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes.slice());
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}
