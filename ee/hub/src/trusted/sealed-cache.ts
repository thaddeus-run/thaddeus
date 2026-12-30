import type { RootKeyProvider } from '@thaddeus.run/authority';
import { verifyTrustedObject } from '@thaddeus.run/migrate';
import { address } from '@thaddeus.run/store';
import { AsyncLocalStorage } from 'node:async_hooks';

const CONTENT =
  /^trusted\/[a-z0-9-]+\/[0-9a-f]{64}\/content\/[0-9a-f]{64}\/[0-9a-f]{64}$/;
const CACHE_NAME = 'thaddeus-sealed-delivery-v1';
const encoder = new TextEncoder();

export type CacheFaultMode =
  | 'stats'
  | 'corrupt-frame'
  | 'corrupt-seal'
  | 'fail-match'
  | 'fail-put'
  | 'fail-origin'
  | 'reset';

export interface SealedCacheStats {
  readonly hits: number;
  readonly misses: number;
  readonly corruptHits: number;
  readonly cacheErrors: number;
  readonly originErrors: number;
  readonly evictions: number;
}

interface ObjectCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
  delete(request: Request): Promise<boolean>;
}

interface SealedObjectCacheOptions {
  readonly serviceDid: string;
  readonly tenant: string;
  readonly openKey: () => Promise<CryptoKey>;
  readonly openCache?: () => Promise<ObjectCache>;
}

// Sealed file records still carry the path, size and content ID. Encrypt the
// entire cache entry under a separate tenant key. Only the wrapped key survives
// eviction, in the tenant object, never in Cache Storage or the client.
export async function openCacheKey(
  storage: DurableObjectStorage,
  root: RootKeyProvider,
  service: string,
  tenant: string
): Promise<CryptoKey> {
  const context = encoder.encode(JSON.stringify([CACHE_NAME, service, tenant]));
  const wrapped = await storage.get<Uint8Array>(CACHE_NAME);
  const bytes =
    wrapped === undefined
      ? crypto.getRandomValues(new Uint8Array(32))
      : await root.unwrap(wrapped, context);
  try {
    if (wrapped === undefined)
      await storage.put(CACHE_NAME, await root.wrap(bytes, context));
    return await crypto.subtle.importKey(
      'raw',
      bytes.slice(),
      'AES-GCM',
      false,
      ['encrypt', 'decrypt']
    );
  } finally {
    bytes.fill(0);
  }
}

// The URL is also the authenticated context, so a response copied between
// objects, cutovers, tenants or services cannot open in the new location.
export function sealedCacheUrl(
  service: string,
  tenant: string,
  generation: number,
  key: string,
  objectId: string
): string {
  const id = address(
    encoder.encode(
      JSON.stringify([CACHE_NAME, service, tenant, generation, key, objectId])
    )
  );
  return `https://sealed-cache.internal/v1/${id}`;
}

export class SealedObjectCache {
  readonly #generation = new AsyncLocalStorage<number>();
  #key: Promise<CryptoKey> | undefined;
  #stats = {
    hits: 0,
    misses: 0,
    corruptHits: 0,
    cacheErrors: 0,
    originErrors: 0,
    evictions: 0,
  };
  #fault: Exclude<CacheFaultMode, 'stats' | 'reset'> | undefined;

  constructor(private readonly options: SealedObjectCacheOptions) {}

  // Only an authorized delivery may use the cache. Migration, verification
  // and all other reads of the same backend still go to R2.
  runScope<T>(generation: number, fn: () => Promise<T>): Promise<T> {
    return this.#generation.run(generation, fn);
  }

  async read(
    key: string,
    objectId: string,
    loadOrigin: () => Promise<Uint8Array | null>
  ): Promise<Uint8Array | null> {
    const generation = this.#generation.getStore();
    const { serviceDid, tenant, openCache, openKey } = this.options;
    if (
      generation === undefined ||
      !key.startsWith(`trusted/${tenant}/`) ||
      !CONTENT.test(key)
    )
      return loadOrigin();

    const url = sealedCacheUrl(serviceDid, tenant, generation, key, objectId);
    const request = new Request(url);
    const additionalData = encoder.encode(url);
    let cache: ObjectCache;
    let cacheKey: CryptoKey;
    try {
      cache = await (openCache === undefined
        ? caches.open(CACHE_NAME)
        : openCache());
      this.#key ??= openKey().catch((error: unknown) => {
        this.#key = undefined;
        throw error;
      });
      cacheKey = await this.#key;
    } catch {
      this.#stats.cacheErrors++;
      return loadOrigin();
    }

    try {
      if (this.#fault === 'fail-match') {
        this.#fault = undefined;
        throw new Error('cache match failed');
      }
      const hit = await cache.match(request);
      if (hit !== undefined) {
        try {
          const frame = new Uint8Array(await hit.arrayBuffer());
          if (
            this.#fault === 'corrupt-seal' ||
            this.#fault === 'corrupt-frame'
          ) {
            frame[this.#fault === 'corrupt-seal' ? 12 : 0] ^= 1;
            this.#fault = undefined;
          }
          const bytes = new Uint8Array(
            await crypto.subtle.decrypt(
              { name: 'AES-GCM', iv: frame.subarray(0, 12), additionalData },
              cacheKey,
              frame.subarray(12)
            )
          );
          if (!verifyTrustedObject(key, bytes))
            throw new Error('invalid cached content');
          this.#stats.hits++;
          return bytes;
        } catch {
          this.#stats.corruptHits++;
          if (await cache.delete(request)) this.#stats.evictions++;
        }
      }
    } catch {
      this.#stats.cacheErrors++;
    }

    this.#stats.misses++;
    let bytes: Uint8Array | null;
    try {
      if (this.#fault === 'fail-origin') {
        this.#fault = undefined;
        throw new Error('origin unavailable');
      }
      bytes = await loadOrigin();
    } catch (error) {
      this.#stats.originErrors++;
      throw error;
    }
    if (bytes === null || !verifyTrustedObject(key, bytes)) return bytes;
    try {
      if (this.#fault === 'fail-put') {
        this.#fault = undefined;
        throw new Error('cache put failed');
      }
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const encrypted = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData },
        cacheKey,
        bytes.slice()
      );
      const frame = new Uint8Array(iv.length + encrypted.byteLength);
      frame.set(iv);
      frame.set(new Uint8Array(encrypted), iv.length);
      await cache.put(
        request,
        new Response(frame, {
          headers: {
            'content-type': 'application/octet-stream',
            'cache-control': 'max-age=3600, immutable',
          },
        })
      );
    } catch {
      this.#stats.cacheErrors++;
    }
    return bytes;
  }

  // The tenant only exposes these controls on test stages.
  testControl(mode: CacheFaultMode): SealedCacheStats {
    if (mode === 'reset') {
      this.#fault = undefined;
      this.#stats = {
        hits: 0,
        misses: 0,
        corruptHits: 0,
        cacheErrors: 0,
        originErrors: 0,
        evictions: 0,
      };
    } else if (mode !== 'stats') {
      this.#fault = mode;
    }
    return { ...this.#stats };
  }
}
