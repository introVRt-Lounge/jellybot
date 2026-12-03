import "dotenv/config";
import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import { Client, Events, GatewayIntentBits, MessageFlags, REST } from "discord.js";
import {
  handleClipPreviewButton,
  handleClipPreviewModal,
  isClipPreviewButton,
  isClipPreviewModal,
} from "./clip-preview/handlers.ts";
import { clipCommand, handleClipAutocomplete, handleClipCommand } from "./commands/clip.ts";
import {
  featureCommand,
  handleFeatureAutocomplete,
  handleFeatureCommand,
  isFeatureRankSelect,
} from "./commands/feature.ts";
import { handleQuoteAutocomplete, handleQuoteCommand, quoteCommand } from "./commands/quote.ts";
import { handleQuoteRequestModalSubmit } from "./quote-requests/handle-modal.ts";
import {
  handleQuoteRequestMediaTypeSelect,
  isQuoteRequestMediaTypeSelect,
} from "./quote-requests/handle-select.ts";
import { isQuoteRequestModal } from "./quote-requests/modal.ts";
import {
  handleSubcoverageAutocomplete,
  handleSubcoverageCommand,
  subcoverageCommand,
} from "./commands/subcoverage.ts";
import {
  buildSupercutCommand,
  handleSupercutAutocomplete,
  handleSupercutCommand,
} from "./commands/supercut.ts";
import { startQuoteRequestReconcileLoop } from "./quote-requests/reconciler.ts";
import { loadConfig } from "./config.ts";
import {
  createRestCommandRegistry,
  ensureNoStaleGlobalCommands,
  planCommandSync,
} from "./discord/command-sync.ts";
import { autoSyncSlashCommands } from "./discord/command-sync-auto.ts";
import { BotStateStore } from "./release/bot-state.ts";
import { startHealthServer, type HealthState } from "./health.ts";
import { createWebApiRouter } from "./web-api/router.ts";
import { JellyfinClient } from "./jellyfin.ts";
import { startJellyfinConnectionLoop } from "./jellyfin-startup.ts";
import { openSubtitleIndex } from "./subtitles/index-db.ts";
import { searchQuotesOffThread } from "./subtitles/search-worker-client.ts";
import { parsePreferredLanguages } from "./subtitles/track-select.ts";
import { WebhookDispatcher } from "./webhooks/dispatch.ts";
import { createReleaseAnnouncerFromConfig } from "./release/release-announcer.ts";
import { looksLikeReleaseTag } from "./release/semver.ts";
import {
  isBenignAutocompleteError,
  isInteractionAcknowledgedError,
  isUnknownInteractionError,
} from "./autocomplete-guard.ts";
import { handleRankSelect } from "./features/rank-handlers.ts";
import { FeatureStore } from "./features/feature-store.ts";
import { startFeaturePipelineReconcileLoop } from "./features/pipeline-reconcile.ts";

const config = loadConfig();
const jellyfin = new JellyfinClient(
  config.jellyfinUrl,
  config.jellyfinUsername,
  config.jellyfinPassword,
  config.jellyfinMoviesLibraryId,
  config.jellyfinTvLibraryId,
);

const healthState: HealthState = {
  discordReady: false,
  lastDiscordInteractionAt: null,
  jellyfinUser: undefined,
  subtitleIndex: null,
  releaseTag: looksLikeReleaseTag(config.appVersion) ? config.appVersion : null,
};

let subtitleHealthCache: HealthState["subtitleIndex"] = null;
let subtitleHealthCheckedAt = 0;
let subtitleHealthRefreshInFlight = false;
const SUBTITLE_HEALTH_TTL_MS = 60_000;

/**
 * Keep `/healthz` off the Discord event-loop critical path (#182).
 *
 * Docker probes this often. The previous implementation ran a synchronous
 * multi-million-row COUNT on every TTL miss, freezing INTERACTION_CREATE
 * delivery for tens of seconds. We now:
 *  1. Always serve the last good cache immediately (stale-while-revalidate).
 *  2. Kick a background refresh via setImmediate when the TTL expires, so
 *     the health HTTP handler never waits on SQLite.
 */
