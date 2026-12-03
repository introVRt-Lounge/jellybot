import { randomBytes } from "node:crypto";
import type { DiscordGuildMember } from "./discord-oauth.ts";

export type WebSession = {
  id: string;
  member: DiscordGuildMember;
  createdAt: number;
  expiresAt: number;
};

export class WebSessionStore {
  private readonly sessions = new Map<string, WebSession>();

  constructor(private readonly ttlMs: number) {}

  create(member: DiscordGuildMember, now = Date.now()): WebSession {
    const id = randomBytes(24).toString("base64url");
    const session: WebSession = {
      id,
      member,
      createdAt: now,
      expiresAt: now + this.ttlMs,
    };
    this.sessions.set(id, session);
    return session;
  }

  get(id: string, now = Date.now()): WebSession | null {
    const session = this.sessions.get(id);
    if (!session) return null;
    if (session.expiresAt <= now) {
      this.sessions.delete(id);
      return null;
    }
    return session;
  }

  delete(id: string): void {
    this.sessions.delete(id);
  }
}

export const SESSION_COOKIE = "jellybot_web_session";
export const OAUTH_STATE_COOKIE = "jellybot_oauth_state";

export function parseSessionCookie(cookieHeader: string | null): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const [rawName, ...rest] = part.trim().split("=");
    if (rawName === SESSION_COOKIE) {
      const value = rest.join("=").trim();
      return value || null;
    }
  }
  return null;
}

export function buildSessionCookie(
  sessionId: string,
  maxAgeSeconds: number,
  cookieDomain?: string,
): string {
  const domain = cookieDomain ? `; Domain=${cookieDomain}` : "";
  return `${SESSION_COOKIE}=${sessionId}; Path=/; HttpOnly; Secure; SameSite=Lax${domain}; Max-Age=${maxAgeSeconds}`;
}

export function clearSessionCookie(cookieDomain?: string): string {
  const domain = cookieDomain ? `; Domain=${cookieDomain}` : "";
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax${domain}; Max-Age=0`;
}

export function parseNamedCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const [rawName, ...rest] = part.trim().split("=");
    if (rawName === name) {
      const value = rest.join("=").trim();
      return value || null;
    }
  }
  return null;
}

export function buildOAuthStateCookie(state: string, cookieDomain?: string): string {
  const domain = cookieDomain ? `; Domain=${cookieDomain}` : "";
  return `${OAUTH_STATE_COOKIE}=${state}; Path=/; HttpOnly; Secure; SameSite=Lax${domain}; Max-Age=600`;
}

export function clearOAuthStateCookie(cookieDomain?: string): string {
  const domain = cookieDomain ? `; Domain=${cookieDomain}` : "";
  return `${OAUTH_STATE_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax${domain}; Max-Age=0`;
}
