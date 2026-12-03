import {
  AttachmentBuilder,
  MessageFlags,
  type ButtonInteraction,
  type ModalSubmitInteraction,
  type TextChannel,
} from "discord.js";
import type { AppConfig } from "../config.ts";
import { formatPublicQuotePostContent } from "../discord/spoiler.ts";
import { formatDiscordUploadLimit, maxClipMbForDiscordUpload } from "../discord-upload.ts";
import type { JellyfinClient } from "../jellyfin.ts";
import { cleanup } from "../ffmpeg.ts";
import { formatTimestamp } from "../time.ts";
import { openSubtitleIndexForResolver } from "../services/clip-item-resolver.ts";
import {
  buildClipArtifact,
  renderClip,
  resolveAndValidateClipItem,
} from "../services/clip-service.ts";
import { planClipRequest } from "../services/clip-request.ts";
import { planQuoteClip } from "../services/quote-request.ts";
import { openSubtitleIndex } from "../subtitles/index-db.ts";
import { parseQuoteMatchToken } from "../subtitles/match-token.ts";
import { buildClipRetryModal, buildPreviewActionRows, buildQuoteRetryModal } from "./components.ts";
import { parsePreviewButtonCustomId, parsePreviewModalCustomId } from "./custom-id.ts";
import type { PreviewReplyTarget } from "./pipeline.ts";
import { showClipPreview, editReplyReplacingAttachments } from "./pipeline.ts";
import { applyPreviewAction } from "./state-machine.ts";
import { clipPreviewStore } from "./store.ts";

type PreviewConfig = Pick<
  AppConfig,
  | "clipTempDir"
  | "maxClipMb"
  | "maxClipSeconds"
  | "audioLanguages"
  | "subtitleLanguages"
  | "subtitleDbPath"
  | "subtitleDefaultClipSeconds"
  | "subtitleQuotePaddingSeconds"
  | "watermarkPath"
>;

async function replyPreviewError(
  interaction: ButtonInteraction | ModalSubmitInteraction,
  message: string,
): Promise<void> {
  if (interaction.deferred || interaction.replied) {
    await interaction.followUp({ content: message, flags: MessageFlags.Ephemeral }).catch(() => undefined);
    return;
  }
  await interaction.reply({ content: message, flags: MessageFlags.Ephemeral }).catch(() => undefined);
}

