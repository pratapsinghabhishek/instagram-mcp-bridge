# SECURITY.md — Launch checklist for the Instagram MCP Bridge

> Read this before a public launch. The bridge is **not** launch-ready
> until every item marked **BLOCKER** is done. Items marked **DONE**
> are already true in the code in this repo.

## 1. Code signing — BLOCKER (not done yet)

- **Current state (v1.1.0):** the desktop installers exist — Windows
  NSIS `.exe` and macOS DMGs (arm64 + x64), built in CI and published
  to the GitHub Release with `SHA256SUMS` — but they are **unsigned /
  not notarised** (project decision: no paid certificate). Users are
  told to verify the checksum first, then click through
  SmartScreen/Gatekeeper, and **never to import a certificate**.
- **Windows:** buy a code-signing certificate (OV or EV) and sign the
  installer `.exe` (and the uninstaller) with `signtool` for a
  zero-warning launch. Without it, Windows SmartScreen shows
  "Windows protected your PC" and most non-tech users will stop.
  That warning is expected for a new, unsigned app — it is not a
  virus finding.
- **macOS:** Apple Developer ID signing + notarisation (`notarytool`)
  before a zero-warning launch, or Gatekeeper blocks the app. The
  current build is ad-hoc signed only.
- **Linux:** no desktop installer yet (single-file program); sign the
  `.deb` (dpkg-sig / apt repository signing) and publish a SHA-256
  checksum for the AppImage if/when they are built.
- After signing, build reputation: the same signed binary, downloaded
  by more users over time, stops triggering SmartScreen. There is no
  shortcut — do not pay anyone who promises to "remove" the warning
  instantly.
- Publish the SHA-256 hash of every installer with the download
  (CI attaches `SHA256SUMS` to every GitHub Release), so users can
  verify the file they got is the file you published.
- **Anti-tamper (unsigned-app reality):** modified copies cannot be
  fully prevented while the app is unsigned — anyone can re-upload a
  changed file. The defence is proof of the genuine file:
  `SHA256SUMS` + detached GPG signatures (`<file>.asc` for every
  installer and `SHA256SUMS.asc`) + official-download-only wording
  (GitHub Release / TubeMarket listing; never file-sharing links,
  DMs, ads, or re-upload sites) in README, INSTALL, the dashboard,
  the website, and the release notes. Signing key:
  ed25519/1DD0739257C2E032, fingerprint `ECF44331323480946DE8CA701DD0739257C2E032`,
  public key published as `RELEASE-SIGNING-KEY.asc` (repo root +
  every release). The **private key lives only in `.private/`** on
  the maintainer machine — never in CI secrets, the repo, or a
  release asset — so CI cannot sign. Release flow: CI publishes
  installers + `SHA256SUMS` + public key → maintainer runs
  `scripts/sign-release.sh vX.Y.Z` locally (download, verify
  checksums, sign, verify signatures, upload `.asc` files) → only
  then is the release fully signed; release notes state this so a
  missing `.asc` is visible, not silent.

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
  `pages_read_engagement`, `pages_show_list`, `pages_manage_posts`
  (Facebook route; the last only enables optional Page cross-posting,
  off by default and asked about every time). The main Connect
  Instagram route (Meta Unified Login) asks only `instagram_basic`,
  `instagram_content_publish`, `instagram_manage_insights` (plus
  `instagram_manage_messages` only if Meta's configuration template
  forces it — the bridge never reads or sends DMs). The legacy
  Instagram Login route asks only `instagram_business_basic`,
  `instagram_business_content_publish`,
  `instagram_business_manage_insights`.
- It never asks for DMs, passwords, or your Meta login. It never
  reads your followers' private data.
- The desktop installer is per-user (NSIS `currentUser`): no admin
  password, no UAC elevation. The bridge itself runs as a normal
  user, never as admin.
