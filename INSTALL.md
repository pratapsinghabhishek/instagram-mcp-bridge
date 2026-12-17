# INSTALL.md — Install guide (desktop app v1.1.0)

> **For normal users: you do NOT need to run any command.**
> Download the desktop app for your computer from the GitHub Release
> and install it (below). The `npm` / `node` commands in this file
> are only for developers, in the "Advanced / developers" section at
> the bottom.

## Release v1.1.0 — desktop app (current)

v1.1.0 is a real desktop app (Tauri v2 shell + the bridge core as a
sidecar — see `desktop/README.md`), built natively in CI
(`.github/workflows/desktop.yml`: `windows-latest`, `macos-15`
arm64, `macos-15-intel` x64) and published to the GitHub Release
with `SHA256SUMS` + `RELEASE-SIGNING-KEY.asc` on pushes to `main`
and on version tags. **Download only from official sources** — this
GitHub Release or our TubeMarket listing, never a file-sharing link,
DM, ad, or re-upload site.

- **Windows x64:** `Instagram Bridge_1.1.0_x64-setup.exe` (NSIS,
  per-user install, no admin password). Always creates a Desktop
  icon, a Start Menu entry, and a Settings → Apps entry.
- **macOS Apple Silicon:** `Instagram Bridge_1.1.0_aarch64.dmg` —
  drag **Instagram Bridge** into **Applications**.
- **macOS Intel:** `Instagram Bridge_1.1.0_x64.dmg` — same.
- **Linux:** no desktop installer yet; the single-file program below
  (or source) is the Linux route for now.

**Honest limits of v1.1.0 — do not soften these:**
- The Windows installer is **unsigned** and the macOS app is
  **ad-hoc signed, not notarised** (no paid certificates) —
  SmartScreen / Gatekeeper WILL warn on first launch. Verify the
  SHA-256 checksum against `SHA256SUMS` first (PowerShell
  `Get-FileHash` / Terminal `shasum -a 256`) and the detached GPG
  signature (`gpg --import RELEASE-SIGNING-KEY.asc`, fingerprint
  `ECF44331323480946DE8CA701DD0739257C2E032`, then `gpg --verify <file>.asc <file>`);
  only if both pass,
  Windows **More info → Run anyway**, Mac **right-click → Open →
  Open**. **Never import a certificate** or disable
  Gatekeeper/SmartScreen — we will never ask you to.
- The CI installers have **not been installed on a real Windows PC
  or Mac yet**. First real-machine install must be watched end to
  end (install → connect Instagram → connect one local AI + one web
  AI → dry-run post → real post → power off/on → uninstall clean).
- Settings live in the per-user settings folder (below), not next to
  the app, so updating keeps your connection. The app's install path
  must stay the same across updates — AI client configs point at the
  sidecar inside it.
- VirusTotal: paste the installer's SHA-256 hash (from
  `SHA256SUMS`) into VirusTotal search to see the report for exactly
  that file; the maintainer records report links in the release
  notes after each release's local signing step
  (`scripts/sign-release.sh`). No Defender submission yet. No Meta
  App Review yet — other users use the guided --setup (own Meta
  App) until it passes.
- The bridge has **14 tools** (`--list-tools` prints them, including
  `bridge_status` and `transfer_access`).

## Release v1.0.0 — single-file programs (historical, 2026-12-05)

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
  Run it, check it lists 14 tools, and only then trust it.
- The wake helper (`wake-helper.js`) is NOT in the download — it
  needs Node.js to run. It ships in the developer payload
  (`dist-package/`) instead. `uninstall.html` IS in the release —
  put it next to the program file.
- No VirusTotal / Defender scan submissions yet. No Meta App
  Review yet — other users use the guided --setup (own Meta App) until it passes.

## The user flow (v1.0.0 single-file program; desktop-app users see the top of this file)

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
     because the developer cannot be verified"). Verify the checksum
     first, then right-click (or Control-click) the file and choose
     **Open → Open**, or use System Settings → Privacy & Security →
     Open Anyway. **Do not import any certificate** or disable
     Gatekeeper — we will never ask you to; the checksum is the
     check that matters.
   - **Linux:** `chmod +x` the file first, then run it.
