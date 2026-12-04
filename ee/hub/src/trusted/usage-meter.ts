import { DurableObject } from 'cloudflare:workers';

import type { HubEnv } from '../env';
import { WINDOW_DAYS } from '../server/limits';

// What the hub transfers, counted at the Worker (ADR 0009). One object per
// organization, named `org|<tenant ID>`, and one per user, named
// `user|<user ID>`, so every isolate and location counts in one place and a
// request never queues behind a migration step in the tenant object.

/** The kinds of request a meter counts apart. */
export type RouteGroup = 'read' | 'raw' | 'migrate' | 'machine' | 'manage';

/**
 * One finished request. `who` is the payer: in an organization's meter
 * `user:<id>`, `public`, `other` or `none`; in a user's meter
 * `org:<tenant ID>`. `key` is a linked key's DID, or `web` for a browser.
 */
export interface TransferEntry {
  who: string;
  key: string;
  group: RouteGroup;
  received: number;
  sent: number;
}

/** Whether a payer may transfer more, and when they may again if not. */
export interface TransferDecision {
  allowed: boolean;
  used: number;
  // Seconds until the first 00:00 UTC after which the days still in the
  // window sum to under the limit. Null when allowed.
  retryAfter: number | null;
}

/** The window as the usage pages show it. */
export interface TransferReport {
  // When the meter counted its first request, at the start of that UTC day,
  // in milliseconds. Null before any.
  since: number | null;
  // The bytes the limit is checked against: everything but public reads
  // and requests that failed authentication.
  used: number;
  // The part of `used` that leaves the window at the next 00:00 UTC.
  backAtMidnight: number;
  secondsToMidnight: number;
  rows: (TransferEntry & { requests: number })[];
}

const DAY_MS = 86_400_000;
// Payers whose bytes are counted but charged to no limit.
const UNCHARGED = "('public', 'none')";

// Its methods are synchronous: SQLite storage answers at once, and a stub
// returns every method's result as a promise anyway.
export class UsageMeter extends DurableObject<HubEnv> {
  // Added to the clock by the /__test/ clock hook, and kept in storage so
  // it survives an eviction. Always 0 otherwise.
  #clockOffset: number;

  constructor(ctx: DurableObjectState, env: HubEnv) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec(
      'CREATE TABLE IF NOT EXISTS transfer (day INTEGER NOT NULL, who TEXT NOT NULL, key TEXT NOT NULL, grp TEXT NOT NULL, received INTEGER NOT NULL, sent INTEGER NOT NULL, requests INTEGER NOT NULL, PRIMARY KEY (day, who, key, grp)) WITHOUT ROWID'
    );
    sql.exec(
      'CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL) WITHOUT ROWID'
    );
    this.#clockOffset = this.#meta('clock') ?? 0;
  }

  /**
   * Whether the window's bytes are under `limit`. Public reads and requests
   * that failed authentication are counted but charged to nobody, so they
   * are left out.
   */
  check(limit: number): TransferDecision {
    const today = this.#today();
    const days = this.ctx.storage.sql
      .exec<{ day: number; bytes: number }>(
        `SELECT day, SUM(received + sent) AS bytes FROM transfer WHERE day > ? AND who NOT IN ${UNCHARGED} GROUP BY day`,
        today - WINDOW_DAYS
      )
      .toArray();
    const used = days.reduce((sum, d) => sum + d.bytes, 0);
    if (used < limit) return { allowed: true, used, retryAfter: null };
    // Each midnight drops the oldest day still in the window. Count the
    // midnights until what is left is under the limit; after the whole
    // window has left, nothing is.
    let left = used;
    let nights = 0;
    for (
      let leaving = today - WINDOW_DAYS + 1;
      left >= limit && leaving <= today;
      leaving++
    ) {
      left -= days.find((d) => d.day === leaving)?.bytes ?? 0;
      nights++;
    }
    return {
      allowed: false,
      used,
      retryAfter: this.#secondsToMidnight() + (nights - 1) * 86_400,
    };
  }

  /** Adds one finished request to today's row for its payer, key and group. */
  add(entry: TransferEntry): void {
    const { who, key, group, received, sent } = entry;
    if (
      typeof who !== 'string' ||
      typeof key !== 'string' ||
      typeof group !== 'string' ||
      !isCount(received) ||
      !isCount(sent)
    ) {
      throw new Error('a transfer entry needs who, key, group and byte counts');
    }
    const today = this.#today();
    const sql = this.ctx.storage.sql;
    sql.exec(
      'INSERT INTO transfer (day, who, key, grp, received, sent, requests) VALUES (?, ?, ?, ?, ?, ?, 1) ON CONFLICT (day, who, key, grp) DO UPDATE SET received = received + excluded.received, sent = sent + excluded.sent, requests = requests + 1',
      today,
      who,
      key,
      group,
      received,
      sent
    );
    sql.exec(
      "INSERT OR IGNORE INTO meta (k, v) VALUES ('since', ?)",
      today * DAY_MS
    );
  }

  /**
   * The window summed per payer, key and group, with what the limit is
   * checked against and what of it leaves at the next midnight.
   */
  report(): TransferReport {
    const today = this.#today();
    const sql = this.ctx.storage.sql;
    const rows = sql
      .exec<{
        who: string;
        key: string;
        grp: string;
        received: number;
        sent: number;
        requests: number;
      }>(
        'SELECT who, key, grp, SUM(received) AS received, SUM(sent) AS sent, SUM(requests) AS requests FROM transfer WHERE day > ? GROUP BY who, key, grp ORDER BY who, key, grp',
        today - WINDOW_DAYS
      )
      .toArray()
      .map((r) => ({
        who: r.who,
        key: r.key,
        group: r.grp as RouteGroup,
        received: r.received,
        sent: r.sent,
        requests: r.requests,
      }));
    const used = rows
      .filter((r) => r.who !== 'public' && r.who !== 'none')
      .reduce((sum, r) => sum + r.received + r.sent, 0);
    const [leaving] = sql
      .exec<{ bytes: number | null }>(
        `SELECT SUM(received + sent) AS bytes FROM transfer WHERE day = ? AND who NOT IN ${UNCHARGED}`,
        today - WINDOW_DAYS + 1
      )
      .toArray();
    return {
      since: this.#meta('since'),
      used,
      backAtMidnight: leaving?.bytes ?? 0,
      secondsToMidnight: this.#secondsToMidnight(),
      rows,
    };
  }

  // Test hook: moves this meter's clock by `offsetMs` from the real one,
  // for the window's day arithmetic. Kept in storage.
  testClock(offsetMs: number): void {
    this.#clockOffset = offsetMs;
    this.ctx.storage.sql.exec(
      "INSERT INTO meta (k, v) VALUES ('clock', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v",
      offsetMs
    );
  }

  // Test hook: throws the object away. The next call builds a new instance
  // from storage, as after Cloudflare evicts an idle object.
  testEvict(): void {
    this.ctx.abort('evicted by a test');
  }

  #now(): number {
    return Date.now() + this.#clockOffset;
  }

  // Today as a whole number of UTC days since 1970.
  #today(): number {
    return Math.floor(this.#now() / DAY_MS);
  }

  #secondsToMidnight(): number {
    return Math.ceil(((this.#today() + 1) * DAY_MS - this.#now()) / 1000);
  }

  #meta(k: string): number | null {
    const [row] = this.ctx.storage.sql
      .exec<{ v: number }>('SELECT v FROM meta WHERE k = ?', k)
      .toArray();
    return row?.v ?? null;
  }
}

function isCount(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}
