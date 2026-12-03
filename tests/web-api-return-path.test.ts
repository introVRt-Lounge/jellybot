import { describe, expect, test } from "bun:test";
import { normalizeReturnPath } from "../src/web-api/router.ts";

const config = {
  webApiSiteOrigin: "https://jellybot.introvrtlounge.com",
} as const;

describe("normalizeReturnPath", () => {
  test("keeps same-origin absolute paths", () => {
    expect(normalizeReturnPath("/app", config as never)).toBe("/app");
    expect(normalizeReturnPath("/app.html", config as never)).toBe("/app.html");
  });

  test("rejects backslash open-redirect tricks", () => {
    expect(normalizeReturnPath("/\\attacker.example", config as never)).toBe("/app");
  });

  test("rejects foreign origins", () => {
    expect(normalizeReturnPath("https://evil.example/phish", config as never)).toBe("/app");
  });

  test("rejects same-origin absolute URLs that normalize to scheme-relative paths", () => {
    expect(
      normalizeReturnPath("https://jellybot.introvrtlounge.com//attacker.example", config as never),
    ).toBe("/app");
  });
});
