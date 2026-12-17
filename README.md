# Instagram Posting MCP — local bridge (v1.1.0)

**What this is:** a small, local-only MCP server that lets **any AI** post to
Instagram and read insights — without opening the Instagram app.

**What it is not (v1):** it does **not** watch or judge a video. Checking
subtitles, titles, audio gaps or visual quality is a separate project.
This bridge checks size / duration / ratio / caption length only, then posts.

**Local bridge:** this creates a **temporary local server on your PC**.
When it is off, nothing runs. Your Instagram token stays on your PC —
in the OS credential store (Windows DPAPI / macOS Keychain / Linux
Secret Service) where available, otherwise in the settings folder's
`config.json` (owner-only, git-ignored) — it is never sent to the AI,
never pasted in chat, and never shared with another user. A small
hosted backend exists only for the one-click Instagram login delivery,
temporary media URLs and the web-AI relay; it never stores your token
(see "Backend").

> **Honest current status (2026-12-14):** one-click "Connect
> Instagram" works now for the app team and invited testers; public
> access for other creators opens after Meta App Review. Until then,
> other users run the guided `--setup` wizard and connect their own
> Meta App (about 10-15 minutes, no review needed for your own
> account; see "How Instagram connects"). v1.1.0 is a real desktop
> app (Windows NSIS installer + macOS DMGs, built by CI — see
> `desktop/`); the installers are unsigned / not notarised and have
> not been installed on a real Windows PC or Mac yet. Local video
> files post directly; local images temp-upload or need a public URL
> (below).

## The 14 tools (8 posting/reading + 1 uninstall + 1 startup switch + 2 account selection + bridge_status + transfer_access)

| Tool | What it does |
|---|---|
| `list_accounts` | List the Instagram accounts on this bridge — id, username, which is default (never shows tokens) |
| `set_default_account` | Switch the default posting account — asks you Yes/No first, only switches after you say Yes (same confirm gate as `set_startup_mode`) |
|---|---|
| `set_startup_mode` | Switch between auto-start and on-demand any time, no reinstall — never switches silently: confirm=false only returns the Yes/No question to ask the user, confirm=true (after the user said Yes) switches and saves `startup_mode` to config.json (see "Switch startup mode any time" below) |
| `request_uninstall` | Start the uninstall flow — returns a one-time link; nothing is deleted until you click the final Uninstall button in your browser (see "How to uninstall" below) |
| `post_reel` | Publish a Reel — video < 90 s, < 100 MB, vertical 1080×1920, cover image optional (omitted = a video frame becomes the cover) |
| `post_feed_image` | Publish a feed photo |
| `post_story` | Publish a Story (image or video) |
| `schedule_post` | Schedule a reel / feed image (with Meta) or a story (local queue — PC + bridge must be running when due) for a future time; reel cover optional |
| `list_posts` | List recent posts / reels (read-only) |
| `get_post_insights` | Lifetime insights for one post (read-only) |
| `get_account_insights` | Account totals / trends (read-only) |
| `update_post_settings` | Turn comments on/off on a post |
| `bridge_status` | Report master power (on/off), approval mode and connected accounts — stays available while the bridge is OFF so an AI can explain why |
| `transfer_access` | Request moving bridge access to another AI (local or web) — executes nothing itself; the user approves in the app, optionally revoking the old AIs |

**Approval modes** (dashboard section 3, `approval_mode` in config.json,
fresh-read on every post): **Ask every time** (default) and **Draft first**
mean a posting tool called without `user_approved:true` publishes nothing
and returns a `needs_approval` draft summary for the AI to show you — it
re-calls with `user_approved:true` only after you approve that exact post
(in Draft mode the summary is a clean draft card shown verbatim).
**Auto-approve** publishes directly, and turning it on requires your
explicit consent in the dashboard (the consent time is recorded); you can
switch back any time. Auto-approve is **per-AI with a daily cap**
(dashboard section 3 → "Auto-approve limits"): only the AIs you tick
may publish without asking, only up to the cap (default 10/day);
any other AI, or a post after the cap, falls back to asking you.
Every posting decision is written to a local **audit log** (time, AI,
account, decision, media SHA-256 — no captions or file paths), shown
in the dashboard. In Ask/Draft mode the draft carries an
`approval_id`: the bridge **snapshots and hashes the exact media
bytes** at draft time (30-minute expiry), and the approved re-call
must present the same arguments + `approval_id` — it publishes the
snapshot, so editing the original file or caption afterwards cannot
change what goes out. (For public-URL media the URL is bound into
the approval, but Meta fetches the bytes at publish time, so changed
bytes at that URL would publish changed bytes — use a local file for
exact-bytes approval.) Pending drafts can also be approved or denied
in the dashboard, which is the fallback when a web AI prepared a
draft but cannot supply the file: drop the file into the dashboard
Post section and paste its caption. This controls only the bridge's own approval step —
your AI app's own allow/permission card (for example Muse's) is separate
and is not controlled by the bridge. `bridge_status` reports the mode.

