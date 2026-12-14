# Desktop shell — architecture

## Shape

```
┌──────────────────────── Instagram Bridge.app / .exe ───────────────────────┐
│  Tauri v2 shell (Rust, ~few MB)                                            │
│    window (980×760, white) ──loads──► http://127.0.0.1:<port>/?t=<token>   │
│    tray/menu-bar icon: Open · Turn On/Off · Start at Login · Uninstall · Quit│
│    spawns + owns ───────────────┐                                          │
│  Sidecar: instagram-bridge-core (Node SEA binary, existing bridge)         │
│    --gui --no-open --desktop --print-url                                   │
│    prints one JSON line {"url","port"} · serves dashboard + API on         │
│    127.0.0.1 only, token-gated · no idle exit in desktop mode              │
└────────────────────────────────────────────────────────────────────────────┘
   AI clients (Claude Code, Cursor, …) ──stdio──► same sidecar binary
   Wake helper / web relay ─────────────────────► same sidecar binary
```

The shell contains **no product logic**. It creates the window, spawns the
sidecar, reads its one-line JSON handshake, navigates the webview to the
loopback dashboard, and manages tray/autostart/uninstall chrome. Everything
else — dashboard, posting, relay, power switch, AI-client config editing —
is the existing core, unchanged. That is the point: one codebase, and the
standalone binary, the wake/relay entries and the desktop app can never
drift apart in behaviour.

## Why Tauri, not Electron

- **Size:** Electron ships a full Chromium + Node (~150 MB+ installed).
  Tauri uses the OS webview (WebView2 / WKWebView), so the shell is a few MB;
  the bulk of our installer is the Node SEA sidecar (~70–90 MB), which we
  ship either way because the core *is* Node. Electron would duplicate both
  a browser and a Node runtime we already carry.
- **RAM / always-on:** a tray-resident app must be light. A Rust shell +
  one Node process beats Electron's multi-process Chromium for a dashboard
  that is mostly hidden.
- **Trust surface:** less bundled code, per-user NSIS install, no admin.
- Cost: Rust build in CI (fine, cached) and webview differences between
  WebView2 and WKWebView (the dashboard is plain HTML/CSS/JS, so this is a
  non-issue), plus no Rust toolchain on the dev VM — shell changes are
  validated by CI builds, not locally. Keep the Rust side small and boring
  for exactly that reason.

## Sidecar contract (core ⇄ shell)

- Spawn args: `--gui --no-open --desktop --print-url`.
- Stdout: exactly one JSON line, `{"url": "http://127.0.0.1:<port>/?t=<token>", "port": <port>}`;
  all other core logs go to stderr. The shell parses the token out of the URL
  for tray power calls and never logs it.
- `--desktop`: no idle auto-shutdown, no browser opening; the shell owns the
  process lifecycle. Close window = hide to tray (sidecar keeps running);
  Quit kills the sidecar. If the sidecar dies unexpectedly, the shell shows
  the window instead of vanishing silently; there is deliberately no
  auto-restart loop (Quit + relaunch is the recovery path).
- Power: tray *Turn On / Off* does `GET /api/power` then
  `POST /api/power {"enabled": <bool>}` over a raw loopback socket with the
  `x-gui-token` header (no HTTP-client dependency in the shell). On any
  failure it opens the dashboard, whose power control is authoritative.
- Uninstall: `--uninstall-cleanup [--keep-settings]` (see below).

## The stable sidecar path problem

AI client configs (Claude Code, Cursor, Codex, …) store an absolute command
path for the `instagram-bridge` MCP entry. In the desktop install that path
points at the **installed sidecar binary** inside the app folder
(`…\Instagram Bridge\instagram-bridge-core.exe` on Windows,
`Instagram Bridge.app/Contents/MacOS/instagram-bridge-core` on macOS).
Consequences, all load-bearing:

