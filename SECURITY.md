# SECURITY.md — Launch checklist for the Instagram MCP Bridge

> Read this before a public launch. The bridge is **not** launch-ready
> until every item marked **BLOCKER** is done. Items marked **DONE**
> are already true in the code in this repo.

## 1. Code signing — BLOCKER (not done yet)

- **Windows:** buy a code-signing certificate (OV or EV) and sign the
  installer `.exe` (and the uninstaller) with `signtool`. Without it,
  Windows SmartScreen shows "Windows protected your PC" and most
  non-tech users will stop. That warning is expected for a new,
  unsigned app — it is not a virus finding — but you must not launch
  publicly and ask users to click through it as normal.
- **macOS:** Apple Developer ID signing + notarisation (`notarytool`)
  before public launch, or Gatekeeper blocks the app.
- **Linux:** sign the `.deb` (dpkg-sig / apt repository signing) and
  publish a SHA-256 checksum for the AppImage.
- After signing, build reputation: the same signed binary, downloaded
  by more users over time, stops triggering SmartScreen. There is no
  shortcut — do not pay anyone who promises to "remove" the warning
  instantly.
- Publish the SHA-256 hash of every installer on the website, next to
  the download button, so users can verify the file they got is the
  file you published.

## 2. Open, transparent code — DONE (keep it that way)

- All bridge code in this repo is plain TypeScript / JavaScript, no
  obfuscation, no minified mystery blobs, no hidden binaries. Anyone
  can read `src/` and `wake-helper.js` and see exactly what it does.
- The installer must be built from this exact repo (record the git
  commit in the release notes). Never ship a binary built from
  different code than the published source.

## 3. Minimal permissions — DONE

- The bridge asks Meta for only: `instagram_basic`,
  `instagram_content_publish`, `instagram_manage_insights`,
  `pages_read_engagement`, `pages_show_list`.
- It never asks for DMs, passwords, or your Meta login. It never
  reads your followers' private data.
- The installer asks for elevation (UAC Yes/No) **once**, to install.
  The bridge itself runs as a normal user, never as admin.
- The wake helper and the bridge HTTP mode listen on all local
  interfaces so the Tailscale interface can reach them — wake/stop and
  every MCP call need the secret token (`WAKE_SECRET` / `MCP_SECRET_TOKEN`).
  Without the token a request does nothing. Never expose ports
  8787 / 8788 to the public internet — Tailscale only.
- The uninstall server only listens on `127.0.0.1` (localhost) — the
  uninstall page is opened on the user's own PC, never remotely.

## 4. Token storage — BLOCKER (gap, documented honestly)

- **Current state (v1): the Instagram token is stored in plain text**
  in `.env` on the user's own PC (git-ignored, never committed, never
  sent to the AI, never uploaded). That is the same as most local
  developer tools, but it is **not** good enough to call "encrypted"
  on a public launch page.
- **Before public launch, do one of these:**
  - (Preferred) Store the token in the OS credential store:
    Windows Credential Manager / macOS Keychain / Linux Secret Service
    (via `keytar` or the OS `secret-tool`), and keep only a pointer in
    `.env`. The token is then encrypted by the OS and locked to the
    logged-in user.
  - Or encrypt `.env` with a key derived from the OS user account
    (DPAPI on Windows, Keychain on macOS) and document the method.
- Until that is done, the website and README must say plainly:
  "Your token is stored in a file on your PC, readable by any program
  running as you. Do not install other untrusted software on the same
  account." Do not claim encryption you do not have.
- Assessed 2026-12-03 (audit): NOT implemented in this pass, on purpose.
  A safe implementation needs OS-native storage with no new native
  dependency: Windows via PowerShell CredentialManager / `cmdkey`,
  macOS via `security add-generic-password`, Linux via `secret-tool`
  (Secret Service). The Linux tool (`secret-tool`) is not even
  installed in the build VM, and the Windows/macOS paths cannot be
  tested here at all — shipping untested credential code would be
  worse than the honest plain-text gap. Exact next step: on a real
  Windows PC and a real Mac, implement `src/token-store.ts` using
  those OS CLIs via execFile (never a shell), with `.env` as fallback
  and a one-time `store-token` migration that deletes the plain-text
  token after the OS store confirms it; verify by restarting the
  bridge with the `.env` token removed and calling `list_posts`.
  Until that verification passes on both OSes, this stays BLOCKER.
- Revocation always works: delete `.env`, or revoke the token in the
  Meta App Dashboard — the bridge then cannot post at all.

## 5. Network — DONE (and easy to verify)

- The bridge makes network calls only to:
  - `graph.facebook.com` (Instagram Graph API) — to post / read insights.
  - Localhost / Tailscale addresses — the AI talking to the bridge.
- No analytics, no tracking, no ads, no crash reporting, no phone-home.
  There is no code in this repo that sends data anywhere else.
  Anyone can verify this by searching `src/` for `fetch(` — the only
  fetch is in `src/instagram.ts`, to the Graph API.
- The uninstall flow never uploads feedback. Feedback is written to
  `uninstall-feedback.json` on the local PC only, and deleted with the
  install when the user chooses a full delete.

## 6. Antivirus / SmartScreen — BLOCKER (process, not code)