**Instagram limits (Graph API):**
- Caption edit: **NOT supported** by Instagram Graph API — Meta documents no caption-edit endpoint for published media. Only comments on/off can be changed via API. Edit captions in the Instagram app.
- Reels via API: **under 90 seconds, under 100 MB**. A longer video must
  be posted from the Instagram app (app allows up to 3 min).
- Every file: under 100 MB. Caption + hashtags: max 2,200 characters.
- Needs a professional (**Business or Creator**) Instagram account.
  The main **Connect Instagram** route (Meta Unified Login) needs no
  Facebook Page: Meta lets you sign in with Instagram or Facebook,
  though a business-portfolio step may appear during sign-in. The
  optional Facebook route (for Page cross-posting) additionally needs
  the account connected to a Facebook Page you manage. Note: Meta restricts **Story**
  publishing through the API for some Creator accounts even when
  reels/feed work — if a story fails for that reason the bridge says
  so plainly; switch the account to Business in the Instagram app
  and reconnect, or post the story in the app.
- Instagram does not let this bridge list, edit or cancel a
  Meta-scheduled reel/feed post — check those in the Instagram app.
  Scheduled reels/feed use Meta's `published_at` — Meta publishes
  them even if this PC is off, and turning the bridge OFF does not
  cancel them. Scheduled **stories** are different: Meta scheduling does not cover
  them here, so the bridge keeps a local queue (persisted in
  config.json) and publishes when due from the dashboard/desktop app,
  the web relay, the MCP process, or via the wake helper starting the
  bridge. The PC must be on and the bridge running at the due time
  (auto-start recommended); if it is off, the story publishes late when
  the bridge next runs. Pending/failed stories are listed, and pending
  ones can be cancelled, in dashboard section 4.

**Local files vs public URLs — read this before a real post:**
- **Local VIDEO files just work** (reels, story videos, scheduled
  reels): pass the file path on this PC and the bridge uploads the
  bytes directly to Meta using Meta's resumable-upload flow — no
  public URL, no backend, no ticket. This includes BYOA `--setup`
  users. A local cover image is used only when a temp-upload ticket
  exists; otherwise a video frame becomes the cover and the result
  says so.
- Local **image** files (feed photo, story image, cover) need a
  public URL for Instagram's Graph API: if you connected via
  `--connect`, the bridge temp-uploads them through the backend
  invisibly (ticket issued at connect, auto-renewed by a rotating
  refresh credential) and deletes the file right after posting. BYOA
  users pass a public https URL, or set `IG_PUBLIC_BASE_URL` in `.env`
  to a folder where the file is publicly served and pass the local
  path — the bridge builds the URL from it.
- A public `https://…` URL can always be passed directly instead of
  a file path.
- In dry-run mode the bridge simulates the post and tells you exactly
  what it would have done.
If none of these apply, the tool fails with a clear message and **no
Instagram call is made**.

## Two modes — how it runs on your PC

### Mode 1 (recommended): auto-start wake helper — 5–10 MB RAM
The wake listener is built into the program (`--wake` mode; auto-start
entries run the program itself that way). `wake-helper.js` is the same
listener as a standalone file for source installs. When your PC is on
it uses only ~5–10 MB RAM. A remote AI sends it a secret wake signal,
it starts the full bridge for a short time, and the bridge shuts itself
off after **5 minutes idle** (`IDLE_TIMEOUT_MINUTES`). The AI can also
turn it off with `POST /stop`. The listener is reachable over the
Tailscale interface (so a remote AI can wake it) and every wake/stop
needs the secret token — never expose the PC directly to the public
internet; Tailscale only.

```bash
<program> --wake             # listener on :8787 (this PC + Tailscale, token-gated)
node wake-helper.js          # same, for source installs
curl http://127.0.0.1:8787/status
curl -X POST http://127.0.0.1:8787/wake -H "Content-Type: application/json" -d '{"token":"<WAKE_SECRET>"}'
```

### Mode 2: on-demand — double-click / On button
Run the bridge only when you need to post. Local AI launches it itself
(stdio mode, below); for HTTP mode run `npm run start:http`. It exits
by itself after 5 min idle. Nothing runs when you are not posting.

## Switch startup mode any time (no reinstall)

Your mood can change — so can the mode. Tell any AI "switch the bridge
to auto-start" (or "to on-demand") and it works instantly, no reinstall:

1. The AI calls `set_startup_mode` **without** confirmation first.
   That call changes **nothing** — it only returns the exact Yes/No
   question to ask you.
2. **You say Yes (or No).** Only if you say Yes does the AI call it
   again with `confirm=true`.
