# Instagram Posting MCP — Installer Steps (for website)

## What this software is
A small local bridge that lets any AI post to Instagram and read insights, without opening the Instagram app. It creates a **temporary local server on your PC**. Your Instagram token stays in a file on your PC (`.env` / `config.json`, git-ignored) — never sent to the AI, never pasted in chat. A small hosted backend exists only for one-click login delivery and temporary media URLs; it never stores your token.

> **Honest status (2026-12-13):** one-click "Connect Instagram" works now for the app team and invited testers; public access opens after Meta App Review — other users create their own Meta App (below) until then. The v1.0.0 files are unsigned/not notarised and have not been run on a real Windows PC or Mac yet. Posting a local file still needs a public URL.

## Install — for normal users (one click, no commands)
**You do NOT need to run any `npm` or `node` command.**
1. Open the installer website, pick Windows / Mac / Linux, click **Download**. Also download `SHA256SUMS` and `uninstall.html` from the same release.
2. Put the program file in its own folder with `uninstall.html` next to it. Check the SHA-256 checksum matches `SHA256SUMS` before running anything. Do **not** import any self-signed certificate into your trusted root store — we do not ask for that; the checksum is the check.
3. Expect a warning: Windows SmartScreen (unsigned) → More info → Run anyway; macOS Gatekeeper (not notarised) → right-click → Open. **Double-clicking opens a dashboard in your browser** (status, one-click Connect Instagram, alternative guided setup with your own Meta App ~10-15 min, Connect-your-AI card, test/post card) served locally from the user's PC only; it auto-closes after 15 minutes idle. Tech users can use `--status` (terminal) or `--setup` (terminal wizard). `--list-tools` should print 12 tools. One-click `--connect` works for the app team / invited testers now; public access after Meta App Review.
4. Connect Instagram once (below) and add the bridge to your AI's MCP config (below). There is no auto-start question at install in v1.0.0, and auto-start needs `wake-helper.js`, which is not in the single-file download yet. The `npm install` / `node` steps further down are only for developers.

## How to uninstall (easy, two steps)
1. Tell any AI: "uninstall the Instagram MCP Bridge". The AI must ask you first.
2. Open the link it gives you. **Step 1:** "Do you want to uninstall this?" — No cancels, Yes goes to Step 2. **Step 2:** optional feedback, tick "delete my Instagram token and settings" (recommended), click the final **Uninstall** button. Only that click uninstalls. You will see **"Thank you for using us"**.

What it does (v1, posting only — 12 tools):
- post_reel, post_feed_image, post_story, schedule_post
- list_posts, get_post_insights, get_account_insights
- update_post_settings (comments on/off only — caption edit is NOT supported by Instagram Graph API, edit captions in the Instagram app)
- request_uninstall (starts the two-step uninstall flow — nothing is deleted until you click the final Uninstall button)
- set_startup_mode (switch auto-start / on-demand any time — the AI must ask you Yes/No first; only after you say Yes does it switch, no reinstall)
- list_accounts (accounts on this bridge + which is default + token days left — never shows tokens)
- set_default_account (switch default posting account — Yes/No confirm first)

What it does NOT do in v1:
- It does NOT watch or judge a video (subtitles, titles, audio gaps). That is a separate project.
- It checks size / duration / ratio / caption length only, then posts after your approval.

Limits:
- Reels via API: under 90 seconds, under 100 MB, vertical 1080x1920. Cover image optional — omitted, a frame from the video becomes the cover.
- Caption + hashtags: max 2,200 characters.
- Needs a Business or Creator Instagram account, connected to a Facebook Page.
- Instagram Graph API needs a public https URL for video/image/cover, not a local file path. Use a public link, or set IG_PUBLIC_BASE_URL, or use dry-run first. (The backend temp-upload service exists but the bridge does not use it yet — a local file alone cannot be posted today.)

## Install — Windows (developers only — normal users use the one-click installer above)
1. Install Node.js 18+ from nodejs.org (LTS). Tick "Add to PATH".
2. Install ffmpeg (for the 90-second check): `winget install Gyan.FFmpeg` or download from gyan.dev, add to PATH. Check: `ffprobe -version`
3. Download the bridge zip from this website, extract to e.g. `C:\instagram-mcp-bridge`
4. Open PowerShell in that folder:
   ```
   npm install
   npm run build
   node dist/index.js --list-tools
   ```
5. Copy `.env.example` to `.env` and fill IG_USER_ID + IG_ACCESS_TOKEN (see Instagram steps below). Keep IG_DRY_RUN=true for the first test.

