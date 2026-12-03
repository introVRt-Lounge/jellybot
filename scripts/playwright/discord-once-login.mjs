#!/usr/bin/env node
/**
 * One-shot headed Discord login handoff for jellybot try-it smoke.
 * Operator logs into Discord in the visible Chromium window.
 * Script saves storageState, then drives /app OAuth to completion.
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const require = createRequire("/home/heavygee/.local/share/playwright-estate/package.json");
const { chromium } = require("playwright");

const STATE_DIR = path.join(os.homedir(), ".local/state/jellybot");
const STATE_PATH = path.join(STATE_DIR, "discord-playwright-storage.json");
const STATUS_PATH = path.join(STATE_DIR, "discord-login-status.json");
const PROFILE_DIR = path.join(STATE_DIR, "chromium-profile");
const APP_URL = "https://jellybot.introvrtlounge.com/app";
const LOGIN_WAIT_MS = 15 * 60 * 1000;

function writeStatus(patch) {
  const prev = fs.existsSync(STATUS_PATH)
    ? JSON.parse(fs.readFileSync(STATUS_PATH, "utf8"))
    : {};
  const next = { ...prev, ...patch, updatedAt: new Date().toISOString() };
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(STATUS_PATH, JSON.stringify(next, null, 2));
  console.log(JSON.stringify(next));
}

async function discordLoggedIn(page) {
  const url = page.url();
  if (/discord\.com\/(channels|app|activity)/.test(url)) return true;
  try {
    const token = await page.evaluate(() => {
      const raw = localStorage.getItem("token");
      if (!raw) return null;
      try {
        return JSON.parse(raw);
      } catch {
        return raw.replace(/^"|"$/g, "") || null;
      }
    });
    return Boolean(token && String(token).length > 20);
  } catch {
    return false;
  }
}

async function main() {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  fs.mkdirSync(PROFILE_DIR, { recursive: true, mode: 0o700 });
  writeStatus({
    phase: "launching",
    message: "Opening headed Chromium on your display. Log into Discord in that window.",
  });

  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: false,
    viewport: { width: 1280, height: 900 },
    ignoreHTTPSErrors: false,
    args: ["--disable-blink-features=AutomationControlled"],
  });
  const page = context.pages()[0] || (await context.newPage());

  await page.goto("https://discord.com/login", { waitUntil: "domcontentloaded" });
  writeStatus({
    phase: "awaiting_operator_login",
    message:
      "Chromium is open on DISPLAY. Log into Discord (QR or email). Do not close the window.",
    url: page.url(),
  });

  const deadline = Date.now() + LOGIN_WAIT_MS;
  while (Date.now() < deadline) {
    if (await discordLoggedIn(page)) break;
    await page.waitForTimeout(2000);
  }

  if (!(await discordLoggedIn(page))) {
    writeStatus({
      phase: "failed",
      message: "Timed out waiting for Discord login (15m).",
      url: page.url(),
    });
    await context.close();
    process.exit(2);
  }

  await context.storageState({ path: STATE_PATH });
  fs.chmodSync(STATE_PATH, 0o600);
  writeStatus({
    phase: "discord_logged_in",
    message: "Discord session captured. Driving jellybot try-it OAuth.",
    statePath: STATE_PATH,
    url: page.url(),
  });

  await page.goto(APP_URL, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1500);

  // Prefer an explicit login control; fall back to any button/link with Sign in / Discord / Login.
  const loginCandidates = [
    page.getByRole("button", { name: /sign in|log in|login|discord/i }),
    page.getByRole("link", { name: /sign in|log in|login|discord/i }),
    page.locator("button, a").filter({ hasText: /sign in|log in|discord/i }),
  ];
  let clicked = false;
  for (const loc of loginCandidates) {
    try {
      const first = loc.first();
      if (await first.isVisible({ timeout: 1500 })) {
        await first.click();
        clicked = true;
        break;
      }
    } catch {
      // try next
    }
  }
  if (!clicked) {
    // Hit API login directly with return_to so Discord authorize opens.
    await page.goto(
      "https://jellybot-api.introvrtlounge.com/api/v1/auth/login?return_to=" +
        encodeURIComponent(APP_URL),
      { waitUntil: "domcontentloaded" },
    );
  }

  writeStatus({ phase: "oauth_authorize", message: "On Discord authorize / redirect chain.", url: page.url() });

  // Authorize app if consent screen appears.
  const authorize = page.getByRole("button", { name: /authorize|accept|continue/i });
  try {
    if (await authorize.first().isVisible({ timeout: 8000 })) {
      await authorize.first().click();
      writeStatus({ phase: "oauth_clicked_authorize", url: page.url() });
    }
  } catch {
    // may already be authorized / auto-redirect
  }

  // Wait to land back on jellybot app (or error query).
  try {
    await page.waitForURL(/jellybot\.introvrtlounge\.com\/app/, { timeout: 60000 });
  } catch {
    // keep going; inspect final URL
  }
  await page.waitForTimeout(2000);

  const finalUrl = page.url();
  let meStatus = null;
  let meBody = null;
  try {
    const me = await page.evaluate(async () => {
      const r = await fetch("https://jellybot-api.introvrtlounge.com/api/v1/auth/me", {
        credentials: "include",
      });
      const text = await r.text();
      return { status: r.status, text };
    });
    meStatus = me.status;
    meBody = me.text.slice(0, 500);
  } catch (err) {
    meBody = String(err);
  }

  const ok =
    meStatus === 200 &&
    !/error=not_a_member/.test(finalUrl) &&
    /jellybot\.introvrtlounge\.com/.test(finalUrl);

  writeStatus({
    phase: ok ? "done" : "needs_review",
    message: ok
      ? "Try-it OAuth completed; /api/v1/auth/me returned 200."
      : "Finished browser flow but session check was not clean.",
    finalUrl,
    meStatus,
    meBody,
  });

  // Leave window open briefly so operator sees result, then close.
  await page.waitForTimeout(5000);
  await context.close();
  process.exit(ok ? 0 : 3);
}

main().catch((err) => {
  writeStatus({ phase: "failed", message: String(err?.stack || err) });
  process.exit(1);
});
