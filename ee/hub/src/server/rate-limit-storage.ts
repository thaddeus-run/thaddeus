import type { HubEnv } from '../env';
import type { RateDecision, RateRule } from '../trusted/rate-limiter';

// Better Auth's `rateLimit.customStorage`: each key goes to its own
// RateLimiter object, so the count is the same in every isolate and
// location. If the object cannot be reached the error is logged and thrown,
// so the request fails rather than falling back to a per-isolate count.
export function sharedRateLimitStorage(env: HubEnv): {
  consume(key: string, rule: RateRule): Promise<RateDecision>;
} {
  return {
    async consume(key, rule) {
      try {
        return await env.RATE_LIMITER.getByName(key).consume(rule);
      } catch (error) {
        console.error('the sign-in limiter could not be reached', error);
        throw error;
      }
    },
  };
}
