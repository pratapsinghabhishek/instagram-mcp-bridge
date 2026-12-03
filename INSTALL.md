# INSTALL.md — One-click installer plan (launch / public ready)

> **For normal users: you do NOT need to run any command.**
> Download the installer for your computer, double-click it, answer
> Yes/No when it asks permission, pick auto-start or on-demand, done.
> The `npm` / `node` commands below are only for developers. They are
> in the "Advanced / developers" section at the bottom of this file.

## The user flow (non-tech, one click)

1. Open the installer website in Chrome (or any browser).
2. Pick your computer: **Windows** / **Mac** / **Linux**.
3. Click **Download**. One file downloads — nothing else to pick.
4. Double-click the downloaded file.
5. Your computer asks permission — **Yes / No** (Windows: User Account
   Control; Mac: "this app is from an identified developer" / Gatekeeper;
   Linux: your password prompt). Click **Yes** to install, **No** to cancel.
   The installer only installs this bridge — nothing else, no toolbar,
   no extra software, no browser changes.
6. The installer asks one question:
   - **(Recommended) Auto-start** — a tiny helper (5–10 MB RAM) starts
     when your PC is on. Your AI wakes the full bridge only when you
     need to post, and it turns itself off after 5 minutes idle.
   - **On-demand (On button)** — nothing runs until you double-click
     the bridge icon. It runs for a short time, your AI can turn it off,
     and it turns itself off after 5 minutes idle.
7. Done. The installer also writes your AI's MCP config for you
   (Claude Code / Codex / VS Code — it asks which AI you use, then
   adds the bridge for you). You never type a command.
8. Connect Instagram once (see "How to connect Instagram" below) —
   that part needs a few steps because Meta requires them, not because
   of us. After that, just tell your AI "post this reel".

The installer says, in plain words, on its first screen:
> "This installs a temporary local server on your PC. It only talks to
> Instagram (to post for you) and to your AI on this PC. Your Instagram
> token stays on your PC. Nothing is uploaded anywhere else."

## What the installer installs (only what is needed)

- The bridge itself (`dist/`, built TypeScript) + its runtime libraries.
- A bundled **Node 20 LTS runtime** — the user never installs Node.
- The tiny wake helper (`wake-helper.js`, ~5–10 MB RAM).
- The uninstall page + uninstall server (`uninstall.html`,
  `dist/uninstall-server.js`).
- Start-menu / Applications shortcuts + an **Uninstall** entry in the
  normal place (Windows: Settings → Apps; Mac: Applications → move to
  Trash runs the uninstaller; Linux: package manager remove).
- Optional: `ffmpeg` / `ffprobe` if the user wants the 90-second
  duration check on their own PC. If it is missing, the bridge warns
  instead of checking — it does not fail the install.

Install size target: under ~80 MB installed (Node runtime is most of
it; the bridge code itself is ~50 KB + ~15 MB of libraries).

## Packaging per OS (how the one-click file is made)

### Windows — Inno Setup (recommended) or NSIS
- Build the payload first: `npm run package` → `dist-package/instagram-mcp-bridge/`.
- Inno Setup script (`installer/windows/setup.iss`, to be added with the
  signed build) wraps the payload + a bundled Node 20 LTS runtime
  (from nodejs.org, `node-v20.x-win-x64.zip`, `node.exe` only) into
  `InstagramMCPBridgeSetup.exe`.
- What it does: copies files to `%LOCALAPPDATA%\Instagram MCP Bridge`,
  creates Start Menu shortcuts ("Instagram MCP Bridge", "Uninstall"),
  asks the auto-start question and, if chosen, writes the Run value
  `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\InstagramMCPBridge`
  pointing at the wake helper, and registers the uninstaller
  (`unins000.exe`) so Settings → Apps can remove it.
- UAC: the installer asks for elevation once (Yes/No). The bridge
  itself never needs admin rights to run.
