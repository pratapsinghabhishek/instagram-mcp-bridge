# Instagram MCP Bridge — backend

The small hosted helper the local bridge needs for two things it cannot do
on its own:

1. **One-click Instagram connect (OAuth)** — the user clicks "Connect
   Instagram", approves on Meta, and the long-lived token is delivered to
   the installer on their own PC. The backend **never stores the token**.
2. **Temporary public media URLs** — Instagram's Graph API needs a public
   `https://` URL for every video/image. The backend accepts a temp
   upload (ticket-gated), returns a public URL, and auto-deletes the file.

Plus one honest extra: **anonymous installer-download counts** (totals
per day / OS / version — no per-user rows, no IPs).

**Deployed 2026-12-03** on Render (free) + Neon Postgres — see
"Hosting" below and the top-level README. Meta App "Posting MCP
Bridge" exists with the redirect URI registered. Still true: Meta
App Review is pending, so other creators cannot one-click connect
yet, and the bridge does not use the temp-upload service yet.

## Stack — deliberately boring

- **Node 24, zero runtime dependencies for local dev.** Only stdlib:
  `node:http`, `node:crypto`, `node:sqlite`, `node:fs`. The hosted
  Postgres path adds exactly one dependency, `pg` (see "SQLite →
  Postgres" below) — it is loaded only when `DATABASE_URL` is set, so
  local dev never touches it and needs no `npm install`.
- **SQLite** (`node:sqlite`, built into Node 24) for local dev.
  **Postgres** (`pg` adapter, `src/db-pg.js`) for hosted deploys.
- **Tests:** `node --test` (built-in runner), **31 tests, all passing**
  (plus 6 Postgres tests that run only when `DATABASE_URL` is set —
  see `test/db-pg.test.js`), including a full end-to-end run against
  a fake Meta server.

## Run locally

```bash
cd backend
cp .env.example .env        # then fill in META_APP_ID / META_APP_SECRET
node src/server.js          # or: npm start
# -> listening on http://127.0.0.1:3000
curl http://127.0.0.1:3000/health
npm test                    # 31 tests, no network, no real Meta calls
                            # (+ 6 Postgres tests with DATABASE_URL set)
```

Without Meta credentials the server still boots and answers `/health`,
but `/oauth/instagram/start` returns **503 `oauth_not_configured`** with
a clear message — it never redirects to a broken Meta URL.

To try the whole OAuth loop locally (no real Meta account needed — the
tests already do this against a fake Meta server; to do it by hand, see
`test/server.test.js` for the exact steps).

## API

| Method & path | What it does |
|---|---|
| `GET /health` | Liveness probe: `{ status: "ok", version, storage, db }` |
| `GET /` | Endpoint index (JSON) |
| `GET /oauth/instagram/start?return_to=...&delivery_token=...` | Starts OAuth. `return_to` MUST be a loopback URL (`http://127.0.0.1:<port>/...` or `http://localhost:<port>/...`). Redirects (302) to Meta's authorisation dialog. |
| `GET /oauth/instagram/callback?code=...&state=...` | Meta redirects here. Validates the single-use state, exchanges code → short token → long-lived token (~60 days), resolves the IG account, then serves a page that POSTs the result from the user's browser to their local installer. |
| `POST /media/ticket` | Body `{ delivery_token }`. Trades the one-time delivery token for an upload ticket (24h, max 5 uploads). |
| `PUT /media/upload` | Raw file bytes in the body, header `X-Upload-Ticket`. Returns `{ media_id, public_url, expires_at, delete_token }`. Max 100 MB, mp4/mov/jpg/png/webp only (checked by file contents). |
| `GET /media/:id` | Serves a temp file (local storage only; S3 serves direct from the bucket). |
| `DELETE /media/:id` | Header `X-Delete-Token` (from the upload response). The bridge calls this right after a post succeeds. |
| `POST /stats/download` | Body `{ os, version }`. Anonymous count, one row per (day, os, version). |
| `GET /stats/downloads` | Public aggregate totals for the last 30 days. |
| `POST /relay/enroll` | Bridge enrolls `{ relay_id, relay_secret }` (base64url random; only the secret's SHA-256 is stored). Returns `{ ok, mcp_url }`. Re-enroll with the same secret is idempotent. |
| `POST /relay/poll` | Bridge long-poll (25s, `Authorization: Bearer <relay_secret>`, body `{ relay_id }`). Returns `{ items }` — MCP requests and OAuth approval requests. MCP items are delivered exactly once; an undecided, unexpired approval is re-surfaced on every poll response until decided/expired (the GUI and a headless process may poll simultaneously; the bridge de-dupes approvals by id). |
| `POST /relay/respond` / `/relay/approval` | Bridge returns an MCP result / approves or denies a web-AI connection. |
| `POST /relay/clients` / `/relay/clients/revoke` / `/relay/disable` | List connected web-AI clients (only those with an active token), revoke one (tokens/codes deleted immediately; the DCR/CIMD registration is kept so the same client can reconnect through a fresh approval instead of an "Unknown client" dead end), or disable web access entirely (relay + clients + tokens deleted). |
| `POST /u/:relay_id/mcp` | Per-user MCP endpoint for web AIs (Claude/ChatGPT/Gemini). OAuth 2.1 access token required; request is relayed to the bridge on the user's PC. Bridge offline → fast 503. |
| `GET /u/:relay_id/.well-known/oauth-protected-resource` (+ path-suffixed `/.well-known/oauth-protected-resource/u/:relay_id/mcp`) | RFC 9728 Protected Resource Metadata. |
| `GET /u/:relay_id/.well-known/oauth-authorization-server` (+ path-inserted `/.well-known/oauth-authorization-server/u/:relay_id`) | RFC 8414 Authorization Server Metadata (issuer `<base>/u/:relay_id`). |
| `POST /u/:relay_id/oauth/register` | Dynamic Client Registration (RFC 7591). CIMD (https `client_id` metadata URL) is also supported. |
| `GET /u/:relay_id/oauth/authorize` | Authorization endpoint: PKCE S256 required; shows a waiting page while the user approves in the bridge app on their PC. Redirect carries RFC 9207 `iss`. |
| `POST /u/:relay_id/oauth/token` | Code exchange + rotating refresh tokens (reuse revokes the family). Access 24h; refresh 90d and issued only when `offline_access` was granted and the client registered the `refresh_token` grant. Hashes only in DB. |

### The OAuth loop, end to end

```
Installer on user's PC                This backend                 Meta
  |                                        |                        |
  |-- start listener 127.0.0.1:8791 ------>|                        |
  |   (generates delivery_token)           |                        |
  |-- open browser ---------------------->| GET /oauth/start       |
  |                                        |-- state row (hash only)|
  |                                        |-- 302 to Meta dialog ->|
  |   user logs in + approves              |                        |
  |<---------------------------------------|----------------- callback ?code&state
  |                                        |-- state: single-use check
  |                                        |-- code -> short token  -> Meta
  |                                        |-- short -> long token  -> Meta
  |                                        |-- /me/accounts -> IG id-> Meta
  |   callback page POSTs result --------->|  (from user's browser)
  |   to 127.0.0.1:8791/oauth-result       |  token NEVER stored here
  |   (delivery_token proves the POST      |                        |
  |    belongs to the login just done)     |                        |
  |-- writes IG_USER_ID + IG_ACCESS_TOKEN to .env (PC only)
  |-- POST /media/ticket { delivery_token } -> upload ticket (24h, 5 uses)
```

Why the token goes through the **browser** and not server-to-server:
a hosted backend cannot reach the user's `127.0.0.1`. The callback page
runs in the user's own browser, on their own PC, and POSTs to the local
listener. The `delivery_token` is what stops a random website from
POSTing a fake token into the listener — the listener only accepts the
token it generated. The token travels through Meta inside the `state`
parameter (Meta returns `state` verbatim); the backend stores only its
SHA-256 hash and verifies it on callback.

A reference listener is included: `src/local-callback-listener.js`
(zero-dep, loopback only, exits after one delivery). The real installer
embeds equivalent logic.

The listener saves each connected account into the bridge's
`config.json` (`accounts` list + `default_account_id`, file mode
0600). A reconnect updates the stored token in place; a first-ever
account is also written to `.env` for backward compatibility, and
a legacy single `.env` account is migrated into the list on first
use. It accepts `--config <path>` (or `BRIDGE_CONFIG_PATH`) to say
where `config.json` lives. It never logs a token.

### Web relay (web AIs connect to a per-user MCP URL)

The bridge on the user's PC dials out — no inbound port is opened. It
enrolls once (`/relay/enroll`), then long-polls `/relay/poll`. A web AI
adds `https://<backend>/u/<relay_id>/mcp` as a custom connector,
discovers OAuth via the well-known metadata, registers (DCR) or presents
a Client ID Metadata Document, and the user approves the connection in
the bridge app (the browser waiting page and the app show the same
short code). MCP calls are queued to the bridge, executed locally where
the Instagram token lives — **the IG token never reaches this backend on
the relay path** — and answered via `/relay/respond`.

Relays, OAuth clients and token hashes are DB-backed (migration
`003_relay`), so a backend restart does not force reconnects. Queues and
pending approvals are in-memory (single instance): a restart drops a
pending MCP request (the client retries) and expires in-flight
approvals. Set `PUBLIC_BASE_URL` (or `BACKEND_PUBLIC_URL`) to the public
https origin so MCP URLs and OAuth issuers are stable; otherwise the
base is derived from the request Host over https.

### Temp media uploads

1. The bridge asks the backend for an upload ticket (after OAuth).
2. `PUT /media/upload` with the ticket. The file is streamed to a temp
   file (never buffered fully in memory), capped at 100 MB while
   streaming, and type-checked by magic bytes.
3. The response gives `public_url` — pass it to Instagram as
   `video_url` / `image_url` / `cover_url`.
4. Delete it after posting (`DELETE /media/:id`). Anything left over is
   deleted by the hourly sweeper after `MEDIA_TTL_HOURS` (default 24h).

## Database — what is stored, and what is NOT

SQLite file `data/bridge.db` (auto-created). Schema:
`migrations/001_init.sql`. Three tables + one index table:

| Table | Stores | Why it exists |
|---|---|---|
| `oauth_states` | `state`, `delivery_token_hash`, `return_to`, timestamps, `ig_user_id_hash` (after completion) | CSRF protection + the 24h window to trade a delivery token for an upload ticket. Single-use, 10-min expiry. |
| `upload_tickets` | `ticket_hash`, `ig_user_id_hash`, expiry, `uploads_used` / `max_uploads` | Lets the bridge upload temp media WITHOUT sending the IG token to this server. |
| `media_files` | `media_id`, `ig_user_id_hash`, content type, bytes, `delete_token_hash`, expiry, `served_count` | Index so the sweeper can find and delete expired files. |
| `download_counts` | `(day, os, version, count)` aggregates | Anonymous installer-download totals. |

**NOT stored, by design:** any Instagram access token (short- or
long-lived), any plain IG user id, any IP address, any user agent, any
caption, any user filename. Tokens are also never logged — every log
line passes through `scrub()` in `src/security.js`, and the test suite
asserts a fake token appears nowhere in the DB file or logs.

### SQLite → Postgres (hosted)

Free PaaS disks are usually ephemeral — a redeploy would wipe the
SQLite file (and with it, in-flight OAuth states and tickets; temp
media too). For hosted deploys, use Postgres. The adapter is built
(`src/db-pg.js`, picked automatically by `src/dbAdapter.js` when
`DATABASE_URL` is set) — same functions, same return shapes as the
SQLite layer, only async. Local dev always stays on SQLite.

1. Create a free Postgres database (Neon — recommended: free tier,
   auto-wakes from idle in under a second, never expires. Supabase
   also works but pauses after 7 idle days and needs a manual
   dashboard restore). Do NOT use Render's free Postgres — it expires
   30 days after creation and is then deleted.
2. Copy the connection string — it must include `?sslmode=require`
   (Neon gives you this). The backend passes `DATABASE_URL` through
   unchanged; `pg` honours `sslmode`.
3. Set `DATABASE_URL` in the hosted environment (Render dashboard /
   `render.yaml` — it is a `sync: false` var, never committed).
4. The schema is applied automatically on boot
   (`migrations/001_init.postgres.sql`, `CREATE TABLE IF NOT EXISTS`).
   No manual `psql` step is needed — but you CAN still run it by hand
   if you want to inspect the tables first:
   `psql "$DATABASE_URL" -f migrations/001_init.postgres.sql`
5. Test the adapter against the live database before relying on it:
   `DATABASE_URL=<your-neon-url> npm test` — the 6 tests in
   `test/db-pg.test.js` run only when `DATABASE_URL` is set (they are
   skipped otherwise). They create `pg-`-prefixed rows and delete them
   afterwards. A fresh Neon branch is ideal for this.

How the switch works: `src/dbAdapter.js` checks `process.env.DATABASE_URL`
at import time. Set → `pg` Pool + `db-pg.js`; unset → SQLite file at
`DB_PATH`. All call sites `await` the db functions either way. The
`/health` reply reports which one is active (`"db": "postgres"` /
`"sqlite"`), and boot logs it too.

## Storage — pluggable

`src/storage.js` defines the interface (`save / urlFor / readStream /
delete / exists`):

- **`local`** (default, `MEDIA_STORAGE=local`): files under `MEDIA_DIR`,
  served at `GET /media/:id`. Dev + single-VM deploys.
- **`s3`** (`MEDIA_STORAGE=s3`): S3-compatible bucket (Cloudflare R2 /
  AWS S3) via SigV4-signed PUT/GET/DELETE (`src/sigv4.js`). Credentials
  come from `S3_*` env vars only — never hard-coded. Instagram fetches
  straight from the bucket's public URL.
  **Honest status: the S3 path is implemented but UNTESTED against a
  live bucket** (no bucket exists yet). The signing function itself IS
  tested against the official AWS SigV4 test vector
  (`test/sigv4.test.js` — IAM ListUsers example, signature
  `5d672d79…`). Do not flip `MEDIA_STORAGE=s3` in production until one
  real upload round-trips against your bucket.

## Security

- **CSRF:** OAuth `state` is 256-bit random, single-use, 10-min expiry,
  consumed atomically (`UPDATE ... RETURNING`). Replaying a callback URL
  fails (tested).
- **PKCE:** not used — Facebook's server-side flow authenticates with
  the App Secret on the token exchange; PKCE is for public (mobile)
  clients that cannot hold a secret. CSRF protection is the `state`.
- **Token handling:** never stored long-term, never logged, never in a
  URL the server keeps. For polling delivery the result rests in
  process memory only (`src/pending-results.js`): keyed by
  SHA-256(delivery token), one-time pickup via
  `POST /oauth/instagram/result` (token in the body, never the URL),
  deleted on fetch, 10-minute TTL, gone on restart. The callback page
  is `Cache-Control: no-store` and the state is already consumed, so
  the URL cannot be replayed.
- **Loopback-only delivery:** `return_to` must be `http://127.0.0.1` /
  `localhost` / `::1`. A token can never be delivered to an attacker's
  server.
- **Rate limits** (in-memory per-IP token buckets, reset on restart):
  OAuth start 30/h, callback 60/h, result pickup 30/min, tickets 20/h, uploads 10/h,
  downloads 60/h, general 120/min. 429 when exceeded.
- **Upload gating:** no ticket = no upload; tickets come only from a
  completed OAuth; 100 MB cap; magic-byte type check; auto-expiry.
- **HTTPS only in production:** the server logs a warning when
  `BACKEND_PUBLIC_URL` is not `https`. The platform terminates TLS;
  set `TRUST_PROXY=true` so rate limiting reads `X-Forwarded-For`.
- **Headers:** `nosniff`, `DENY` framing, `frame-ancestors 'none'`,
  `no-referrer`, `no-store` on every response.

## Meta App settings (exact — needed before this works for real)

Create the app once at https://developers.facebook.com
(Abhishek's Meta App — see the main README's "How Instagram connects"):

1. **My Apps → Create App → Use case: Other → Type: Business.**
   Name it e.g. `Instagram MCP Bridge`.
2. **Add product:** Instagram Graph API (Dashboard → Add Product).
3. **Settings → Basic:** copy **App ID** → `META_APP_ID` and
   **App Secret** → `META_APP_SECRET` (never share the secret).
4. **Valid OAuth Redirect URIs** (Facebook Login → Settings — the app
   must have the Facebook Login product, or add the URI under
   Instagram Graph API → settings where Meta shows it):
   `https://<your-hosting-address>/oauth/instagram/callback`
   — exact match, including `https` and no trailing slash. For local
   dev: `http://localhost:3000/oauth/instagram/callback`.
5. **Permissions to request** (the backend asks for exactly these):
   `instagram_basic`, `instagram_content_publish`,
   `instagram_manage_insights`, `pages_read_engagement`,
   `pages_show_list`, `pages_manage_posts` (optional Facebook Page
   cross-posting; already-connected users must reconnect to grant it).
5b. **Facebook Login for Business configuration (required for
   one-click):** Add product → **Facebook Login for Business** →
   Configurations → Create configuration: General variation, **user
   access token**, assets **Pages + Instagram accounts** (not ad
   accounts), exactly the 6 permissions above (remove template extras
   like `ads_management`, `instagram_manage_messages`). Copy the
   **Configuration ID** (non-secret) → backend env `META_CONFIG_ID`,
   and confirm the redirect URI from step 4 is registered under
   Facebook Login for Business → Settings. With `META_CONFIG_ID` set,
   the dialog opens with `config_id` + asset selection and no `scope`.
   Without it, the backend falls back to the classic scope dialog and
   logs a warning — that flow has no asset-selection step and can miss
   Pages administered through a business portfolio (live failure
   2026-12-13; discovery then falls back to `debug_token`
   granular-scope target ids, which may still not save it).
6. **Development mode is enough for your own account.** Posting for
   other users needs Meta App Review (business verification, privacy
   policy, screencast) — a separate, later process. Do not start it
   until the one-click flow works for Abhishek's own account.
7. The Instagram account must be **Business/Creator** and connected to
   a **Facebook Page** — otherwise `/me/accounts` finds no IG account
   and the callback fails with a clear message telling the user what
   to fix.
8. **Unified Login (MAIN connect route since v1.3.0 — sign in with
   Instagram or Facebook, no Page needed):** in the same app (it must
   be business-portfolio-owned with Facebook Login for Business), add
   product **Facebook Login for Business** → Configurations → Create
   configuration: **Instagram-Login-Compatible** variation, **system
   user** access token, token expiration **Never**, asset
   **Instagram accounts** (required; remove any optional ad account),
   permissions `instagram_basic` + `instagram_content_publish` +
   `instagram_manage_insights` (the template may force
   `instagram_manage_messages` — keep it only if the dashboard
   insists; trim ads/comments extras). Copy the **Configuration ID**
   → backend env `META_UNIFIED_CONFIG_ID` (app id/secret default to
   `META_APP_ID`/`META_APP_SECRET`; set `META_UNIFIED_APP_ID` /
   `META_UNIFIED_APP_SECRET` only if the configuration lives in a
   different app), and register the redirect URI exactly:
   `https://<your-hosting-address>/oauth/unified/callback`.
   `/health` then reports `unified_login_configured: true`; until
   then `/oauth/unified/start` answers 503 with these steps. The
   user's Instagram account must be professional and in a business
   portfolio; Meta may show a portfolio select/create step during
   onboarding (creating one may need a Facebook profile — Meta's
   rules, surfaced to the user as-is). Testers: add them as
   **Instagram Tester** by username (App roles); they accept in
   Instagram web → Settings → Apps and websites → Tester invites.
   Standard Access works in development mode for team/testers;
   public use needs Advanced Access + Live + Business Verification.
9. **Instagram Login route (LEGACY, kept for eligible apps):**
   this needs a **separate** Meta app — one app can use Facebook Login
   OR Instagram Login, not both. In that app add the **Instagram**
   product → **API setup with Instagram login** → Business login
   settings: copy the **Instagram App ID** → `META_IG_APP_ID` and
   **Instagram App Secret** → `META_IG_APP_SECRET`, and register the
   redirect URI exactly:
   `https://<your-hosting-address>/oauth/instagram-login/callback`
   (HTTPS required). Scopes requested: `instagram_business_basic`,
   `instagram_business_content_publish`,
   `instagram_business_manage_insights`. Without the env vars the
   route answers 503 with setup steps and the dashboard explains.
   Honest note (Dec 2026): Meta made Instagram Login legacy for new
   apps and pushes Unified Login — a brand-new app may not be offered
   "API setup with Instagram login" at all; existing/eligible apps
   keep working. Verify in the dashboard before promising this route.

## Hosting — deployed (Render + Neon, 2026-12-03)

`Dockerfile` included (Node 24 Alpine, non-root user, `/health`
healthcheck, `npm ci` installs the single `pg` dependency). Deploy notes
for free tiers (hosting address, **no domain needed**):

- **Render (recommended first try) — Blueprint included:**
  `render.yaml` at the repo root deploys one free web service from
  `backend/Dockerfile`. New → Blueprint → point at the repo, fill in
  the `sync: false` env vars in the dashboard (`DATABASE_URL` from
  Neon, `META_APP_ID` / `META_APP_SECRET`, then `BACKEND_PUBLIC_URL`
  after the first deploy). Free tier: sleeps after 15 min idle, ~1 min
  wake, 750 instance hours/month, ephemeral disk — which is why the
  database is Neon Postgres, NOT Render's free Postgres (it expires
  after 30 days and is deleted). Set env vars from `.env.example`
  (especially `META_APP_ID`, `META_APP_SECRET`,
  `BACKEND_PUBLIC_URL=https://<name>.onrender.com`,
  `HOST=0.0.0.0`, `TRUST_PROXY=true`).
- **Fly.io:** `fly launch` with the Dockerfile, `fly volumes create`
  for `/app/data` if staying on SQLite (free allowance covers a small
  volume), set secrets with `fly secrets set`.
- **Railway:** New Project → deploy from repo → add Postgres plugin
  (free trial) → set env vars.

Note: the redirect URI registered in the Meta App must match
`BACKEND_PUBLIC_URL` exactly, or OAuth fails.

## Env vars

See `.env.example` for the full list with comments. The ones that
matter: `PORT`, `HOST`, `BACKEND_PUBLIC_URL`, `PUBLIC_BASE_URL` (relay/MCP base URL; falls back to `BACKEND_PUBLIC_URL`, then the request Host), `TRUST_PROXY`,
`META_APP_ID`, `META_APP_SECRET`, `META_CONFIG_ID` (Facebook Login for Business configuration id — see Meta App settings step 5b), `META_API_VERSION` (default `v21.0`),
`DB_PATH` (local SQLite only), `DATABASE_URL` (hosted Postgres — when
set, the pg adapter is used instead of SQLite), `MEDIA_STORAGE`,
`MEDIA_DIR`, `MEDIA_TTL_HOURS`, `MEDIA_PUBLIC_BASE_URL`, `S3_*` (only
for `MEDIA_STORAGE=s3`).

## Files

```
backend/
  package.json            zero runtime deps; scripts: start / dev / test
  .env.example            every env var, with comments
  Dockerfile / .dockerignore
  README.md               this file
  migrations/
    001_init.sql          SQLite schema (auto-applied on boot)
    001_init.postgres.sql Postgres translation (manual step)
    002_refresh_tokens.*  rotating upload-ticket refresh credentials
    003_relay.*           web-relay + OAuth 2.1 tables (hashes only)
  src/
    server.js             HTTP server, routing, rate limits, boot
    db.js                 SQLite layer (local dev)
    db-pg.js              Postgres layer (hosted, `pg`; same functions, async)
    dbAdapter.js          picks SQLite vs Postgres from DATABASE_URL
    relay.js              web relay + OAuth 2.1 for web AIs (DCR/CIMD/PKCE)
    oauth.js              Meta OAuth: auth URL, code/long-token exchange,
                          IG account resolution, callback page
    media.js              upload tickets, temp upload/serve/delete, sweeper
    storage.js            storage interface: local FS + S3-compatible
    sigv4.js              AWS SigV4 signing (S3)
    security.js           tokens, hashing, scrub(), loopback check, limiter
    local-callback-listener.js  reference installer-side listener (loopback)
  test/
    sigv4.test.js         AWS official test vector
    security.test.js      scrub / loopback / limiter
    db.test.js            states, tickets, media index, download counts
    db-pg.test.js         SAME operations on Postgres — runs ONLY with
                          DATABASE_URL set (skipped otherwise)
    oauth.test.js         auth URL, exchanges (stub fetch), IG resolution
    media.test.js         magic bytes, ticket gating, upload flow
    server.test.js        FULL end-to-end vs a fake Meta server
    relay.test.js         relay + OAuth 2.1 end-to-end (CIMD stubbed)
    oauth-config.test.js  /start without Meta creds -> 503
  data/                   git-ignored: bridge.db + temp media (created on boot)
```

## What still needs a decision / deployment (not done here)

1. **Meta App creation** — Abhishek's call. Needs his Facebook login,
   App ID + App Secret, redirect URI registered. Nothing in this repo
   can do that for him.
2. **Hosting provider choice** — Render vs Fly.io vs Railway (all have
   a free tier; Render is the simplest first try). Needs his pick, then
   a deploy + `BACKEND_PUBLIC_URL` set to the real address.
3. **Postgres vs SQLite on hosted** — DECIDED 2026-12-03: Render free
   web service + Neon free Postgres. The pg adapter is built
   (`src/db-pg.js` + `src/dbAdapter.js`), `render.yaml` is ready.
   Still to do: create the Neon database, set `DATABASE_URL` in
   Render, run `DATABASE_URL=... npm test` once against the live Neon
   DB, then deploy via the Render Blueprint.
4. **S3/R2 bucket for temp media** — optional. Local storage works
   while the backend runs on one instance; S3 is only needed if the
   backend ever scales past one instance or local disk fills up.
   The S3 path needs one real round-trip test against a real bucket.
5. **Real post test** — after hosting: Abhishek connects Instagram
   once via the installer, then tests via a normal AI
   ("post this using the bridge MCP"). Still blocked on 1 + 2.

## Known gaps (honest)

- **S3 storage untested against a live bucket** (signing verified
  against the AWS vector only).
- **Windows/macOS auto-start entries** (bridge side) were only
  plan-checked on Linux — verify on a real Windows/Mac on first run.
- **Multi-Page IG accounts:** if a user has several Pages with IG
  accounts, the backend picks the first — a picker UI is future work.
- **Rate limits are in-memory:** they reset on restart and don't share
  across instances. Fine for one free-tier instance; Redis if scaled.
- **No App Review yet:** other users cannot connect until Meta
  approves the app — Development mode covers Abhishek's account only.
