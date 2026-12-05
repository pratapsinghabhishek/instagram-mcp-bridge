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
  Review yet — other users cannot connect until it passes.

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
     checksum first, then More info → Run anyway. (Doing the
     self-signed certificate trust step in the wizard first helps
     trust, but it does not remove the SmartScreen warning.)
   - **Mac:** Gatekeeper will block it at first ("cannot be opened
     because the developer cannot be verified"). Right-click the
     file and choose Open, or use System Settings → Privacy &
     Security → Open Anyway.
   - **Linux:** `chmod +x` the file first, then run it.
6. The program runs the bridge. With no settings it runs in
   dry-run mode (safe — nothing is posted). Your settings live in
   `config.json` (or `.env`) in the SAME folder as the program file.
7. Connect Instagram once (see "How to connect Instagram" below) —
   that part needs a few steps because Meta requires them, not because
   of us. After that, just tell your AI "post this reel".

The bridge says, in plain words, on its first screen:
> "This installs a temporary local server on your PC. It only talks to
> Instagram (to post for you) and to your AI on this PC. Your Instagram
> token stays on your PC. Nothing is uploaded anywhere else."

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

## How to connect Instagram (one-time, a few steps — Meta requires this)

The easy way (recommended): use the **one-click login** on the
installer website. It opens Meta's login, you approve, and the
bridge saves the account itself — you never paste a token anywhere.
Adding a second account works the same way.

The manual way (only if the login does not work for you):
1. Instagram account → **Business or Creator**, connected to a
   Facebook Page (in the Instagram app).
2. Meta App at https://developers.facebook.com → create an app, add
   the **Instagram Graph API** product.
3. Permissions: `instagram_basic`, `instagram_content_publish`,
   `instagram_manage_insights`, `pages_read_engagement`,
   `pages_show_list`.
4. Generate a **long-lived access token** (~60 days) and copy your
   Instagram Business Account id (`IG_USER_ID`).
5. Save the two values in `config.json` (or `.env`) next to the
   program file. They are saved only on your PC — never uploaded,
   never pasted in chat.
6. Test safe first: run the program with `--list-tools` and ask
   your AI for a dry-run `list_posts` check. Only then switch to
   live posting — and only after you approve each exact video +
   caption.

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
node dist/index.js --list-tools   # the 12 tools, no token needed
npm run start:dry-run             # safe test, stdio mode, no real call
npm run package                   # build dist-package/ installer payload
npm run uninstall-server          # serve the uninstall page on localhost
```

Node 18+ required for the developer flow. `ffprobe` (from ffmpeg) is
optional but recommended — without it the bridge cannot check a
video's duration locally and says so.
