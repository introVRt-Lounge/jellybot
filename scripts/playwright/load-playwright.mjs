/**
 * Resolve Playwright without hard-coding one developer's home path.
 *
 * Order:
 * 1. PLAYWRIGHT_ESTATE_PKG — path to package.json or install root
 * 2. ~/.local/share/playwright-estate (estate default)
 * 3. playwright from this checkout's node_modules (if installed)
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

function packageJsonCandidate(entry) {
  if (!entry) return null;
  if (entry.endsWith("package.json")) return entry;
  return path.join(entry, "package.json");
}

export function loadPlaywright() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    packageJsonCandidate(process.env.PLAYWRIGHT_ESTATE_PKG),
    path.join(os.homedir(), ".local", "share", "playwright-estate", "package.json"),
    path.join(here, "..", "..", "node_modules", "playwright", "package.json"),
    path.join(here, "node_modules", "playwright", "package.json"),
  ].filter((p) => p && fs.existsSync(p));

  const errors = [];
  for (const pkgJson of candidates) {
    try {
      const require = createRequire(pkgJson);
      return require("playwright");
    } catch (err) {
      errors.push(`${pkgJson}: ${err?.message || err}`);
    }
  }

  try {
    const require = createRequire(import.meta.url);
    return require("playwright");
  } catch (err) {
    errors.push(`import.meta.url: ${err?.message || err}`);
  }

  throw new Error(
    [
      "Playwright not found. Install estate Playwright, set PLAYWRIGHT_ESTATE_PKG to its package.json,",
      "or add a local playwright dependency.",
      ...errors.map((line) => `  - ${line}`),
    ].join("\n"),
  );
}
