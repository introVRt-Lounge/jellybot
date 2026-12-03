# Handoff — jellybot / openacp-jelly (2026-07-10)

## Workspace
- App: `~/coding/jellybot-dev` (`main`)
- Discord builderbot: `~/docker/openacp-jelly` → mounts this repo at `/workspace`
- Patches: `~/docker/openacp-base/`
- Reel sibling: `~/docker/openacp-reel` + `~/coding/introvrt/rafflemoviebot`
- Containers: `openacp-jelly`, `jellybot` (should be healthy)

## Done — do not re-open unless regressing

### 1) “Please sign in to continue” (~1h ACP cliff) — FIXED
- Long-lived `cursor-agent acp` used `getAccessToken()` with **no JWT expiry check**. HTTP path reminted; ACP did not.
- Auth-keeper was tried then **removed** — do not bring it back.
- Fix: `~/docker/openacp-base/scripts/patch-cursor-agent-auth-refresh.js`  
  Marker: `LOCAL_PATCH_getAccessToken_remint`  
  Wired into `apply-patches.sh` + jelly/reel entrypoints.
- Verified remint from planted expired JWT. Applied on jelly + reel.

### 2) Fake replies outside forum — FIXED
- Patch: `message-scope-forum-only` in `~/docker/openacp-base/patches/discord-adapter/`

### 3) Discord “This interaction failed” on /new — FIXED (2026-07-10)
- Cause: CommandRegistry `/new` returned `{type:'delegated'}`; Discord never got an ack within 3s.
- Fix: `~/docker/openacp-base/scripts/patch-discord-new-interaction.js`  
  Marker: `LOCAL PATCH: Discord-native /new + /newchat must win over CommandRegistry`  
  Prefer Discord-native `/new`/`/newchat`; defer other registry cmds; handle `delegated`.
- Applied to jelly + reel adapters; containers restarted healthy.

### 4) Quote bot (`jellybot` container)
- Autocomplete/debounce shipped as PRs #172 / #174. Unrelated to ACP auth.

## Parked
- OpenACP GitHub org 404 globally; npm + local `~/coding/openacp` @ `2026.518.2` still work.
- Don’t chase GitHub disappearance unless asked.

## Dirty jellybot-dev work (continue here)
Uncommitted on `main`:
```
 M .gitignore
 M docs/SMOKE.md
 M scripts/discord_smoke_support.py
 M scripts/smoke-dev-bot.py
 M scripts/test_discord_smoke_support.py
?? assets/jellybot_build_*.png
```
~421 lines smoke-harness work. Confirm before committing assets.

## Ops
- Cursor key: `~/.config/cursor/api-key.env` → `/run/secrets/cursor-api-key.env`
- After agent/plugin reinstall:  
  `~/docker/openacp-base/scripts/apply-patches.sh ~/coding/jellybot-dev`
- Cancelled sessions need `/new` or `/newchat` (no lazy-resume).

## Next
1. Confirm Discord `/new` works and a forum turn replies (no sign-in cliff).
2. Finish dirty smoke-script work; ask before commit/PR.
3. No auth-keeper. If sign-in regresses, check remint marker in cursor `index.js`.

## Prior transcript
`~/.cursor/projects/home-heavygee-coding-jellybot-dev/agent-transcripts/f158bf48-1593-41cd-b035-a704dff13da1/`
