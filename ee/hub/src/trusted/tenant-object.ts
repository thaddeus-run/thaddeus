import {
  Authority,
  AuthorityError,
  type Issued,
  type IssueRequest,
  KeyCustody,
  type PolicyBody,
  type PolicyChange,
  type Proof,
  type RevokeRequest,
  type TenantPolicy,
} from '@thaddeus.run/authority';
import { ready } from '@thaddeus.run/identity';
import { DurableObject } from 'cloudflare:workers';

import type { HubEnv } from '../env';
import type { Outcome, Signed } from './client';
import { DurableBackend } from './durable-backend';
import { rootKey, serviceSigner } from './keys';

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

interface Service {
  readonly backend: DurableBackend;
  readonly authority: Authority;
  readonly custody: KeyCustody;
}

/**
 * One trusted-service tenant: the authority, key custody and storage for one
 * organization. Cloudflare runs exactly one instance of this object per name
 * at a time, which the authority's in-memory per-tenant lock requires, and
 * keeps its SQLite storage across restarts and evictions.
 *
 * The Worker never holds a credential's authorization or a data key. It sends
 * a signed request, and everything that checks or uses it happens in here.
 */
export class TenantObject extends DurableObject<HubEnv> {
  readonly #tenant: string;
  #service: Service | undefined;
  // Added to the clock by the /__test/ clock hook. Always 0 otherwise.
  #clockOffset = 0;

  constructor(ctx: DurableObjectState, env: HubEnv) {
    super(ctx, env);
    const name = ctx.id.name;
    if (name === undefined) {
      throw new Error('a TenantObject is addressed by its tenant name');
    }
    this.#tenant = name;
    // Opening reads the tenant's state from storage. Requests wait for it.
    void ctx.blockConcurrencyWhile(async () => {
      await ready();
      const backend = new DurableBackend(ctx.storage, env.CONTENT, name);
      const authority = await Authority.open({
        backend,
        signer: serviceSigner(env),
        now: () => Date.now() + this.#clockOffset,
      });
      const custody = new KeyCustody({
        authority,
        backend,
        root: rootKey(env),
      });
      this.#service = { backend, authority, custody };
    });
  }

  /** The service DID that signs this tenant's credentials. */
  async did(): Promise<string> {
    return this.#svc().authority.did;
  }

  /** Creates this tenant with its first policy, version 0. */
  async createTenant(body: PolicyBody): Promise<Outcome<TenantPolicy>> {
    return this.#run(() =>
      this.#svc().authority.createTenant(this.#tenant, body)
    );
  }

  /** The tenant's current policy, or null before createTenant. */
  async policy(): Promise<Outcome<TenantPolicy | null>> {
    return this.#run(() => {
      try {
        return this.#svc().authority.policy(this.#tenant);
      } catch (error) {
        if (error instanceof AuthorityError && error.code === 'unknown_tenant')
          return null;
        throw error;
      }
    });
  }

  async changePolicy(
    change: PolicyChange,
    proof: Proof
  ): Promise<Outcome<TenantPolicy>> {
    return this.#run(() => {
      this.#mine(change.tenant);
      return this.#svc().authority.changePolicy(change, proof);
    });
  }

  async issue(request: IssueRequest, proof: Proof): Promise<Outcome<Issued>> {
    return this.#run(() => {
      this.#mine(request.tenant);
      return this.#svc().authority.issue(request, proof);
    });
  }

  async revoke(request: RevokeRequest, proof: Proof): Promise<Outcome<null>> {
    return this.#run(async () => {
      this.#mine(request.tenant);
      await this.#svc().authority.revoke(request, proof);
      return null;
    });
  }

  /** Checks a signed action against the current policy without doing it. */
  async whoCan(
    signed: Signed
  ): Promise<Outcome<{ allowed: true; principal: string }>> {
    return this.#run(async () => {
      this.#mine(signed.action.tenant);
      const authorization = await this.#svc().authority.authorize(
        signed.token,
        signed.action,
        signed.proof
      );
      return { allowed: true as const, principal: authorization.principal };
    });
  }

  // Test hook: runs one backend operation inside the object and returns its
  // result as JSON text.
  async testBackend(probe: BackendProbe): Promise<string> {
    return JSON.stringify((await this.#probe(probe)) ?? null);
  }

  // Test hook: moves this object's clock, for expiry checks.
  async testClock(offsetMs: number): Promise<void> {
    this.#clockOffset = offsetMs;
  }

  // Test hook: throws the object away. The next call builds a new instance
  // from storage, as after Cloudflare evicts an idle object.
  async testEvict(): Promise<void> {
    this.ctx.abort('evicted by a test');
  }

  #svc(): Service {
    if (this.#service === undefined) {
      throw new Error('the tenant object has not finished opening');
    }
    return this.#service;
  }

  // Refuses a request that names another tenant than this object's.
  #mine(tenant: string): void {
    if (tenant !== this.#tenant) {
      throw new AuthorityError(
        'wrong_tenant',
        `this object serves ${this.#tenant}, not ${tenant}`
      );
    }
  }

  // Runs one call and turns a refusal into data, since Workers RPC would drop
  // the error's code. Anything that is not a refusal still throws.
  async #run<T>(call: () => T | Promise<T>): Promise<Outcome<T>> {
    try {
      return { ok: true, value: await call() };
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (error instanceof Error && typeof code === 'string') {
        return { ok: false, code, message: error.message };
      }
      throw error;
    }
  }

  async #probe(probe: BackendProbe): Promise<unknown> {
    const b = this.#svc().backend;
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