function refreshSubtitleHealth(force = false): void {
  const now = Date.now();
  const cacheFresh = Boolean(subtitleHealthCache) && now - subtitleHealthCheckedAt < SUBTITLE_HEALTH_TTL_MS;

  if (subtitleHealthCache) {
    healthState.subtitleIndex = subtitleHealthCache;
  }

  if (!force && cacheFresh) {
    return;
  }

  if (subtitleHealthRefreshInFlight) {
    return;
  }

  subtitleHealthRefreshInFlight = true;
  setImmediate(() => {
    try {
      const index = openSubtitleIndex(config.subtitleDbPath);
      try {
        subtitleHealthCache = index.getStats();
        subtitleHealthCheckedAt = Date.now();
        healthState.subtitleIndex = subtitleHealthCache;
      } finally {
        index.close();
      }
    } catch {
      // Keep serving the previous cache if a refresh fails; only clear when
      // we never had one (startup / empty).
      if (!subtitleHealthCache) {
        healthState.subtitleIndex = null;
      }
      subtitleHealthCheckedAt = Date.now();
    } finally {
      subtitleHealthRefreshInFlight = false;
    }
  });
}

const webhookDispatcher = config.webhookSharedSecret
  ? new WebhookDispatcher({
      jellyfin,
      config: {
        subtitleDbPath: config.subtitleDbPath,
        preferredLanguages: parsePreferredLanguages(config.subtitleLanguages),
        debounceMs: config.webhookDebounceMs,
        pollMaxAttempts: config.webhookPollMaxAttempts,
        pollIntervalMs: config.webhookPollIntervalMs,
        postRefreshSettleMs: config.webhookPostRefreshSettleMs,
      },
    })
  : null;

const webApiHandle = config.webApiEnabled
  ? createWebApiRouter({ config, jellyfin })
  : null;

startHealthServer(
  config.healthPort,
  config.appVersion,
  () => {
    refreshSubtitleHealth();
    return healthState;
  },
  {
    ...(webhookDispatcher
      ? {
          webhooks: {
            config: { sharedSecret: config.webhookSharedSecret ?? "" },
            dispatcher: webhookDispatcher,
          },
        }
      : {}),
    ...(webApiHandle ? { webApi: { handle: webApiHandle } } : {}),
  },
);
console.info(`Health server listening on :${config.healthPort}/healthz`);
if (webhookDispatcher) {
  console.info(
    JSON.stringify({
      event: "webhook.server_ready",
      paths: ["/hooks/radarr", "/hooks/sonarr", "/hooks/bazarr"],
      debounceMs: config.webhookDebounceMs,
    }),
  );
} else {
  console.info(
    JSON.stringify({
      event: "webhook.disabled",
      reason: "WEBHOOK_SHARED_SECRET not set",
    }),
  );
}
if (webApiHandle) {
  console.info(
    JSON.stringify({
      event: "web_api.enabled",
      siteOrigin: config.webApiSiteOrigin,
      oauthConfigured: Boolean(config.discordClientSecret && config.discordGuildId),
    }),
  );
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds],
});

const gatewayInstanceId = randomUUID().slice(0, 8);

client.on(Events.ShardDisconnect, (event, shardId) => {
  healthState.discordReady = false;
  console.warn(
    JSON.stringify({
      event: "discord.shard_disconnect",
      shardId,
      code: event.code,
      reason: event.reason,
      wasClean: event.wasClean,
    }),
  );
});

client.on(Events.Invalidated, () => {
  healthState.discordReady = false;
  console.error(JSON.stringify({ event: "discord.session_invalidated" }));
});

// Log reconnect attempts but do NOT clear discordReady: brief reconnect flaps
 // would 503 /healthz and Docker would kill a recovering bot mid-flight (#230 smoke).
client.on(Events.ShardReconnecting, (shardId) => {
  console.warn(JSON.stringify({ event: "discord.shard_reconnecting", shardId }));
});

