import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { AppConfig } from "../config.ts";
import type { JellyfinClient } from "../jellyfin.ts";
import { openSubtitleIndexForResolver } from "../services/clip-item-resolver.ts";
import {
  buildClipArtifact,
  renderClip,
  resolveAndValidateClipItem,
} from "../services/clip-service.ts";
import { planQuoteClip } from "../services/quote-request.ts";
import { searchQuotesOffThread } from "../subtitles/search-worker-client.ts";
import { encodeQuoteMatchToken, parseQuoteMatchToken } from "../subtitles/match-token.ts";
import { openSubtitleIndex } from "../subtitles/index-db.ts";
import {
  buildDiscordAuthorizeUrl,
  exchangeDiscordCode,
  fetchCurrentGuildMember,
} from "./discord-oauth.ts";
import { OAuthStateStore } from "./oauth-state.ts";
import { WebPreviewStore } from "./preview-store.ts";
import { SlidingWindowRateLimiter } from "./rate-limit.ts";
import {
  buildOAuthStateCookie,
  buildSessionCookie,
  clearOAuthStateCookie,
  clearSessionCookie,
  parseNamedCookie,
  parseSessionCookie,
  OAUTH_STATE_COOKIE,
  WebSessionStore,
} from "./sessions.ts";

export type WebApiRouterConfig = Pick<
  AppConfig,
  | "webApiEnabled"
  | "webApiCorsOrigins"
  | "webApiPreviewTtlMs"
  | "webApiMaxPreviewMb"
  | "webApiRateLimitSuggestPerMinute"
  | "webApiRateLimitPreviewPerHour"
  | "webApiDmcaRateLimitWindowMs"
  | "webApiDmcaRateLimitMax"
  | "webApiDmcaNtfyTopic"
  | "webApiSiteOrigin"
  | "webApiOAuthRedirectUri"
  | "webApiCookieDomain"
  | "webApiGuildId"
  | "discordClientId"
  | "discordClientSecret"
  | "discordGuildId"
  | "subtitleDbPath"
  | "clipTempDir"
  | "maxClipSeconds"
  | "maxClipMb"
  | "audioLanguages"
  | "subtitleLanguages"
  | "subtitleDefaultClipSeconds"
  | "subtitleQuotePaddingSeconds"
  | "watermarkPath"
  | "ntfyServer"
  | "ntfyUser"
  | "ntfyPassword"
>;