- The wake helper and the bridge HTTP mode listen on all local
  interfaces so Docker / the Tailscale interface can reach them —
  wake/stop and every MCP call need the secret token (`WAKE_SECRET` /
  `MCP_SECRET_TOKEN`). HTTP live mode **refuses to start** without
  `MCP_SECRET_TOKEN`. Without the token a request does nothing.
  Never expose ports 8787 / 8788 to the public internet — same
  computer, LAN firewall, or Tailscale only.
- The dashboard and uninstall server only listen on `127.0.0.1`
  (localhost) with a per-launch session token — never remotely.

## 3a. Local AI / your own agent — DONE (same gates, no new surface)

- Local-model routes (LM Studio, Open WebUI, Ollama via a host,
  generic MCP clients, hand-written agents — see LOCAL-AI.md) get
  exactly the same 14 tools, master power switch and approval modes
  as every other AI. There is no local-AI bypass.
- **Stdio routes open no port and need no token** (LM Studio
  `~/.lmstudio/mcp.json`, generic config, mcpo's stdio child): only a
  program the user configured on their own computer can launch the
  bridge, and no secret is written into any AI config.
- **HTTP route** (Open WebUI native MCP) is the `--http` mode above:
  `MCP_SECRET_TOKEN` Bearer auth, fail-closed in live mode. The
  dashboard never displays the token value (masked set/not-set only)
  and never sends it to the browser; the user sets it in the settings
  folder's `.env` and pastes it into their local AI themselves.
- Ollama itself is not an MCP host; the docs say so plainly instead
  of implying a direct connection that does not exist.
- **Approval integrity (all AIs):** ask/draft drafts snapshot + SHA-256
  hash the exact media bytes and bind caption/account/time to a
  30-minute `approval_id`; the approved re-call publishes the
  snapshot. Auto-approve is per-client allowlist + daily cap with a
  local audit log (no captions/paths). Client identity is a policy
  label from MCP `clientInfo`/relay OAuth record, not a credential —
  a local program could claim another name, which is why consent,
  cap and audit all apply. URL media: the URL is bound, but Meta
  fetches bytes at publish time (stated in the draft payload).
- **Relay privacy:** web-AI MCP requests/responses travel through
  the backend relay, which therefore sees captions, hashtags,
  account choices and media URLs/references a web AI sends. The
  Instagram token is never sent to a web AI/relay after connect; at
  one-click Connect it passes through the server for seconds, is
  never stored there, and is saved only on the PC. Local stdio AIs
  do not use the relay.
- **Story Creator limit:** Meta restricts Story API publishing for
  some Creator accounts; the bridge returns a clear message (switch
  to Business + reconnect, or post in the app) instead of a raw
  Graph error.

## 4. Token storage — DONE (OS credential store, honest fallback)

- **Current state (v1.1.0):** the Instagram token is stored in the
  **OS credential store** where available (`src/token-store.ts`, no
  new dependency, OS CLIs via argv arrays, never a shell):
  Windows DPAPI (CurrentUser scope; only ciphertext in `config.json`,
  useless if copied to another PC/user), macOS Keychain
  (`security add-generic-password`; `config.json` keeps only a
  reference), Linux Secret Service (`secret-tool`; reference only).
- **Verified migration:** a plain-text token is removed only after
  the stored copy is read back and compared. Any failure (tool
  missing, locked keychain, mismatch) keeps the current storage
  untouched — fallback is the old behaviour, never a lost token.
  `--store-tokens` runs the migration on demand;
  `BRIDGE_TOKEN_STORE=off` disables the store.
- **Honest fallback:** where no OS store is available, the token
  stays plain text in the settings folder's `config.json`
  (owner-only 0600, git-ignored, never sent to the AI, never
  uploaded) — readable by any program running as that user. The
  README says so plainly; do not claim encryption where the fallback
  is in effect.
- **Known caveat (macOS):** the `security` CLI takes the token as an
  argv value, briefly visible in the process list to other programs
  running as the same user. That is the documented CLI interface;
  confirm acceptable on the real-Mac test.
- **Not yet verified on real hardware:** the Windows/macOS store
  paths are unit-tested with faked OS CLIs; the first real Windows
  PC / Mac install must verify store → restart → `list_posts` with
  no plain-text token present.
- Revocation always works: uninstall (deletes token + settings by
  default, including credential-store entries), or revoke the token
  in the Meta App Dashboard — the bridge then cannot post at all.

## 5. Network — DONE (and easy to verify)

- The bridge makes network calls only to:
  - `graph.facebook.com` (Instagram Graph API) — to post / read
    insights, including resumable upload of local video files.
  - The bridge backend (`ig-bridge-backend.onrender.com` by default)
    — one-click OAuth token pickup, temporary image upload tickets,
    and the web-AI relay poll/respond channel. The Instagram token
    itself is never stored there (process memory only, one-time
    pickup — see README "Backend").
  - Localhost / LAN / Tailscale addresses — the AI talking to the
    bridge (stdio opens no port at all).
- No analytics, no tracking, no ads, no crash reporting, no phone-home
  beyond the backend calls above. Anyone can verify by searching
  `src/` for `fetch(`.
- The uninstall flow never uploads feedback. Feedback is written to
  `uninstall-feedback.json` on the local PC only, and deleted with the
  install when the user chooses a full delete.

## 6. Antivirus / SmartScreen — BLOCKER (process, not code)

- Per release: search each installer's SHA-256 hash on VirusTotal
  (`https://www.virustotal.com/gui/file/<sha256>` — the signing
  script prints these URLs); if no report exists yet, upload the
  installer once and record the report links in the release notes.
  Users can do the same hash search before running a download.
  Before launch: also submit to
  [Microsoft Defender submission](https://www.microsoft.com/en-us/wdsi/filesubmission)
  and keep the reports. If a scanner flags it,
  fix the cause (usually: unsigned binary, or a packed/UPX binary —
  do not pack the binary) and resubmit. Never ship a build that a
  major scanner still flags.
- Do not bundle any third-party software, toolbar, or "offer" in the
  installer. One installer = one bridge. Extra bundled software is
  the most common reason a clean tool gets flagged as unwanted.
- The installer installs **only what is needed** (desktop shell +
  bridge core sidecar with its Node runtime built in). No browser
  changes, no startup entries beyond the one the user chose.

## 7. Installer source — DONE in policy, BLOCKER in practice until signed

- Only ever download the installer from official sources: the
  GitHub Release or our TubeMarket listing (the installer website
  links to the GitHub Release). Never from a file-sharing link, DM,
  ad, or re-upload site.
- The website must show the version, the SHA-256 hash, and the release
  notes for every download. If the hash does not match, or the GPG
  signature does not verify against fingerprint
  `ECF44331323480946DE8CA701DD0739257C2E032`, do not run it.
- Keep old releases listed, so a user can check which version they have.

## 8. Uninstall must be easy and complete — DONE (code + installer wiring)

- Code: `request_uninstall` (MCP tool) + dashboard/uninstall page
  implement the two-step flow (see INSTALL.md). The AI can never
  uninstall alone; a human must click Yes, then the final Uninstall
  button. The final page says "Thank you for using us".
- Desktop wiring: Windows Settings → Apps uninstall runs the NSIS
  pre-uninstall hook → sidecar `--uninstall-cleanup` (AI-client
  entries, auto-start, web access off, settings + credential-store
  entries deleted unless keep-settings was explicitly ticked);
  macOS uses the tray-menu uninstall cleanup, then drag-to-Trash.
  Delete-everything is the default everywhere.
- Still to verify on real hardware: the full install → uninstall
  cycle on a real Windows PC and Mac (see §1).

## 8a. Startup-mode switch — DONE (code), honest limits

- `set_startup_mode` can never switch silently: a call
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
| Bridge code (14 tools incl. `bridge_status` + `transfer_access`, validation, dry-run tested) | Done |
| Startup-mode switch (`set_startup_mode`, confirm-gated) | Done in code — Windows/macOS entries not yet run on a real Windows/Mac |
| Uninstall flow (2 steps, human-gated) | Done in code |
| Security audit 2026-12-03 (report `SECURITY-AUDIT-2026-12-03.md`) | Done — HIGH/MEDIUM/LOW fixes verified; backend tests 31/31 |
| Desktop installers (NSIS + DMGs, CI-built, `SHA256SUMS` + public key on the GitHub Release; `.asc` signatures added by local `scripts/sign-release.sh`) | Done in CI — unsigned / not notarised, not yet installed on real hardware |
| Anti-tamper (official-download-only wording, checksum + detached GPG signatures, VirusTotal hash guidance) | Done in docs/CI/script — modified copies cannot be fully prevented unsigned; checksum/signature is the proof |
| Code signing (Windows / macOS) | **BLOCKER — not done** |
| Token encryption at rest (OS credential store) | Done — DPAPI/Keychain/Secret Service with verified migration + honest plain-text fallback (§4); real-hardware verification pending |
| VirusTotal / Defender submission | VirusTotal hash-search guidance + per-release report links in release notes; Defender submission still **BLOCKER** before launch |
| Packaged signed installer binary (.exe / .dmg / .deb) | **BLOCKER — installers built but unsigned; no Linux .deb/AppImage yet** |

## 10. Incident note — paging-URL token leak (fixed v1.1.3, hardened v1.1.4)

- **What:** Meta Graph responses embed the full `access_token` in
  `paging.next/previous` URLs. Before v1.1.3, `list_posts` and
  account-insights tool results passed those URLs to the connected
  AI, so a token could land in an AI chat/log. Found 2026-12-14 by
  Claude (web) during a live read test; no evidence of misuse.
- **Affected:** all versions before v1.1.3, only when an AI called
  list/insight tools. **User action:** update, then rotate the token
  (Facebook Settings → Business integrations → remove the old
  permission, then Connect Instagram again). Reconnect alone may not
  kill the old token.
- **Fix:** recursive sanitize at every output boundary (bridge +
  relay server scrub), response field allowlists (v1.1.4), regression
  tests both sides.
- **v1.1.4 hardening (Claude + ChatGPT audits, verified in code):**
  result pickup requires a pickup code that never travels in a URL
  (only its hash); approval/confirm can only execute from the bridge
  app GUI — an AI re-calling a tool with `user_approved`/`confirm`
  or an `approval_id` publishes/changes nothing; local media must be
  inside allowed folders (realpath-checked, settings/credential
  folders always refused); relay carries an explicit MCP method +
  tool allowlist; HTTP mode binds 127.0.0.1 by default with
  constant-time token compare; GitHub Actions pinned by commit SHA.
- **v1.1.7 fix (Claude code review 2026-12-16):** the v1.1.4 pickup
  code's hash travelled in the start link, so an attacker could craft
  a link with their own secret and pick up the token after the victim
  authorized. Now the server generates the pickup code at callback
  time and shows it only on the callback page; the user types it into
  the bridge app. Any `pickup_hash` in a link is ignored, pickup
  attempts are capped, and the code is one-time with the same
  10-minute TTL. Also: MCP `user_approved:true` is now stripped in
  every approval mode (auto mode previously trusted it, skipping the
  client allowlist/daily cap).
- **v1.1.8 fix (Claude review 2026-12-16):** when the callback page's
  direct loopback delivery succeeds, the page now deletes the
  server-memory copy immediately (discard with the pickup code only
  that page knows) instead of leaving the token there until the
  10-minute TTL. Accepted residual: someone who knows a delivery
  token can burn the 10 pickup attempts and force the user to click
  Connect again — a nuisance/DoS only, no token disclosure; the
  attempt cap is what makes code guessing hopeless.
- **Honest limits (budget ₹0):** installers are unsigned (no paid
  code-signing certificate / Apple Developer ID) and there has been
  no paid independent penetration test. Mitigations: SHA-256 + GPG
  signatures, official-download-only, open source, VirusTotal hash
  checks. These are not a substitute for signing/pentest — stated
  plainly so buyers can decide.
- **Security contact:** pratapsinghabhishek301@gmail.com — report
  privately first; do not paste tokens/secrets in a report.
