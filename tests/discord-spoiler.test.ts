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
  test("spoilers quote lines and leaves Requested by outside", () => {
    const content = formatPublicQuotePostContent({
      previewLines: ["> Fuzzy Wuzzy was a woman?", "-# **[Movie] See No Evil (1989)** @ 26:21"],
      requesterUserId: "563807698223890442",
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
