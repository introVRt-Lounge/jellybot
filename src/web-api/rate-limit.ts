export type RateLimitResult = { ok: true } | { ok: false; retryAfterSeconds: number };

export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly maxHits: number,
    private readonly windowMs: number,
  ) {}

  check(key: string, now = Date.now()): RateLimitResult {
    const cutoff = now - this.windowMs;
    const prior = (this.hits.get(key) ?? []).filter((ts) => ts > cutoff);
    if (prior.length >= this.maxHits) {
      this.hits.set(key, prior);
      const oldest = prior[0] ?? now;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
      return { ok: false, retryAfterSeconds };
    }
    prior.push(now);
    this.hits.set(key, prior);
    return { ok: true };
  }
}
