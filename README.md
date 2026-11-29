# Dreamina Setup from Konrad

> [!WARNING]
> **USE AT YOUR OWN RISK.** This is an unofficial, experimental open-source project and is **not affiliated with, endorsed by, or supported by ByteDance, CapCut, or Dreamina**. Automating consumer accounts may violate platform Terms of Service and **can result in account warnings, temporary locks, permanent bans, or loss of paid credits**. This software is provided **"AS IS"** with zero warranty and zero liability. Do **not** run this on an account or credit balance you cannot afford to lose.

Turn your own ByteDance Dreamina account into a local, **Zero-CDP REST API** for **Seedance 2.5**, **Seedance 2.0**, **Veo 3.1**, **Gemini Omni 1.2**, **Wan 3.0**, and **HappyHorse 1.1**.

Zero external npm runtime dependencies. Runs on Node.js >= 22 + Chromium / Chrome for Testing (or AliasMode Chromium) with an isolated MV3 extension bridge, built-in loopback proxy relay, AES-256-GCM encrypted credentials at rest, and durable multi-account job/credit queuing.

- **Don't want to self-host?** Get managed hosting + a dedicated static ISP IP for **$30/mo** (+$15/mo per extra account) at [avatarity.dev/Dreamina-Setup-For-Free](https://avatarity.dev/Dreamina-Setup-For-Free).
- **Want a full-on managed setup?** Join the [Discord server](https://discord.gg/J92WETCATH) or message [@Raedchen_](https://x.com/Raedchen_).
- **Saved you hundreds of dollars on Seedance?** Leave a tip and a note in the Tip Jar at [avatarity.dev/Dreamina-Setup-For-Free/tip](https://avatarity.dev/Dreamina-Setup-For-Free/tip).

---

## Two Backends: Zero-CDP Browser OR Official Dreamina CLI (v0.4.0)

Pick the backend that fits your risk tolerance — both expose the **exact same REST API, multimodal endpoints, passive FIFO wait queue, and completion webhooks**:

| Backend | Best For | How Auth Works | Requirements |
| --- | --- | --- | --- |
| **`canvas-cli` (Recommended for risk-averse users)** | Single-account / personal workflows where zero browser automation matters most | Official CapCut/Dreamina OAuth Device Flow (`dreamina-canvas auth login`) | Official `dreamina-canvas` binary + eligible paid/Advanced Dreamina subscription |
| **`browser` (Default, Zero-CDP MV3 Bridge)** | Any Dreamina account tier, multi-account pools, all web models & promo seats | Persistent headed Chromium profile (`dreamina-capture-session.js`) | Chromium / Chrome for Testing + Safe Passive Mode (`concurrency=1`) |

### Risk-Averse Quick Start (Official `dreamina-canvas` CLI Backend)

1. Install ByteDance's official Dreamina Canvas CLI:
   - **macOS / Linux:** `curl -fsSL https://dreamina.capcut.com/canvas-cli/install.sh | bash`
   - **Windows PowerShell:** `irm https://dreamina.capcut.com/canvas-cli/install.ps1 | iex`
2. Set `DREAMINA_BACKEND=canvas-cli` in `.env`.
3. Authorize once via official OAuth and register your account:
   ```bash
   npm run cli-login
   ```
4. Start the REST API (`npm start`) — zero Chromium processes, official OAuth tokens, full FIFO queue + webhooks + multimodal support.

*(You can also mix both backends in one server by setting `"backend": "canvas-cli"` on specific accounts in `data/accounts.json` or calling `POST /v1/cli/auth/login` + `POST /v1/cli/auth/wait`.)*

---

## Safe Passive Mode & Account Protection (v0.2.0)

Consumer Dreamina accounts are monitored by ByteDance risk systems. Aggressive concurrency, robotic polling loops, headless Chromium, or cheap shared/datacenter VPNs can trigger bans. **v0.2.0 ships with Safe Passive Mode enabled by default** to keep your account safe over raw speed:

- **Concurrency = `1` per account** (`DREAMINA_DEFAULT_MAX_CONCURRENCY=1`) — no parallel bursts on a single consumer seat.
- **Human pacing & soft caps:** Randomized **`35s–65s` rest** between jobs (`DREAMINA_MIN_JOB_GAP_MS` / `DREAMINA_MAX_JOB_GAP_MS`), capped at **`12` videos/hour** and **`60` videos/day** per account (`429 ACCOUNT_PACE_LIMIT` with `retryAfterSec`).
- **Low-frequency jittered polling:** Waits `~18s` before the first status check, polls every `~12s ± 30%` with step-up backoff, reuses one persistent `workspaceId` (no repeated `workspace/create` spam), matches your real OS (`windows` / `mac` / `linux`), and throttles live `user_credit` checks to once per 15 minutes.
- **Headed by default + automatic `.env` loading:** Desktop runs headed (`DREAMINA_HEADLESS=false`) automatically so you never silently launch `--headless=new`.
- **Fail-closed ban/risk circuit breaker:** Immediately halts an account and closes its browser session on `ACCOUNT_BANNED` or `RISK_CHALLENGE` (6h quarantine), and applies exponential cooldown (`30m -> 4h`) on `RATE_LIMITED`.
- **Best practices:** Always use manual headed login (`dreamina-capture-session.js --headed`), run on your own home IP or a clean dedicated static ISP IP (never shared/datacenter VPNs), and warm up brand-new accounts gently.

---

## Why This Exists (720p Seedance 2.5 Reality)

| Provider | 720p Price / sec | vs. Dreamina Promo |
| --- | ---: | ---: |
| fal.ai | `$0.473/s` | 10.9x more expensive |
| WaveSpeed AI | `$0.360/s` | 8.3x more expensive |
| Kie.ai | `$0.315/s` | 7.3x more expensive |
| Higgsfield | `$0.265/s` | 6.1x more expensive |
| ByteDance Official (BytePlus) | `$0.231/s` | 5.3x more expensive |
| Avatarity Enterprise (`/seedance`) | `$0.173/s` | -25% off official, 100+ concurrency |
| **Self-Hosted Dreamina Ultra Promo** | **`~$0.043/s`** | **81% cheaper than official** |

---

## Fast Setup With Claude Code (Recommended)

This repository includes a dedicated [`CLAUDE.md`](./CLAUDE.md) playbook so Claude Code, Cursor, or any coding agent can set everything up for you automatically.

Clone the repo, open Claude Code in the folder, and paste:

```text
Read CLAUDE.md and set up this Dreamina API server on my machine.
Verify Node >= 22, locate or install a Chromium / Chrome for Testing binary that supports --load-extension, create .env with a random DREAMINA_API_KEY, run npm run check, start the server, walk me through logging into my Dreamina account once, and run a 480p 4-second test video to verify it works end to end.
```

---

## Manual Quick Start

### Requirements
- **Node.js >= 22** (uses built-in `node:http`, `node:crypto`, `node:test`, zero `npm install` needed)
- **Chromium / Chrome for Testing / AliasMode Chromium** (Note: branded Google Chrome 137+ removed `--load-extension`, so use Chromium, Playwright's bundled Chromium, Chrome for Testing, or AliasMode Chromium)
- A **Dreamina** account (`dreamina.capcut.com`)
- *(Optional but recommended for servers)* A dedicated static ISP HTTP/SOCKS5 proxy per account

### 1. Clone and configure

```bash
git clone https://github.com/konradschrein-star/Dreamina-Setup-from-Konrad.git
cd Dreamina-Setup-from-Konrad
cp .env.example .env
```

Edit `.env`:
- Set `DREAMINA_API_KEY` to a random hex secret (e.g. `openssl rand -hex 24`).
- Set `CHROME_EXECUTABLE` to your Chromium / Chrome for Testing binary path (or leave blank to auto-detect).

### 2. Run the verification suite

```bash
npm run check
```

### 3. Capture your Dreamina session (one-time browser login)

```bash
node scripts/dreamina-capture-session.js \
  --profile dreamina_01 \
  --country US \
  --headed
```

Sign in to Dreamina in the opened browser window. Once logged in, close or press Enter as prompted so cookies flush cleanly to `data/dreamina-profiles/dreamina_01`.

*(For headless email/password login with a proxy, see `scripts/dreamina-login.js` or `POST /v1/accounts/connect`.)*

### 4. Start the API server

```bash
npm start
```

### 5. Generate your first video

```bash
curl -X POST http://127.0.0.1:5981/v1/video/generate \
  -H "Authorization: Bearer YOUR_DREAMINA_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "seedance-2.5",
    "prompt": "Slow tracking shot across a foggy pine valley at sunrise, natural cinema lighting",
    "resolution": "720p",
    "duration": 5,
    "aspectRatio": "16:9",
    "wait": false
  }'
```

Poll `GET /v1/jobs/<jobId>` until `status` is `completed`, then download the MP4 from `GET /v1/media/<filename>`.

---

## Multimodal Video Capabilities (v0.3.0)

Every media field accepts a **remote HTTPS URL**, a **base64 data URI** (`data:image/png;base64,...`), a **local file path**, or a **pre-uploaded Dreamina asset object** (`{ imageUri }` / `{ vid }`). Assets upload automatically through Dreamina's ImageX (`scene: 2`) and VOD (`scene: 1`) AWS4-signed pipelines (routed through your bound proxy when configured).

### 1. Start Frame / End Frame / Start + End Frame Interpolation
```bash
curl -X POST http://127.0.0.1:5981/v1/video/generate \
  -H "Authorization: Bearer YOUR_DREAMINA_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "seedance-2.5",
    "prompt": "Slow cinematic camera push transitioning seamlessly from dawn to night",
    "firstFrame": "https://example.com/start.png",
    "lastFrame": "https://example.com/end.png",
    "resolution": "720p",
    "duration": 5,
    "wait": false
  }'
```
*(Provide only `firstFrame` / `startFrame` / `imageUrl` for standard Image-to-Video, only `lastFrame` / `endFrame` for end-frame anchoring, or both for start-to-end interpolation.)*

### 2. Omni Reference (Reference Images, Reference Videos, Reference Audios)
Up to **9 `referenceImages`**, **3 `referenceVideos`** (max 15s total), and **3 `referenceAudios`**. Reference assets directly in your prompt using `@image1`, `@image2`, `@video1`, `@audio1`:
```bash
curl -X POST http://127.0.0.1:5981/v1/video/generate \
  -H "Authorization: Bearer YOUR_DREAMINA_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "seedance-2.5",
    "prompt": "Have the character from @image1 perform the camera movement from @video1 with the sound of @audio1",
    "referenceImages": ["https://example.com/character.png"],
    "referenceVideos": ["https://example.com/motion-ref.mp4"],
    "referenceAudios": ["https://example.com/voice.mp3"],
    "resolution": "720p",
    "duration": 5,
    "wait": false
  }'
```

### 3. Start Video (Extend), End Video, Start + End Video & Video Edit
- **Extend from a start video:** pass `"startVideo": "/path/to/clip.mp4"` (or `"extendVideo"`).
- **Bridge start video to end video:** pass both `"startVideo"` and `"endVideo"` (or reference them explicitly with `@start_video` and `@end_video` in `prompt`).
- **End reference video only:** pass `"endVideo": "https://example.com/ending.mp4"`.
- **Edit a video segment:** pass `"editVideo": "/path/to/clip.mp4"`, `"editStartMs": 1000`, `"editEndMs": 4000`.
- **Pre-upload once & reuse across renders:** call `POST /v1/media/upload-image`, `POST /v1/media/upload-video`, or `POST /v1/media/upload-audio`, then pass the returned `asset` object directly into `/v1/video/generate`.

---

## Passive FIFO Wait Queue & Completion Webhooks (v0.4.0)

Built for **n8n**, **Make**, **Zapier**, and batch Python/Node scripts that want to fire off a batch of videos without tripping rate limits or writing retry loops:

- **Automatic FIFO queueing:** When `wait: false` (or `queue: true`) is passed and all accounts are busy (`concurrency=1`) or resting between jobs, the server enqueues the job (`202 { status: "queued", queuePosition }`, up to `DREAMINA_MAX_QUEUE_DEPTH=25`) and drains it strictly one by one obeying your Safe Passive Mode rest gaps and hourly/daily caps. Pass `"queue": false` if you want immediate `409` fail-fast behavior.
- **Cancel queued jobs:** Call `DELETE /v1/jobs/<jobId>` to remove any waiting job before it starts.
- **Completion webhooks:** Pass `"webhookUrl": "https://your-app.com/dreamina-hook"` on `POST /v1/video/generate`. The server validates against private/loopback SSRF and POSTs `job.completed` or `job.failed` JSON (with 1 automatic retry on 5xx/network error) as soon as your video finishes.

```bash
curl -X POST http://127.0.0.1:5981/v1/video/generate \
  -H "Authorization: Bearer YOUR_DREAMINA_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "seedance-2.5",
    "prompt": "Slow dolly across rain-slicked neon alley at dusk",
    "resolution": "720p",
    "duration": 5,
    "wait": false,
    "webhookUrl": "https://your-n8n-or-app.example.com/webhook/dreamina"
  }'
```

---

## How the Zero-CDP Architecture Works

1. **No Playwright / Patchright / `--remote-debugging-port`:** Launches Chromium with zero DevTools protocol ports, avoiding `Runtime.enable`, `Error.stack` detection traps, and headless `1280x720` leaks.
2. **Native `webmssdk` Signing:** An isolated MV3 extension (`extensions/dreamina-bridge/`) connects over an authenticated loopback WebSocket (`127.0.0.1`) and runs API calls in `world: "MAIN"` using native `window.fetch()`, so Dreamina's own `webmssdk` attaches live `msToken`, `X-Bogus`, and `X-Gnarly` signatures.
3. **Built-In Proxy Auth Relay:** Authenticated HTTP/SOCKS5 proxies are terminated on a local loopback relay (`src/lib/local-proxy-relay.js`) so proxy credentials never leak into browser args or extension UI.
4. **Durable Queue & Credit Accounting:** `src/lib/job-ledger.js` persists every job in `data/jobs.json`, reserves credits before dispatch, enforces per-account concurrency slots, and reconciles exact `creditsSpent`.

---

## HTTP Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Service, pool, active-job, and available-credit health check |
| `GET` | `/v1/status` | Live status + active workers |
| `GET` | `/v1/supply/summary` | Per-account slots, reserved/available credits, active jobs |
| `GET` | `/v1/models` | All supported models, resolutions, and credit-per-second rates |
| `GET` | `/v1/cli/status` | Check official `dreamina-canvas` CLI install, version, OAuth status & credits |
| `POST` | `/v1/cli/auth/login` | Start official CapCut OAuth Device Flow (`verificationUriComplete` + `deviceCode`) |
| `POST` | `/v1/cli/auth/wait` | Finish OAuth Device Flow and auto-register the `canvas-cli` account |
| `POST` | `/v1/models/estimate` | Pre-flight credit cost estimate (`model`, `resolution`, `duration`) |
| `GET` | `/v1/accounts` | List configured accounts (all secrets redacted) |
| `POST` | `/v1/accounts/connect` | Connect a Dreamina account with optional proxy + AES-256-GCM storage |
| `POST` | `/v1/accounts/import` | Import an existing profile/account config |
| `GET` | `/v1/accounts/:id/credits` | Live credit balance lookup |
| `POST` | `/v1/media/upload-image` | Pre-upload an image (URL/base64/local path) to Dreamina ImageX |
| `POST` | `/v1/media/upload-video` | Pre-upload a reference video (max 15s) to Dreamina VOD |
| `POST` | `/v1/media/upload-audio` | Pre-upload a reference audio clip to Dreamina VOD |
| `POST` | `/v1/video/generate` | Submit T2V, I2V (start/end frames), Omni Reference, or start/end video job |
| `GET` | `/v1/jobs` & `/v1/jobs/:id` | List or poll durable video jobs (including `queuePosition` when queued) |
| `DELETE` | `/v1/jobs/:id` | Cancel a queued job before dispatch |
| `GET` | `/v1/media/:filename` | Stream or download completed MP4 files |

---

## Managed Hosting & Support

- **Managed Hosting ($30/mo + $15/mo per extra account, Dedicated IP included):** [avatarity.dev/Dreamina-Setup-For-Free](https://avatarity.dev/Dreamina-Setup-For-Free)
- **Full-On Managed Setup & Community:** [Join Discord](https://discord.gg/J92WETCATH) or contact [@Raedchen_](https://x.com/Raedchen_)
- **Tip Jar (Stripe + Custom Message):** [avatarity.dev/Dreamina-Setup-For-Free/tip](https://avatarity.dev/Dreamina-Setup-For-Free/tip)
- **Enterprise Seedance (`$0.173/s`, 100+ concurrency):** [avatarity.dev/seedance](https://avatarity.dev/seedance)

---

## Disclaimer & Liability (Use At Your Own Risk)

- **Unofficial tool:** This repository is an independent open-source project with no affiliation to ByteDance, CapCut, or Dreamina.
- **Account ban risk:** Even with Safe Passive Mode (`v0.2.0`) enabled, platform detection systems change without notice. Using this tool **may violate Dreamina/CapCut Terms of Service** and can result in account suspension, permanent bans, or forfeited credits.
- **No warranty, no liability:** By cloning, installing, or running this repository, you accept **100% responsibility** for how you use it and any resulting account, financial, or legal consequences. The author provides this code **"AS IS"** under the MIT License without warranty of any kind and will not compensate or replace banned accounts or lost credits.
- **Need a clean, ToS-safe enterprise option with zero consumer-account risk?** Use official BytePlus APIs or [Avatarity Enterprise Seedance (`$0.173/s`, 100+ concurrency)](https://avatarity.dev/seedance).

MIT Licensed. Use strictly at your own risk.
