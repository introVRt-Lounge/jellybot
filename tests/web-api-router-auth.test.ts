import { describe, expect, test } from "bun:test";
import { createWebApiRouter } from "../src/web-api/router.ts";
import type { WebApiRouterConfig } from "../src/web-api/router.ts";

function baseConfig(overrides: Partial<WebApiRouterConfig> = {}): WebApiRouterConfig {
  return {
    webApiEnabled: true,
    webApiCorsOrigins: ["https://jellybot.introvrtlounge.com"],
    webApiPreviewTtlMs: 60_000,
    webApiMaxPreviewMb: 9,
    webApiRateLimitSuggestPerMinute: 60,
    webApiRateLimitPreviewPerHour: 10,
    webApiDmcaRateLimitWindowMs: 900_000,
    webApiDmcaRateLimitMax: 5,
    webApiSiteOrigin: "https://jellybot.introvrtlounge.com",
    webApiOAuthRedirectUri: "https://api.jellybot.introvrtlounge.com/api/v1/auth/callback",
    webApiCookieDomain: ".introvrtlounge.com",
    webApiGuildId: "guild-1",
    discordClientId: "client",
    discordClientSecret: "secret",
    discordGuildId: "guild-command",
    subtitleDbPath: "/tmp/nope.db",
    clipTempDir: "/tmp/clips",
    maxClipSeconds: 180,
    maxClipMb: 9,
    audioLanguages: "eng",
    subtitleLanguages: "eng",
    subtitleDefaultClipSeconds: 15,
    subtitleQuotePaddingSeconds: 2,
    ...overrides,
  };
}

describe("web API auth routes", () => {
  test("returns null when web API disabled", async () => {
    const handle = createWebApiRouter({
      config: baseConfig({ webApiEnabled: false }),
      jellyfin: {} as never,
    });
    const response = await handle(new Request("https://api.example/api/v1/auth/me"));
    expect(response).toBeNull();
  });

  test("login redirects to Discord when configured", async () => {
    const handle = createWebApiRouter({
      config: baseConfig(),
      jellyfin: {} as never,
    });
    const response = await handle(new Request("https://api.example/api/v1/auth/login"));
    expect(response).not.toBeNull();
    expect(response!.status).toBe(302);
    const location = response!.headers.get("location") ?? "";
    expect(location).toContain("https://discord.com/api/oauth2/authorize");
    expect(location).toContain("client_id=client");
    expect(location).toContain("guilds.members.read");
  });

  test("login uses webApiGuildId and does not require discordGuildId alone", async () => {
    const handle = createWebApiRouter({
      config: baseConfig({ discordGuildId: undefined, webApiGuildId: "lounge" }),
      jellyfin: {} as never,
    });
    const response = await handle(new Request("https://api.example/api/v1/auth/login"));
    expect(response!.status).toBe(302);
  });

  test("login 503 when no membership guild configured", async () => {
    const handle = createWebApiRouter({
      config: baseConfig({ discordGuildId: undefined, webApiGuildId: undefined }),
      jellyfin: {} as never,
    });
    const response = await handle(new Request("https://api.example/api/v1/auth/login"));
    expect(response!.status).toBe(503);
  });

  test("me requires a session cookie", async () => {
    const handle = createWebApiRouter({
      config: baseConfig(),
      jellyfin: {} as never,
    });
    const response = await handle(new Request("https://api.example/api/v1/auth/me"));
    expect(response!.status).toBe(401);
  });
});