client.on(Events.ShardResume, (shardId, replayedEvents) => {
  healthState.discordReady = true;
  console.info(
    JSON.stringify({
      event: "discord.shard_resume",
      shardId,
      replayedEvents,
    }),
  );
});

// Fresh identify after an unresumable disconnect emits ShardReady, not Resume (#230).
client.on(Events.ShardReady, (shardId) => {
  healthState.discordReady = true;
  console.info(JSON.stringify({ event: "discord.shard_ready", shardId }));
});

client.once(Events.ClientReady, async (readyClient) => {
  healthState.discordReady = true;
  console.info(
    JSON.stringify({
      event: "discord.ready",
      tag: readyClient.user.tag,
      instanceId: gatewayInstanceId,
      hostname: hostname(),
      appVersion: config.appVersion,
    }),
  );

  const commandSyncPlan = planCommandSync(config.discordGuildIds);
  try {
    const rest = new REST({ version: "10" }).setToken(config.discordToken);
    const registry = createRestCommandRegistry(rest, config.discordClientId);

    if (commandSyncPlan.mode === "guild") {
      const cleared = await ensureNoStaleGlobalCommands(registry, commandSyncPlan);
      if (cleared > 0) {
        console.warn(
          JSON.stringify({
            event: "discord.commands.stale_globals_purged",
            cleared,
            guildIds: commandSyncPlan.guildIds,
          }),
        );
      }
    }

    const body = [
      clipCommand.toJSON(),
      quoteCommand.toJSON(),
      featureCommand.toJSON(),
      subcoverageCommand.toJSON(),
      buildSupercutCommand(config.supercutMaxClips).toJSON(),
    ];
    const syncStateStore = new BotStateStore(config.botStateDbPath);
    try {
      const outcome = await autoSyncSlashCommands({
        registry,
        body,
        plan: commandSyncPlan,
        store: syncStateStore,
      });
      if (outcome.kind === "synced") {
        console.info(
          JSON.stringify({
            event: "discord.commands.synced",
            scopeKey: outcome.scopeKey,
            bodyHash: outcome.bodyHash,
            guildIds: outcome.guildIds,
            globalsCleared: outcome.globalsCleared,
            commandCount: body.length,
          }),
        );
      } else if (outcome.kind === "noop") {
        console.info(
          JSON.stringify({
            event: "discord.commands.already_synced",
            scopeKey: outcome.scopeKey,
            bodyHash: outcome.bodyHash,
          }),
        );
      } else if (outcome.kind === "refused_empty_body") {
        console.error(
          JSON.stringify({
            event: "discord.commands.refused_empty_body",
            scopeKey: outcome.scopeKey,
            reason: "body length is zero - refusing to wipe registered commands",
          }),
        );
      } else {
        console.warn(
          JSON.stringify({
            event: "discord.commands.skipped_no_scope",
            mode: commandSyncPlan.mode,
          }),
        );
      }
    } finally {
      syncStateStore.close();
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "discord.commands.sync_failed",
        error: error instanceof Error ? error.message : "unknown error",
      }),
    );
  }

  // Cold-open the subtitle search worker + SQLite pages before users type (#226).
  // Without this, the first /quote after Watchtower soft-expires Discord's budget.
  // Use interactive:false so open/timeout failures reject into worker_warm_failed
  // instead of being swallowed as [] (Codex review on #227).
  try {
    const warmStarted = Date.now();
    await searchQuotesOffThread(config.subtitleDbPath, "warmup", 1, undefined, 20_000);
    console.info(
      JSON.stringify({
        event: "subtitle_search.worker_warmed",
        ms: Date.now() - warmStarted,
      }),
    );
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: "subtitle_search.worker_warm_failed",
        error: error instanceof Error ? error.message : "unknown error",
      }),
    );
  }

  const announcer = createReleaseAnnouncerFromConfig(config);
  if (announcer) {
    try {
      const tag = await announcer.checkAndAnnounceNewRelease(client);
      if (tag && looksLikeReleaseTag(tag)) {
        healthState.releaseTag = tag;
      }
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "release_announcer.failed",
          error: error instanceof Error ? error.message : "unknown error",
        }),
      );
    }
  }

  if (config.githubToken && config.featureSuggestionsChannelId) {
    const featureStore = new FeatureStore(config.botStateDbPath);
    startFeaturePipelineReconcileLoop(client, config, featureStore);
  }

  startQuoteRequestReconcileLoop({ client, config, jellyfin });
});

