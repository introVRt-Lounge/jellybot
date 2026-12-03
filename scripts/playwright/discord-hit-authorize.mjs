#!/usr/bin/env node
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const require = createRequire("/home/heavygee/.local/share/playwright-estate/package.json");
const { chromium } = require("playwright");

const STATE_DIR = path.join(os.homedir(), ".local/state/jellybot");
const PROFILE_DIR = path.join(STATE_DIR, "chromium-profile");
const STATUS_PATH = path.join(STATE_DIR, "discord-login-status.json");
const APP_URL = "https://jellybot.introvrtlounge.com/app";
const LOGIN_URL =
  "https://jellybot-api.introvrtlounge.com/api/v1/auth/login?return_to=" +
  encodeURIComponent(APP_URL);

function writeStatus(patch) {
  const prev = fs.existsSync(STATUS_PATH)
    ? JSON.parse(fs.readFileSync(STATUS_PATH, "utf8"))
    : {};
  const next = { ...prev, ...patch, updatedAt: new Date().toISOString() };
  fs.writeFileSync(STATUS_PATH, JSON.stringify(next, null, 2));
  console.log(JSON.stringify(next));
}

async function clickAuthorize(page) {
  const selectors = [
    page.getByRole("button", { name: /^Authorize$/i }),
    page.getByRole("button", { name: /Authorize/i }),
    page.locator('button:has-text("Authorize")'),
    page.locator('[type="submit"]:has-text("Authorize")'),
    page.locator("div[role=button]", { hasText: /^Authorize$/ }),
  ];
  for (const loc of selectors) {
    try {
      const el = loc.first();
      await el.waitFor({ state: "visible", timeout: 5000 });
      await el.click({ timeout: 5000 });
      return true;
    } catch {
      // next
    }
  }
  // Last resort: click any visible element whose text is Authorize
  return page.evaluate(() => {
    const nodes = [...document.querySelectorAll("button, div[role=button], a")];
    const hit = nodes.find((n) => /^\s*Authorize\s*$/i.test(n.textContent || ""));
    if (!hit) return false;
    hit.click();
    return true;
  });
}

async function main() {
  writeStatus({ phase: "authorize_retry", message: "Reopening profile to click Authorize." });
  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: false,
    viewport: { width: 1280, height: 900 },
    args: ["--disable-blink-features=AutomationControlled"],
  });
  const page = context.pages()[0] || (await context.newPage());

  await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2500);
  writeStatus({ phase: "oauth_authorize", message: "Loaded authorize/login chain.", url: page.url() });

  if (/oauth2\/authorize/i.test(page.url())) {
    const clicked = await clickAuthorize(page);
    writeStatus({
      phase: clicked ? "oauth_clicked_authorize" : "authorize_click_missed",
      message: clicked ? "Clicked Authorize." : "Could not find Authorize button.",
      url: page.url(),
    });
    if (!clicked) {
      await page.waitForTimeout(30000);
      await context.close();
      process.exit(4);
    }
  }

  try {
    await page.waitForURL(/jellybot\.introvrtlounge\.com\/app/, { timeout: 90000 });
  } catch {
    // fall through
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
      return { status: r.status, text: await r.text() };
    });
    meStatus = me.status;
    meBody = me.text.slice(0, 500);
  } catch (err) {
    meBody = String(err);
  }

  const ok = meStatus === 200 && !/error=not_a_member/.test(finalUrl);
  writeStatus({
    phase: ok ? "done" : "needs_review",
    message: ok
      ? "Try-it OAuth completed; /api/v1/auth/me is 200."
      : "Authorize flow finished but session check was not clean.",
    finalUrl,
    meStatus,
    meBody,
  });

  await page.waitForTimeout(4000);
  await context.close();
  process.exit(ok ? 0 : 3);
}

main().catch((err) => {
  writeStatus({ phase: "failed", message: String(err?.stack || err) });
  process.exit(1);
});
