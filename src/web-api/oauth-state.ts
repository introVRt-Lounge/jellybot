export type OAuthPending = {
  expiresAt: number;
  returnPath: string;
};

export class OAuthStateStore {
  private readonly states = new Map<string, OAuthPending>();

  constructor(private readonly maxEntries = 500) {}

  put(state: string, returnPath: string, ttlMs = 10 * 60_000, now = Date.now()): void {
    this.reapExpired(now);
    if (this.states.size >= this.maxEntries) {
      // Drop the oldest entry to keep abandoned logins from growing forever.
      const oldest = this.states.keys().next().value;
      if (oldest) this.states.delete(oldest);
    }
    this.states.set(state, { expiresAt: now + ttlMs, returnPath });
  }

  take(state: string, now = Date.now()): OAuthPending | null {
    this.reapExpired(now);
    const pending = this.states.get(state);
    this.states.delete(state);
    if (!pending) return null;
    if (pending.expiresAt <= now) return null;
    return pending;
  }

  reapExpired(now = Date.now()): number {
    let removed = 0;
    for (const [key, pending] of this.states) {
      if (pending.expiresAt <= now) {
        this.states.delete(key);
        removed += 1;
      }
    }
    return removed;
  }
}
