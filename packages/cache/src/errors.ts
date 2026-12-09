/**
 * Why a cache refused. `unverified`: the origin returned bytes the verifier
 * does not accept for the name, so nothing was kept. `locked`: another live
 * process owns the cache directory. `malformed`: a caller passed a name, key
 * or option the cache cannot use.
 */
export type CacheErrorCode = 'unverified' | 'locked' | 'malformed';

export class CacheError extends Error {
  readonly code: CacheErrorCode;

  constructor(code: CacheErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CacheError';
    this.code = code;
  }
}
