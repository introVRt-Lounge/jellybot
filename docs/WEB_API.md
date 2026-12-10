# Web try-it API

Guild-gated browser surface for introVRt Lounge members. Marketing/install/try-it UI lives on Cloudflare Pages (`web/`). The API rides the bot health port behind Traefik at `https://jellybot-api.introvrtlounge.com`.

## Enable

In prod `.env`:

```bash
WEB_API_ENABLED=1
DISCORD_CLIENT_SECRET=...          # Discord app OAuth2 secret (jellybot app)
# Membership gate for try-it (IntroVRt Lounge). Keep DISCORD_GUILD_ID for
# command sync primary (often Bottitesto) separate via WEB_API_GUILD_ID.
WEB_API_GUILD_ID=1103814778616557638
WEB_API_SITE_ORIGIN=https://jellybot.introvrtlounge.com
WEB_API_OAUTH_REDIRECT_URI=https://jellybot-api.introvrtlounge.com/api/v1/auth/callback
WEB_API_COOKIE_DOMAIN=.introvrtlounge.com
WEB_API_CORS_ORIGINS=https://jellybot.introvrtlounge.com
```

Register the redirect URI on the **jellybot** Discord application OAuth2 settings
(wardrobe Discord OAuth is the reference pattern; do not reuse that client).
Scopes used: `identify`, `guilds.members.read`.

Traefik: see `deploy/prod/docker-compose.host.example.yml` labels for
`jellybot-api.introvrtlounge.com` → container `:8080` (`/api/v1` + `/healthz` only).

## Routes

| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| GET | `/api/v1/auth/login` | no | Redirects to Discord |
| GET | `/api/v1/auth/callback` | no | Sets session cookie, redirects to site |
| POST | `/api/v1/auth/logout` | session | Clears cookie |
| GET | `/api/v1/auth/me` | session | `{ userId, username }` |
| GET | `/api/v1/quotes/suggest?q=` | session | Rate-limited suggest |
| POST | `/api/v1/quotes/preview` | session | Renders MP4 preview. Body: `matchToken`, optional `duration` (up to `MAX_CLIP_SECONDS`, default 240), `padding`, `subtitles` (bool). Response includes plan timing (`startSeconds`, `durationSeconds`, `paddingSeconds`) plus `downloadPath`. |
| GET | `/api/v1/quotes/preview/:id` | session | Downloads preview bytes |
| POST | `/api/v1/dmca/report` | no | Rate-limited ntfy notify |

Non-members get redirected to `/app?error=not_a_member`.

## Proving OAuth end-to-end

Use the headed Playwright handoff (operator logs into Discord once; agent reuses the persistent profile). Scripts: `scripts/playwright/discord-once-login.mjs` and `discord-hit-authorize.mjs`. Full runbook: `docs/DISCORD_SMOKE_TESTING.md` and skill `discord-user-token-smoke-testing`. Do not inject Discord user tokens into the browser to "skip" consent.

Sessions are in-memory on the bot process: a Watchtower recreate clears cookies' server side. Re-run the OAuth handoff (or Sign in again) after prod recreates.

Try-it Pages assets use short/no-cache headers in `web/_headers` so module deploys are not stuck behind Cloudflare's default multi-hour `app.js` cache.

## Traefik

Point `jellybot-api.introvrtlounge.com` at the jellybot container port `8080` (same as `/healthz`). Keep `/hooks/*` docker-DNS-only; marketing stays on Pages.

Use the first-level host `jellybot-api` (not `api.jellybot`): Cloudflare Universal SSL covers `*.introvrtlounge.com` only one label deep.
