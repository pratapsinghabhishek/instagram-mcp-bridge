# Security / vulnerability audit — Instagram MCP Bridge — 2026-12-03

Scope: bridge `src/*.ts` + `wake-helper.js`, backend `backend/src/*.js`,
frontend `arena-template/` (index.html, app.js, styles.css).
No deployment, no real Instagram post, no real tokens used.
`npm audit` could NOT run in this VM — the registry returned 403
`policy_denied`. Run it on a machine with registry access before launch.
Dependencies are minimal: bridge `@modelcontextprotocol/sdk` 1.32.2 +
`zod` 3.25.76; backend zero runtime dependencies.

## Findings fixed in this audit

### 1. HIGH — HTTP mode served unauthenticated when no secret token was set
- **File:** `src/index.ts` (HTTP mode, port 8788)
- **What:** If `MCP_SECRET_TOKEN` was empty, the bridge only logged a
  WARNING and still served `/mcp` to anyone who could reach the port.
  The wake helper starts the bridge with `--http`, so a user with live
  Instagram credentials but no `MCP_SECRET_TOKEN` in `.env` would have
  had an open posting endpoint on their LAN / Tailscale network.
  Exploit in plain words: anyone on the same network could have told
  the bridge to post to the account — no token needed.
- **Fix applied:** fail closed. HTTP mode now refuses to start
  (`process.exit(1)` with a clear message) when live credentials are
  set and no secret token exists. Dry-run mode still starts with a
  warning, because it cannot make a live call.
- **Verified:** live-mode start without token → refusal message, no
  server; dry-run start without token → warning + server up.

### 2. MEDIUM — Unbounded request bodies (memory-exhaustion DoS)
- **Files:** `src/index.ts` (`readBody`), `wake-helper.js`
  (`readBody`), `src/uninstall-server.ts` (`readBody`)
- **What:** All three accumulated request chunks with no size limit.
  A single huge POST could exhaust the process memory.
- **Fix applied:** caps — 10 MB for the bridge MCP body, 1 MB for the
  wake/uninstall bodies (both are one small JSON object). On overflow
  the connection is dropped.
- **Verified:** 1.2 MB POST to the uninstall server → connection
  dropped, server stays alive and answers normal requests afterwards.
  Same for the wake helper (status still 200 afterwards).

### 3. MEDIUM — One delivery token could mint unlimited upload tickets
- **File:** `backend/src/media.js` (`issueUploadTicket`)
- **What:** After OAuth, the one-time delivery token could be traded
  for a fresh 5-upload ticket over and over within 24h, with no cap.
  Anyone who saw the token (it travels in the OAuth URL, the Meta
  `state` value and the callback page) could keep minting tickets and
  use the backend as an open file host (rate limits only slowed it).
- **Fix applied:** at most 5 tickets per IG user per 24h
  (`countRecentTickets` in `backend/src/db.js`,
  `MAX_TICKETS_PER_USER_PER_DAY = 5`). After that the user must
  reconnect Instagram for a fresh delivery token.
- **Verified:** 6 ticket requests with one delivery token → 5 issued,
  6th refused. Regression test added to
  `backend/test/media.test.js`; backend suite now 31/31 pass.

### 4. LOW — Wake helper had no brute-force limit on /wake and /stop
- **File:** `wake-helper.js` (port 8787, bound to 0.0.0.0)
- **What:** Unlimited wrong-token attempts were allowed. The secret
  is 256-bit, so guessing it is infeasible, but nothing stopped an
  attacker on the same network hammering the endpoint forever.
- **Fix applied:** after 5 wrong tokens from one IP, that IP is
  blocked for 60 seconds (429). A correct token during the block is
  also refused until the minute passes.
- **Verified:** 5 wrong tokens → 401 each, 6th → 429, correct token
  during block → 429.

### 5. LOW — OAuth callback page: return URL not escaped in the script
- **File:** `backend/src/oauth.js` (`renderCallbackPage`)
- **What:** `returnTo` was embedded with plain `JSON.stringify()`.
  It is validated as a loopback URL at `/start`, so this was
  defence-in-depth only — but a value containing `</script>` could
  in principle have broken out of the script tag.
- **Fix applied:** `<` and `>` are escaped to `\u003c` / `\u003e`
  in the embedded URL, matching the existing payload escaping.
- **Verified:** callback page renders, fetch target is the loopback
  URL, no raw `</script>` break-out in the page.

### 6. LOW — Temporary media was cached by shared caches after deletion
- **File:** `backend/src/media.js` (`handleServe`)
- **What:** Served files carried `Cache-Control: public, max-age=3600`,
  so a proxy/CDN could keep serving a file for an hour after the
  owner deleted it.
- **Fix applied:** `Cache-Control: private, no-store`.
- **Verified:** code review + backend tests pass (31/31).

### 7. LOW — Rate-limiter buckets were never pruned (slow memory growth)
- **File:** `backend/src/server.js`
- **What:** `RateLimiter.prune()` existed but was never called, so the
  in-memory map grew by one entry per IP ever seen.
- **Fix applied:** `limiter.prune()` runs in the hourly sweep.
- **Verified:** backend tests pass (31/31); sweep path exercised by
  the server test.

