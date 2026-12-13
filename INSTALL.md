# INSTALL.md — One-click installer plan (launch / public ready)

> **For normal users: you do NOT need to run any command.**
> Download the program file for your computer, put it in its own
> folder, double-click it. The `npm` / `node` commands below are
> only for developers. They are in the "Advanced / developers"
> section at the bottom of this file.

## Release v1.0.0 — what is real (2026-12-05)

v1.0.0 ships as **single-file programs** (Node SEA — the bridge with
Node.js 20.20.2 built in), published on GitHub Releases. Full list,
checksums and signatures: `release-v1.0.0/MANIFEST.md`.

- Windows 64-bit: `instagram-mcp-bridge-v1.0.0-win-x64.exe` (73 MB)
- macOS Apple Silicon: `instagram-mcp-bridge-v1.0.0-macos-arm64` (90 MB)
- macOS Intel: `instagram-mcp-bridge-v1.0.0-macos-x64` (92 MB)
- Linux 64-bit: `instagram-mcp-bridge-v1.0.0-linux-x64` (100 MB)

**Honest limits of v1.0.0 — do not soften these:**
- These are single program files, NOT wrapped installers. There is
  no Inno Setup `.exe`, no `.dmg`, no `.deb`/AppImage — those need a
  Windows build machine (Inno Setup) and a Mac (dmg + notarisation),
  which this Linux build VM cannot do. So: no Start-menu shortcuts,
  no auto-start setup, no Settings → Apps uninstall entry. Your AI
  can switch startup mode for you later (`set_startup_mode`).
- The Windows file is **unsigned** (Authenticode signing needs
  `osslsigncode`, which could not be installed in this VM) — Windows
  SmartScreen WILL warn. The macOS files are **unsigned and not
  notarised** — Gatekeeper WILL block them at first launch
  (right-click → Open). A self-signed certificate is published
  with the release; it proves the file came from the maker's key,
  but it does not remove SmartScreen/Gatekeeper warnings for a new
  file. Paid certificate (~$70–100/yr) and Apple Developer ID +
  notarisation ($99/yr) are the only zero-warning routes.
- All four files were built on Linux and their formats were checked,
  but **none has been run on a real Windows PC, Mac, or Linux
  desktop yet** — the Linux file still needs its first live run.
  Run it, check it lists 12 tools, and only then trust it.
- The wake helper (`wake-helper.js`) is NOT in the download — it
  needs Node.js to run. It ships in the developer payload
  (`dist-package/`) instead. `uninstall.html` IS in the release —
  put it next to the program file.
- No VirusTotal / Defender scan submissions yet. No Meta App
  Review yet — other users use the guided --setup (own Meta App) until it passes.

## The user flow (non-tech, one click)

1. Open the installer website in Chrome (or any browser).
2. Pick your computer: **Windows** / **Mac** / **Linux**.
3. Click **Download**. One file downloads — the program file for
   your computer (see "Release v1.0.0" above for the exact names).
   Also download `SHA256SUMS` and check the file
   (`sha256sum -c SHA256SUMS` on Linux/macOS; on Windows compare
   the hash with PowerShell `Get-FileHash`). If the hash does not
   match, do not run it.