3. The bridge then writes `startup_mode` to `config.json` and
   creates/removes the OS auto-start entries — the tiny wake helper,
   plus the headless web relay (`--relay`) **if Web AI access is
   enabled**, so web AIs stay connected after a reboot. Turning Web
   AI access on or off updates the relay entry automatically when
   auto-start is on. The relay exits immediately when web access is
   off, and no entry restarts it after a clean exit, so it can never
   loop.
   - **Windows:** HKCU Run values `InstagramMCPBridge` (wake) and
     `InstagramMCPBridgeRelay` (relay) in your own user hive —
     **no admin needed**.
   - **macOS:** LaunchAgent plists
     `~/Library/LaunchAgents/com.instagram-mcp-bridge.plist` and
     `com.instagram-mcp-bridge.relay.plist` (RunAtLoad; restart only
     after a crash, never after a clean exit).
   - **Linux:** autostart files
     `~/.config/autostart/instagram-mcp-bridge.desktop` and
     `instagram-mcp-bridge-relay.desktop`.
4. Done — the switch is instant. The mode that is running right now is
   not affected; the new mode applies from the next login.

If the OS entry cannot be created/removed (missing tool, locked file,
permission error), the mode is **not** saved and the tool returns a
clear error saying what failed and how to fix it by hand — it never
pretends the switch worked, and the bridge keeps running. Uninstall
removes both auto-start entries either way (see "How to uninstall").

## Multiple Instagram accounts — pick which one a post goes to

One bridge can hold several Instagram accounts. A post always goes to
exactly **one** account — never to all of them at once.

- **See your accounts:** call `list_accounts`. It shows each account's
  short id, username, and which one is the default. It never shows
  tokens or full Instagram user ids.
- **Pick the default once:** tell your AI, e.g. "make @stud.playz the
  default account". The AI asks you first ("Do you want to make
  @stud.playz the default?") and only switches after you say Yes —
  exactly like the startup-mode switch. The default is saved in
  `config.json` (`default_account_id`).
- **Post to another account just once:** pass `account` on that one
  call (the id or the username from `list_accounts`), e.g.
  `post_reel(..., account: "builderji")`. The default does not change.
- **If you name an account that is not on this bridge,** the tool
  fails with a clear error and no Instagram call is made.

How accounts are stored: `config.json` holds an `accounts` list of
`{ id, username, ig_user_id, ig_access_token }` plus
`default_account_id`. If there is no list yet, the single account from
`.env` (`IG_USER_ID` / `IG_ACCESS_TOKEN`) is used as the default —
nothing about the old single-account setup changes.

How a second account gets added: through the dashboard — one-click
**Connect Instagram** (team/testers now, public after App Review) or
the own-Meta-App setup. There is no tool that adds an account with a
pasted token — never paste a token in chat, and never send one to
the AI. You approve on Meta and the bridge saves the new account
itself — you never edit a file. If that account was already
connected before, reconnecting just refreshes its token. Your
previous default account stays the default unless you ask your AI
to change it.

Token expiry: `list_accounts` shows how many days each token has
left, and warns when one expires within 7 days (or has already
expired) so you can reconnect in time. An account from the old
single-account setup shows unknown expiry — the bridge never
guesses a number.

## Install — for normal users (desktop app, no commands)

**You do NOT need to run any `npm` or `node` command.** That is only
for developers — see "Advanced / developers" below.

v1.1.0 is a real desktop app — a white window, a tray/menu-bar icon, a
desktop icon. No terminal, no browser tab. **Download only from
official sources** — the GitHub Release (the installer website links
there) or our TubeMarket listing. Never from a file-sharing link,
DM, ad, or re-upload site: a modified copy of an unsigned app cannot
be fully prevented, so the checksum + GPG signature below are your
proof the file is genuine:

- **Windows:** `Instagram Bridge_1.1.0_x64-setup.exe` — installs for
  your user only (no admin password), always creates a Desktop icon, a
  Start Menu entry, and a Settings → Apps entry for clean removal.
- **Mac Apple Silicon (M1/M2/M3…):** the `aarch64` `.dmg` — open it
  and drag **Instagram Bridge** into **Applications**.
- **Mac Intel:** the `x64` `.dmg`, same drag-to-Applications step.
- **Linux:** no desktop installer yet — use the single-file program
  (`chmod +x` it first, then run it; double-clicking opens the
  dashboard in your browser), or run from source (developers section).