6. **Double-clicking opens a dashboard in your browser** — status,
   step-by-step Instagram setup (your own Meta App), the AI config
   to copy, and a test/post card. It runs only on this PC
   (127.0.0.1) and closes itself after 15 minutes idle; keep the
   small console window open while using it. Tech users: `--status`
   is the terminal screen, `--gui` forces the dashboard,
   `--list-tools` prints the 14 tools.
   With no settings it runs in dry-run mode (safe — nothing is
   posted). Your settings (`config.json`, `.env`) live in a per-user
   settings folder — Windows: `%APPDATA%\InstagramPostingBridge`;
   macOS: `~/Library/Application Support/InstagramPostingBridge`;
   Linux: `~/.config/instagram-posting-bridge` (or
   `$XDG_CONFIG_HOME/instagram-posting-bridge`) — **not** next to the
   program file. Updating = download the new program file and run it
   from anywhere; your Instagram connection, Web AI access and
   settings are kept, with no reconnect. Settings left next to an
   older program file are copied over automatically on first run
   (never overwritten if the settings folder already has some; the
   old files stay as a backup).
7. Connect Instagram once (see "How to connect Instagram" below)
   and add the bridge to your AI's MCP config (see "How to connect
   your AI"). After that, just tell your AI "post this reel".

Note: the flow above is the v1.0.0 single-file flow. In v1.1.0 the
wrapped desktop installer exists (NSIS on Windows with shortcuts +
Settings → Apps entry, DMG on macOS — see the top of this file);
Linux still uses the single program file.

## What v1.0.0 ships (only what is needed)

- The bridge itself as a **single program file** (Node 20.20.2 SEA
  executable — Node.js is built in, the user never installs Node).
- `uninstall.html` — put it next to the program file; the bridge
  serves it on localhost only when you ask your AI to uninstall.
- Settings are created for you in the per-user settings folder
  above (`config.json`: accounts, default account, startup mode,
  relay identity; `.env`: first-account/ticket values). You never
  need to edit them by hand.
- `src/config.ts` resolves the settings folder per OS for the
  downloaded program, migrates a legacy beside-the-file config once,
  and keeps developer runs (`node dist/index.js`) repo-local.
  `BRIDGE_CONFIG_DIR` overrides the location (tests/support).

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

### Windows — NSIS desktop installer (v1.1.0, built in CI)
- Tauri v2 shell + Node SEA sidecar core, bundled as a per-user NSIS
  installer (`desktop/src-tauri/tauri.conf.json`,
  `installMode: currentUser` — no admin/UAC prompt). CI builds it on
  `windows-latest` with Node 22; icons are generated in CI by
  `desktop/scripts/make-icons.py` (Pillow) and are not committed.
- Always creates a Desktop icon and Start Menu entry, registers in
  Settings → Apps, and its pre-uninstall hook cleans AI-client
  entries, auto-start and settings (keep-settings is an explicit
  opt-in, off by default).
- **Code signing is still required before a zero-warning public
  launch** (see SECURITY.md). The unsigned installer shows a Windows
  SmartScreen warning ("Windows protected your PC" → verify checksum
  → "More info" → "Run anyway"). That is expected for a new,
  unsigned app — it is not a virus warning.

### macOS — .dmg desktop app (v1.1.0, built in CI)
- Tauri v2 shell + Node SEA sidecar core in an `.app`, shipped as
  separate arm64 (`macos-15` runner) and x64 (`macos-15-intel`
  runner) DMGs; drag the app to `/Applications`.
- Ad-hoc signed (`signingIdentity: "-"`), **not notarised**: Apple
  Developer ID signing + notarisation (`notarytool`, $99/yr Developer
  Program — not bought) are required before a zero-warning launch,
  or Gatekeeper blocks first launch ("cannot be opened because the
  developer cannot be verified" → verify checksum → right-click →
  Open).
- Start at Login and the wake/relay auto-start entries are managed
  from the app/dashboard (user-level LaunchAgents, no admin).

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
in the dashboard (or run `--connect`). Meta lets you sign in with
Instagram or Facebook — no Facebook Page needed, just a professional
(Business/Creator) Instagram account; a business-portfolio step may
appear during sign-in. No Meta App of your own, no token to copy.
**Connect with Facebook** is optional, only for Facebook Page
cross-posting.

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
settings. Newer apps may only offer **Facebook Login for Business** instead of Facebook Login: add that, create a configuration under Facebook Login for Business → Configurations (General, user access token, Pages + Instagram accounts assets, the same 6 permissions), and paste the redirect URI into Facebook Login for Business → Settings. Honest note: that newer BYOA path is not yet verified end-to-end on a fresh app. Then enter your App ID + App Secret and click
**Connect with my app** — Facebook requests the 6 permissions itself,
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
- **Web AI (Claude.ai / ChatGPT / Gemini):** click **Enable web
  access**, paste your personal Server URL into the web AI, and
  approve it in the dashboard. Keep this PC on while a web AI posts;
  with Auto-start ON, the relay reconnects after a reboot. Claude.ai
  is the most reliable; ChatGPT posting may need a paid plan; Gemini
  custom MCP is officially limited and may not appear.
