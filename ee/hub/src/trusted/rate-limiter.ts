import { DurableObject } from 'cloudflare:workers';

import type { HubEnv } from '../env';

// What Better Auth passes for one request: a window in seconds and the most
// requests allowed in it.
export interface RateRule {
  readonly window: number;
  readonly max: number;
}

export interface RateDecision {
  readonly allowed: boolean;
  readonly retryAfter: number | null;
}

interface Counter {
  readonly count: number;
  readonly lastRequest: number;
}

interface Window {
  readonly count: number;
  readonly start: number;
}

// One object per rate-limit key (address and path), so every isolate and
// location counts against the same place. The count lives in storage, so an
// evicted object does not forget it.
export class RateLimiter extends DurableObject<HubEnv> {
  // Counts one request and decides like Better Auth's `decideConsume`: the
  // window runs from the last allowed request, and a request is refused once
  // `max` are counted. A refused request does not move the window.
  async consume(rule: RateRule): Promise<RateDecision> {
    const now = Date.now();
    const data = await this.ctx.storage.get<Counter>('counter');
    if (data === undefined || now - data.lastRequest >= rule.window * 1000) {
      await this.ctx.storage.put<Counter>('counter', {
        count: 1,
        lastRequest: now,
      });
      return { allowed: true, retryAfter: null };
    }
    if (data.count >= rule.max) {
      return {
        allowed: false,
        retryAfter: Math.ceil(
          (data.lastRequest + rule.window * 1000 - now) / 1000
        ),
      };
    }
    await this.ctx.storage.put<Counter>('counter', {
      count: data.count + 1,
      lastRequest: now,
    });
    return { allowed: true, retryAfter: null };
  }

  // Counts one request in a fixed window: the window opens at its first
  // request and closes `window` seconds later, however many requests came.
  // Reads of public repositories use this. `consume` would never reset for
  // a reader who keeps asking less than `window` seconds apart.
  async count(rule: RateRule): Promise<RateDecision> {
    const now = Date.now();
    const data = await this.ctx.storage.get<Window>('window');
    if (data === undefined || now - data.start >= rule.window * 1000) {
      await this.ctx.storage.put<Window>('window', { count: 1, start: now });
      return { allowed: true, retryAfter: null };
    }
    if (data.count >= rule.max) {
      return {
        allowed: false,
        retryAfter: Math.ceil((data.start + rule.window * 1000 - now) / 1000),
      };
    }
    await this.ctx.storage.put<Window>('window', {
      count: data.count + 1,
      start: data.start,
    });
    return { allowed: true, retryAfter: null };
  }

  // Test hook: forgets every count, so the next request opens a new window.
  async testReset(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }

  // Test hook: throws the object away. The next call builds a new instance
  // from storage, as after Cloudflare evicts an idle object.
  async testEvict(): Promise<void> {
    this.ctx.abort('evicted by a test');
  }
}