**First-launch warnings (honest):** the installers are not code-signed
(no paid certificate) and the Mac app is not notarised, so Windows
SmartScreen / macOS Gatekeeper will warn the first time. First verify
the file: (1) SHA-256 checksum against `SHA256SUMS` (Windows
PowerShell: `Get-FileHash`, macOS Terminal: `shasum -a 256`);
(2) GPG signature — `gpg --import RELEASE-SIGNING-KEY.asc`, confirm
the fingerprint is `ECF44331323480946DE8CA701DD0739257C2E032` (ed25519/1DD0739257C2E032), then
`gpg --verify <file>.asc <file>`. Each release carries detached
`.asc` signatures for every installer and for `SHA256SUMS` itself,
signed locally by the maintainer after CI (the private key never
enters CI). Optionally paste the SHA-256 hash into VirusTotal search
to see the scan report for exactly this file. Only if the checks
pass: Windows **More info → Run anyway**; Mac **right-click the
app → Open → Open**. **Never import a certificate** into your PC or
disable Gatekeeper/SmartScreen — we will never ask you to, and the
checksum + signature are the checks that matter. See **SECURITY.md**.

**Your settings do not live next to the program** — they live in a
per-user settings folder (Windows: `%APPDATA%\InstagramPostingBridge`;
macOS: `~/Library/Application Support/InstagramPostingBridge`; Linux:
`~/.config/instagram-posting-bridge`). Updating keeps your Instagram
connection, Web AI access and settings, with no reconnect; settings
from an older version that sat next to the program file are copied
over automatically on first run (the old files stay as a backup).

Open the app: power switch, Connect Instagram, Connect your AI
(including Local AI / your own agent), approval mode, reel/story/feed
posting + scheduling, transfer requests, settings. Closing the window
hides it to the tray/menu bar and the bridge keeps running; only Quit
stops everything. **Manual mode** (default) runs it when you open it;
**Start at Login** (tray menu or dashboard setting) makes it
always-on. With no settings the bridge runs in dry-run mode (safe —
nothing is posted).

Connect Instagram once (below — read the honest status note at the
top first), connect your AI, then just tell your AI "post this reel".
Full install/uninstall detail: **INSTALL.md** and `desktop/README.md`.

## How to uninstall (everything goes by default)

Uninstalling removes **everything by default**: the app, the settings
folder (Instagram token and config), desktop/Start Menu entries,
every auto-start entry (app, wake helper, web relay), the
`instagram-bridge` entry in your AI tools' settings, and Web AI access
is switched off on the server too (best effort). Keeping your settings
so a reinstall reconnects instantly is an explicit opt-in checkbox,
off by default. Your Instagram posts stay on Instagram.

- **Windows:** Settings → Apps → Installed apps → **Instagram
  Bridge** → Uninstall. You are asked once whether to keep settings —
  the default answer deletes everything.
- **Mac:** tray/menu-bar icon → **Uninstall Instagram Bridge…** (tick
  "Keep my settings" only if you really want that), then **Quit** and
  drag **Instagram Bridge** from Applications to the Trash.
- **Any AI / dashboard:** tell your AI "uninstall the Instagram MCP
  Bridge" (it must ask you first — it cannot uninstall anything by
  itself) or use the dashboard's Uninstall button. Two steps — "Do
  you want to uninstall this?", then the final **Uninstall** button —
  and only that final click deletes anything. You see **"Thank you
  for using us"** when it is done.

## Advanced / developers (only place with commands)

```bash
cd instagram-mcp-bridge
npm install
npm run build
node dist/index.js --help        # usage, no token needed
node dist/index.js --list-tools  # the 14 tools, no token needed
npm run start:dry-run            # safe test, stdio mode, no real call
npm run package                  # build dist-package/ installer payload
npm run uninstall-server         # serve the uninstall page on localhost
```

Node 18+ required for this developer flow. Developer runs keep
settings in the repo folder (`BRIDGE_CONFIG_DIR` overrides; the
downloaded program uses the per-user settings folder above).
`ffprobe` (from ffmpeg) is optional but recommended — without it the
bridge cannot check a video's duration locally, says so in the
dashboard and in the post result, and still posts (Instagram rejects
reels over 90 seconds).

## How any AI connects

The dashboard's **Connect your AI** card has four sections:
**On this computer** (one-click Add for installed tools),
**Web AI** (Claude.ai / ChatGPT / Gemini — see below),
**Local AI / your own agent** (LM Studio, Open WebUI, Ollama routes,
your own code — see below and **LOCAL-AI.md**),
and **Any other AI** (copy-paste prompt + manual config).

### A. Local AI — on this computer (stdio, one-click)
The dashboard detects Claude Code, Codex, VS Code / Copilot, Cursor,
Claude Desktop, Gemini CLI and Windsurf (best-effort). Click **Add**
and the bridge is merged into that tool's user config — a timestamped
backup is saved first, only the `instagram-bridge` entry is touched,
and **Remove** undoes it. A config file that cannot be parsed is
never overwritten. No secret goes into any AI config; your Instagram
token stays in the bridge's OS credential store. Restart the AI tool
after adding.