export type WebApiDeps = {
  config: WebApiRouterConfig;
  jellyfin: JellyfinClient;
  sessions?: WebSessionStore;
  previews?: WebPreviewStore;
  suggestLimiter?: SlidingWindowRateLimiter;
  previewLimiter?: SlidingWindowRateLimiter;
  dmcaLimiter?: SlidingWindowRateLimiter;
  oauthStates?: OAuthStateStore;
  fetchImpl?: typeof fetch;
};

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function createWebApiRouter(deps: WebApiDeps) {
  const sessions = deps.sessions ?? new WebSessionStore(SESSION_TTL_MS);
  const previews = deps.previews ?? new WebPreviewStore(deps.config.webApiPreviewTtlMs);
  const suggestLimiter =
    deps.suggestLimiter ??
    new SlidingWindowRateLimiter(deps.config.webApiRateLimitSuggestPerMinute, 60_000);
  const previewLimiter =
    deps.previewLimiter ??
    new SlidingWindowRateLimiter(deps.config.webApiRateLimitPreviewPerHour, 60 * 60_000);
  const dmcaLimiter =
    deps.dmcaLimiter ??
    new SlidingWindowRateLimiter(deps.config.webApiDmcaRateLimitMax, deps.config.webApiDmcaRateLimitWindowMs);
  const oauthStates = deps.oauthStates ?? new OAuthStateStore();
  const fetchImpl = deps.fetchImpl ?? fetch;

  // Periodic sweep so expired preview MP4s do not wait for another download.
  const reapTimer = setInterval(() => {
    void previews.reapExpired();
  }, 60_000);
  reapTimer.unref?.();

  return async function tryHandleWebApi(request: Request): Promise<Response | null> {
    if (!deps.config.webApiEnabled) return null;

    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/v1/")) return null;

    if (request.method === "OPTIONS") {
      return cors(new Response(null, { status: 204 }), request, deps.config);
    }

    try {
      if (url.pathname === "/api/v1/auth/login" && request.method === "GET") {
        return cors(await handleLogin(url, deps.config, oauthStates), request, deps.config);
      }
      if (url.pathname === "/api/v1/auth/callback" && request.method === "GET") {
        return cors(
          await handleCallback(url, request.headers.get("cookie"), deps.config, sessions, oauthStates, fetchImpl),
          request,
          deps.config,
        );
      }
      if (url.pathname === "/api/v1/auth/logout" && request.method === "POST") {
        const sessionId = parseSessionCookie(request.headers.get("cookie"));
        if (sessionId) sessions.delete(sessionId);
        return cors(
          new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "Set-Cookie": clearSessionCookie(deps.config.webApiCookieDomain),
            },
          }),
          request,
          deps.config,
        );
      }
      if (url.pathname === "/api/v1/auth/me" && request.method === "GET") {
        const session = requireSession(request, sessions);
        if (session instanceof Response) return cors(session, request, deps.config);
        return cors(
          Response.json({
            userId: session.member.userId,
            username: session.member.username,
          }),
          request,
          deps.config,
        );
      }
      if (url.pathname === "/api/v1/quotes/suggest" && request.method === "GET") {
        const session = requireSession(request, sessions);
        if (session instanceof Response) return cors(session, request, deps.config);
        const limited = suggestLimiter.check(session.member.userId);
        if (!limited.ok) {
          return cors(rateLimited(limited.retryAfterSeconds), request, deps.config);
        }
        const q = (url.searchParams.get("q") ?? "").trim();
        if (q.length < 2) {
          return cors(Response.json({ results: [] }), request, deps.config);
        }
        // interactive: true — never kill the shared Discord search worker / sync-fallback (#234 P1).
        const results = await searchQuotesOffThread(deps.config.subtitleDbPath, q, 12, undefined, 8_000, {
          interactive: true,
        });
        return cors(
          Response.json({
            results: results.map((row) => ({
              matchToken: encodeQuoteMatchToken({
                itemId: row.itemId,
                startMs: row.startMs,
                endMs: row.endMs,
              }),
              text: row.text,
              title: row.title,
              seriesName: row.seriesName ?? null,
              productionYear: row.productionYear ?? null,
              itemType: row.itemType,
              startMs: row.startMs,
              endMs: row.endMs,
            })),
          }),
          request,
          deps.config,
        );
      }
      if (url.pathname === "/api/v1/quotes/preview" && request.method === "POST") {
        const session = requireSession(request, sessions);
        if (session instanceof Response) return cors(session, request, deps.config);
        const limited = previewLimiter.check(session.member.userId);
        if (!limited.ok) {
          return cors(rateLimited(limited.retryAfterSeconds), request, deps.config);
        }
        const body = (await request.json().catch(() => null)) as {
          matchToken?: string;
          duration?: string;
          padding?: string;
        } | null;
        const token = parseQuoteMatchToken(body?.matchToken ?? "");
        if (!token) {
          return cors(jsonError(400, "Invalid match token"), request, deps.config);
        }
        const index = openSubtitleIndex(deps.config.subtitleDbPath);
        let match;
        try {
          match = index.getCueMatch(token.itemId, token.startMs, token.endMs);
        } finally {
          index.close();
        }
        if (!match) {
          return cors(jsonError(404, "Quote match not found in index"), request, deps.config);
        }
        const planned = planQuoteClip({
          match,
          durationRaw: body?.duration ?? null,
          paddingRaw: body?.padding ?? null,
          maxClipSeconds: Math.min(deps.config.maxClipSeconds, 30),
          defaultClipSeconds: Math.min(deps.config.subtitleDefaultClipSeconds, 15),
          defaultPaddingSeconds: deps.config.subtitleQuotePaddingSeconds,
        });
        if (!planned.ok) {
          return cors(jsonError(400, planned.message), request, deps.config);
        }
        const subtitleIndex = openSubtitleIndexForResolver(deps.config.subtitleDbPath);
        const validated = await resolveAndValidateClipItem({
          jellyfin: deps.jellyfin,
          subtitleIndex,
          plan: planned.plan,
        });
        if (!validated.ok) {
          return cors(jsonError(400, validated.message), request, deps.config);
        }
        const artifact = buildClipArtifact(
          validated.item,
          planned.plan,
          `web-${session.member.userId}-${Date.now()}`,
          deps.config.clipTempDir,
          deps.jellyfin.formatItemLabel.bind(deps.jellyfin),
        );
        const rendered = await renderClip({
          jellyfin: deps.jellyfin,
          item: validated.item,
          plan: planned.plan,
          outputPath: artifact.outputPath,
          maxClipMb: Math.min(deps.config.maxClipMb, deps.config.webApiMaxPreviewMb),
          preferredAudioLanguages: deps.config.audioLanguages,
          burnInSubtitles: false,
          preferredSubtitleLanguages: deps.config.subtitleLanguages,
          tempId: `web-${session.member.userId}`,
          watermarkPath: deps.config.watermarkPath,
        });
        if (!rendered.ok) {
          return cors(jsonError(500, rendered.message), request, deps.config);
        }
        const preview = previews.create({
          ownerUserId: session.member.userId,
          outputPath: artifact.outputPath,
          attachmentName: artifact.attachmentName,
          label: artifact.label,
          quoteText: planned.plan.quoteText,
          cueStartSeconds: planned.plan.cueStartSeconds,
        });
        return cors(
          Response.json({
            previewId: preview.id,
            label: preview.label,
            quoteText: preview.quoteText,
            cueStartSeconds: preview.cueStartSeconds,
            downloadPath: `/api/v1/quotes/preview/${preview.id}`,
          }),
          request,
          deps.config,
        );
      }
      const previewMatch = url.pathname.match(/^\/api\/v1\/quotes\/preview\/([a-f0-9]+)$/);
      if (previewMatch && request.method === "GET") {
        const session = requireSession(request, sessions);
        if (session instanceof Response) return cors(session, request, deps.config);
        const preview = previews.get(previewMatch[1]!);
        if (!preview || preview.ownerUserId !== session.member.userId) {
          return cors(jsonError(404, "Preview not found"), request, deps.config);
        }
        const bytes = await readFile(preview.outputPath);
        return cors(
          new Response(bytes, {
            status: 200,
            headers: {
              "Content-Type": "video/mp4",
              "Content-Disposition": `inline; filename="${preview.attachmentName}"`,
              "Cache-Control": "private, max-age=60",
            },
          }),
          request,
          deps.config,
        );
      }
      if (url.pathname === "/api/v1/dmca/report" && request.method === "POST") {
        const ip = request.headers.get("cf-connecting-ip") ?? request.headers.get("x-forwarded-for") ?? "unknown";
        const limited = dmcaLimiter.check(ip);
        if (!limited.ok) {
          return cors(rateLimited(limited.retryAfterSeconds), request, deps.config);
        }
        const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
        const summary = typeof body?.summary === "string" ? body.summary.trim() : "";
        const contact = typeof body?.contact === "string" ? body.contact.trim() : "";
        if (summary.length < 10 || contact.length < 3) {
          return cors(jsonError(400, "Provide contact and a short summary"), request, deps.config);
        }
        const notified = await notifyDmca(deps.config, { summary, contact, ip });
        if (!notified.ok) {
          return cors(jsonError(502, notified.message), request, deps.config);
        }
        return cors(Response.json({ ok: true }), request, deps.config);
      }

      return cors(jsonError(404, "Not found"), request, deps.config);
    } catch (error) {
      const message = error instanceof Error ? error.message : "internal error";
      console.error(JSON.stringify({ event: "web_api.error", message }));
      return cors(jsonError(500, "Internal error"), request, deps.config);
    }
  };
}

