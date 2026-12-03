import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const script = readFileSync(
  join(import.meta.dir, "../scripts/create-release-if-needed.sh"),
  "utf8",
);

describe("create-release-if-needed.sh", () => {
  test("filters to semver product tags only", () => {
    expect(script).toContain('select(test("^v[0-9]+\\\\.[0-9]+\\\\.[0-9]+$"))');
    expect(script).toContain("pr-attach-proof");
  });

  test("bumps with base-10 arithmetic", () => {
    expect(script).toContain("10#${minor}");
    expect(script).toContain("10#${patch}");
  });
});