Manual alternative — point `command` straight at the bridge program
(in the desktop app, the `instagram-bridge-core` sidecar inside the
install folder; the dashboard's copy buttons fill in the real path):

```json
{
  "mcpServers": {
    "instagram-bridge": {
      "command": "/path/to/instagram-bridge-core"
    }
  }
}
```

Developers running from source use `"command": "node"` with
`"args": ["/path/to/instagram-mcp-bridge/dist/index.js"]` instead.

- **Claude Code:** `claude mcp add --scope user instagram-bridge -- /path/to/program`
- **Codex:** `[mcp_servers.instagram-bridge]` in `~/.codex/config.toml`
- **VS Code / Copilot:** `~/.copilot/mcp-config.json` (`mcpServers`) or the
  VS Code user `mcp.json` (`servers`)
- **Cursor:** `~/.cursor/mcp.json` · **Claude Desktop:** its
  `claude_desktop_config.json` · **Gemini CLI:** `~/.gemini/settings.json`
  · **Windsurf:** `~/.codeium/windsurf/mcp_config.json` (best-effort)

### B. Local AI / your own agent — LM Studio, Open WebUI, Ollama, custom code

Run a model on this computer and give it the same 14 tools; the power
switch and approval mode apply exactly as they do to any other AI.
Your local model must support **tool calling** — very small models may
struggle with multi-step posting, so test with "list my Instagram
posts" first. Full guide with copy-paste configs and code:
**[LOCAL-AI.md](LOCAL-AI.md)**; the dashboard's **Local AI / your own
agent** section generates every config with this install's real path.

- **LM Studio (0.3.17+, native MCP):** copy the dashboard's LM Studio
  config into `~/.lmstudio/mcp.json` (merge the `instagram-bridge`
  entry if other servers are already listed), restart LM Studio, load
  a tool-calling model. Stdio — no port, no secret token.
- **Open WebUI (0.6.31+, native Streamable HTTP MCP):** set
  `MCP_SECRET_TOKEN` (your own long random value) in the settings
  folder's `.env`, start the bridge with `--http`, then in Open WebUI
  Settings → Integrations → External Tool Servers add
  `http://127.0.0.1:8788/mcp` with Bearer authentication using that
  token. Open WebUI in Docker uses
  `http://host.docker.internal:8788/mcp` instead. Older Open WebUI:
  `uvx mcpo --port 8000 --api-key <choose-an-api-key> -- <bridge program>`
  and add it as an OpenAPI tool server. HTTP mode listens on all
  interfaces (Docker/Tailscale) with the token as the gate — never
  expose port 8788 to the public internet.
- **Ollama:** honest note — Ollama itself is **not** an MCP host and
  cannot connect to this bridge directly. Use it through Open WebUI
  (Ollama as model backend), goose, or your own agent code.
- **Your own agent / any other MCP client:** copy the generic stdio
  config from the dashboard, or start from the minimal Python
  (LangChain MCP adapter + ChatOllama) and JavaScript (official MCP
  SDK) examples in LOCAL-AI.md — the dashboard generates both with
  the real command filled in.

Generated local-AI configs set `IDLE_TIMEOUT_MINUTES=1440` so the copy
your local AI launches does not idle-exit between chats (default is
5 minutes); the host app stops it when it quits.

### C. Web AI — Claude.ai / ChatGPT / Gemini
In the dashboard's **Connect your AI → Web AI** card, click **Enable
web access**, paste your personal Server URL into the web AI, and
approve it in the dashboard (check the code matches). Privacy,
plainly: your Instagram token is stored only on this PC and is never
sent to a web AI; at one-click Connect time it passes through our
server for the few seconds it takes to reach this PC, is never
stored there, and is saved only here. Web-AI requests do travel
through our relay server, so the relay sees the MCP request content
a web AI sends — captions, hashtags, account choice and any media
URL or file reference — and the bridge's reply. It does not receive
your Instagram token. Local AIs (stdio) do not use the relay at all. The dashboard lists each connected web AI
with a **Revoke** button: revoking disconnects it immediately, and if
you connect the same web AI again later you just approve it again in
the dashboard — no need to remove and re-add the connector. Keep this computer on while a web AI
posts, and turn **Auto-start at login** ON so the relay reconnects
after a reboot. Honest limits: Claude.ai is the most reliable (the
free plan includes 1 custom connector); ChatGPT posting may need a
paid plan; custom MCP in Gemini on the web is officially limited, so
the option may not appear on a normal account.

### D. Remote AI — HTTP via Tailscale (e.g. cloud Muse)
1. On the PC, run the bridge in HTTP mode: `<bridge program> --http`
   (developers: `node dist/index.js --http --port 8788`), with
   `MCP_SECRET_TOKEN` set in the settings folder's `.env` — live mode
   refuses to start without one. The wake helper can also start it.
2. Join the PC and the AI's machine to the same Tailscale network.
3. In the remote AI's MCP config, point it at:
   `http://<tailscale-ip-of-pc>:8788/mcp` with header
   `X-MCP-Token: <MCP_SECRET_TOKEN>` from `.env`.
4. Never expose port 8788 to the public internet — Tailscale only.

## How Instagram connects (one-time setup)

**One-click connect (app team / invited testers now, public after
Meta App Review):** double-click the program and click **Connect
Instagram** in the dashboard (or run `--connect`) — this is Meta
Unified Login: sign in with Instagram or Facebook, approve, then type
the short code that page shows into the bridge app (never share it).
No Facebook Page, no Meta App of your own, no token to copy. Your
Instagram account must be professional (Business/Creator) and Meta
may show a business-portfolio step — pick or create the portfolio
that owns your Instagram account. **Connect with Facebook**
(`--connect --facebook`) is optional, only for Facebook Page
cross-posting. Honest limit of the main route: it cannot post to a
Facebook Page (that always needs the Facebook connection). If Meta
says the app is not available to you, you are not invited yet — use
the alternative below.

**Optional Facebook cross-post:** every posting tool takes
`cross_post_facebook` (default false). Your AI must ask you first —
it never assumes. It needs the Facebook connection route and the
`pages_manage_posts` permission; if Facebook refuses, the Instagram
post still succeeds and the result explains why. In the dashboard
the toggle is disabled unless a Facebook-connected account is
selected.

**Alternative — guided setup with your OWN Meta App (~10-15 min):**
run the program with `--setup` and follow it step by step:

```
<program file> --setup        # developers: node dist/index.js --setup
```

The wizard walks you through, in plain language: (1) making your
Instagram account Business/Creator and linking a Facebook Page,
(2) creating your own free Meta App (Business type; name must not
contain Instagram/Insta/Gram/Facebook/FB/Meta), (3) adding the
Instagram and Facebook Login products and pasting one fixed local
redirect URI (`http://localhost:18787/oauth/callback`, copy button in
the dashboard) into Facebook Login settings, Newer apps may only offer **Facebook Login for Business** instead of Facebook Login: add that, create a configuration under Facebook Login for Business → Configurations (General, user access token, Pages + Instagram accounts assets, the same 6 permissions), and paste the redirect URI into Facebook Login for Business → Settings. Honest note: that newer BYOA path is not yet verified end-to-end on a fresh app. Then (3) entering your App ID
+ App Secret and clicking **Connect with my app** — Facebook asks for
the 6 permissions itself (`instagram_basic`,
`instagram_content_publish`, `instagram_manage_insights`,
`pages_read_engagement`, `pages_show_list`, `pages_manage_posts`), you approve your Page
and Instagram account, and the approval returns to the bridge on this
PC. No Graph API Explorer, no permission ticking, no token to copy.
The token lasts ~60 days; the secret is used once and never saved.
(Manual token paste remains under "Advanced".) The
wizard finds your Instagram account itself, verifies it with a
read-only call, and only then saves it — token into your OS secure
store where possible. Nothing is saved if a check fails; re-running
`--setup` refreshes the token safely. For your own account Meta
needs no App Review and no business documents.


**Honest limit:** this alternative setup uses the Facebook Login
route, so a Facebook Page linked to your Instagram account is
required. The one-click **Connect Instagram** route above needs no
Page.

Never paste your token in chat or share it. If it ever leaks, revoke
it in your Meta App dashboard and run `--setup` again.

## Website (installer) — LIVE on GitHub Pages
The installer website is live (free, GitHub Pages, no domain needed):
**https://pratapsinghabhishek.github.io/instagram-mcp-bridge/installer-website/dist/ig-mcp-bridge-standalone.html**
— the standalone page, confirmed as the final frontend.
It is install-only: click to download, steps for Windows / Mac / Linux, a
small GUI box, and the two modes above (auto-start recommended, 5–10 MB
RAM — or on-demand On button). It states clearly that it creates a
temporary local server on the user's PC. Every user connects **their
own** Instagram with their own token — never Abhishek's. The same page
also exists as a Muse artifact ("Instagram MCP Installer"). The download
buttons still link the v1.0.0 GitHub Release; update them to the
v1.1.0 desktop installers (Windows / macOS, plus `SHA256SUMS`,
`RELEASE-SIGNING-KEY.asc` and the `.asc` signatures) when that
release is published and signed, keeping the honest warnings:
Windows unsigned, macOS not notarised, not yet installed on a real
PC/Mac (see INSTALL.md). The page already carries the
official-download-only + checksum/GPG/VirusTotal-hash guidance.

## Backend — DEPLOYED (Render + Neon, live)
`backend/` — the hosted Postgres path adds one dependency, `pg`.
See **backend/README.md** for the full contract.
- **Live:** https://ig-bridge-backend.onrender.com — `/health` returns
  `{"status":"ok","version":"1.1.0","storage":"local","db":"postgres"}`
  (the version tracks the bridge version; a fresh deploy reports the
  version it was built from).
  Render free web service `ig-bridge-backend` (Docker, Node 24) +
  Neon free Postgres (`instagram-mcp-bridge`, ap-southeast-1, database
  `bridge`). Deployed 2026-12-03 via `render.yaml` Blueprint.
  Free-tier note: the service sleeps after 15 min idle and takes ~1 min
  to wake; nothing persistent lives on its disk.
- **One-click Connect (Meta Unified Login, main route):**
  `GET /oauth/unified/start` → FLB dialog (`prompt=login`, Instagram
  or Facebook sign-in, no Page) → `GET /oauth/unified/callback`
  exchanges the code for a Business Integration System User token
  (never expires), resolves the Instagram account via
  `/me/assigned_instagram_accounts`, and delivers it exactly like the
  Facebook route below. Needs `META_UNIFIED_CONFIG_ID` on the backend
  (503 with setup steps until set).
- **Facebook-route Instagram OAuth:** `GET /oauth/instagram/start` →
  Meta dialog → `GET /oauth/instagram/callback` exchanges the code for
  a short token, then a 60-day long-lived token, resolves the IG
  account, and delivers the token to the local installer on the user's
  PC. Delivery is belt-and-braces: the callback page tries a loopback
  POST from the user's browser (blocked by Private Network Access in
  some browsers), and the bridge polls `POST /oauth/instagram/result`
  over HTTPS to pick the result up itself. For that pickup the token
  rests in backend **process memory only** — hash-keyed by the
  delivery token, one-time retrieval, deleted on fetch, 10-minute
  hard TTL, never in the database or on disk, never logged. Pickup
  also requires a code the server generates at callback time and
  shows only on the callback page (the user types it into the app);
  a crafted start link cannot choose it.