function requireSession(request: Request, sessions: WebSessionStore) {
  const sessionId = parseSessionCookie(request.headers.get("cookie"));
  if (!sessionId) return jsonError(401, "Sign in with Discord first");
  const session = sessions.get(sessionId);
  if (!session) return jsonError(401, "Session expired — sign in again");
  return session;
}

function webApiMembershipGuildId(config: WebApiRouterConfig): string | undefined {
  return config.webApiGuildId?.trim() || config.discordGuildId?.trim() || undefined;
}

async function handleLogin(
  url: URL,
  config: WebApiRouterConfig,
  oauthStates: OAuthStateStore,
): Promise<Response> {
  if (!config.discordClientSecret || !webApiMembershipGuildId(config) || !config.webApiOAuthRedirectUri) {
    return jsonError(503, "Web auth is not configured");
  }
  const state = randomBytes(16).toString("hex");
  const returnTo = url.searchParams.get("return_to") ?? "/app";
  const returnPath = normalizeReturnPath(returnTo, config);
  oauthStates.put(state, returnPath);
  const authorize = buildDiscordAuthorizeUrl({
    clientId: config.discordClientId,
    redirectUri: config.webApiOAuthRedirectUri,
    state,
  });
  return new Response(null, {
    status: 302,
    headers: {
      Location: authorize,
      "Set-Cookie": buildOAuthStateCookie(state, config.webApiCookieDomain),
    },
  });
}

