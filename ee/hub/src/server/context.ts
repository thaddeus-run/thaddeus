import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { AsyncLocalStorage } from 'node:async_hooks';
import postgres from 'postgres';

import type { HubEnv } from '../env';
import * as schema from './db/schema';

export type Db = PostgresJsDatabase<typeof schema>;

interface Scope {
  readonly env: HubEnv;
  readonly ctx: ExecutionContext;
  readonly request: Request;
  sql?: postgres.Sql;
  db?: Db;
}

const scopes = new AsyncLocalStorage<Scope>();

/**
 * Runs one request with its bindings in reach of server code. A Worker may
 * not reuse a socket across requests, so each request opens its own database
 * connection on first use, and it is closed once the response is sent.
 */
export async function inRequest<T>(
  env: HubEnv,
  ctx: ExecutionContext,
  request: Request,
  run: () => Promise<T>
): Promise<T> {
  const scope: Scope = { env, ctx, request };
  try {
    return await scopes.run(scope, run);
  } finally {
    const sql = scope.sql;
    if (sql !== undefined) ctx.waitUntil(sql.end({ timeout: 5 }));
  }
}

function scope(): Scope {
  const current = scopes.getStore();
  if (current === undefined) {
    throw new Error('server code ran outside a request');
  }
  return current;
}

/** The Worker's bindings for the current request. */
export function hubEnv(): HubEnv {
  return scope().env;
}

/** The incoming request being served. */
export function currentRequest(): Request {
  return scope().request;
}

/** The product database, through the Hyperdrive binding. */
export function db(): Db {
  const current = scope();
  if (current.db === undefined) {
    // Hyperdrive pools the real connections, so a handful per request is
    // enough. It also caches no type information, hence fetch_types off.
    current.sql = postgres(current.env.DB.connectionString, {
      max: 5,
      fetch_types: false,
    });
    current.db = drizzle(current.sql, { schema });
  }
  return current.db;
}