- **Temp media URLs:** ticket-gated `PUT /media/upload` (100 MB max,
  mp4/mov/jpg/png/webp by magic bytes), returns a public URL for the
  Graph API, auto-deletes after 24h (or right after posting). Storage
  is pluggable: local filesystem (dev default) or S3-compatible
  (Cloudflare R2 / AWS S3 via SigV4 — signing verified against the AWS
  test vector, but untested against a live bucket).
- **Database:** SQLite (`data/bridge.db`, auto-created) for local dev,
  with 3 tables — `oauth_states` (single-use CSRF state, delivery-token
  hash only), `upload_tickets` (24h, max 5 uploads), `media_files`
  (temp index), plus anonymous `download_counts` aggregates. No IG
  token, no plain IG id, no IP, no user agent is ever stored. Hosted
  deploys use Postgres instead: adapter built (`src/db-pg.js`,
  picked by `src/dbAdapter.js` when `DATABASE_URL` is set), migration
  in `migrations/001_init.postgres.sql`. Deploy target decided
  2026-12-03 and deployed the same day: **Render free web service + Neon
  free Postgres** (`render.yaml` at the repo root).
- **Hosting-ready:** `Dockerfile` included (Node 24 Alpine, non-root,
  `/health` healthcheck, `npm ci` installs `pg`). Deployed on Render
  2026-12-03; Meta App "Posting MCP Bridge" (1852127846017295) has the
  redirect URI registered. See backend/README.md for the deploy steps.
