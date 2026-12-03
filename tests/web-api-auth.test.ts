import { describe, expect, test } from "bun:test";
import {
  isGuildMemberPayload,
  parseDiscordGuildMember,
} from "../src/web-api/discord-oauth.ts";

describe("Discord guild membership gate", () => {
  test("accepts a member payload for the required guild", () => {
    const member = parseDiscordGuildMember({
      user: { id: "1", username: "radgey" },
      roles: ["role-a"],
      joined_at: "2024-01-01T00:00:00.000Z",
    });
    expect(member?.userId).toBe("1");
    expect(member?.username).toBe("radgey");
    expect(isGuildMemberPayload(member)).toBe(true);
  });

  test("rejects null / missing user", () => {
    expect(parseDiscordGuildMember(null)).toBeNull();
    expect(parseDiscordGuildMember({})).toBeNull();
    expect(isGuildMemberPayload(null)).toBe(false);
  });
});