### 8. LOW — Local OAuth listener wrote .env world-readable (0644)
- **File:** `backend/src/local-callback-listener.js` (`upsertEnv`)
- **What:** `writeFileSync` without a mode left a newly created
  `.env` (which holds the Instagram token) at the default 0644 —
  readable by other users on a shared machine.
- **Fix applied:** write with mode `0o600`, plus a best-effort
  `chmodSync(path, 0o600)` for an already-existing file.
- **Verified:** code review; the bridge's own secret files
  (`config.json`, `.wake-secret`, `.uninstall-request.json`) were
  already 0600.

## Checked and clean — no issue found

- **Command injection:** every OS call uses `execFile` / `spawn`
  with an argv array, never a shell. `ffprobe` receives the file path
  as an operand only. `reg.exe` calls use fixed argv. No `exec(` with
  string concatenation anywhere.
- **Path traversal:** storage paths go through `basename()` on a
  server-generated id (`storage.js`); media ids are 128-bit random
  hex; uninstall removes only fixed paths; no user input reaches a
  filesystem path unsanitised.
- **SQL injection:** every backend query is parameterised (`?`
  placeholders); no string interpolation into SQL anywhere in
  `db.js`.
- **Token leakage in logs:** backend logs go through `scrub()` (tokens,
  codes, secrets, Bearer values redacted); the bridge never logs the
  token; the OAuth callback page escapes the token payload; the
  token-leak test asserts the token appears nowhere in the DB or logs.
- **OAuth CSRF / replay:** state is 256-bit random, single-use, 10-min
  expiry, consumed atomically (`UPDATE … RETURNING`); delivery token
  stored only as a SHA-256 hash and checked with a constant-time
  compare; `return_to` must be a loopback URL.
- **SSRF:** the bridge never fetches user-supplied media URLs —
  Instagram fetches them. The backend only fetches Meta (`graphBase`,
  operator-configured) and its own configured S3 endpoint.
- **Frontend XSS:** `arena-template/app.js` uses `textContent` only —
  no `innerHTML`, no `eval`, no `fetch`, no XHR. All external links
  (`github.com`, `instagram.com`, `developers.facebook.com`) carry
  `rel="noopener noreferrer"`. `localStorage` holds only the theme
  and OS preference. The uninstall page uses `encodeURIComponent`
  for the token and no `innerHTML`.
- **Secrets in the repo:** grep for JWT / API keys / tokens came back
  clean; no `.env` file exists in the repo or the backend; `.gitignore`
  covers `.env`, `backend/.env`, `config.json`, `.wake-secret`,
  `backend/data/`, `dist-package/`. `config.json` on disk is 0600
  and holds only `startup_mode`.
- **Uninstall flow:** localhost-only server, single-use 15-min token,
  final human click required; wrong token → 400, no final click → 400.

## Not changed — noted, low severity

- **Instagram token in a GET query string** (`src/instagram.ts`):
  `graph()` sends `access_token` as a URL query parameter for GET
  calls (and as a form field for POST). That is Meta's own documented
  pattern, but a token in a URL can land in access logs. Left as-is:
  switching the live auth scheme without a live call to verify it
  against would risk breaking posting. Revisit at the real-post test.
- **Backend `/health` and `/` reveal version + storage type.**
  Trivial fingerprinting; acceptable for a small backend.

## Remaining blockers (not fixed here — see SECURITY.md)

| Item | Status |
|---|---|
| Token encryption at rest (plain-text `.env`) | **BLOCKER** — deliberately NOT implemented: untested OS-credential-store code would be worse than the honest gap. Exact next step in SECURITY.md §4 (implement `src/token-store.ts` with OS CLIs, verify on a real Windows PC and a real Mac). |
| Code signing (Windows OV/EV, Apple Developer ID) | **BLOCKER — not bought** |
| Signed installer binary (.exe/.dmg/.deb) | **BLOCKER — not built** |
| Installer payload `dist-package/` | **BLOCKER — STALE**, old 9-tool build (no `startup.js`). Do NOT ship. Rebuild blocked per the packaging restriction. |
| VirusTotal / Microsoft Defender submission | **BLOCKER — do after signing** |
| Meta App + real token + real post test | **BLOCKER — in progress separately** (browser task on the device). No real token exists anywhere in the repo. |
| Windows/macOS auto-start entries | Never executed on a real Windows/Mac — verify on first real run. |
| S3 storage path | Implemented, signing verified against the AWS test vector, but never tested against a live bucket. |
| `npm audit` | Could not run here (registry 403). Run before launch. |
| ffprobe on the user PC | Gap, not blocker — duration check warns instead of enforcing when missing. |

## Verdict

**Safe for a controlled real-post test** (single user, own account,
dry-run first, then `list_posts`, then one real post with approval).
Every validation failure returns a clear error and makes no Instagram
call; no failure mode found that fails silently; the three real
vulnerabilities found in this audit (open HTTP mode, unlimited ticket
minting, unbounded bodies) are fixed and verified.

**NOT ready for public launch** — signing, token encryption, scans,
signed installer and the stale payload must all clear first.