function formatDurationRaw(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)}s`;
  return formatTimestamp(seconds);
}

export async function handleClipPreviewButton(
  interaction: ButtonInteraction,
  jellyfin: JellyfinClient,
  config: PreviewConfig,
): Promise<void> {
  const parsed = parsePreviewButtonCustomId(interaction.customId);
  if (!parsed) return;

  const session = clipPreviewStore.get(parsed.sessionId);
  if (!session) {
    await replyPreviewError(interaction, "That preview expired. Run the command again.");
    return;
  }

  if (session.ownerUserId !== interaction.user.id) {
    await replyPreviewError(interaction, "Only the person who requested this clip can use these buttons.");
    return;
  }

  const transition = applyPreviewAction(session.state, parsed.action);
  if (!transition.ok) {
    await replyPreviewError(interaction, transition.message);
    return;
  }

  if (parsed.action === "retry") {
    if (session.command === "clip" && session.clipParams) {
      const durationField =
        session.clipParams.durationRaw ??
        session.clipParams.endRaw ??
        formatDurationRaw(config.maxClipSeconds > 30 ? 30 : config.maxClipSeconds);
      await interaction.showModal(
        buildClipRetryModal(session.id, session.clipParams.startRaw, durationField),
      );
      return;
    }

    if (session.command === "quote" && session.quoteParams) {
      await interaction.showModal(
        buildQuoteRetryModal(
          session.id,
          session.quoteParams.durationRaw ?? formatDurationRaw(config.subtitleDefaultClipSeconds),
          session.quoteParams.paddingRaw ?? formatDurationRaw(config.subtitleQuotePaddingSeconds),
        ),
      );
      return;
    }

    await replyPreviewError(interaction, "Could not reopen clip options for this preview.");
    return;
  }

  if (parsed.action === "cancel") {
    clipPreviewStore.updateState(session.id, transition.state);
    await cleanup(session.outputPath);
    clipPreviewStore.delete(session.id);
    await interaction.update(
      editReplyReplacingAttachments({
        content: "Preview cancelled. Nothing was posted to the channel.",
        components: [],
        files: [],
      }),
    );
    console.info(
      JSON.stringify({
        event: `${session.command}.preview_cancelled`,
        command: session.command,
        userId: interaction.user.id,
        sessionId: session.id,
      }),
    );
    return;
  }

  if (parsed.action === "post") {
    const claimed = clipPreviewStore.tryClaimPost(parsed.sessionId);
    if (!claimed) {
      const current = clipPreviewStore.get(parsed.sessionId);
      await replyPreviewError(
        interaction,
        !current
          ? "That preview expired. Run the command again."
          : current.state === "posting" || current.state === "posted"
            ? "That clip is already being posted."
            : "That preview is no longer available.",
      );
      return;
    }

    await interaction.deferUpdate();

    const channel = interaction.channel;
    if (!channel || !channel.isTextBased()) {
      clipPreviewStore.releasePost(parsed.sessionId);
      await interaction.editReply(
        editReplyReplacingAttachments({
          content: "Could not post — channel is unavailable.",
          components: buildPreviewActionRows(parsed.sessionId),
          files: [],
        }),
      );
      return;
    }

    try {
      const attachment = new AttachmentBuilder(claimed.outputPath, {
        name: claimed.attachmentName,
      });
      if (claimed.command === "quote") {
        attachment.setSpoiler(true);
      }

      const publicContent =
        claimed.command === "quote"
          ? formatPublicQuotePostContent({
              previewLines: claimed.previewLines,
              requesterUserId: claimed.ownerUserId,
            })
          : [...claimed.previewLines, `-# Requested by <@${claimed.ownerUserId}>`].join("\n");

      await (channel as TextChannel).send({
        content: publicContent,
        files: [attachment],
      });

      clipPreviewStore.updateState(claimed.id, "posted");
      await cleanup(claimed.outputPath);
      clipPreviewStore.delete(claimed.id);

      await interaction.editReply(
        editReplyReplacingAttachments({
          content: "Posted to the channel.",
          components: [],
          files: [],
        }),
      );

      console.info(
        JSON.stringify({
          event: `${claimed.command}.preview_posted`,
          command: claimed.command,
          userId: interaction.user.id,
          sessionId: claimed.id,
          channelId: claimed.channelId,
        }),
      );
    } catch (error) {
      clipPreviewStore.releasePost(parsed.sessionId);
      const message = error instanceof Error ? error.message : "unknown error";
      if (message.includes("entity too large") || message.includes("413")) {
        await interaction.editReply({
          content: `Discord rejected the upload (limit ${formatDiscordUploadLimit(interaction.attachmentSizeLimit)}). Try a shorter clip with **Try again**.`,
          components: buildPreviewActionRows(parsed.sessionId),
        });
        return;
      }

      await interaction.editReply({
        content: "Failed to post the clip to the channel.",
        components: buildPreviewActionRows(parsed.sessionId),
      });
      console.error(
        JSON.stringify({
          event: `${claimed.command}.preview_post_failed`,
          command: claimed.command,
          userId: interaction.user.id,
          sessionId: claimed.id,
          error: message,
        }),
      );
    }
    return;
  }
}

