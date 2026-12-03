import { describe, expect, test } from "bun:test";
import {
  parseWebQuotePreviewBody,
  webQuotePreviewJson,
} from "../src/web-api/preview-request.ts";

describe("parseWebQuotePreviewBody", () => {
  test("defaults missing fields", () => {
    expect(parseWebQuotePreviewBody(null)).toEqual({
      matchToken: null,
      duration: null,
      padding: null,
      burnInSubtitles: false,
    });
  });

  test("reads duration, padding, and subtitles flag", () => {
    expect(
      parseWebQuotePreviewBody({
        matchToken: "abc:1:2",
        duration: "8s",
        padding: "1",
        subtitles: true,
      }),
    ).toEqual({
      matchToken: "abc:1:2",
      duration: "8s",
      padding: "1",
      burnInSubtitles: true,
    });
  });
});

describe("webQuotePreviewJson", () => {
  test("includes plan timing for try-it controls", () => {
    const payload = webQuotePreviewJson(
      {
        id: "deadbeef",
        label: "[Movie] Jurassic Park (1993)",
        quoteText: "Are they heavy?",
        cueStartSeconds: 3668.4,
      },
      {
        kind: "movie",
        itemId: "item",
        startSeconds: 3667.4,
        endSeconds: 3675.4,
        durationSeconds: 8,
        quoteText: "Are they heavy?",
        cueStartSeconds: 3668.4,
        cueEndSeconds: 3669.7,
      },
    );
    expect(payload.downloadPath).toBe("/api/v1/quotes/preview/deadbeef");
    expect(payload.durationSeconds).toBe(8);
    expect(payload.startSeconds).toBe(3667.4);
    expect(payload.paddingSeconds).toBe(1);
  });
});