- Run locally: `cd backend && cp .env.example .env && node src/server.js`
  (`npm test` runs the backend test suite, no network, fake Meta server).

## Security — see SECURITY.md for the full launch checklist
- **Token storage:** the Instagram token lives on the local PC only,
  in the OS credential store where available — Windows DPAPI (tied to
  your Windows user), macOS Keychain, Linux Secret Service — verified
  by read-back before any plain-text copy is removed. Where no store
  is available it falls back to plain text in the settings folder's
  `config.json` (owner-only 0600; readable by any program running as
  you — do not install untrusted software on the same account). It is
  never sent to the AI or uploaded anywhere. `.gitignore` blocks
  `.env`, `config.json`, `.wake-secret`. See SECURITY.md §4.
- HTTP mode requires `MCP_SECRET_TOKEN` (live mode refuses to start
  without one); the wake helper requires `WAKE_SECRET`. Without the
  secret, a request does nothing. Never expose ports 8787/8788 to the
  public internet — same computer, LAN firewall, or Tailscale only.
  Local stdio AI (LM Studio, generic config, your own agent) needs no
  token and opens no port.
- The bridge never logs a token. It logs only tool names, validation
  results and idle-off messages.
- Revoke any time: Meta App Dashboard → revoke the token, or
  uninstall the bridge (deletes token + settings by default).

