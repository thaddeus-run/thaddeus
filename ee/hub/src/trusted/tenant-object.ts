import { DurableObject } from 'cloudflare:workers';

import type { HubEnv } from '../env';

// One trusted-service tenant. Cloudflare runs exactly one instance of this
// object per name at a time, which the authority's in-memory per-tenant lock
// requires, and keeps its SQLite storage across restarts.
export class TenantObject extends DurableObject<HubEnv> {
  // Test hook: stores one value. Replaced by the trusted service in task 4.
  async testPut(key: string, value: string): Promise<void> {
    this.ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS probe (k TEXT PRIMARY KEY, v TEXT)'
    );
    this.ctx.storage.sql.exec(
      'INSERT OR REPLACE INTO probe (k, v) VALUES (?, ?)',
      key,
      value
    );
  }

  async testGet(key: string): Promise<string | null> {
    this.ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS probe (k TEXT PRIMARY KEY, v TEXT)'
    );
    const row = this.ctx.storage.sql
      .exec<{ v: string }>('SELECT v FROM probe WHERE k = ?', key)
      .toArray()[0];
    return row?.v ?? null;
  }
}