async function handleCallback(
  url: URL,
  cookieHeader: string | null,
  config: WebApiRouterConfig,
  sessions: WebSessionStore,
  oauthStates: OAuthStateStore,
  fetchImpl: typeof fetch,
): Promise<Response> {
  const guildId = webApiMembershipGuildId(config);
  if (!config.discordClientSecret || !guildId || !config.webApiOAuthRedirectUri) {
    return jsonError(503, "Web auth is not configured");
  }
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const browserState = parseNamedCookie(cookieHeader, OAUTH_STATE_COOKIE);
  const pending = state ? oauthStates.take(state) : null;
  if (!code || !pending || !state || !browserState || browserState !== state) {
    return jsonError(400, "Invalid OAuth state");
  }

  const token = await exchangeDiscordCode({
    clientId: config.discordClientId,
    clientSecret: config.discordClientSecret,
    code,
    redirectUri: config.webApiOAuthRedirectUri,
    fetchImpl,
  });
  const member = await fetchCurrentGuildMember({
    accessToken: token.access_token,
    guildId,
    fetchImpl,
  });
  if (!member) {
    const denied = new URL("/app?error=not_a_member", config.webApiSiteOrigin);
    return new Response(null, {
      status: 302,
      headers: {
        Location: denied.toString(),
        "Set-Cookie": clearOAuthStateCookie(config.webApiCookieDomain),
      },
    });
  }
  const session = sessions.create(member);
  const destination = new URL(pending.returnPath || "/app", config.webApiSiteOrigin);
  const headers = new Headers({ Location: destination.toString() });
  headers.append(
    "Set-Cookie",
    buildSessionCookie(session.id, Math.floor(SESSION_TTL_MS / 1000), config.webApiCookieDomain),
  );
  headers.append("Set-Cookie", clearOAuthStateCookie(config.webApiCookieDomain));
  return new Response(null, { status: 302, headers });
}

function isAllowedReturnTo(value: string, config: WebApiRouterConfig): boolean {
  try {
    const resolved = value.startsWith("http://") || value.startsWith("https://")
      ? new URL(value)
      : new URL(value, config.webApiSiteOrigin);
    if (resolved.origin !== config.webApiSiteOrigin) return false;
    // Reject scheme-relative leftovers like //evil after stripping origin.
    if (resolved.pathname.startsWith("//")) return false;
    return true;
  } catch {
    return false;
  }
}

export function normalizeReturnPath(value: string, config: WebApiRouterConfig): string {
  if (!isAllowedReturnTo(value, config)) return "/app";
  const resolved =
    value.startsWith("http://") || value.startsWith("https://")
      ? new URL(value)
      : new URL(value, config.webApiSiteOrigin);
  const path = `${resolved.pathname}${resolved.search}${resolved.hash}` || "/app";
  // Re-validate the path we will store so //host tricks cannot sneak through.
  if (!isAllowedReturnTo(path, config)) return "/app";
  return path;
}

function cors(response: Response, request: Request, config: WebApiRouterConfig): Response {
  const origin = request.headers.get("origin");
  const headers = new Headers(response.headers);
  if (origin && config.webApiCorsOrigins.includes(origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Credentials", "true");
    headers.set("Access-Control-Allow-Headers", "Content-Type");
    headers.set("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    headers.set("Vary", "Origin");
  }
  return new Response(response.body, { status: response.status, headers });
}

function jsonError(status: number, message: string): Response {
  return Response.json({ error: message }, { status });
}

function rateLimited(retryAfterSeconds: number): Response {
  return new Response(JSON.stringify({ error: "Rate limit exceeded", retryAfterSeconds }), {
    status: 429,
    headers: {
      "Content-Type": "application/json",
      "Retry-After": String(retryAfterSeconds),
    },
  });
}

async function notifyDmca(
  config: WebApiRouterConfig,
  report: { summary: string; contact: string; ip: string },
): Promise<{ ok: true } | { ok: false; message: string }> {
  // Always persist a durable log line first so a notify failure does not lose the report.
  console.info(JSON.stringify({ event: "web_api.dmca_report", ...report }));
  if (!config.webApiDmcaNtfyTopic || !config.ntfyServer) {
    return { ok: true };
  }
  const url = `${config.ntfyServer}/${config.webApiDmcaNtfyTopic}`;
  const headers: Record<string, string> = {
    Title: "Jellybot DMCA report",
    Priority: "high",
  };
  if (config.ntfyUser && config.ntfyPassword) {
    headers.Authorization = `Basic ${Buffer.from(`${config.ntfyUser}:${config.ntfyPassword}`).toString("base64")}`;
  }
  try {
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: `${report.contact}\n${report.summary}\nip=${report.ip}`,
    });
    if (!response.ok) {
      console.error(
        JSON.stringify({
          event: "web_api.dmca_notify_failed",
          status: response.status,
        }),
      );
      return { ok: false, message: `Notify failed (${response.status})` };
    }
    return { ok: true };
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "web_api.dmca_notify_failed",
        message: error instanceof Error ? error.message : "unknown",
      }),
    );
    return { ok: false, message: "Notify failed" };
  }
}
