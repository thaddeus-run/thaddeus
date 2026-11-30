import postgres from 'postgres';

import type { Dev } from './dev';

// Moves time for one web session by moving its row instead of the clock:
// `elapsed` ms since sign-in, and `idle` ms since its last request.
export async function ageSession(
  dev: Dev,
  sessionId: string,
  { elapsed, idle }: { elapsed: number; idle: number }
): Promise<void> {
  const sql = postgres(dev.postgres.url, { max: 1 });
  try {
    await sql`update session set
      created_at = now() - ${elapsed} * interval '1 millisecond',
      expires_at = now() - ${elapsed} * interval '1 millisecond' + interval '8 hours',
      last_seen_at = now() - ${idle} * interval '1 millisecond'
      where id = ${sessionId}`;
  } finally {
    await sql.end();
  }
}

/** Whether the session row still exists. */
export async function sessionRowExists(
  dev: Dev,
  sessionId: string
): Promise<boolean> {
  const sql = postgres(dev.postgres.url, { max: 1 });
  try {
    const rows = await sql`select 1 from session where id = ${sessionId}`;
    return rows.length > 0;
  } finally {
    await sql.end();
  }
}

export const MINUTE = 60 * 1000;
export const HOUR = 60 * MINUTE;
