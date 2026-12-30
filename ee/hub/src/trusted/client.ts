import type { Action, Proof } from '@thaddeus.run/authority';

import type { HubEnv } from '../env';
import type { DeliveryObjectRequest, DeliverySelection } from './delivery';

/** The most bytes one uploaded file may hold. */
export const PUT_LIMIT = 16 * 1024 * 1024;

/**
 * The `sql.databaseSize` at which a tenant object refuses every writing
 * migration step, whatever the organization's storage limit. Cloudflare
 * caps a SQLite Durable Object at 10 GB; the 2 GB left are for the audit
 * records and nonces reads write, so reads keep working. No setting raises
 * it.
 */
export const STORAGE_CEILING = 8_000_000_000;

/**
 * The most bytes of one upload body, or of an evidence part that holds one
 * record: a file of PUT_LIMIT or its encrypted object, or a batch the
 * migrator bounds at BATCH_BYTES, with room for the header.
 */
export const UPLOAD_LIMIT = PUT_LIMIT + 1024 * 1024;

// What every read or write on a tenant object carries: a credential, the one
// action it is used for, and the holder's single-use signature over both.
export interface Signed {
  readonly token: string;
  readonly action: Action;
  readonly proof: Proof;
}

// How a tenant object answers. Workers RPC keeps only an error's message, so
// refusals travel as data with the authority's or migrator's stable code.
// A workspace refusal also carries `details`, such as the paths a stale write
// lost on, as JSON text.
export type Outcome<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly details?: string;
    };

/**
 * One call of the remote workspace API as the Worker hands it to a tenant
 * object: which call, on which workspace, the request's body as it arrived
 * and what binds its proofs to the request.
 */
export interface WorkspaceRequest {
  readonly op: string;
  readonly repo: string;
  readonly workspace?: string;
  readonly body: Uint8Array;
  readonly token: string;
  readonly proof: Proof;
  readonly digest: string;
  // For a patch: the digest its second proof carries.
  readonly readDigest?: string;
}

/**
 * One call to `/api/trusted/delivery/v1/(manifest|objects)` as the Worker
 * hands it to a tenant object after framing, credential and tenant checks.
 */
export interface DeliveryRpcRequest {
  readonly token: string;
  readonly proof: Proof;
  readonly digest: string;
  readonly input: DeliverySelection | DeliveryObjectRequest;
}

/** A refusal from the trusted service, with its stable code. */
export class TrustedError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'TrustedError';
    this.code = code;
  }
}

/** Returns the value of an outcome or throws its refusal as a TrustedError. */
export function unwrap<T>(outcome: Outcome<T>): T {
  if (outcome.ok) return outcome.value;
  throw new TrustedError(outcome.code, outcome.message);
}

/**
 * The RPC stub of the tenant object that backs one organization, named by
 * the organization's tenant ID and never by its handle, so the object stays
 * where it is when the handle changes.
 */
export function tenantOf(env: HubEnv, orgId: string) {
  return env.TENANT.getByName(orgId);
}