export async function handleClipPreviewModal(
  interaction: ModalSubmitInteraction,
  jellyfin: JellyfinClient,
  config: PreviewConfig,
): Promise<void> {
  const parsed = parsePreviewModalCustomId(interaction.customId);
  if (!parsed) return;

  const session = clipPreviewStore.get(parsed.sessionId);
  if (!session) {
    await replyPreviewError(interaction, "That preview expired. Run the command again.");
    return;
  }

  if (session.ownerUserId !== interaction.user.id) {
    await replyPreviewError(interaction, "Only the person who requested this clip can adjust it.");
    return;
  }

  if (session.state !== "awaiting_approval") {
    await replyPreviewError(interaction, "That preview is no longer editable.");
    return;
  }

  await interaction.deferUpdate();
  await interaction.editReply(
    editReplyReplacingAttachments({
      content: "Re-rendering preview…",
      components: [],
      files: [],
    }),
  );

  const oldPath = session.outputPath;
  let plan;
  let previewLines: string[];
  let burnInSubtitles = false;
  let clipParams = session.clipParams;
  let quoteParams = session.quoteParams;

  if (session.command === "clip" && session.clipParams) {
    const startRaw = interaction.fields.getTextInputValue("start");
    const durationRaw = interaction.fields.getTextInputValue("duration");
    burnInSubtitles = session.clipParams.burnInSubtitles;
    clipParams = {
      ...session.clipParams,
      startRaw,
      endRaw: null,
      durationRaw,
    };

    const planned = planClipRequest({
      kind: clipParams.kind,
      itemId: clipParams.itemId,
      startRaw,
      endRaw: null,
      durationRaw,
      maxClipSeconds: config.maxClipSeconds,
    });

    if (!planned.ok) {
      await interaction.editReply({
        content: planned.message,
        components: buildPreviewActionRows(session.id),
      });
      return;
    }

    plan = planned.plan;
    previewLines = [
      `-# **${session.label}** | ${formatTimestamp(plan.startSeconds)} -> ${formatTimestamp(plan.endSeconds)} (${Math.round(plan.durationSeconds)}s)`,
    ];
  } else if (session.command === "quote" && session.quoteParams) {
    const durationRaw = interaction.fields.getTextInputValue("duration");
    const paddingRaw = interaction.fields.getTextInputValue("padding");
    burnInSubtitles = session.quoteParams.burnInSubtitles;
    quoteParams = {
      ...session.quoteParams,
      durationRaw,
      paddingRaw,
    };

    const token = parseQuoteMatchToken(quoteParams.matchRaw);
    if (!token) {
      await interaction.editReply({
        content: "Quote match is invalid. Run `/quote` again.",
        components: [],
      });
      return;
    }

    const index = openSubtitleIndex(config.subtitleDbPath);
    let match;
    try {
      match = index.getCueMatch(token.itemId, token.startMs, token.endMs);
    } finally {
      index.close();
    }

    if (!match) {
      await interaction.editReply({
        content: "That quote match is no longer in the subtitle index.",
        components: [],
      });
      return;
    }

    const planned = planQuoteClip({
      match,
      durationRaw,
      paddingRaw,
      maxClipSeconds: config.maxClipSeconds,
      defaultClipSeconds: config.subtitleDefaultClipSeconds,
      defaultPaddingSeconds: config.subtitleQuotePaddingSeconds,
    });

    if (!planned.ok) {
      await interaction.editReply({
        content: planned.message,
        components: buildPreviewActionRows(session.id),
      });
      return;
    }

    plan = planned.plan;
    previewLines = [
      `> ${planned.plan.quoteText}`,
      `-# **${session.label}** @ ${formatTimestamp(planned.plan.cueStartSeconds)}`,
    ];
  } else {
    await interaction.editReply({
      content: "Could not re-render this preview.",
      components: [],
    });
    return;
  }

  const maxClipMb = maxClipMbForDiscordUpload(interaction.attachmentSizeLimit, config.maxClipMb);
  const subtitleIndex = openSubtitleIndexForResolver(config.subtitleDbPath);
  const validated = await resolveAndValidateClipItem({ jellyfin, subtitleIndex, plan });
  if (!validated.ok) {
    await interaction.editReply({
      content: validated.message,
      components: buildPreviewActionRows(session.id),
    });
    return;
  }

  const artifact = buildClipArtifact(
    validated.item,
    plan,
    interaction.id,
    config.clipTempDir,
    jellyfin.formatItemLabel.bind(jellyfin),
  );

  const rendered = await renderClip({
    jellyfin,
    item: validated.item,
    plan,
    outputPath: artifact.outputPath,
    maxClipMb,
    preferredAudioLanguages: config.audioLanguages,
    burnInSubtitles,
    preferredSubtitleLanguages: config.subtitleLanguages,
    tempId: interaction.id,
    watermarkPath: config.watermarkPath,
  });

  await cleanup(oldPath);

  if (!rendered.ok) {
    await interaction.editReply({
      content: rendered.message,
      components: buildPreviewActionRows(session.id),
    });
    return;
  }

  await showClipPreview({
    interaction: interaction as PreviewReplyTarget,
    command: session.command,
    artifact,
    previewLines,
    clipParams,
    quoteParams,
    sessionId: session.id,
  });

  console.info(
    JSON.stringify({
      event: `${session.command}.preview_rerendered`,
      command: session.command,
      userId: interaction.user.id,
      sessionId: session.id,
      durationSeconds: plan.durationSeconds,
    }),
  );
}

export function isClipPreviewButton(interaction: ButtonInteraction): boolean {
  return parsePreviewButtonCustomId(interaction.customId) !== null;
}


export function isClipPreviewModal(interaction: ModalSubmitInteraction): boolean {
  return parsePreviewModalCustomId(interaction.customId) !== null;
}
