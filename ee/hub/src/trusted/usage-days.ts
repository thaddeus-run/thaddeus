import postgres from 'postgres';

import type { HubEnv } from '../env';

// The daily copy of the usage counts in Postgres (spec section 8). The
// tenant object's alarm writes each scope's stored bytes under today's
// date, and an organization meter's alarm writes yesterday's transfer per
// payer. Nothing in the hub reads these rows; they are for queries across
// organizations and over time. Both tables reference `organization`, so an
// object whose organization has no row writes nothing.

/** How many days of daily rows an organization keeps. */
export const KEEP_DAYS = 400;

const DAY_MS = 86_400_000;

/** One scope's storage, as `DurableBackend.usage()` lists it. */
export interface StorageDayRow {
  readonly scope: string;
  readonly bytes: number;
  readonly records: number;
}

/** One payer's transfer over a day. */
export interface TransferDayRow {
  readonly who: string;
  readonly received: number;
  readonly sent: number;
  readonly requests: number;
}

/**
 * When an object's next daily run is due: the next 00:00 UTC after `now`
 * plus up to an hour that depends on the object's name, so the objects do
 * not all open a database connection in the same second. Hyperdrive has
 * five.
 */
export function nextRun(name: string, now: number): number {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const midnight = (Math.floor(now / DAY_MS) + 1) * DAY_MS;
  return midnight + (hash % 3600) * 1000;
}

/** A UTC day number (days since 1970) as Postgres takes a date. */
export function dateOf(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

/**
 * Runs one alarm's statements on one Postgres connection through the
 * Hyperdrive binding, and closes it.
 */
export async function withDatabase<T>(
  env: HubEnv,
  work: (sql: postgres.Sql) => Promise<T>
): Promise<T> {
  const sql = postgres(env.DB.connectionString, {
    max: 1,
    fetch_types: false,
  });
  try {
    return await work(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/** Whether Postgres has an organization with this tenant ID. */
export async function organizationExists(
  sql: postgres.Sql,
  orgId: string
): Promise<boolean> {
  const rows = await sql`select 1 from organization where id = ${orgId}`;
  return rows.length > 0;
}

/**
 * Writes an organization's storage per scope for `day`, in place of any
 * rows that day already has, so a second run the same day leaves one row
 * per scope it counts now.
 */
export async function writeStorageDay(
  sql: postgres.Sql,
  orgId: string,
  day: string,
  scopes: readonly StorageDayRow[]
): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`delete from usage_storage_day where org = ${orgId} and day = ${day}`;
    if (scopes.length === 0) return;
    await tx`insert into usage_storage_day ${tx(
      scopes.map((s) => ({
        org: orgId,
        day,
        scope: s.scope,
        bytes: s.bytes,
        records: s.records,
      }))
    )}`;
  });
}

/**
 * Writes an organization's transfer per payer for `day`, in place of any
 * rows that day already has.
 */
export async function writeTransferDay(
  sql: postgres.Sql,
  orgId: string,
  day: string,
  rows: readonly TransferDayRow[]
): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`delete from usage_transfer_day where org = ${orgId} and day = ${day}`;
    if (rows.length === 0) return;
    await tx`insert into usage_transfer_day ${tx(
      rows.map((r) => ({
        org: orgId,
        day,
        who: r.who,
        received: r.received,
        sent: r.sent,
        requests: r.requests,
      }))
    )}`;
  });
}

/**
 * Deletes an organization's daily rows of both tables older than KEEP_DAYS
 * before `today`, a UTC day number.
 */
export async function pruneDays(
  sql: postgres.Sql,
  orgId: string,
  today: number
): Promise<void> {
  const oldest = dateOf(today - KEEP_DAYS);
  await sql`delete from usage_storage_day where org = ${orgId} and day < ${oldest}`;
  await sql`delete from usage_transfer_day where org = ${orgId} and day < ${oldest}`;
}