- Before launch: submit the signed installer to
  [Microsoft Defender submission](https://www.microsoft.com/en-us/wdsi/filesubmission)
  and to VirusTotal, and keep the reports. If a scanner flags it,
  fix the cause (usually: unsigned binary, or a packed/UPX binary —
  do not pack the binary) and resubmit. Never ship a build that a
  major scanner still flags.
- Do not bundle any third-party software, toolbar, or "offer" in the
  installer. One installer = one bridge. Extra bundled software is
  the most common reason a clean tool gets flagged as unwanted.
- The installer installs **only what is needed** (bridge + Node
  runtime + wake helper + uninstaller). No browser changes, no
  startup entries beyond the one the user chose.

## 7. Installer source — DONE in policy, BLOCKER in practice until signed

- Only ever download the installer from the official installer
  website. Never from a file-sharing link, DM, or ad.
- The website must show the version, the SHA-256 hash, and the release
  notes for every download. If the hash does not match, do not run it.
- Keep old releases listed, so a user can check which version they have.

## 8. Uninstall must be easy and complete — DONE (code) / BLOCKER (installer wiring)

- Code: `request_uninstall` (MCP tool) + `uninstall.html` +
  `uninstall-server.ts` implement the two-step flow (see INSTALL.md).
  The AI can never uninstall alone; a human must click Yes, then the
  final Uninstall button. The final page says "Thank you for using us".
- Still to wire in the packaged installer: the uninstall entry
  (Settings → Apps) must open the same two steps, and after the
  server exits the installer must delete the remaining install folder
  (a running program cannot delete its own files on Windows).

## 8a. Startup-mode switch — DONE (code), honest limits

- `set_startup_mode` (10th tool) can never switch silently: a call
  with `confirm=false` changes nothing and only returns the Yes/No
  question; only `confirm=true` after the user said Yes applies the
  switch. The AI cannot flip the mode on its own.
- The switch writes only user-level entries, never as admin:
  Windows HKCU Run value (current-user hive), macOS LaunchAgent
  plist in the user's home, Linux autostart `.desktop` in the user's
  home. No sudo / UAC prompt is needed for the switch itself.
- It writes no registry key except that one HKCU Run value, and only
  after confirmation. No silent registry writes.
- If the OS entry cannot be created/removed, the mode is NOT saved
  and the tool returns a clear error — it never claims success it
  did not achieve.
- The Windows and macOS entries have NOT been executed on a real
  Windows/Mac machine yet — only their exact commands/file contents
  were checked on Linux (see the plan tests in the build notes).
  The first real Windows/Mac run must be watched: check the Run
  value / plist exists after switching to auto-start, and is gone
  after switching back to on-demand.

## 8b. Security audit 2026-12-03 — DONE (fixes verified)

Full report: `SECURITY-AUDIT-2026-12-03.md`. No deployment, no real
post, no real tokens. Three real vulnerabilities were found and fixed:

- **HIGH — HTTP mode was fail-open.** Without `MCP_SECRET_TOKEN` the
  bridge only warned and still served `/mcp` to anyone on the network.
  Now it refuses to start in live mode without a token (dry-run still
  starts with a warning). Verified live.
- **MEDIUM — Unbounded request bodies** (bridge, wake helper,
  uninstall server). Now capped: 10 MB bridge, 1 MB wake/uninstall;
  oversized bodies drop the connection, server stays alive. Verified.
- **MEDIUM — One delivery token minted unlimited upload tickets.**
  Now capped at 5 tickets per IG user per 24h, with a regression test
  (backend suite 31/31). Verified: 5 issued, 6th refused.
- **LOW fixes:** wake-helper brute-force lockout (5 wrong tokens →
  60 s block, verified), OAuth callback `returnTo` escaping,
  temp-media `Cache-Control: private, no-store`, rate-limiter
  pruning in the hourly sweep, `.env` written 0600 by the local
  OAuth listener.
- **Checked clean:** command injection (all `execFile`/`spawn` argv,
  no shell), path traversal (`basename` + server-generated ids),
  SQL injection (all queries parameterised), token leakage in logs
  (`scrub()` everywhere), OAuth CSRF/replay (single-use 10-min
  state, constant-time hash compare, loopback-only return),
  SSRF (bridge never fetches user media URLs), frontend XSS
  (`textContent` only, no `innerHTML`/`eval`/`fetch`), secrets in
  repo (grep clean, no `.env` present).
- **Not run:** `npm audit` — the registry returned 403 in this VM.
  Run it on a machine with registry access before launch.

## 9. What to do if something goes wrong

- If a token leaks: revoke it in the Meta App Dashboard, delete
  `.env`, generate a new token. Old posts are not affected.
- If a post goes out wrong: the caption cannot be fixed via API —
  edit it in the Instagram app, or delete the post there. (This is a
  Meta limit, not a bridge bug — see README.)
- If the bridge will not start: run the dry-run check
  (`node dist/index.js --list-tools` in the developer flow, or the
  "Test" button in the setup window) and check `.env` is filled in.
  Never paste your token into chat or a support form to debug it.

## Launch readiness — summary

| Item | Status |
|---|---|
| Bridge code (10 tools, validation, dry-run tested) | Done |
| Startup-mode switch (`set_startup_mode`, confirm-gated) | Done in code — Windows/macOS entries not yet run on a real Windows/Mac |
| Uninstall flow (2 steps, human-gated) | Done in code |
| Security audit 2026-12-03 (report `SECURITY-AUDIT-2026-12-03.md`) | Done — HIGH/MEDIUM/LOW fixes verified; backend tests 31/31 |
| One-click installer payload (`npm run package`) | **STALE / BLOCKED — `dist-package/` is the old 9-tool build (no `src/startup.js`); rebuild is blocked until the packaging step is re-approved — do NOT ship the current payload** |
| Code signing (Windows / macOS) | **BLOCKER — not done** |
| Token encryption at rest (OS credential store) | **BLOCKER — gap documented above** |
| VirusTotal / Defender submission | **BLOCKER — do after signing** |
| Packaged signed installer binary (.exe / .dmg / .deb) | **BLOCKER — not built yet** |
