# Instagram Bridge — desktop app

A real desktop app for the Instagram MCP Bridge: a white window, a tray/menu-bar
icon, a desktop icon. **No terminal, no browser tab.** Under the hood it is a
thin [Tauri v2](https://v2.tauri.app) shell that starts the existing bridge
core (a Node SEA binary, shipped inside the app as a sidecar) and shows its
dashboard in a native window. See [ARCHITECTURE.md](ARCHITECTURE.md) for how
and why.

## For users

### Install

**Windows** — download `Instagram Bridge_<version>_x64-setup.exe` and run it.
It installs for your user only (no admin password) and always creates:

- a **Desktop icon** ("Instagram Bridge"),
- a **Start Menu** entry, so Windows search finds "Instagram Bridge",
- an entry in **Settings → Apps → Installed apps** for clean removal.

> **SmartScreen:** the installer is not code-signed (no paid certificate), so
> Windows may say *"Windows protected your PC"*. First check the file name
> matches the download and verify the SHA-256 checksum from the release page
> (PowerShell: `Get-FileHash <file>`). Only if the checksum matches, click
> **More info → Run anyway**. Never import a certificate into your PC to
> silence this warning — we will never ask you to.

**macOS** — download the DMG for your Mac (`aarch64` = Apple Silicon M1/M2/M3…,
`x64` = Intel), open it, and drag **Instagram Bridge** into **Applications**.
It then shows up in Spotlight and Launchpad like any other app.

> **Gatekeeper:** the app is ad-hoc signed, not notarized (no paid Apple
> developer account), so first launch may say it *"cannot be opened because
> the developer cannot be verified"*. Verify the SHA-256 checksum from the
> release page first, then **right-click the app → Open → Open**. You only do
> this once. (If macOS says the app is "damaged", that is the quarantine flag
> on an un-notarized download — re-check the checksum, then right-click →
> Open; do not download copies from elsewhere.) The app and its Node
> sidecar are ad-hoc signed with the `allow-jit` entitlement
> (`src-tauri/entitlements.plist`) that V8 needs; CI mounts the DMG,
> runs the packaged sidecar, and verifies signing + entitlement on
> both before publishing. Download only from the GitHub Release or
> TubeMarket listing and verify `SHA256SUMS` + the `.asc` GPG
> signature (fingerprint `ECF44331323480946DE8CA701DD0739257C2E032`).

### Two modes

- **Manual (default):** double-click the Desktop icon (Windows) or open the
  app from Applications/Spotlight (macOS) whenever you want it.
- **Always-on:** turn on **Start at Login** (tray/menu-bar icon → *Start at
  Login*, or the dashboard setting). The app then starts hidden in the
  tray/menu bar at every login and the bridge is simply always there.

Either way: **closing the window does not quit** — it hides to the
tray/menu-bar icon and the bridge keeps running. The tray menu has **Open**,
**Turn On / Off** (the bridge master power switch), **Start at Login**,
**Uninstall…** and **Quit**. Only Quit (or Cmd+Q on macOS) stops everything.
Opening the app again while it is already running just brings the window
forward.

### Uninstall — everything goes

Uninstalling removes **everything by default**: the app, the settings folder
(`%APPDATA%\InstagramPostingBridge` on Windows,
`~/Library/Application Support/InstagramPostingBridge` on macOS), the desktop
icon and Start Menu entry, every auto-start entry (app, wake helper, web
relay), the `instagram-bridge` entry in your AI tools' settings, and web-AI
access is switched off on the server too. Keeping your settings (so a
reinstall reconnects instantly) is an explicit opt-in checkbox, off by
default.

**Windows:** Settings → Apps → Installed apps → **Instagram Bridge** →
Uninstall (or Start Menu → Instagram Bridge → *Uninstall Instagram Bridge*).
You will be asked once whether to keep settings — the default answer deletes
everything.

**macOS:** DMG apps have no uninstaller, so do it in two steps:

1. Tray/menu-bar icon → **Uninstall Instagram Bridge…** → *Uninstall
   everything* (tick "Keep my settings" only if you really want that). This
   cleans settings, auto-start, AI-tool entries and web access.
2. Click **Quit**, then drag **Instagram Bridge** from **Applications** to
   the **Trash**. That removes the app itself.

## For developers

Layout:

```
desktop/
  package.json            Tauri CLI + esbuild + postject (dev tooling only)
  src/                    splash + uninstall pages (bundled assets)
  scripts/
    build-sidecar.mjs     core -> esbuild CJS -> Node SEA -> sidecar binary
    make-icons.py         regenerates src-tauri/icons/ (Pillow; icons are
                          generated in CI, never committed)
  src-tauri/
    tauri.conf.json       product, bundle (NSIS/DMG), externalBin sidecar
    Cargo.toml, src/      Rust shell (window, tray, sidecar lifecycle)
    capabilities/         IPC scope: main window + 127.0.0.1 dashboard only
    nsis/hooks.nsh        desktop icon + clean-uninstall hooks (Windows)
    binaries/             sidecar lands here (git-ignored, built per platform)
```

Prerequisites: Node 22+ (CI uses Node 22), Rust stable, Python 3 with
Pillow for icons (`pip install Pillow`, then `npm run icons`), and the
[Tauri v2 system dependencies](https://v2.tauri.app/start/prerequisites/)
(WebView2 is preinstalled on current Windows; macOS needs Xcode CLT).

```sh
# from repo root
npm ci && npm run build          # bridge core -> dist/
cd desktop
npm ci
npm run icons                    # generate src-tauri/icons/ (git-ignored)
npm run build:sidecar            # SEA sidecar for this machine (+ --smoke to test it)
npm run dev                      # tauri dev
npm run build                    # installer for this OS (NSIS .exe / DMG)
```

Notes:

- The sidecar embeds the host Node binary, so it must be built on the OS/arch
  it will run on. CI (`.github/workflows/desktop.yml`) builds natively on
  `windows-latest`, `macos-15` (arm64) and `macos-15-intel` (x64) with
  Node 22, generating icons with Pillow first. Pushes to `main` that touch
  bridge/desktop code and `v*` tags also publish/update the GitHub Release
  (installers + `SHA256SUMS`); manual dispatch builds test artifacts only.
  A version guard (`scripts/check-versions.mjs`) fails the build if any
  version in the repo disagrees or a tag mismatches `package.json`.
- `beforeBuildCommand` re-runs the sidecar build, so `npm run build` alone is
  enough after the first sidecar exists. `tauri dev` reuses the last core
  build (`--skip-core-build`); rebuild the core + sidecar after core changes.
- Dev without a sidecar: run the core yourself
  (`node dist/index.js --gui --no-open`), then launch the shell with
  `INSTAGRAM_BRIDGE_CORE_URL=<printed url>` and it will load that dashboard
  instead of spawning a sidecar.
- Version (currently 1.1.0) lives in `desktop/package.json`,
  `desktop/src-tauri/Cargo.toml` and `desktop/src-tauri/tauri.conf.json`
  here, and must match the core/backend versions too — run
  `node scripts/check-versions.mjs` from the repo root after any bump.
- The bundle `identifier` (`com.pratapsinghabhishek.instagrambridge`) must
  never change after first release: OS app-data, autostart and update
  identity hang off it.
