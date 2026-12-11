import {
  AutocompleteInteraction,
  ChatInputCommandInteraction,
  SlashCommandBuilder,
  type ApplicationCommandOptionChoiceData,
} from "discord.js";
import type { AppConfig } from "../config.ts";
import {
  waitDebounced,
  yieldToEventLoop,
  autocompleteInteractionAgeMs,
  isAutocompleteInteractionExpired,
  remainingAutocompleteBudgetMs,
  QUOTE_MATCH_AUTOCOMPLETE_DEBOUNCE_MS,
} from "../autocomplete.ts";
import { AutocompleteSessionGuard, isBenignAutocompleteError } from "../autocomplete-guard.ts";
import { beginEphemeralClipPreview, deliverClipPreview } from "../clip-preview/pipeline.ts";
import type { JellyfinClient } from "../jellyfin.ts";
import { planQuoteClip } from "../services/quote-request.ts";
import { parseQuoteMatchToken } from "../subtitles/match-token.ts";
import { openSubtitleIndex } from "../subtitles/index-db.ts";
import {
  rememberQuoteMatchSearchCache,
  rankQuoteAutocompleteResults,
  quoteAutocompleteFtsMode,
  shapeQuoteAutocompleteQuery,
  tryQuoteMatchPrefixCache,
} from "../subtitles/quote-query-shaping.ts";
import { quoteSearchChoices } from "../subtitles/quote-autocomplete.ts";
import { bumpInteractivePriority } from "../interactive-priority.ts";
import {
  listQuoteFromTitlesOffThread,
  searchQuotesOffThread,
} from "../subtitles/search-worker-client.ts";
import {
  displayNameForScope,
  parseQuoteFromToken,
  quoteFromScopeCacheKey,
  type QuoteSearchScope,
} from "../subtitles/quote-scope.ts";
import { formatTimestamp } from "../time.ts";
import {
  buildMediaTypeSelectMenu,
  QUOTE_REQUEST_AUTOCOMPLETE_LABEL,
  QUOTE_REQUEST_AUTOCOMPLETE_TOKEN,
  QUOTE_REQUEST_MEDIA_TYPE_PROMPT,
} from "../quote-requests/modal.ts";
export { QUOTE_REQUEST_AUTOCOMPLETE_TOKEN } from "../quote-requests/modal.ts";

const quoteAutocompleteInFlight = new Map<string, Promise<void>>();
const quoteMatchAutocompleteGuard = new AutocompleteSessionGuard();
/** FTS oversample before raw-token re-rank (#220). Discord still gets 24 + request. */
const QUOTE_MATCH_FTS_CANDIDATE_LIMIT = 64;
const QUOTE_MATCH_CHOICE_LIMIT = 24;
const quoteFromAutocompleteGuard = new AutocompleteSessionGuard();
const QUOTE_MATCH_AUTOCOMPLETE_KEY = (interaction: AutocompleteInteraction) =>
  `${interaction.user.id}:${interaction.guildId ?? "dm"}:quote:match`;
const QUOTE_MATCH_AUTOCOMPLETE_CACHE_KEY = (
  interaction: AutocompleteInteraction,
  scopeKey: string,
) => `${QUOTE_MATCH_AUTOCOMPLETE_KEY(interaction)}:${scopeKey}`;
const QUOTE_FROM_AUTOCOMPLETE_KEY = (interaction: AutocompleteInteraction) =>
  `${interaction.user.id}:${interaction.guildId ?? "dm"}:quote:from`;
const QUOTE_AUTOCOMPLETE_TIMEOUT_MS = 2500;
const QUOTE_MATCH_AUTOCOMPLETE_MAX_TOKEN_AGE_MS = 2500;
const QUOTE_FROM_AUTOCOMPLETE_LIMIT = 25;

