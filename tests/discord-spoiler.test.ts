import { describe, expect, test } from "bun:test";
import {
  formatPublicQuotePostContent,
  wrapDiscordSpoiler,
} from "../src/discord/spoiler.ts";

describe("wrapDiscordSpoiler", () => {
  test("wraps text in Discord spoiler markers", () => {
    expect(wrapDiscordSpoiler("hello")).toBe("||hello||");
  });

  test("preserves multiline bodies inside one spoiler block", () => {
    expect(wrapDiscordSpoiler("> cue\n-# **Movie** @ 1:02")).toBe("||> cue\n-# **Movie** @ 1:02||");
  });

  test("does not double-wrap already spoiled text", () => {
    expect(wrapDiscordSpoiler("||already||")).toBe("||already||");
  });

  test("returns empty string unchanged", () => {
    expect(wrapDiscordSpoiler("")).toBe("");
    expect(wrapDiscordSpoiler("   ")).toBe("   ");
  });
});

describe("formatPublicQuotePostContent", () => {
  const previewLines = ["> Fuzzy Wuzzy was a woman?", "-# **[Movie] See No Evil (1989)** @ 26:21"];
  const requesterUserId = "563807698223890442";

  test("leaves quote lines visible by default (#263)", () => {
    const content = formatPublicQuotePostContent({
      previewLines,
      requesterUserId,
    });

    expect(content).toBe(
      [
        "> Fuzzy Wuzzy was a woman?",
        "-# **[Movie] See No Evil (1989)** @ 26:21",
        "-# Requested by <@563807698223890442>",
      ].join("\n"),
    );
    expect(content).not.toContain("||");
  });

  test("spoilers quote lines only when requested and leaves Requested by outside", () => {
    const content = formatPublicQuotePostContent({
      previewLines,
      requesterUserId,
      asSpoiler: true,
    });

    expect(content).toBe(
      [
        "||> Fuzzy Wuzzy was a woman?",
        "-# **[Movie] See No Evil (1989)** @ 26:21||",
        "-# Requested by <@563807698223890442>",
      ].join("\n"),
    );
  });
});