- **Local AI / your own agent:** LM Studio (0.3.17+, copy the config
  into `~/.lmstudio/mcp.json`), Open WebUI (0.6.31+, native
  Streamable HTTP at `http://127.0.0.1:8788/mcp` with your
  `MCP_SECRET_TOKEN` as Bearer — Docker uses
  `host.docker.internal`; older versions via `uvx mcpo …`), Ollama
  routes (Ollama itself is not an MCP host — use Open WebUI, goose,
  or your own code), generic stdio config, and minimal Python/JS
  agent examples. Copy buttons are in the dashboard; full guide:
  **LOCAL-AI.md**.
- **Any other AI:** copy the prompt card to your AI (it writes the
  caption, you paste it into the dashboard post form), or copy the
  manual MCP config block into any MCP tool yourself.
- **Remote AI (cloud Muse):** HTTP mode over Tailscale, with a secret
  token. Never expose the bridge port to the public internet.

## Change the startup mode later (any time, no reinstall)

There is no mode question at install (default is on-demand). Use the
dashboard's **Auto-start at login** toggle, or tell any AI "switch
the bridge to auto-start" (or "to on-demand") — the AI must ask you
Yes/No first; only after you say Yes does the switch happen,
instantly, with no reinstall. The mode is saved in `config.json`
(`startup_mode`) and the OS auto-start entries are created/removed:
the wake helper, plus the headless web relay if Web AI access is
enabled (enabling/disabling web access updates the relay entry
automatically). Windows: HKCU Run values `InstagramMCPBridge` +
`InstagramMCPBridgeRelay` (your user hive, **no admin**); macOS:
LaunchAgent plists `com.instagram-mcp-bridge` +
`com.instagram-mcp-bridge.relay` (restart only after a crash, never
after a clean exit, so a disabled relay cannot loop); Linux:
autostart `.desktop` files. If an OS entry cannot be changed, the
mode is not saved and you are told exactly what failed. See
README.md ("Switch startup mode any time") and `src/startup.ts`.

## How to uninstall (easy, two steps — see uninstall.html)

1. Tell any AI: "uninstall the Instagram MCP Bridge". The AI must
   ask you first — it cannot uninstall anything by itself.
2. Open the link the AI gives you.
   **Step 1:** "Do you want to uninstall this?" — No cancels,
   Yes goes to Step 2.
   **Step 2:** optional feedback + tick "delete my Instagram token
   and settings" (recommended), then click the final **Uninstall**
   button. Only that click starts uninstalling.
3. You see **"Thank you for using us"**. The bridge, wake helper, web
   relay and both auto-start entries are gone, and Web AI access is
   revoked on the server (best effort). Your settings folder is
   deleted **only if you ticked** the delete box in Step 2 —
   otherwise it is kept so reinstalling reconnects instantly. Your
   Instagram posts stay on Instagram.

In v1.1.0, Windows uninstalls from Settings → Apps → **Instagram
Bridge** (default deletes everything, keep-settings is opt-in) and
macOS from the tray menu's **Uninstall Instagram Bridge…** followed
by dragging the app to the Trash (see `desktop/README.md`). The
two-step flow above remains for the dashboard/AI route and the
single-file program; for v1.0.0 single-file installs, delete the
program file and its folder by hand afterwards.

## Advanced / developers (this is the only place with commands)

```bash
npm install
npm run build
node dist/index.js --list-tools   # the 14 tools, no token needed
npm run start:dry-run             # safe test, stdio mode, no real call
npm run package                   # build dist-package/ installer payload
npm run uninstall-server          # serve the uninstall page on localhost
```

Node 18+ required for the developer flow. Developer runs keep
settings in the repo folder; `BRIDGE_CONFIG_DIR` overrides.
`ffprobe` (from ffmpeg) is optional but recommended — without it the
bridge cannot check a video's duration locally, says so in the
dashboard and post result, and still posts (Instagram rejects reels
over 90 seconds).