export const quoteCommand = new SlashCommandBuilder()
  .setName("quote")
  .setDescription("Search indexed subtitles for a quote and clip that scene.")
  .addStringOption((option) =>
    option
      .setName("match")
      .setDescription("Quote text (scoped to from if set). Pick from first when narrowing.")
      .setRequired(true)
      .setAutocomplete(true),
  )
  .addStringOption((option) =>
    option
      .setName("from")
      .setDescription("Limit match search to one movie or TV series (set before typing match)")
      .setRequired(false)
      .setAutocomplete(true),
  )
  .addStringOption((option) =>
    option
      .setName("duration")
      .setDescription("Clip length from the quote (default 15s)")
      .setRequired(false),
  )
  .addStringOption((option) =>
    option
      .setName("padding")
      .setDescription("Lead-in before the quote in seconds (default 2; negative starts later)")
      .setRequired(false),
  )
  .addBooleanOption((option) =>
    option
      .setName("subtitles")
      .setDescription("Burn subtitles into the clip video")
      .setRequired(false),
  )
  .addBooleanOption((option) =>
    option
      .setName("spoilers")
      .setDescription("Hide the posted clip and quote behind Discord spoilers")
      .setRequired(false),
  );

async function safeAutocompleteRespond(
  interaction: AutocompleteInteraction,
  choices: ApplicationCommandOptionChoiceData[],
  context: { query: string; resultCount: number; reason?: string },
): Promise<void> {
  const ageMs = autocompleteInteractionAgeMs(interaction);
  if (interaction.responded) {
    console.info(
      JSON.stringify({
        event: "quote.autocomplete.respond_skip",
        reason: context.reason ?? "already_responded",
        query: context.query,
        resultCount: context.resultCount,
        ageMs,
      }),
    );
    return;
  }

  try {
    await interaction.respond(choices);
    console.info(
      JSON.stringify({
        event: "quote.autocomplete.responded",
        query: context.query,
        resultCount: context.resultCount,
        responded: interaction.responded,
        ageMs,
        ...(context.reason ? { reason: context.reason } : {}),
      }),
    );
  } catch (error) {
    if (isBenignAutocompleteError(error)) {
      console.warn(
        JSON.stringify({
          event: "quote.autocomplete.respond_skipped",
          query: context.query,
          resultCount: context.resultCount,
          ageMs,
          ...(context.reason ? { reason: context.reason } : {}),
          error: error instanceof Error ? error.message : "unknown error",
        }),
      );
      return;
    }
    throw error;
  }
}

/**
 * Drop work that must not continue (already answered, superseded keystroke, or soft-expired
 * with no choices ready yet). Soft-expired tokens are **acked with []** so Discord does not
 * spin until its ~3s hard timeout — never silent-return.
 *
 * When choices are already computed, use {@link finishQuoteAutocomplete} instead: it still
 * best-effort responds with those choices past the soft 2.5s guard (Discord allows ~3s).
 */
async function dropStaleQuoteAutocomplete(
  interaction: AutocompleteInteraction,
  isCurrent: () => boolean,
  query: string,
): Promise<boolean> {
  if (interaction.responded) {
    return true;
  }

  if (!isCurrent()) {
    await safeAutocompleteRespond(interaction, [], {
      query,
      resultCount: 0,
      reason: "superseded",
    });
    return true;
  }

  if (isAutocompleteInteractionExpired(interaction, QUOTE_MATCH_AUTOCOMPLETE_MAX_TOKEN_AGE_MS)) {
    await safeAutocompleteRespond(interaction, [], {
      query,
      resultCount: 0,
      reason: "token_expired",
    });
    return true;
  }

  return false;
}