## Install — Mac (developers only)
1. Install Node.js 18+ (from nodejs.org, or `brew install node`).
2. Install ffmpeg: `brew install ffmpeg`
3. Download the bridge, extract, then in Terminal:
   ```
   npm install
   npm run build
   node dist/index.js --list-tools
   ```
4. Copy `.env.example` to `.env` and fill the Instagram values. Keep IG_DRY_RUN=true first.

## Install — Linux (developers only)
1. Install Node.js 18+ (NodeSource, or your distro package) and ffmpeg: `sudo apt install ffmpeg` (Ubuntu/Debian).
2. Download the bridge, extract, then:
   ```
   npm install
   npm run build
   node dist/index.js --list-tools
   ```
3. Copy `.env.example` to `.env` and fill the Instagram values. Keep IG_DRY_RUN=true first.

## How to connect Instagram
**One-click:** double-click the program and click **Connect
Instagram** in the dashboard, then approve your Page and Instagram
account on Facebook (app team / invited testers now; public access
after Meta App Review).

**Alternative:** follow the dashboard's "Use your own Meta App" setup
(~10-15 minutes, first time only; `--setup` is the terminal version). You
create your own free Meta App and connect your own Instagram account
— no Meta review or business documents needed for your own account.
Setup covers the Business/Creator + Page link, app creation
(Business type; no Instagram/Facebook/Meta words in the name), adding
the Instagram + Facebook Login products, pasting the fixed local
redirect URI `http://localhost:18787/oauth/callback` into Facebook
Login settings. Newer apps may only offer **Facebook Login for
Business** instead of Facebook Login: add that, create a configuration
under Facebook Login for Business → Configurations (General, user
access token, Pages + Instagram accounts assets, the same 5
permissions), and paste the redirect URI into Facebook Login for
Business → Settings. Honest note: that newer BYOA path is not yet
verified end-to-end on a fresh app. Then App ID + App Secret and one **Connect
with my app** click — Facebook requests the 5 permissions, you approve,
and the bridge gets a ~60-day token (secret never saved; no token
copy-paste). It verifies
read-only before saving; token goes to the OS secure store where
possible.
Never paste your token in chat. First test: ask your AI to list your
posts (read-only); real posts need your approval each time.

## How to connect your AI
Dashboard → **Connect your AI** card, three sections:
### A. On this computer — one-click (recommended)
Installed tools are detected automatically: Claude Code, Codex,
VS Code / Copilot, Cursor, Claude Desktop, Gemini CLI, Windsurf
(best-effort). Click **Add** — the bridge entry is merged into that
tool's user config (timestamped backup first, only our entry touched,
**Remove** undoes it; an unparseable config is never overwritten).
No secret is written into any AI config. Restart the AI tool after
adding. Manual fallback: copy the config block from the dashboard
("Any other AI" section) into the tool's MCP settings yourself.
### Web AI — Claude.ai / ChatGPT / Gemini (coming soon)
Browser AIs need a secure public HTTPS link to this PC plus OAuth —
that relay is the next build, not available yet. Planned: Claude.ai
first, then Gemini and ChatGPT, via Server URL + OAuth sign-in
(exact plan limits to be verified live). Until then use a local AI, or the
dashboard copy-paste prompt card + post form.
### B. Remote AI — HTTP via Tailscale (e.g. cloud Muse)
1. On the PC, run: `node dist/index.js --http --port 8788` (or wake it with `wake-helper.js`).
2. Join the PC and the AI machine to the same Tailscale network.
3. In the remote AI MCP config, point it at `http://<tailscale-ip-of-pc>:8788/mcp` with header `X-MCP-Token: <your secret>`.

## Two modes — switch any time via your AI (no install-time question in v1.0.0)
Honest gap: auto-start needs `wake-helper.js`, which is not inside the single-file download yet — download users are on-demand only for now.
1. **Recommended: Auto-start wake helper — only 5-10 MB RAM when your PC is on**
   `node wake-helper.js` listens on :8787 (reachable on this PC and over Tailscale, token-gated — never expose it directly to the public internet). A remote AI sends a secret wake signal, it starts the full bridge for a short time, and the bridge shuts itself off after 5 minutes idle. The AI can also turn it off with POST /stop.
2. **On-demand: On button / double-click**
   Run the bridge only when you need to post. Local AI launches it itself (stdio). For HTTP, run `npm run start:http`. It exits by itself after 5 min idle. Nothing runs when you are not posting.

Both modes clearly state: this creates a temporary local server on your PC.

## Safety / approval
- A publish tool must only be called after YOU have approved the exact video, caption, hashtags and settings. No tool posts silently.
- The bridge cannot see your approval — the AI calling it must ask you first, the same live Allow step used today.
- Revoke anytime in Meta Accounts Center / Meta App settings, or stop the bridge / wake helper.
