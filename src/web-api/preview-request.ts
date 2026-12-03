import type { QuoteClipPlan } from "../services/quote-request.ts";

export type WebQuotePreviewBody = {
  matchToken: string | null;
  duration: string | null;
  padding: string | null;
  burnInSubtitles: boolean;
};

export function parseWebQuotePreviewBody(body: unknown): WebQuotePreviewBody {
  const raw = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const matchToken = typeof raw.matchToken === "string" ? raw.matchToken : null;
  const duration = typeof raw.duration === "string" ? raw.duration : null;
  const padding = typeof raw.padding === "string" ? raw.padding : null;
  const burnInSubtitles =
    raw.subtitles === true ||
    raw.subtitles === "true" ||
    raw.subtitles === 1 ||
    raw.burnInSubtitles === true;
  return { matchToken, duration, padding, burnInSubtitles };
}

export function webQuotePreviewJson(
  preview: {
    id: string;
    label: string;
    quoteText: string;
    cueStartSeconds: number;
  },
  plan: QuoteClipPlan,
) {
  const paddingSeconds = Math.round((plan.cueStartSeconds - plan.startSeconds) * 1000) / 1000;
  return {
    previewId: preview.id,
    label: preview.label,
    quoteText: preview.quoteText,
    cueStartSeconds: preview.cueStartSeconds,
    startSeconds: plan.startSeconds,
    endSeconds: plan.endSeconds,
    durationSeconds: plan.durationSeconds,
    paddingSeconds,
    downloadPath: `/api/v1/quotes/preview/${preview.id}`,
  };
}