async function finishQuoteAutocomplete(
  interaction: AutocompleteInteraction,
  isCurrent: () => boolean,
  choices: ApplicationCommandOptionChoiceData[],
  query: string,
): Promise<void> {
  if (interaction.responded) {
    return;
  }

  if (!isCurrent()) {
    await safeAutocompleteRespond(interaction, [], {
      query,
      resultCount: 0,
      reason: "superseded",
    });
    return;
  }

  // Soft budget (2.5s) exceeded but choices are ready: still attempt respond. Discord's hard
  // limit is ~3s; discarding work here caused empty dropdowns while logs said responded:true
  // on earlier keystrokes and silent skips on the final token (#173).
  const softExpired = isAutocompleteInteractionExpired(
    interaction,
    QUOTE_MATCH_AUTOCOMPLETE_MAX_TOKEN_AGE_MS,
  );
  await safeAutocompleteRespond(interaction, choices, {
    query,
    resultCount: choices.length,
    ...(softExpired ? { reason: "soft_expired_best_effort" } : {}),
  });
}

export async function handleQuoteAutocomplete(
  interaction: AutocompleteInteraction,
  _jellyfin: JellyfinClient,
  config: Pick<AppConfig, "subtitleDbPath">,
): Promise<void> {
  bumpInteractivePriority();
  const existing = quoteAutocompleteInFlight.get(interaction.id);
  if (existing) {
    return existing;
  }

  // Register before any await: handleQuoteAutocompleteOnce runs synchronously until its
  // first await, so calling it before set() allowed duplicate handlers for one token.
  let release!: () => void;
  let fail!: (error: unknown) => void;
  const gate = new Promise<void>((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  quoteAutocompleteInFlight.set(interaction.id, gate);

  try {
    await handleQuoteAutocompleteOnce(interaction, config);
    release();
  } catch (error) {
    fail(error);
    throw error;
  } finally {
    quoteAutocompleteInFlight.delete(interaction.id);
  }
}

async function handleQuoteAutocompleteOnce(
  interaction: AutocompleteInteraction,
  config: Pick<AppConfig, "subtitleDbPath">,
): Promise<void> {
  const focused = interaction.options.getFocused(true);

  // Early breadcrumb: ageMs here is pure gateway/event-loop lag before FTS (#224).
  console.info(
    JSON.stringify({
      event: "quote.autocomplete.received",
      interactionId: interaction.id,
      focused: focused.name,
      query: typeof focused.value === "string" ? focused.value : "",
      ageMs: autocompleteInteractionAgeMs(interaction),
    }),
  );

  if (focused.name === "from") {
    await respondFromAutocomplete(interaction, config);
    return;
  }

  if (focused.name !== "match") {
    await safeAutocompleteRespond(interaction, [], { query: "", resultCount: 0 });
    return;
  }

  const query = focused.value.trim();

  // Pick up the optional from filter alongside the focused `match` value
  // so cue autocomplete narrows to the chosen title before bm25 ranks it.
  // Discord may hold the display label instead of `m:`/`s:` token (#222).
  const fromRaw = interaction.options.getString("from");
  let scope: QuoteSearchScope | undefined =
    fromRaw && fromRaw.trim().length > 0
      ? (parseQuoteFromToken(fromRaw.trim()) ?? undefined)
      : undefined;
  if (fromRaw && fromRaw.trim().length > 0 && !scope) {
    const indexForFrom = openSubtitleIndex(config.subtitleDbPath);
    try {
      scope = indexForFrom.resolveQuoteFromOption(fromRaw.trim()) ?? undefined;
    } finally {
      indexForFrom.close();
    }
  }
  const scopeKey = quoteFromScopeCacheKey(scope);

  // Issue #154 / #202: with a from filter active, the FTS search space is
  // already narrowed to one title. FTS still drops tokens shorter than 2 chars
  // (`prepareFtsQuery`), so keep a 2-char floor when filtered (3 without).
  const minQueryLength = scope ? 2 : 3;
  if (query.length < minQueryLength) {
    // Abort any in-flight debounced handler still waiting on a longer value.
    quoteMatchAutocompleteGuard.beginCancellable(QUOTE_MATCH_AUTOCOMPLETE_KEY(interaction));
    await safeAutocompleteRespond(interaction, [], { query, resultCount: 0 });
    return;
  }

  try {
    const cacheKey = QUOTE_MATCH_AUTOCOMPLETE_CACHE_KEY(interaction, scopeKey);
    const { isCurrent, signal } = quoteMatchAutocompleteGuard.beginCancellable(
      QUOTE_MATCH_AUTOCOMPLETE_KEY(interaction),
    );

    await yieldToEventLoop();
    if (await dropStaleQuoteAutocomplete(interaction, isCurrent, query)) {
      return;
    }

    try {
      await waitDebounced(QUOTE_MATCH_AUTOCOMPLETE_DEBOUNCE_MS, signal);
    } catch (error) {
      if (isBenignAutocompleteError(error)) {
        return;
      }
      throw error;
    }

    if (await dropStaleQuoteAutocomplete(interaction, isCurrent, query)) {
      return;
    }

    // Phrase path needs the contiguous spoken line (stops + "I"); shaping for
    // AND/long distinctive windows may drop intervening tokens (#228 Codex).
    const ftsMode = quoteAutocompleteFtsMode(query);
    const searchQuery =
      ftsMode === "phrase" ? query.trim() : shapeQuoteAutocompleteQuery(query);

    // Prefix-cache is bag-of-words; phrase mode needs contiguous adjacency (#228).
    let results =
      ftsMode === "phrase"
        ? null
        : tryQuoteMatchPrefixCache(cacheKey, query, searchQuery, scopeKey);
    let usedPrefixCache = results !== null;

    if (!results) {
      const ftsBudgetMs = remainingAutocompleteBudgetMs(
        interaction,
        QUOTE_MATCH_AUTOCOMPLETE_MAX_TOKEN_AGE_MS,
      );
      // Oversample before Discord's 24-choice window (#220 / #228 Codex): without
      // SQLite bm25, unordered phrase LIMIT 24 can drop the exact cue when many
      // longer phrases share the same prefix. JS re-rank recovers relevance.
      results = await searchQuotesOffThread(
        config.subtitleDbPath,
        searchQuery,
        QUOTE_MATCH_FTS_CANDIDATE_LIMIT,
        scope,
        ftsBudgetMs,
        {
          interactive: true,
          signal,
          mode: ftsMode,
          // bm25 on common phrases was multi-second; JS re-rank follows.
          orderBy: ftsMode === "phrase" ? "none" : "bm25",
        },
      );
      if (signal.aborted) {
        throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
      }
      if (ftsMode !== "phrase") {
        rememberQuoteMatchSearchCache(cacheKey, query, searchQuery, results, scopeKey);
      }
    }

    results = rankQuoteAutocompleteResults(query, results).slice(0, QUOTE_MATCH_CHOICE_LIMIT);
    const choices: ApplicationCommandOptionChoiceData[] = quoteSearchChoices(results);
    choices.push({
      name: QUOTE_REQUEST_AUTOCOMPLETE_LABEL,
      value: QUOTE_REQUEST_AUTOCOMPLETE_TOKEN,
    });

    console.info(
      JSON.stringify({
        event: "quote.autocomplete",
        interactionId: interaction.id,
        query,
        searchQuery,
        usedPrefixCache,
        fromScope: scopeKey || null,
        minQueryLength,
        resultCount: choices.length,
      }),
    );

    await finishQuoteAutocomplete(interaction, isCurrent, choices, query);
  } catch (error) {
    if (isBenignAutocompleteError(error)) {
      await safeAutocompleteRespond(interaction, [], { query, resultCount: 0 });
      return;
    }

    console.error(
      JSON.stringify({
        event: "quote.autocomplete_failed",
        query,
        fromScope: scopeKey || null,
        error: error instanceof Error ? error.message : "unknown error",
      }),
    );

    await safeAutocompleteRespond(interaction, [], { query, resultCount: 0 });
  }
}

async function respondFromAutocomplete(
  interaction: AutocompleteInteraction,
  config: Pick<AppConfig, "subtitleDbPath">,
): Promise<void> {
  const focused = interaction.options.getFocused(true);
  const prefix = focused.value.trim();

  try {
    const { isCurrent, signal } = quoteFromAutocompleteGuard.beginCancellable(
      QUOTE_FROM_AUTOCOMPLETE_KEY(interaction),
    );

    await yieldToEventLoop();
    if (await dropStaleQuoteAutocomplete(interaction, isCurrent, prefix)) {
      return;
    }

    const fromChoices = await listQuoteFromTitlesOffThread(
      config.subtitleDbPath,
      prefix,
      QUOTE_FROM_AUTOCOMPLETE_LIMIT,
      QUOTE_AUTOCOMPLETE_TIMEOUT_MS,
      { interactive: true, signal },
    );
    if (signal.aborted) {
      throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
    }

    const choices: ApplicationCommandOptionChoiceData[] = fromChoices.map((choice) => ({
      name: choice.label.slice(0, 100),
      value: choice.value.slice(0, 100),
    }));

    console.info(
      JSON.stringify({
        event: "quote.from_autocomplete",
        interactionId: interaction.id,
        query: prefix,
        resultCount: choices.length,
      }),
    );

    await finishQuoteAutocomplete(interaction, isCurrent, choices, prefix);
  } catch (error) {
    if (isBenignAutocompleteError(error)) {
      await safeAutocompleteRespond(interaction, [], { query: prefix, resultCount: 0 });
      return;
    }

    console.error(
      JSON.stringify({
        event: "quote.from_autocomplete_failed",
        query: prefix,
        error: error instanceof Error ? error.message : "unknown error",
      }),
    );

    await safeAutocompleteRespond(interaction, [], { query: prefix, resultCount: 0 });
  }
}

export async function handleQuoteCommand(
  interaction: ChatInputCommandInteraction,
  jellyfin: JellyfinClient,
  config: Pick<
    AppConfig,
    "clipTempDir" | "subtitleDbPath" | "maxClipMb" | "maxClipSeconds" | "subtitleDefaultClipSeconds" | "subtitleQuotePaddingSeconds" | "audioLanguages" | "subtitleLanguages"
  >,
): Promise<void> {
  // Issue #142: ack first, work later. Discord gives us a 3-second budget
  // from interaction receipt to ack (reply or deferReply) before the token
  // is invalidated server-side. Anything we do before the ack is on a
  // shrinking clock - the post-Watchtower-recreate window saw "Unknown
  // interaction" failures because the rejection branches did
  // `interaction.reply(...)` after a token parse + db open + planning.
  // Defer immediately, then editReply for every outcome.
  await beginEphemeralClipPreview(interaction);

  const matchRaw = interaction.options.getString("match", true);
  const fromRaw = interaction.options.getString("from");
  const durationRaw = interaction.options.getString("duration");
  const paddingRaw = interaction.options.getString("padding");
  const burnInSubtitles = interaction.options.getBoolean("subtitles") ?? false;
  const postAsSpoiler = interaction.options.getBoolean("spoilers") ?? false;

  if (matchRaw === QUOTE_REQUEST_AUTOCOMPLETE_TOKEN) {
    // The deferred reply is already ephemeral, so editReply with the select
    // menu still gates Movie/TV path selection behind the same private UX.
    await interaction.editReply({
      content: QUOTE_REQUEST_MEDIA_TYPE_PROMPT,
      components: [buildMediaTypeSelectMenu()],
    });
    return;
  }

  const token = parseQuoteMatchToken(matchRaw);
  if (!token) {
    await interaction.editReply(
      "Pick a quote from the autocomplete list, or use the `Can't find it? Submit a request` option to ask the bot to fetch the movie.",
    );
    return;
  }

  const index = openSubtitleIndex(config.subtitleDbPath);
  let match;
  let seriesByItemName: string | null = null;
  let scope: QuoteSearchScope | undefined =
    fromRaw && fromRaw.trim().length > 0 ? parseQuoteFromToken(fromRaw.trim()) ?? undefined : undefined;
  try {
    // Discord may submit the display label instead of the opaque token (#222).
    if (fromRaw && fromRaw.trim().length > 0 && !scope) {
      scope = index.resolveQuoteFromOption(fromRaw.trim()) ?? undefined;
    }
    if (fromRaw && fromRaw.trim().length > 0 && !scope) {
      await interaction.editReply(
        "Pick a title from the `from` autocomplete list (movie or series), or clear that option.",
      );
      return;
    }

    match = index.getCueMatch(token.itemId, token.startMs, token.endMs);
    if (scope?.kind === "seriesByItem") {
      seriesByItemName = index.getSeriesNameForItem(scope.itemId);
    }

    if (!match) {
      await interaction.editReply(
        "That quote match is no longer in the subtitle index. Run `make index-subtitles` and try again.",
      );
      return;
    }

    // Defence against autocomplete-then-change-from: if the user picked a
    // cue, then narrowed `from:` to a different title before submitting,
    // refuse rather than fetching a clip from the wrong work.
    if (scope?.kind === "series") {
      const matchSeries = match.seriesName ?? null;
      if (!matchSeries || matchSeries.toLowerCase() !== scope.seriesName.toLowerCase()) {
        await interaction.editReply(
          `That quote isn't from **${displayNameForScope(scope)}**. Re-run \`/quote\` with the matching title, or clear the \`from\` option.`,
        );
        return;
      }
    } else if (scope?.kind === "seriesByItem") {
      const matchSeries = match.seriesName ?? null;
      if (
        !seriesByItemName ||
        !matchSeries ||
        matchSeries.toLowerCase() !== seriesByItemName.toLowerCase()
      ) {
        await interaction.editReply(
          `That quote isn't from the selected series. Re-run \`/quote\` with the matching title, or clear the \`from\` option.`,
        );
        return;
      }
    } else if (scope?.kind === "movie") {
      if (match.itemId.toLowerCase() !== scope.itemId.toLowerCase()) {
        // Duplicate library copies: same title + year, movie cues only (#222).
        const scoped = index.getMovieIdentity(scope.itemId);
        const sameTitle =
          !!scoped &&
          match.itemType === "Movie" &&
          match.title.toLowerCase() === scoped.title.toLowerCase();
        const sameYear =
          scoped?.productionYear == null ||
          match.productionYear == null ||
          match.productionYear === scoped.productionYear;
        if (!sameTitle || !sameYear) {
          await interaction.editReply(
            `That quote isn't from the selected movie. Re-run \`/quote\` with the matching title, or clear the \`from\` option.`,
          );
          return;
        }
      }
    }
  } finally {
    index.close();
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
    await interaction.editReply(planned.message);
    return;
  }

  console.info(
    JSON.stringify({
      event: "quote.requested",
      command: "quote",
      userId: interaction.user.id,
      itemId: planned.plan.itemId,
      cueStartSeconds: planned.plan.cueStartSeconds,
      durationSeconds: planned.plan.durationSeconds,
    }),
  );

  const item = await jellyfin.getItem(planned.plan.itemId);
  const label = item ? jellyfin.formatItemLabel(item, planned.plan.kind) : "Quote clip";

  await deliverClipPreview({
    interaction,
    jellyfin,
    config,
    command: "quote",
    plan: planned.plan,
    previewLines: [
      `> ${planned.plan.quoteText}`,
      `-# **${label}** @ ${formatTimestamp(planned.plan.cueStartSeconds)}`,
    ],
    burnInSubtitles,
    postAsSpoiler,
    quoteParams: {
      matchRaw,
      durationRaw,
      paddingRaw,
      burnInSubtitles,
    },
  });
}
