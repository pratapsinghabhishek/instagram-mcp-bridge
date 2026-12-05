# Instagram Posting MCP — Installer Steps (for website)

## What this software is
A small local bridge that lets any AI post to Instagram and read insights, without opening the Instagram app. It creates a **temporary local server on your PC**. No cloud server in v1. Your Instagram token stays in a file on your PC (`.env`, git-ignored) — never sent to the AI, never pasted in chat.

## Install — for normal users (one click, no commands)
**You do NOT need to run any `npm` or `node` command.**
1. Open the installer website, pick Windows / Mac / Linux, click **Download**.
2. Double-click the downloaded file. Your computer asks permission — **Yes / No**. Click **Yes**.
3. Pick **auto-start (recommended, 5–10 MB RAM)** or **on-demand (On button)**. Done.
4. Connect Instagram once (below). The `npm install` / `node` steps further down are only for developers.

## How to uninstall (easy, two steps)
1. Tell any AI: "uninstall the Instagram MCP Bridge". The AI must ask you first.
2. Open the link it gives you. **Step 1:** "Do you want to uninstall this?" — No cancels, Yes goes to Step 2. **Step 2:** optional feedback, tick "delete my Instagram token and settings" (recommended), click the final **Uninstall** button. Only that click uninstalls. You will see **"Thank you for using us"**.

What it does (v1, posting only — 12 tools):
- post_reel, post_feed_image, post_story, schedule_post
- list_posts, get_post_insights, get_account_insights
- update_post_settings (comments on/off only — caption edit is NOT supported by Instagram Graph API, edit captions in the Instagram app)
- request_uninstall (starts the two-step uninstall flow — nothing is deleted until you click the final Uninstall button)
- set_startup_mode (switch auto-start / on-demand any time — the AI must ask you Yes/No first; only after you say Yes does it switch, no reinstall)

What it does NOT do in v1:
- It does NOT watch or judge a video (subtitles, titles, audio gaps). That is a separate project.
- It checks size / duration / ratio / caption length only, then posts after your approval.

Limits:
- Reels via API: under 90 seconds, under 100 MB, vertical 1080x1920, cover required.
- Caption + hashtags: max 2,200 characters.
- Needs a Business or Creator Instagram account, connected to a Facebook Page.
- Instagram Graph API needs a public https URL for video/image/cover, not a local file path. Use a public link, or set IG_PUBLIC_BASE_URL, or use dry-run first.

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
1. Instagram account must be Business or Creator, public, connected to a Facebook Page.
2. Create a Meta App at developers.facebook.com, add Instagram Graph API.
3. Add permissions: instagram_basic, instagram_content_publish, instagram_manage_insights, pages_read_engagement, pages_show_list.
4. Connect the Instagram account to the App, get a long-lived access token (~60 days, refresh before expiry).
5. Put IG_USER_ID and IG_ACCESS_TOKEN only in `.env` on your PC. Never paste the token in chat or share it.
6. Test read-only first: `list_posts` in dry-run, then with IG_DRY_RUN=false, still read-only, then a real post only after you approve the exact video, caption, hashtags and settings.

## How to connect your AI
### A. Local AI — Claude Code / Codex / VS Code (same PC, stdio, recommended)
The AI launches the bridge on demand. No port, no always-on server.
```json
{
  "mcpServers": {
    "instagram-posting": {
      "command": "node",
      "args": ["/path/to/instagram-mcp-bridge/dist/index.js"],
      "env": { "IG_DRY_RUN": "true" }
    }
  }
}
```
- Claude Code: `claude mcp add instagram-posting -- node /path/to/instagram-mcp-bridge/dist/index.js`
- Codex: add the block to `~/.codex/config.toml` under `[mcp_servers.instagram-posting]`
- VS Code / Copilot: add it to `.vscode/mcp.json`
- ChatGPT desktop app (if it supports MCP): same stdio block in its MCP settings. ChatGPT web chat cannot join a local MCP directly — use HTTP mode below, or Codex CLI.

### B. Remote AI — HTTP via Tailscale (e.g. cloud Muse)
1. On the PC, run: `node dist/index.js --http --port 8788` (or wake it with `wake-helper.js`).
2. Join the PC and the AI machine to the same Tailscale network.
3. In the remote AI MCP config, point it at `http://<tailscale-ip-of-pc>:8788/mcp` with header `X-MCP-Token: <your secret>`.

## Two modes — choose at install
The installer asks permission at install time:
1. **Recommended: Auto-start wake helper — only 5-10 MB RAM when your PC is on**
   `node wake-helper.js` listens on :8787 (reachable on this PC and over Tailscale, token-gated — never expose it directly to the public internet). A remote AI sends a secret wake signal, it starts the full bridge for a short time, and the bridge shuts itself off after 5 minutes idle. The AI can also turn it off with POST /stop.
2. **On-demand: On button / double-click**
   Run the bridge only when you need to post. Local AI launches it itself (stdio). For HTTP, run `npm run start:http`. It exits by itself after 5 min idle. Nothing runs when you are not posting.

Both modes clearly state: this creates a temporary local server on your PC.

## Safety / approval
- A publish tool must only be called after YOU have approved the exact video, caption, hashtags and settings. No tool posts silently.
- The bridge cannot see your approval — the AI calling it must ask you first, the same live Allow step used today.
- Revoke anytime in Meta Accounts Center / Meta App settings, or stop the bridge / wake helper.
