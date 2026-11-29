# CLAUDE.md — Agent Setup Playbook for Dreamina Setup from Konrad

> **MANDATORY AGENT NOTICE (USE AT YOUR OWN RISK):** Before connecting any Dreamina account or starting the server, explicitly inform the user that this is an **unofficial, experimental open-source tool used strictly at their own risk**. Automating consumer Dreamina accounts may violate platform Terms of Service and can result in account suspension, bans, or loss of credits. Never override Safe Passive Mode defaults (`concurrency=1`, pacing delays, hourly/daily caps) unless the user explicitly asks and acknowledges the increased ban risk.

This file gives Claude Code, Cursor, Codex, and other AI coding agents exact instructions to install, configure, verify, and operate this standalone Zero-CDP Dreamina API on the user's machine or VPS.

## Project Overview

- **Runtime:** Node.js >= 22 (`zero` external npm dependencies — do NOT run `npm install` unless installing a browser via `npx`).
- **Entry point:** `src/server.js` (started via `npm start`, verified via `npm run check`).
- **Core architecture:** Launches Chromium with **zero CDP** (`--remote-debugging-port` is never used), injects an isolated MV3 extension (`extensions/dreamina-bridge/`) that bridges back over an authenticated loopback WebSocket (`127.0.0.1`), and invokes Dreamina's `mweb/v1` + `commerce/v1` APIs natively inside `world: "MAIN"` so `webmssdk` signs requests cleanly.
- **Persistent state:** Stored inside `DREAMINA_DATA_DIR` (defaults to `./data`, gitignored): `accounts.json`, `jobs.json`, `proxies.json`, `media/`, and `dreamina-profiles/`.

---

## Step-by-Step Agent Setup Workflow

When the user asks you to set up this repo, execute these steps in order:

### 1. Verify Node.js >= 22
Run `node -v`. If below v22, ask the user to install Node 22 LTS (via `nvm`, `fnm`, Homebrew, or nodejs.org) before proceeding.

### 2. Locate or Install a Compatible Chromium Binary
**Important:** Official branded Google Chrome v137+ disabled `--load-extension`. You MUST use one of:
- **Chrome for Testing** (recommended on macOS/Windows/Linux):
  ```bash
  npx @puppeteer/browsers install chrome@stable --path ./.browsers
  ```
- **Playwright Chromium** (if already installed in `%LOCALAPPDATA%\ms-playwright` or `~/.cache/ms-playwright`, `src/lib/aliasmode-launch.js` auto-detects it on Windows).
- **System Chromium** (`/usr/bin/chromium` on Linux, `/Applications/Chromium.app/Contents/MacOS/Chromium` on macOS).
- **AliasMode Chromium** (optional, for multi-account VPS farms).

Verify the binary path exists and set `CHROME_EXECUTABLE=<absolute-path>` in `.env`.

### 3. Create `.env` Securely
Copy `.env.example` to `.env` if missing. Generate a cryptographically random `DREAMINA_API_KEY`:
```bash
node -e "console.log(require('node:crypto').randomBytes(24).toString('hex'))"
```
Never print the user's Dreamina password, session cookies, proxy passwords, or `DREAMINA_API_KEY` into git-tracked files or public logs.

### 4. Run Built-in Verification
```bash
npm run check
```
All syntax checks and `node --test` suites must exit `0` before starting the server.

### 5. Connect the User's Dreamina Account
Ask the user which backend they want:
- **Option 0 (Lowest Risk — Official `dreamina-canvas` CLI Backend, v0.4.0):** Best for risk-averse users with an eligible paid/Advanced Dreamina subscription who want zero browser automation:
  1. Install the official CLI (`curl -fsSL https://dreamina.capcut.com/canvas-cli/install.sh | bash` on macOS/Linux, `irm https://dreamina.capcut.com/canvas-cli/install.ps1 | iex` on Windows PowerShell).
  2. Set `DREAMINA_BACKEND=canvas-cli` in `.env`.
  3. Run `npm run cli-login` (or call `POST /v1/cli/auth/login` + `POST /v1/cli/auth/wait`) to complete official OAuth Device Flow and auto-register the account with zero Chromium.
- **Option A — Desktop / Headed Manual Session Capture (`browser` backend, works on any Dreamina tier):**
  ```bash
  node scripts/dreamina-capture-session.js --profile dreamina_01 --country US --headed
  ```
  Tell the user to log in manually inside the Chromium window that opens (Google, TikTok, or Email login all work). Wait until they are on `dreamina.capcut.com`, then press Ctrl+C so Chrome flushes cookies cleanly to `data/dreamina-profiles/dreamina_01`.

