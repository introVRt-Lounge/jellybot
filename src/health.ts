import type { WebhookDispatcher } from "./webhooks/dispatch.ts";
import { tryHandleWebhook, type WebhookRouterConfig } from "./webhooks/router.ts";

export type HealthState = {
  discordReady: boolean;
  /** ISO timestamp of last Discord interaction (slash / autocomplete / component). */
  lastDiscordInteractionAt?: string | null;
  jellyfinUser?: string;
  subtitleIndex?: {
    itemCount: number;
    cueCount: number;
    lastIndexedAt: string | null;
  } | null;
  releaseTag?: string | null;
};

export type StartHealthServerOptions = {
  /** Optional webhook receiver. When undefined, /hooks/* returns 404. */
  webhooks?: {
    config: WebhookRouterConfig;
    dispatcher: WebhookDispatcher;
  };
  /** Discord-guild-gated web try-it API (`/api/v1/*`). */
  webApi?: {
    handle: (request: Request) => Promise<Response | null>;
  };
};

export function startHealthServer(
  port: number,
  appVersion: string,
  getState: () => HealthState,
  options: StartHealthServerOptions = {},
): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    hostname: "0.0.0.0",
    port,
    // Web quote previews can take >10s (Jellyfin + ffmpeg). Bun's default
    // idleTimeout closes the socket while the handler is still rendering.
    idleTimeout: 120,
    async fetch(request, server) {
      const path = new URL(request.url).pathname;
      if (path.startsWith("/api/v1/quotes/preview") && request.method === "POST") {
        // Per-request allowance for long ffmpeg work (seconds).
        server.timeout(request, 180);
      }

      // Webhook routes get first crack so /hooks/radarr etc. don't fall
      // through to the health 404 path.
      if (options.webhooks) {
        const handled = await tryHandleWebhook(
          request,
          options.webhooks.config,
          options.webhooks.dispatcher,
        );
        if (handled) return handled;
      }

      if (options.webApi) {
        const handled = await options.webApi.handle(request);
        if (handled) return handled;
      }

      if (path !== "/healthz" && path !== "/health") {
        return new Response("Not Found", { status: 404 });
      }

      const state = getState();
      const body = {
        status: state.discordReady ? "ok" : "starting",
        service: "jellybot",
        version: state.releaseTag ?? appVersion,
        appVersion,
        releaseTag: state.releaseTag ?? null,
        discord: state.discordReady ? "connected" : "disconnected",
        lastDiscordInteractionAt: state.lastDiscordInteractionAt ?? null,
        jellyfinUser: state.jellyfinUser ?? null,
        subtitleIndex: state.subtitleIndex ?? null,
      };

      return Response.json(body, {
        status: state.discordReady ? 200 : 503,
      });
    },
  });
}