1. **The installer must keep the same install path across updates.**
   Per-user NSIS installs to a fixed folder under `%LOCALAPPDATA%`; the macOS
   app lives in `/Applications`. Never rename the product, the sidecar file,
   or the install folder in an update, or every AI client entry breaks at
   once. (Tauri strips the `-<target-triple>` suffix from `externalBin` at
   bundle time, so the installed name is stable across architectures.)
2. **First-run repair:** if the app is moved (macOS drag to a different
   folder) or an old standalone-binary entry exists, entries point at a dead
   path. The core's AI-client add flow already rewrites the
   `instagram-bridge` entry with the current binary path; the dashboard's
   "Connect your AI" step is the repair path and must stay one click.
   *TODO (core): on desktop-mode start, detect entries whose command path no
   longer exists and offer/auto-repair them to the current sidecar path.*
3. **Uninstall must remove the entries**, not just the binary, or AI clients
   keep a broken server configured. `--uninstall-cleanup` removes only the
   `instagram-bridge` entry from each client config, nothing else.

## On/off across processes

There is no single bridge process: the GUI sidecar, stdio MCP processes
spawned by AI clients, the wake helper and the headless relay are separate
processes. The master power switch therefore lives in **config**
(`bridge_enabled` in the settings folder's `config.json`), and every process
**fresh-reads the flag on each decision** — tool call, poll, wake — rather
than caching it. Flipping power in the tray/dashboard takes effect in the
others on their next action, no restart, no IPC. OFF refuses posting/reading
tools, stops relay polling and refuses wake; it does not cancel posts
already scheduled with Meta (the dashboard says so). The shell itself never
reads or writes the flag directly; it goes through `/api/power` so the core
stays the single writer.

## Findability + clean delete

Easy to find: NSIS always creates a Desktop icon + Start Menu entry
(`nsis/hooks.nsh`, no checkbox) and registers in Settings → Apps; the DMG
installs to `/Applications` (Spotlight/Launchpad). Single-instance: a second
launch focuses the existing window instead of spawning a second bridge.

Easy clean delete, **delete-everything by default**, keep-settings only via
explicit opt-in (unchecked checkbox in-app; a No-default prompt in the NSIS
uninstaller; silent uninstall deletes all):

| Leftover | Windows (NSIS uninstall) | macOS (in-app Uninstall → Trash) |
|---|---|---|
| App folder | template removes `$INSTDIR` | user drags app to Trash |
| Settings folder | core cleanup + hook `RMDir /r %APPDATA%\InstagramPostingBridge` | core cleanup |
| Webview/identifier data | hook removes identifier dirs (delete-all only) | `~/Library/Application Support/<identifier>` may remain — cache only, no token; documented |
| Desktop icon / Start Menu | hook deletes both | n/a |
| Auto-start: shell | hook deletes Run values (`Instagram Bridge`, `InstagramMCPBridgeShell`) | shell disables its plugin entry before cleanup |
| Auto-start: wake + relay | core cleanup (Run values) + hook belt-and-braces | core cleanup (LaunchAgent plists) |
| AI client entries | core cleanup, before files are deleted | core cleanup |
| Web relay server-side | core cleanup disables it (best effort) | core cleanup |
| Credential-store entries | core cleanup (delete-all only) | core cleanup (delete-all only) |
| Tray icon | process killed by hook before removal | Quit from the uninstall page |

Order matters on Windows: the pre-uninstall hook kills the tray app and
sidecar, runs `instagram-bridge-core.exe --uninstall-cleanup` **while the
files still exist**, and only then does the template delete the app folder.
On macOS there is no uninstaller to hook, so the shell provides the same
cleanup in-app (tray → *Uninstall…* → bundled `uninstall.html` →
`run_uninstall_cleanup` command → sidecar `--uninstall-cleanup`) and then
instructs the drag-to-Trash step. Dragging to Trash *without* the in-app
step leaves settings/auto-start behind (harmless pointers to a missing app,
but not clean) — the README spells out the two steps.

Naming wart, handled belt-and-braces: the Tauri autostart plugin names its
entry after the product name (`Instagram Bridge` Run value /
`Instagram Bridge.plist`), while the core's cleanup removes its own named
entries (`InstagramMCPBridgeShell`, `com.instagram-mcp-bridge.shell.plist`,
wake/relay). The NSIS hook and the in-app flow therefore also remove/disable
the plugin-named entry explicitly. If the plugin later allows a custom entry
name, align it to the core names and drop the duplicate handling.

## Security

- Dashboard binds `127.0.0.1` only, OS-picked port, per-launch random token
  in the URL; every API route needs the token header. The shell adds no new
  network surface.
- Tauri IPC capability is scoped to the main window and
  `http://127.0.0.1:*` origins (`capabilities/default.json`). The page is our
  own token-gated dashboard; shell spawn/kill and autostart changes happen
  in Rust, not from JS, so no plugin permissions are exposed to the page.
  Custom commands exposed: `get_autostart`, `set_autostart`, `hide_to_tray`,
  `quit_command`, `run_uninstall_cleanup`.
- Navigation: loopback stays in-app; every other http(s) link (Meta pages,
  help) opens in the system browser via the opener plugin. Unknown schemes
  are blocked.
- CSP is `null` in `tauri.conf.json` because the dashboard is served by the
  sidecar with its own inline assets; a Tauri-injected CSP would break it.
  The trust boundary is the loopback token, not CSP. Revisit if the
  dashboard ever loads remote content — it must not.
- No paid code-signing certificate (project decision): Windows installer is
  unsigned (SmartScreen warning; checksum verification is the user guidance),
  macOS is ad-hoc signed (`signingIdentity: "-"`, hardened runtime off, no
  notarization; Gatekeeper right-click-Open guidance) with the
  `com.apple.security.cs.allow-jit` entitlement
  (`src-tauri/entitlements.plist`) applied to the app bundle via
  `bundle.macOS.entitlements` and to the Node sidecar by
  `build-sidecar.mjs` after SEA injection (V8 JIT needs it). CI's
  packaged-build test mounts the DMG, runs the packaged sidecar
  `--list-tools`, and verifies ad-hoc signing + allow-jit on both.
  Never tell users to import a certificate. Anti-tamper for the
  unsigned builds is checksum + GPG: CI publishes `SHA256SUMS` +
  `RELEASE-SIGNING-KEY.asc`; the maintainer signs locally with
  `scripts/sign-release.sh` (private key only in `.private/`, never
  CI) and uploads detached `.asc` signatures. If paid signing is
  ever bought, it slots into CI secrets without code changes.
- The icon is an original bridge mark, not a camera glyph — the app must not
  look like an official Instagram product.

## CI

`.github/workflows/desktop.yml`: pushes to `main` (bridge/desktop paths),
`v*` tags, and manual dispatch; matrix `windows-latest` (NSIS),
`macos-15` arm64 (DMG), `macos-15-intel` x64 (DMG); Node 22, version guard
(`scripts/check-versions.mjs`), root `npm ci` + core build, desktop
`npm ci`, icons generated with Pillow (`desktop/scripts/make-icons.py`,
never committed), sidecar SEA build with `--smoke`, Rust stable,
`tauri-action` (with `TARGET_TRIPLE` in its env so the
`beforeBuildCommand` sidecar rebuild names the binary correctly), upload
installer artifacts. Public repo = free runner minutes. Pushes to `main`
and version tags additionally run the release job
(`permissions: contents: write`) which downloads the three installers,
writes `SHA256SUMS`, and creates/updates the GitHub Release for the
current version via `gh` (`--clobber`); manual dispatch never publishes.
Watch-out: `tauri-action` major bumps (v0 pinned here; v1 exists —
re-check inputs before upgrading).

<!-- v1.1.4 -->