### Safe Passive Anti-Ban Defaults (v0.2.0)
To protect user accounts from ByteDance risk flags, the server enforces **Safe Passive Mode** by default (automatically loaded from `.env`):
- **Concurrency = `1`** per account (`DREAMINA_DEFAULT_MAX_CONCURRENCY=1`). Never push parallel jobs onto a single consumer account.
- **Human pacing:** `35–65s` randomized cooldown between jobs (`DREAMINA_MIN_JOB_GAP_MS` / `DREAMINA_MAX_JOB_GAP_MS`), capped at **`12` jobs/hour** and **`60` jobs/day** per account.
- **Gentle jittered polling:** Waits `~18s` before the first status check, polls every `~12s ± 30%` with step-up backoff, reuses one persistent `workspaceId` (no workspace spam), and refreshes live credit balances at most every 15 minutes.
- **Headed by default:** Desktop launches headed (`DREAMINA_HEADLESS=false`) because `--headless=new` raises ban risk.
- **Auto-quarantine circuit breaker:** Immediately halts an account on `ACCOUNT_BANNED` or `RISK_CHALLENGE` (6h quarantine) and applies exponential cooldown (`30m -> 4h`) on `RATE_LIMITED`.
- **Passive FIFO queue & webhooks (v0.4.0):** Async requests (`wait: false` or `queue: true`) automatically queue (`202 status: "queued"`, max `DREAMINA_MAX_QUEUE_DEPTH=25`) when slots are busy or pace-capped, drain strictly 1-by-1 obeying human gaps, support `DELETE /v1/jobs/:id` cancellation, and optionally POST `job.completed` / `job.failed` to `webhookUrl`.
- **Account safety rules:** Use your home IP or a clean dedicated static ISP IP (never cheap shared VPNs/datacenter IPs), never share one Dreamina account across multiple IPs, and warm up brand-new accounts gently.

- **Option B — API Email/Password Connect (Remote VPS Fallback Only):**
  Start the server (`npm start`), then call:
  ```bash
  curl -X POST http://127.0.0.1:5981/v1/accounts/connect \
    -H "Authorization: Bearer $DREAMINA_API_KEY" \
    -H "Content-Type: application/json" \
    -d '{
      "email": "user@example.com",
      "password": "USER_PASSWORD",
      "proxyCountry": "US",
      "proxyUrl": "http://user:pass@proxy-host:port"
    }'
  ```
  Note: On a Linux VPS without a display, run under Xvfb (`xvfb-run -a npm start` or a persistent `Xvfb :99` with `DISPLAY=:99 DREAMINA_HEADLESS=false`).

### 6. Verify Credits & Run a Cheap Smoke Render
1. Check health & credits:
   ```bash
   curl http://127.0.0.1:5981/health
   curl -H "Authorization: Bearer $DREAMINA_API_KEY" http://127.0.0.1:5981/v1/supply/summary
   ```
   Confirm `eligibleAccounts >= 1` and `availableCredits > 60`.
2. Run the cheapest smoke test (`seedance-2.5` `480p` `4s` = `60` credits):
   ```bash
   curl -X POST http://127.0.0.1:5981/v1/video/generate \
     -H "Authorization: Bearer $DREAMINA_API_KEY" \
     -H "Content-Type: application/json" \
     -d '{
       "model": "seedance-2.5",
       "prompt": "Ocean waves rolling onto a dark basalt beach at dusk, handheld cinema shot",
       "resolution": "480p",
       "duration": 4,
       "aspectRatio": "16:9",
       "wait": false
     }'
   ```
3. Poll `GET /v1/jobs/<jobId>` every 5–10 seconds until `status === "completed"`, then verify `mediaUrl` downloads a non-empty valid MP4.

---

## Troubleshooting Rules for Agents

- **`Extension did not connect within 60000ms`:** Almost always means branded Chrome 137+ ignored `--load-extension`. Switch `CHROME_EXECUTABLE` to Chrome for Testing or Chromium.
- **0 credits or `AUTH_REQUIRED`:** Re-run `dreamina-capture-session.js --profile dreamina_01 --headed` and ensure the browser closes gracefully (`SIGTERM`, not hard kill) so SQLite `Cookies-journal` flushes to disk.
- **VPS / Linux headless crashes:** Run `DREAMINA_HEADLESS=false` under `Xvfb :99` (`DISPLAY=:99`) rather than `--headless=new` for highest compatibility with Dreamina's web checks.
- **Proxy authentication errors:** Pass `http://user:pass@host:port` or `socks5://user:pass@host:port`; the built-in `local-proxy-relay.js` handles auth automatically on `127.0.0.1`.

## Security Invariants

- Never commit `.env` or anything under `data/`.
- Never enable `--remote-debugging-port` or introduce Playwright/Selenium into the runtime path.
- Keep `HOST=127.0.0.1` unless fronting with TLS/Nginx and a strong `DREAMINA_API_KEY`.
