export type OAuthPending = {
  expiresAt: number;
  returnPath: string;
};

export class OAuthStateStore {
  private readonly states = new Map<string, OAuthPending>();

  put(state: string, returnPath: string, ttlMs = 10 * 60_000, now = Date.now()): void {
    this.states.set(state, { expiresAt: now + ttlMs, returnPath });
  }

  take(state: string, now = Date.now()): OAuthPending | null {
    const pending = this.states.get(state);
    this.states.delete(state);
    if (!pending) return null;
    if (pending.expiresAt <= now) return null;
    return pending;
  }
}
