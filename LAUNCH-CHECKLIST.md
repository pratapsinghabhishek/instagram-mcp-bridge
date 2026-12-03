# Launch-readiness checklist — Instagram MCP Bridge (core system)

Audited 2026-12-03. No real Instagram post attempted. No real token in repo.
Backend / database built locally (see backend/README.md) — NOT deployed,
hosting NOT started. Security audit 2026-12-03 added below.

## Test results this audit

- `npm run build` — clean, exit 0. `node dist/index.js --list-tools` — 10 tools. `--help` — correct.
- MCP stdio suite (`/tmp/mcp-test.mjs`, dry-run, no credentials) — **22/22 passed**,
  zero calls to graph.facebook.com. Covers: missing file, 101 MB video,
  caption 2201 chars, missing cover, local file with no public URL, public
  URL with query string, wrong image extension, story caption handling,
  past schedule time, reel without cover, invalid startup mode, confirm
  gate, already-in-mode, all 3 read-only tools, update_post_settings,
  request_uninstall.
- Wake-helper — **passed**: /status 200, wrong token 401, correct token
  starts bridge, /status shows running, stop works, wrong-token stop 401.
  Socket verified `0.0.0.0:18788` LISTEN (reachable over Tailscale).
- Uninstall-server — **passed**: valid token status true, wrong token
  false, wrong-token uninstall 400, no-final-click 400 (token stays
  valid), final click + delete_token=false → 200 "Thank you for using us",
  config.json intact afterwards.
- Secret scan of repo (excluding node_modules/dist/dist-package/arena-template) — clean, no real token.

## Fixes made this audit

1. **validate.ts — signed public URLs were rejected.** `extname()` on
   `https://…/video.mp4?X-Amz-Signature=…` returned `.mp4?X-Amz-…` and
   failed validation. Now uses the URL pathname only (`extOf()`).
   This would have blocked real posts from S3/R2/Cloudinary links.
2. **tools.ts — story caption silently dropped.** `post_story` accepted a
   caption and never posted it (Stories have no caption field via the
   Graph API). Now: caption length is validated, and the result carries
   `caption_ignored_warning` saying it was NOT posted.
3. **wake-helper.js — remote wake could not work.** It bound `127.0.0.1`
   only, so a remote AI over Tailscale could never reach it — the
   documented remote-wake flow was broken. Now listens on `0.0.0.0`
   (token-gated; Tailscale only, never public internet). Socket verified.
4. **src/index.ts — HTTP mode without a secret token started silently.**
   Now logs a loud WARNING at startup when `MCP_SECRET_TOKEN` is unset.
5. **Docs:** INSTALLER-STEPS.md tool list now shows all 10 tools;
   README website section updated (frontend exists: Muse artifact +
   `arena-template/`; backend/hosting pending); SECURITY.md §3/§5 updated
   for the new binding; SECURITY.md payload row corrected to STALE/BLOCKED.

## Security audit 2026-12-03 (this audit — full report in SECURITY-AUDIT-2026-12-03.md)

- Bridge `npm run build` clean; `--list-tools` 10 tools. Backend tests **31/31 pass** (was 30/30 — added a ticket-cap regression test).
- **Fixed + verified:** (1) HIGH — HTTP mode was fail-open without `MCP_SECRET_TOKEN` → now refuses to start in live mode (dry-run still starts with a warning). (2) MEDIUM — unbounded request bodies in bridge / wake helper / uninstall server → capped 10 MB / 1 MB / 1 MB; oversized body drops the connection, server stays alive. (3) MEDIUM — one delivery token minted unlimited upload tickets → capped at 5 per user per 24h. (4) LOW — wake-helper brute-force lockout (5 wrong tokens → 60 s block; verified 5×401, 6th 429). (5) LOW — OAuth callback `returnTo` escaping, temp-media `Cache-Control: private, no-store`, rate-limiter pruning in the hourly sweep, `.env` written 0600 by the local OAuth listener.
- **Checked clean:** command injection (all `execFile`/`spawn` argv, no shell), path traversal, SQL injection (all parameterised), token leakage in logs (`scrub()`), OAuth CSRF/replay, SSRF, frontend XSS (`textContent` only), secrets in repo (grep clean, no `.env` present).
- **Not run:** `npm audit` — registry returned 403 in this VM; run before launch.
- **Not changed (low):** Instagram token sent as a GET query parameter (Meta's documented pattern); revisit at the real-post test.

## Status per item

| Item | Status |
|---|---|
| Bridge code (10 tools, validation, dry-run) | Built + tested (22/22) |
| Security audit 2026-12-03 (HIGH/MEDIUM/LOW fixes) | Done + verified — see section above; backend tests 31/31 |
| `set_startup_mode` confirm gate + OS entries | Built + tested on Linux; Windows/macOS entries only plan-checked, never run on a real Windows/Mac — verify on first real run |
| Uninstall flow (2-step, human-gated) | Built + tested (wrong token 400, no-click 400, final click 200) |
| Wake helper (token-gated, Tailscale-reachable) | Built + tested (bind fixed this audit) |
| HTTP mode auth warning | Built + tested (warning fires) |
| Validation (size/duration/caption/cover/schedule) | Built + tested; duration check warns when ffprobe missing (install ffmpeg on user PC) |
| Public-URL handling (signed URLs) | Fixed this audit + tested |
| No secrets in repo / .env git-ignored | Verified clean |
| Installer website frontend (Arena template) | Built (parallel frontend work: 10 tools, Built badges) — Muse artifact still says "Planned" for the switch; needs one copy update |
| One-click installer payload `dist-package/` | **BLOCKED — STALE.** It is the old 9-tool build (no `startup.js`). Rebuild (`npm run package`) NOT run in this audit per the packaging restriction — do NOT ship it |
| Signed installer binary (.exe/.dmg/.deb) | **BLOCKER — not built** |
| Code-signing certificate (Windows OV/EV, Apple Developer ID) | **BLOCKER — not bought (~$70–200 Windows, $99/yr Apple)** |
| Token encryption at rest (OS credential store) | **BLOCKER — not done.** Token is plain text in `.env`. Assessed: needs OS-CLI store (Windows `cmdkey`/PowerShell CredentialManager, macOS `security`, Linux `secret-tool`); `secret-tool` is not even installed in the build VM and Windows/macOS paths cannot be tested here — do not ship untested credential code. Next step in SECURITY.md §4. |
| VirusTotal / Microsoft Defender submission | **BLOCKER — do after signing** |
| Meta App + real IG_USER_ID / IG_ACCESS_TOKEN | **BLOCKER — not set up.** No real token exists anywhere. Needs Abhishek: Meta App, Business/Creator + FB Page, long-lived token (~60 days) |
| Real post test (dry-run → list_posts → real post) | **BLOCKER — not done.** Needs Meta App + token + public video URL |
| Public video URL helper (temp upload) | **BLOCKER — not built.** Until then: pass a public URL or set `IG_PUBLIC_BASE_URL` |
| ffprobe on user PC (90s duration check) | Gap, not blocker — bridge warns instead of checking when missing |

## Verdict

**Core system: READY for a controlled real-post test by Abhishek (after Meta
App + token + public URL are set up). NOT ready for public launch** — the
blockers above (signing, token encryption, scans, signed installer, stale
payload) must all clear first. No system was found that would fail silently:
every validation failure returns a clear error and makes no Instagram call.
The 2026-12-03 security audit found and fixed three real vulnerabilities
(open HTTP mode, unlimited ticket minting, unbounded bodies); the full
report is in SECURITY-AUDIT-2026-12-03.md.
