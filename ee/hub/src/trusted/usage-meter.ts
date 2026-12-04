import { DurableObject } from 'cloudflare:workers';

import type { HubEnv } from '../env';
import { WINDOW_DAYS } from '../server/limits';
import {
  dateOf,
  nextRun,
  organizationExists,
  pruneDays,
  withDatabase,
  writeTransferDay,
} from './usage-days';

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
  // Whether this instance has seen the daily alarm armed.
  #armed = false;

  constructor(ctx: DurableObjectState, env: HubEnv) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec(
      'CREATE TABLE IF NOT EXISTS transfer (day INTEGER NOT NULL, who TEXT NOT NULL, key TEXT NOT NULL, grp TEXT NOT NULL, received INTEGER NOT NULL, sent INTEGER NOT NULL, requests INTEGER NOT NULL, PRIMARY KEY (day, who, key, grp)) WITHOUT ROWID'
    );
    sql.exec(
      'CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL) WITHOUT ROWID'
    );
    this.#openTotals();
    this.#clockOffset = this.#meta('clock') ?? 0;
  }

  // `charged` holds one row per day: the bytes received and sent that day
  // by every payer but `public` and `none`, which is what a limit counts.
  // add keeps it in step with `transfer`, so check reads at most 30 rows
  // however many payers, keys and groups a day holds. A meter made before
  // the table has rows and no totals; the table is filled from those rows
  // when it is created, in the same transaction, so it never counts less.
  #openTotals(): void {
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      const exists =
        sql
          .exec(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'charged'"
          )
          .toArray().length > 0;
      if (exists) return;
      sql.exec(
        'CREATE TABLE charged (day INTEGER PRIMARY KEY, bytes INTEGER NOT NULL) WITHOUT ROWID'
      );
      sql.exec(
        `INSERT INTO charged (day, bytes) SELECT day, SUM(received + sent) FROM transfer WHERE who NOT IN ${UNCHARGED} GROUP BY day`
      );
    });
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
        'SELECT day, bytes FROM charged WHERE day > ?',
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

  /**
   * Adds one finished request to today's row for its payer, key and group,
   * and arms the daily alarm if none is set.
   */
  async add(entry: TransferEntry): Promise<void> {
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
    // The row, the day's total and `since` change in one transaction.
    this.ctx.storage.transactionSync(() => {
      sql.exec(
        'INSERT INTO transfer (day, who, key, grp, received, sent, requests) VALUES (?, ?, ?, ?, ?, ?, 1) ON CONFLICT (day, who, key, grp) DO UPDATE SET received = received + excluded.received, sent = sent + excluded.sent, requests = requests + 1',
        today,
        who,
        key,
        group,
        received,
        sent
      );
      if (who !== 'public' && who !== 'none') {
        sql.exec(
          'INSERT INTO charged (day, bytes) VALUES (?, ?) ON CONFLICT (day) DO UPDATE SET bytes = bytes + excluded.bytes',
          today,
          received + sent
        );
      }
      sql.exec(
        "INSERT OR IGNORE INTO meta (k, v) VALUES ('since', ?)",
        today * DAY_MS
      );
    });
    // Armed from a call that has the object's name, so the alarm has it.
    const name = this.ctx.id.name;
    if (!this.#armed && name !== undefined) {
      if ((await this.ctx.storage.getAlarm()) === null) {
        await this.ctx.storage.setAlarm(nextRun(name, Date.now()));
      }
      this.#armed = true;
    }
  }

  /**
   * Once a day: deletes the days that left the window and, for an
   * organization's meter, copies yesterday's transfer per payer to
   * Postgres. Arms the next run, in the hour after the next 00:00 UTC.
   */
  override async alarm(): Promise<void> {
    // Without its name the meter cannot tell whose it is, and an alarm
    // armed from here would have no name either; its next add arms one.
    const name = this.ctx.id.name;
    if (name === undefined) return;
    const today = this.#today();
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      sql.exec('DELETE FROM transfer WHERE day <= ?', today - WINDOW_DAYS);
      sql.exec('DELETE FROM charged WHERE day <= ?', today - WINDOW_DAYS);
    });
    if (name.startsWith('org|')) await this.#copyYesterday(name.slice(4));
    await this.ctx.storage.setAlarm(nextRun(name, Date.now()));
  }

  // Yesterday's transfer per payer into Postgres, on one connection, when
  // there was any. An organization with no row writes nothing. A failure
  // is logged, not thrown, so Cloudflare does not retry the alarm over and
  // over; that day's rows are then missing.
  async #copyYesterday(orgId: string): Promise<void> {
    const today = this.#today();
    const rows = this.ctx.storage.sql
      .exec<{ who: string; received: number; sent: number; requests: number }>(
        'SELECT who, SUM(received) AS received, SUM(sent) AS sent, SUM(requests) AS requests FROM transfer WHERE day = ? GROUP BY who ORDER BY who',
        today - 1
      )
      .toArray();
    if (rows.length === 0) return;
    try {
      await withDatabase(this.env, async (sql) => {
        if (!(await organizationExists(sql, orgId))) return;
        await writeTransferDay(sql, orgId, dateOf(today - 1), rows);
        await pruneDays(sql, orgId, today);
      });
    } catch (error) {
      console.error(`the daily transfer copy of ${orgId} failed`, error);
    }
  }

  // Test hook: runs the alarm now, as Cloudflare would, and answers when
  // the next one is armed.
  async testAlarm(): Promise<{ next: number | null }> {
    await this.alarm();
    return { next: await this.ctx.storage.getAlarm() };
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
    const [counted] = sql
      .exec<{ bytes: number | null }>(
        'SELECT SUM(bytes) AS bytes FROM charged WHERE day > ?',
        today - WINDOW_DAYS
      )
      .toArray();
    const used = counted?.bytes ?? 0;
    const [leaving] = sql
      .exec<{ bytes: number | null }>(
        'SELECT bytes FROM charged WHERE day = ?',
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

  // Test hook: drops the daily totals, as a meter made before them has
  // none, and throws the object away, so the next call opens it again and
  // rebuilds them from its rows. The `forgot` marker is written in the
  // same transaction as the drop, so a test can see the drop happened.
  async testForgetTotals(): Promise<void> {
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      sql.exec('DROP TABLE charged');
      sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('forgot', 1)");
    });
    await this.ctx.storage.sync();
    this.ctx.abort('forgot its daily totals in a test');
  }

  /**
   * Test hook: everything this object stores, as text, so a test can check
   * what a meter holds. One line per row of every table it can read, as
   * `<table> <row as JSON>`, and one per key of its key-value storage. The
   * tables workerd keeps for itself (`_cf_` and `sqlite_`) cannot be read
   * from here; the key-value storage is the one of them that holds data.
   */
  async testDump(): Promise<string[]> {
    const sql = this.ctx.storage.sql;
    const tables = sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%' ORDER BY name"
      )
      .toArray();
    const lines: string[] = [];
    for (const { name } of tables) {
      for (const row of sql.exec(`SELECT * FROM "${name}"`).toArray()) {
        lines.push(`${name} ${JSON.stringify(row)}`);
      }
    }
    for (const [key, value] of await this.ctx.storage.list()) {
      lines.push(`kv ${key} ${JSON.stringify(value)}`);
    }
    return lines;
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