4. Put the file in its own folder, with `uninstall.html` next to it.
5. Double-click the downloaded file.
   - **Windows:** SmartScreen will warn ("Windows protected your
     PC") because the file is unsigned. Check the file name and the
     checksum first, then More info → Run anyway. **Do not import
     any self-signed certificate into your PC's trusted root store**
     — that is a big trust decision, it does not remove the
     SmartScreen warning, and we no longer ask anyone to do it.
     The checksum is the check that matters.
   - **Mac:** Gatekeeper will block it at first ("cannot be opened
     because the developer cannot be verified"). Right-click the
     file and choose Open, or use System Settings → Privacy &
     Security → Open Anyway.
   - **Linux:** `chmod +x` the file first, then run it.
6. **Double-clicking opens a dashboard in your browser** — status,
   step-by-step Instagram setup (your own Meta App), the AI config
   to copy, and a test/post card. It runs only on this PC
   (127.0.0.1) and closes itself after 15 minutes idle; keep the
   small console window open while using it. Tech users: `--status`
   is the terminal screen, `--gui` forces the dashboard,
   `--list-tools` prints the 12 tools.
   With no settings it runs in dry-run mode (safe — nothing is
   posted). Your settings live in `config.json` (or `.env`) in the
   SAME folder as the program file.
7. Connect Instagram once (see "How to connect Instagram" below)
   and add the bridge to your AI's MCP config (see "How to connect
   your AI"). After that, just tell your AI "post this reel".

Note: a full wrapped installer (shortcuts, auto-start question at
install, uninstall entry in Settings → Apps) is still to come — it
needs a Windows build for Inno Setup and a Mac for the .dmg. Until
then the download is the single program file above, and your AI
handles startup mode and uninstall for you.

## What v1.0.0 ships (only what is needed)

- The bridge itself as a **single program file** (Node 20.20.2 SEA
  executable — Node.js is built in, the user never installs Node).
- `uninstall.html` — put it next to the program file; the bridge
  serves it on localhost only when you ask your AI to uninstall.
- `.env.example` — copy to `.env` next to the program file if you
  connect the old single-account way.
- The program reads its settings from the folder it sits in:
  `config.json` (accounts, default account, startup mode) or `.env`.
  A small code change makes this work: `src/config.ts` has one
  SEA-aware `bridgeDir()` — when the executable IS the bridge, its
  own folder is the install folder. Normal `node dist/index.js`
  runs are unaffected (all tests still pass).

## Packaging per OS (how the one-click file is made)

### v1.0.0 — Node SEA single-file programs (built 2026-12-05)
- Build the payload first: `npm run package` → `dist-package/instagram-mcp-bridge/`.
- Bundle the bridge with esbuild into one CJS file
  (`build-scratch/sea-build/bridge.cjs` — build artifact only; the
  repo stays ESM, no code was converted to CommonJS).
- Generate the SEA blob with the Linux Node 20.20.2 binary
  (`--experimental-sea-config`, `useSnapshot: false`,
  `useCodeCache: false` for cross-platform) and inject it into the
  official Node 20.20.2 binaries for win-x64, mac-x64, mac-arm64 and
  linux-x64 with postject. Full steps + checksums: see
  `release-v1.0.0/MANIFEST.md`.
- **Code signing is NOT done in v1.0.0** (see SECURITY.md). The
  Windows file is unsigned — SmartScreen will warn. The macOS files
  are unsigned and not notarised — Gatekeeper will block them at
  first launch. A self-signed certificate IS published with the
  release (`instagram-mcp-bridge-code-signing.crt`, CN "Abhishek -
  Instagram MCP Bridge", 2026-12-05 → 2028-12-04); its private key
  stays in `.private/` and is never committed. Authenticode signing
  was attempted via `osslsigncode` but the package could not be
  installed from apt in this VM — blocked, not faked.

### Windows — Inno Setup (recommended) or NSIS (NOT built yet)
- A wrapped installer is still to come: Inno Setup script
  (`installer/windows/setup.iss`, to be added with the signed build)
  would wrap the payload + a bundled Node 20 LTS runtime
  (from nodejs.org, `node-v20.x-win-x64.zip`, `node.exe` only) into
  `InstagramMCPBridgeSetup.exe`.
- What it would do: copies files to `%LOCALAPPDATA%\Instagram MCP Bridge`,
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

### macOS — .dmg (NOT built yet)
- Payload + bundled Node 20 macOS binary → `InstagramMCPBridge.dmg`
  with the app dragged to `/Applications`.
- Apple Developer ID signing + notarisation (`notarytool`) are required
  before public launch, or Gatekeeper will block it ("cannot be opened
  because the developer cannot be verified"). Same idea as Windows
  code signing, different store. Needs a Mac ($99/yr Developer
  Program) — not bought.
- Auto-start (if chosen): a `LaunchAgent` plist at
  `~/Library/LaunchAgents/com.instagram-mcp-bridge.plist` that runs
  the wake helper at login.

### Linux — .deb and AppImage (NOT built yet)
- `.deb` (Debian/Ubuntu): installs to `/opt/instagram-mcp-bridge`,
  desktop file in `/usr/share/applications`, autostart file in
  `~/.config/autostart/` if auto-start is chosen.
- `AppImage`: single file, no install, double-click to run — the
  easiest option for users who do not want a package manager.
- The bundled Node binary is the Linux x64 / arm64 build, chosen by
  the download page (the page detects the OS and offers the right file).
- For now Linux users get the single-file program
  (`instagram-mcp-bridge-v1.0.0-linux-x64`) — `chmod +x` and run it.

## How to connect Instagram (one-time)

**One-click (app team / invited testers now, public after Meta App
Review):** double-click the program and click **Connect Instagram**
in the dashboard (or run `--connect`), then approve your Page and
Instagram account on Facebook. No Meta App of your own, no token to
copy.

**Alternative (~10-15 minutes):** run the guided setup and follow it
step by step:

```
<program file> --setup
```

You create your **own free Meta App** and connect your **own**
Instagram account — for your own account Meta needs no review and no
business documents. The wizard covers: Business/Creator account +
Facebook Page link, creating the app (Business type; no
Instagram/Facebook/Meta words in the name), adding the Instagram and
Facebook Login products, pasting one fixed local redirect URI
(`http://localhost:18787/oauth/callback`) into Facebook Login
settings. Newer apps may only offer **Facebook Login for Business** instead of Facebook Login: add that, create a configuration under Facebook Login for Business → Configurations (General, user access token, Pages + Instagram accounts assets, the same 5 permissions), and paste the redirect URI into Facebook Login for Business → Settings. Honest note: that newer BYOA path is not yet verified end-to-end on a fresh app. Then enter your App ID + App Secret and click
**Connect with my app** — Facebook requests the 5 permissions itself,
you approve your Page and Instagram account, and the bridge receives
a ~60-day token (secret used once, never saved). No Graph API
Explorer, no token copy-paste. It finds and
verifies your account read-only before saving anything; the token
goes to your OS secure store where possible. Re-run `--setup` any
time to refresh the token — other accounts/settings are preserved.

One-click login (`--connect`, no app of your own) works now for the
app team and invited testers; public access opens after Meta App
Review. Until then, other users use `--setup`.

First test safe: after setup, ask your AI to "list my Instagram
posts" (read-only). Real posts still need your approval each time.

## How to connect your AI

Open the dashboard (double-click the program) → **Connect your AI**:

- **On this computer:** installed tools (Claude Code, Codex,
  VS Code / Copilot, Cursor, Claude Desktop, Gemini CLI, Windsurf)
  are detected automatically. Click **Add** — a backup of that
  tool's config is saved first, only the bridge entry is added, and
  **Remove** undoes it. Restart the AI tool afterwards. No secret
  is written into any AI config.
- **Web AI (Claude.ai / ChatGPT / Gemini):** coming soon — browser
  AIs need a secure web link to this PC, which is being built next.
  It will work via Server URL + OAuth sign-in (exact plan limits
  to be verified live).
- **Any other AI:** copy the prompt card to your AI (it writes the
  caption, you paste it into the dashboard post form), or copy the
  manual MCP config block into any MCP tool yourself.
- **Remote AI (cloud Muse):** HTTP mode over Tailscale, with a secret
  token. Never expose the bridge port to the public internet.

## Change the startup mode later (any time, no reinstall)

There is no mode question at install in v1.0.0 (default is
on-demand), and honest gap: auto-start needs `wake-helper.js` next
to the bridge, which is **not** inside the single-file download —
so for download users auto-start does not work yet. Where the wake
helper is present, tell any AI "switch the bridge to auto-start"
(or "to on-demand") to change mode any time.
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

In v1.0.0 there is no Settings → Apps entry (no wrapped installer
yet) — after the two steps above, delete the program file and its
folder by hand.

## Advanced / developers (this is the only place with commands)

```bash
npm install
npm run build
node dist/index.js --list-tools   # the 12 tools, no token needed
npm run start:dry-run             # safe test, stdio mode, no real call
npm run package                   # build dist-package/ installer payload
npm run uninstall-server          # serve the uninstall page on localhost
```

Node 18+ required for the developer flow. `ffprobe` (from ffmpeg) is
optional but recommended — without it the bridge cannot check a
video's duration locally and says so.