## Updates — the software must stay updatable
The bridge only connects an AI to Instagram for posting today, but it
must be updatable later without rebuilding from scratch. Current version:
**1.1.0** — everywhere: `package.json`, `backend/package.json`,
`desktop/package.json`, `desktop/src-tauri/Cargo.toml`,
`desktop/src-tauri/tauri.conf.json`, `src/version.ts` (MCP
serverInfo + dashboard) and `backend/src/server.js` (`/health`).
Rules:
- **Versioning:** semantic versioning — bump every version above on
  every release (`node scripts/check-versions.mjs` verifies they all
  match; CI runs it as a guard and fails on a mismatched tag), and
  tag the release `v<version>` in GitHub. Pushes to `main` that touch
  bridge/desktop code, and version tags, build the desktop installers
  in CI and publish/update the GitHub Release with `SHA256SUMS` +
  `RELEASE-SIGNING-KEY.asc`; manual workflow runs build test
  artifacts only. CI cannot GPG-sign (private key stays in
  `.private/` on the maintainer machine): after CI, the maintainer
  runs `scripts/sign-release.sh v<version>` locally to verify the
  checksums, sign every installer + `SHA256SUMS` (detached `.asc`),
  upload the signatures, and record VirusTotal hash-report links in
  the release notes. A release is fully signed only once the `.asc`
  files are attached.
- **Backend:** push to `main` on GitHub → Render redeploys the service
  automatically (auto-deploy verified ON, "On Commit", branch `main`,
  2026-12-05). No manual deploy step.
- **Website:** push the rebuilt standalone file
  (`installer-website/dist/ig-mcp-bridge-standalone.html`) to `main` →
  GitHub Pages republishes it automatically (a few minutes).
- **Bridge on the user's PC:** no auto-update yet. An update means
  installing the new desktop app over the old one (same install path,
  so AI client entries keep working). Settings (`config.json`,
  `.env`, relay identity, startup mode) live in the per-user settings
  folder, **not** next to the program, so they survive updates; a
  legacy beside-the-file config is migrated (copied, never
  overwritten) on first run. Never ask the user to reconnect
  Instagram after an update unless the token itself expired.
- **Future:** the bridge checks its own version against the
  latest GitHub release and tells the user an update is available —
  it never updates itself silently.
- **Database:** schema changes go through a new numbered migration
  (`migrations/002_*.postgres.sql`), never by editing `001` after it
  has run in production.

## Files

```
package.json / tsconfig.json
.env.example / .gitignore
wake-helper.js            tiny wake listener (no dependencies)
uninstall.html            uninstall Step 1 + Step 2 page (localhost only)
INSTALL.md                install guide (desktop app + single-file + developers)
LOCAL-AI.md               LM Studio / Open WebUI / Ollama / your own agent guide
SECURITY.md               launch security checklist (code signing = blocker)
INSTALLER-STEPS.md        steps for the installer website
desktop/                  Tauri v2 desktop shell + sidecar build (see desktop/README.md)
backend/                  hosted backend (one-click OAuth, temp media, web-AI relay)
.github/workflows/        desktop CI: build installers + publish GitHub Release
scripts/package.sh        builds dist-package/ installer payload (developers)
scripts/check-versions.mjs version guard (every version in the repo must match)
.private/                 NEVER committed: code-signing private key + GPG keyring (local only)
src/config.ts             .env / config.json loading, app-data settings folder + legacy migration, dry-run flag
src/version.ts            the one bridge version (serverInfo, dashboard, --help)
src/local-ai.ts           Local AI copy-paste configs (LM Studio / generic / HTTP / mcpo / examples)
src/gui.ts                local dashboard (127.0.0.1, per-launch token)
src/ai-clients.ts         one-click Add/Remove for installed AI tools
src/relay.ts              web-AI relay client (Claude.ai / ChatGPT / Gemini)
src/token-store.ts        OS credential store (DPAPI / Keychain / Secret Service)
src/validate.ts           size / duration / caption / schedule checks
src/instagram.ts          Meta Graph API client
src/tools.ts              the 14 MCP tools (8 posting/reading + request_uninstall + set_startup_mode + list_accounts + set_default_account + bridge_status + transfer_access)
src/startup.ts            set_startup_mode logic: confirm gate, per-OS wake+relay auto-start entries, status
src/uninstall.ts          one-time uninstall token + clean uninstall
src/uninstall-server.ts   serves uninstall.html on 127.0.0.1:8790
src/index.ts              stdio + HTTP entry, --help / --list-tools, idle-off
```

## License

MIT License — free, no cost. See [LICENSE](LICENSE). Copyright (c) 2026 Abhishek (pratapsinghabhishek). Anyone can use, copy, modify and share this software, but must keep the copyright notice and credit the author. No one can claim it as their own without credit.