/**
 * Issue #147: log how long it took the dispatcher to hand off to a slash
 * command handler and what state the interaction is in by the time we exit.
 *
 * Two timings:
 *  - `dispatchMs` = wall-clock from this listener firing to handler return
 *    (includes any deferReply round-trip).
 *  - `tokenAgeMs` = ms since Discord created the interaction. If this trends
 *    over ~2500ms regularly we are losing the 3-second defer budget to
 *    event-loop contention (the in-process FTS5 indexer is the prime suspect).
 *
 * `deferred` / `replied` flags let us tell, in the log, whether the handler
 * managed to ack the interaction at all before exiting.
 */
function featureFailureMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "unknown error";
  if (message.includes("Resource not accessible by personal access token")) {
    return "GitHub refused that call. The bot token cannot edit issue labels (fine-grained PAT is missing Issues write). `/feature choose` did not bless the issue.";
  }
  return `Couldn't finish that: ${message}`.slice(0, 1800);
}

function logCommandTiming(
  name: string,
  interaction: { createdTimestamp: number; deferred: boolean; replied: boolean },
  t0: number,
): void {
  const now = Date.now();
  console.info(
    JSON.stringify({
      event: "command.timing",
      command: name,
      dispatchMs: now - t0,
      tokenAgeMs: now - interaction.createdTimestamp,
      deferred: interaction.deferred,
      replied: interaction.replied,
    }),
  );
}