- **Code signing is required before public launch** (see SECURITY.md).
  An unsigned `.exe` shows a Windows SmartScreen warning ("Windows
  protected your PC" → "More info" → "Run anyway"). That is expected
  for a new, unsigned app — it is not a virus warning, but most users
  will stop there, so do not launch publicly without a certificate.

### macOS — .dmg
- Payload + bundled Node 20 macOS binary → `InstagramMCPBridge.dmg`
  with the app dragged to `/Applications`.
- Apple Developer ID signing + notarisation (`notarytool`) are required
  before public launch, or Gatekeeper will block it ("cannot be opened
  because the developer cannot be verified"). Same idea as Windows
  code signing, different store.
- Auto-start (if chosen): a `LaunchAgent` plist at
  `~/Library/LaunchAgents/com.instagram-mcp-bridge.plist` that runs
  the wake helper at login.

### Linux — .deb and AppImage
- `.deb` (Debian/Ubuntu): installs to `/opt/instagram-mcp-bridge`,
  desktop file in `/usr/share/applications`, autostart file in
  `~/.config/autostart/` if auto-start is chosen.
- `AppImage`: single file, no install, double-click to run — the
  easiest option for users who do not want a package manager.
- The bundled Node binary is the Linux x64 / arm64 build, chosen by
  the download page (the page detects the OS and offers the right file).

## How to connect Instagram (one-time, a few steps — Meta requires this)

1. Instagram account → **Business or Creator**, connected to a
   Facebook Page (in the Instagram app).
2. Meta App at https://developers.facebook.com → create an app, add
   the **Instagram Graph API** product.
3. Permissions: `instagram_basic`, `instagram_content_publish`,
   `instagram_manage_insights`, `pages_read_engagement`,
   `pages_show_list`.
4. Generate a **long-lived access token** (~60 days) and copy your
   Instagram Business Account id (`IG_USER_ID`).
5. In the bridge's small setup window (opened by the installer), paste
   the two values. They are saved only in `.env` on your PC — never
   uploaded, never pasted in chat.
6. Test safe first: the setup window runs a dry-run `list_posts`
   check. Only then switch to live posting — and only after you
   approve each exact video + caption.

## How to connect your AI (easy)

- **Local AI (Claude Code / Codex / VS Code, same PC):** the installer
  asks which AI you use and adds the bridge to its MCP config for you.
  No typing. The AI then launches the bridge itself when you ask it
  to post.
- **ChatGPT desktop app (if it supports MCP):** same — the installer
  adds the same setting there.
- **ChatGPT web chat:** it cannot join a local MCP directly. Use the
  Codex CLI on your PC (which can), or the HTTP mode over Tailscale
  (the installer sets this up if you pick it). This limit is Meta /
  OpenAI's, not ours — the website says so plainly.
- **Remote AI (cloud Muse):** HTTP mode over Tailscale, with a secret
  token. Never expose the bridge port to the public internet.

Copy-paste card for the website (the user asked for this): the
installer website has a card that says "Copy and paste this prompt to
your AI to summarise what this bridge can do" — the prompt is:
> "Explain in my language, simply, what the Instagram MCP Bridge on
> my PC does, what it can post, what it cannot do, and how I uninstall
> it." — their own AI then explains it in their own language.

## Change the startup mode later (any time, no reinstall)

You picked a mode at install, but you can change your mind any time
— tell any AI "switch the bridge to auto-start" (or "to on-demand").
The AI must ask you Yes/No first; only after you say Yes does the
switch happen, instantly, with no reinstall. The mode is saved in
`config.json` (`startup_mode`) and the OS auto-start entry is
created/removed: Windows HKCU Run value (your user hive, **no admin**
needed for the switch), macOS LaunchAgent plist, Linux autostart
`.desktop` file. If the OS entry cannot be changed, the mode is not
saved and the AI tells you exactly what failed. See README.md
("Switch startup mode any time") and `src/startup.ts` for the code.

## How to uninstall (easy, two steps — see uninstall.html)

1. Tell any AI: "uninstall the Instagram MCP Bridge". The AI must
   ask you first — it cannot uninstall anything by itself.
2. Open the link the AI gives you.
   **Step 1:** "Do you want to uninstall this?" — No cancels,
   Yes goes to Step 2.
   **Step 2:** optional feedback + tick "delete my Instagram token
   and settings" (recommended), then click the final **Uninstall**
   button. Only that click starts uninstalling.
3. You see **"Thank you for using us"**. The bridge, wake helper and
   auto-start are gone. Your Instagram posts stay on Instagram.

You can also uninstall the normal way (Windows: Settings → Apps →
Instagram MCP Bridge → Uninstall), which opens the same two steps.

## Advanced / developers (this is the only place with commands)

```bash
npm install
npm run build
node dist/index.js --list-tools   # the 10 tools, no token needed
npm run start:dry-run             # safe test, stdio mode, no real call
npm run package                   # build dist-package/ installer payload
npm run uninstall-server          # serve the uninstall page on localhost
```

Node 18+ required for the developer flow. `ffprobe` (from ffmpeg) is
optional but recommended — without it the bridge cannot check a
video's duration locally and says so.
