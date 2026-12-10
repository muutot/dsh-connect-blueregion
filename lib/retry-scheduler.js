// retry-scheduler.js - bounded-backoff-to-fixed background retry for rare rebuild tasks.
export const ANCHOR_RETRY_DELAYS = [3_000, 9_000, 30_000, 2 * 60_000, 10 * 60_000];

export function retryDelay(attempt, delays = ANCHOR_RETRY_DELAYS) {
  if (!delays.length) return 0;
  const index = Math.min(Math.max(0, attempt), delays.length - 1);
  return delays[index];
}

export class RetryScheduler {
  constructor({ delays = ANCHOR_RETRY_DELAYS, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), logger } = {}) {
    this.delays = delays;
    this.sleep = sleep;
    this.logger = logger;
    this.pending = new Map();
  }

  request(key, task) {
    if (this.pending.has(key)) return this.pending.get(key);
    let attempt = 0;
    const promise = (async () => {
      for (;;) {
        try {
          const value = await task({ attempt });
          this.pending.delete(key);
          return value;
        } catch (err) {
          const delay = retryDelay(attempt, this.delays);
          attempt += 1;
          this.logger?.warn?.(`[blueregion] retry ${key} failed, next in ${delay}ms: ${err?.message || err}`);
          await this.sleep(delay);
        }
      }
    })().catch((err) => {
      this.pending.delete(key);
      throw err;
    });
    this.pending.set(key, promise);
    return promise;
  }
}
