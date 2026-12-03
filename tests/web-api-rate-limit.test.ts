import { describe, expect, test } from "bun:test";
import { SlidingWindowRateLimiter } from "../src/web-api/rate-limit.ts";

describe("SlidingWindowRateLimiter", () => {
  test("allows up to maxHits then blocks", () => {
    const limiter = new SlidingWindowRateLimiter(2, 60_000);
    expect(limiter.check("u1", 1000).ok).toBe(true);
    expect(limiter.check("u1", 1001).ok).toBe(true);
    const blocked = limiter.check("u1", 1002);
    expect(blocked.ok).toBe(false);
    if (blocked.ok) throw new Error("expected block");
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
  });

  test("isolates keys", () => {
    const limiter = new SlidingWindowRateLimiter(1, 60_000);
    expect(limiter.check("a", 1).ok).toBe(true);
    expect(limiter.check("b", 1).ok).toBe(true);
  });
});