client.on(Events.InteractionCreate, async (interaction) => {
  healthState.lastDiscordInteractionAt = new Date().toISOString();

  if (interaction.isAutocomplete()) {
    if (interaction.commandName === "clip") {
      try {
        await handleClipAutocomplete(interaction, jellyfin);
      } catch (error) {
        console.error("Autocomplete error:", error);
        if (!interaction.responded) {
          await interaction.respond([]).catch(() => undefined);
        }
      }
      return;
    }

    if (interaction.commandName === "quote") {
      try {
        await handleQuoteAutocomplete(interaction, jellyfin, config);
      } catch (error) {
        if (!isBenignAutocompleteError(error)) {
          console.error("Quote autocomplete error:", error);
        }
        if (!interaction.responded) {
          await interaction.respond([]).catch(() => undefined);
        }
      }
      return;
    }

    if (interaction.commandName === "feature") {
      try {
        await handleFeatureAutocomplete(interaction, config);
      } catch (error) {
        console.error("Feature autocomplete error:", error);
        if (!interaction.responded) {
          await interaction.respond([]).catch(() => undefined);
        }
      }
      return;
    }

    if (interaction.commandName === "subcoverage") {
      try {
        await handleSubcoverageAutocomplete(interaction, jellyfin);
      } catch (error) {
        if (!isBenignAutocompleteError(error)) {
          console.error("Subcoverage autocomplete error:", error);
        }
        if (!interaction.responded) {
          await interaction.respond([]).catch(() => undefined);
        }
      }
      return;
    }

    if (interaction.commandName === "supercut") {
      try {
        await handleSupercutAutocomplete(interaction, config);
      } catch (error) {
        if (!isBenignAutocompleteError(error)) {
          console.error("Supercut autocomplete error:", error);
        }
        if (!interaction.responded) {
          await interaction.respond([]).catch(() => undefined);
        }
      }
    }
    return;
  }

  if (interaction.isStringSelectMenu() && isQuoteRequestMediaTypeSelect(interaction)) {
    try {
      await handleQuoteRequestMediaTypeSelect(interaction);
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "quote_request.media_type_select_error",
          userId: interaction.user.id,
          error: error instanceof Error ? error.message : "unknown error",
        }),
      );
      if (!interaction.replied && !interaction.deferred) {
        await interaction
          .reply({ content: "Something went wrong opening that form.", flags: MessageFlags.Ephemeral })
          .catch(() => undefined);
      }
    }
    return;
  }

  if (interaction.isStringSelectMenu() && isFeatureRankSelect(interaction.customId)) {
    try {
      const { FeatureStore } = await import("./features/feature-store.ts");
      const store = new FeatureStore(config.botStateDbPath);
      try {
        await handleRankSelect(interaction, store, config);
      } finally {
        store.close();
      }
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "feature.rank.error",
          userId: interaction.user.id,
          error: error instanceof Error ? error.message : "unknown error",
        }),
      );
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({ content: "Something went wrong while saving your rank.", flags: MessageFlags.Ephemeral }).catch(() => undefined);
      } else {
        await interaction
          .editReply({ content: "Something went wrong while saving your rank.", components: [] })
          .catch(() => undefined);
      }
    }
    return;
  }

  if (interaction.isButton() && isClipPreviewButton(interaction)) {
    try {
      await handleClipPreviewButton(interaction, jellyfin, config);
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "clip_preview.button_error",
          userId: interaction.user.id,
          customId: interaction.customId,
          error: error instanceof Error ? error.message : "unknown error",
        }),
      );
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({ content: "Something went wrong with that action.", flags: MessageFlags.Ephemeral }).catch(() => undefined);
      }
    }
    return;
  }

  if (interaction.isModalSubmit() && isQuoteRequestModal(interaction)) {
    try {
      await handleQuoteRequestModalSubmit(interaction, config);
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "quote_request.modal_dispatch_error",
          userId: interaction.user.id,
          error: error instanceof Error ? error.message : "unknown error",
        }),
      );
      if (!interaction.replied && !interaction.deferred) {
        await interaction
          .reply({ content: "Something went wrong handling that request.", flags: MessageFlags.Ephemeral })
          .catch(() => undefined);
      }
    }
    return;
  }

  if (interaction.isModalSubmit() && isClipPreviewModal(interaction)) {
    try {
      await handleClipPreviewModal(interaction, jellyfin, config);
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "clip_preview.modal_error",
          userId: interaction.user.id,
          customId: interaction.customId,
          error: error instanceof Error ? error.message : "unknown error",
        }),
      );
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({ content: "Something went wrong while re-rendering.", flags: MessageFlags.Ephemeral }).catch(() => undefined);
      }
    }
    return;
  }

  if (!interaction.isChatInputCommand()) {
    return;
  }

  if (interaction.commandName === "clip") {
    const t0 = Date.now();
    try {
      await handleClipCommand(interaction, jellyfin, config);
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "clip.error",
          command: "clip",
          userId: interaction.user.id,
          guildId: interaction.guildId,
          channelId: interaction.channelId,
          error: error instanceof Error ? error.message : "unknown error",
          stack: error instanceof Error ? error.stack : undefined,
        }),
      );

      if (interaction.deferred || interaction.replied) {
        await interaction.editReply("Something went wrong while handling that command.").catch(() => undefined);
      } else {
        await interaction
          .reply({
            content: "Something went wrong while handling that command.",
            flags: MessageFlags.Ephemeral,
          })
          .catch(() => undefined);
      }
    } finally {
      logCommandTiming("clip", interaction, t0);
    }
    return;
  }

  if (interaction.commandName === "quote") {
    const t0 = Date.now();
    const tokenAgeAtEntry = t0 - interaction.createdTimestamp;
    // Issue #214: Discord invalidates the token ~3s after create. If the
    // gateway/event loop hands us the interaction late, deferReply fails with
    // "Unknown interaction" and there is nothing useful to reply with.
    if (tokenAgeAtEntry > 2_500) {
      console.warn(
        JSON.stringify({
          event: "quote.late_dispatch",
          userId: interaction.user.id,
          tokenAgeAtEntry,
        }),
      );
    }
    try {
      await handleQuoteCommand(interaction, jellyfin, config);
    } catch (error) {
      if (isUnknownInteractionError(error) || isInteractionAcknowledgedError(error)) {
        console.warn(
          JSON.stringify({
            event: "quote.ack_missed",
            userId: interaction.user.id,
            tokenAgeAtEntry,
            tokenAgeMs: Date.now() - interaction.createdTimestamp,
            deferred: interaction.deferred,
            replied: interaction.replied,
            error: error instanceof Error ? error.message : "unknown error",
          }),
        );
      } else {
        console.error(
          JSON.stringify({
            event: "quote.error",
            command: "quote",
            userId: interaction.user.id,
            error: error instanceof Error ? error.message : "unknown error",
          }),
        );

        if (interaction.deferred || interaction.replied) {
          await interaction.editReply("Something went wrong while handling that command.").catch(() => undefined);
        } else {
          await interaction
            .reply({
              content: "Something went wrong while handling that command.",
              flags: MessageFlags.Ephemeral,
            })
            .catch(() => undefined);
        }
      }
    } finally {
      logCommandTiming("quote", interaction, t0);
    }
    return;
  }

  if (interaction.commandName === "subcoverage") {
    const t0 = Date.now();
    try {
      await handleSubcoverageCommand(interaction, jellyfin, config);
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "subcoverage.error",
          command: "subcoverage",
          userId: interaction.user.id,
          error: error instanceof Error ? error.message : "unknown error",
        }),
      );

      if (interaction.deferred || interaction.replied) {
        await interaction.editReply("Something went wrong while handling that command.").catch(() => undefined);
      } else {
        await interaction
          .reply({
            content: "Something went wrong while handling that command.",
            flags: MessageFlags.Ephemeral,
          })
          .catch(() => undefined);
      }
    } finally {
      logCommandTiming("subcoverage", interaction, t0);
    }
    return;
  }

  if (interaction.commandName === "feature") {
    const t0 = Date.now();
    try {
      await handleFeatureCommand(interaction, config, client);
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "feature.error",
          command: "feature",
          userId: interaction.user.id,
          error: error instanceof Error ? error.message : "unknown error",
        }),
      );

      if (interaction.deferred || interaction.replied) {
        await interaction.editReply(featureFailureMessage(error)).catch(() => undefined);
      } else {
        await interaction
          .reply({
            content: featureFailureMessage(error),
            flags: MessageFlags.Ephemeral,
          })
          .catch(() => undefined);
      }
    } finally {
      logCommandTiming("feature", interaction, t0);
    }
    return;
  }

  if (interaction.commandName === "supercut") {
    const t0 = Date.now();
    try {
      await handleSupercutCommand(interaction, jellyfin, config);
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "supercut.error",
          command: "supercut",
          userId: interaction.user.id,
          error: error instanceof Error ? error.message : "unknown error",
        }),
      );

      if (interaction.deferred || interaction.replied) {
        await interaction.editReply("Something went wrong while handling that command.").catch(() => undefined);
      } else {
        await interaction
          .reply({
            content: "Something went wrong while handling that command.",
            flags: MessageFlags.Ephemeral,
          })
          .catch(() => undefined);
      }
    } finally {
      logCommandTiming("supercut", interaction, t0);
    }
  }
});

function shutdown(): void {
  client.destroy().finally(() => process.exit(0));
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

refreshSubtitleHealth();
startJellyfinConnectionLoop({
  jellyfin,
  config,
  healthState,
  onSubtitleIndexDone: refreshSubtitleHealth,
});

if (process.env.JELLYBOT_DISABLE_DISCORD_GATEWAY === "1") {
  console.warn(
    JSON.stringify({
      event: "discord.gateway.disabled",
      reason: "JELLYBOT_DISABLE_DISCORD_GATEWAY",
      hostname: hostname(),
    }),
  );
} else {
  await client.login(config.discordToken);
}
