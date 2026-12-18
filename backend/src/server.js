#!/usr/bin/env node
/**
 * server.js — Instagram MCP Bridge backend. Zero runtime dependencies in
 * the local (SQLite) path; the hosted (Postgres) path needs `pg` — see
 * src/dbAdapter.js, which picks the backend from DATABASE_URL.
 *
 * What it does:
 *   GET  /health                    liveness probe (no secrets in the reply)
 *   GET  /                         endpoint index (JSON)
 *   GET  /oauth/unified/start      begin Unified Login (main route)
 *   GET  /oauth/unified/callback   Meta redirects here with ?code&state
 *   GET  /oauth/instagram/start    begin Facebook-route Instagram OAuth
 *   GET  /oauth/instagram/callback Meta redirects here with ?code&state
 *   POST /oauth/instagram/result   bridge polls for the connect result
 *   POST /media/ticket             trade a delivery token for an upload ticket
 *   PUT  /media/upload             temp-upload a video/image (ticket required)
 *   GET  /media/:id                serve a temp file (local storage only)
 *   DELETE /media/:id              delete a temp file (delete_token required)
 *   POST /stats/download           anonymous installer-download count
 *   GET  /stats/downloads          public aggregate download totals
 *   POST /relay/*                  web-relay bridge channel (enroll/poll/…)
 *   POST /u/:relay_id/mcp          per-user MCP endpoint for web AIs,
 *                                  OAuth 2.1 (see src/relay.js)
 *
 * Token rule: an Instagram token rests in process memory only between
 * the Meta callback and the bridge's one-time pickup (<=10 min, hash-
 * keyed, deleted on fetch — see pending-results.js). It is NEVER
 * written to the database or disk and NEVER logged.
 * What it NEVER does: log a token, accept
 * a non-loopback OAuth return URL, or serve a file type outside mp4/mov/
 * jpg/png/webp. See backend/README.md for the full contract.
 *
 * Run:  cp .env.example .env   (fill in META_APP_ID / META_APP_SECRET)
 *       node src/server.js     (or: npm start)
 * Env:  see .env.example — PORT, HOST, BACKEND_PUBLIC_URL, DB_PATH, ...
 */
import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  openDatabase,
  closeDatabase,
  isPostgres,
  createOAuthState,
  consumeOAuthState,
  completeOAuthState,
  findCompletedStateByDeliveryToken,
  recordDownload,
  downloadStats,
  purgeExpired,
} from "./dbAdapter.js";
import { randomToken, hashToken, hashEquals, scrub, isLoopbackUrl, securityHeaders, RateLimiter } from "./security.js";
import { buildAuthUrl, redirectUri, runOAuthExchange, renderCallbackPage, renderCallbackErrorPage, OAUTH_SCOPES, buildIgLoginAuthUrl, igLoginRedirectUri, runIgLoginExchange, buildUnifiedAuthUrl, unifiedRedirectUri, runUnifiedExchange } from "./oauth.js";
import { PendingResults, makePickupCode, normalizePickupCode } from "./pending-results.js";
import { handleUpload, handleServe, handleDelete, sweepExpired, issueUploadTicket, refreshUploadTicket, MAX_MEDIA_BYTES } from "./media.js";
import { createStorageFromEnv } from "./storage.js";
import { createRelayHandler } from "./relay.js";

// Keep in sync with backend/package.json and the bridge version
// (src/version.ts) — CI asserts every version in the repo matches.
export const VERSION = "1.3.3";

// ---------------------------------------------------------------------------
// Config — minimal .env loader (same style as the local bridge's config.ts)
// ---------------------------------------------------------------------------
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function loadDotEnv() {
  const p = join(ROOT, ".env");
  if (!existsSync(p)) return;
  for (const line of readFileSync(p, "utf-8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}
loadDotEnv();

export const config = {
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || "127.0.0.1",
  publicUrl: (process.env.BACKEND_PUBLIC_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, ""),
  // Explicit public base for relay/MCP URLs. PUBLIC_BASE_URL wins, then
  // BACKEND_PUBLIC_URL; when neither is set the relay derives it from the
  // request Host header over https (see relay.js baseFor).
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || process.env.BACKEND_PUBLIC_URL || "").replace(/\/$/, ""),
  trustProxy: (process.env.TRUST_PROXY || "false").toLowerCase() === "true",
  metaAppId: process.env.META_APP_ID || "",
  metaAppSecret: process.env.META_APP_SECRET || "",
  // Facebook Login for Business configuration id (non-secret). When set,
  // the dialog uses config_id (asset selection, no scope); when unset we
  // fall back to the classic scope dialog and warn on every start.
  metaConfigId: process.env.META_CONFIG_ID || "",
  // Instagram Login route (no Facebook needed): SEPARATE Instagram App
  // ID/Secret from the Meta dashboard. Unset = route answers 503 with
  // setup steps; the Facebook route is unaffected.
  metaIgAppId: process.env.META_IG_APP_ID || "",
  metaIgAppSecret: process.env.META_IG_APP_SECRET || "",
  // Unified Login (MAIN route): Instagram-Login-Compatible FLB
  // configuration id (non-secret, required). The app id/secret default
  // to META_APP_ID / META_APP_SECRET so the config can live in the
  // existing app; META_UNIFIED_APP_ID / META_UNIFIED_APP_SECRET
  // override when the config lives in a different app.
  metaUnifiedConfigId: process.env.META_UNIFIED_CONFIG_ID || "",
  metaUnifiedAppId: process.env.META_UNIFIED_APP_ID || process.env.META_APP_ID || "",
  metaUnifiedAppSecret: process.env.META_UNIFIED_APP_SECRET || process.env.META_APP_SECRET || "",
  apiVersion: process.env.META_API_VERSION || "v21.0",
  graphBase: process.env.META_GRAPH_BASE || "https://graph.facebook.com",
  oauthBase: process.env.META_OAUTH_BASE || "https://www.facebook.com",
  dbPath: process.env.DB_PATH || join(ROOT, "data", "bridge.db"),
  // Hosted Postgres (Neon): when DATABASE_URL is set, dbAdapter.js uses
  // the pg adapter instead of SQLite. DB_PATH is then ignored.
  databaseUrl: process.env.DATABASE_URL || "",
  mediaTtlMs: Number(process.env.MEDIA_TTL_HOURS || 24) * 60 * 60 * 1000,
};

export function log(level, msg, meta) {
  const line = `[${new Date().toISOString()}] ${level} ${scrub(msg)}${meta ? " " + scrub(JSON.stringify(meta)) : ""}`;
  if (level === "ERROR") console.error(line);
  else console.log(line);
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { ...securityHeaders(), "Content-Type": "application/json" });
  res.end(body);
}

function sendHtml(res, status, html) {
  res.writeHead(status, { ...securityHeaders(), "Content-Type": "text/html; charset=utf-8" });
  res.end(html);
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > maxBytes) {
        req.destroy();
        rejectPromise(new Error("body_too_big"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolvePromise({});
      try {
        resolvePromise(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        rejectPromise(new Error("invalid_json"));
      }
    });
    req.on("error", rejectPromise);
  });
}

function clientIp(req) {
  if (config.trustProxy) {
    const forwarded = req.headers["x-forwarded-for"];
    if (typeof forwarded === "string") {
      // The LAST entry is the one appended by our one trusted proxy
      // (Render); earlier entries are client-supplied and spoofable —
      // trusting the first would let anyone rotate a fake IP per
      // request and walk straight through every per-IP rate limit.
      const last = forwarded.split(",").pop().trim();
      if (/^[0-9A-Fa-f.:]{3,64}$/.test(last)) return last;
    }
  }
  return req.socket.remoteAddress || "unknown";
}

// ---------------------------------------------------------------------------
// App factory — so tests can boot the server on an ephemeral port with a
// fake Meta server, without touching the real one.
// ---------------------------------------------------------------------------

export function createApp({ db, storage, fetchFn = fetch, logger = log, pendingResults = new PendingResults(), relayOptions = {}, dnsLookup = null } = {}) {
  const limiter = new RateLimiter();
  const limits = {
    oauthStart: { capacity: 30, refill: 30 / 3600 }, // 30/hour per IP
    oauthCallback: { capacity: 60, refill: 60 / 3600 },
    ticket: { capacity: 20, refill: 20 / 3600 },
    resultPoll: { capacity: 30, refill: 1 }, // bridge polls every ~2s = 30/min
    upload: { capacity: 10, refill: 10 / 3600 }, // 10 uploads/hour per IP
    download: { capacity: 60, refill: 60 / 3600 },
    general: { capacity: 120, refill: 120 / 60 }, // 120/min per IP
  };

  function rateLimited(req, res, rule) {
    const key = `${rule}:${clientIp(req)}`;
    const l = limits[rule];
    if (!limiter.allow(key, l.capacity, l.refill)) {
      sendJson(res, 429, { error: "rate_limited", message: "Too many requests — wait a bit and try again." });
      return true;
    }
    return false;
  }

  // Web relay + OAuth 2.1 for web AI clients (src/relay.js). Shares the
  // rate limiter and DB handle; the Instagram token never touches it.
  const relay = createRelayHandler({
    db,
    logger,
    fetchFn,
    dnsLookup,
    limiter,
    clientIp,
    options: relayOptions,
    baseUrlFor: (req) => {
      const fromEnv = (process.env.PUBLIC_BASE_URL || config.publicBaseUrl || "").replace(/\/$/, "");
      if (fromEnv) return fromEnv;
      // X-Forwarded-Host is NOT trusted: it is client-spoofable behind
      // the proxy and would poison issuer/resource URLs. The relay
      // falls back to https://<Host>, which the proxy forwards as-is.
      return null;
    },
  });

  /**
   * OAuth callback failure: browsers (the user arriving from Facebook)
   * get a friendly HTML page; API clients that explicitly ask for JSON
   * still get JSON. When the login state was verified, the HTML page
   * also delivers the error to the local bridge listener so the
   * dashboard stops waiting immediately.
   */
  function sendCallbackError(req, res, status, { code, title, message, returnTo = null, deliveryToken = null }) {
    // Polling delivery: a verified failure is also left for the bridge
    // to pick up, so its dashboard stops waiting even when the browser
    // blocks the callback page's loopback POST (Private Network Access).
    // The pickup code is generated HERE (server-side, at callback
    // time) and shown only on this page — an attacker-crafted start
    // link cannot choose it, so it cannot pick the result up.
    let pickupCode = null;
    if (returnTo && deliveryToken) {
      pickupCode = makePickupCode();
      pendingResults.put(deliveryToken, { status: "error", error: code, message },
        hashToken(normalizePickupCode(pickupCode)));
    }
    const accept = String(req.headers.accept || "");
    if (accept.includes("application/json") && !accept.includes("text/html")) {
      return sendJson(res, status, { error: code, message });
    }
    return sendHtml(res, status, renderCallbackErrorPage({ title, message, returnTo, deliveryToken, errorCode: code, pickupCode }));
  }

  async function handler(req, res) {
    const u = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);
    const path = u.pathname;
    const method = req.method;
    try {
      // --- Public index / health -------------------------------------------
      if (method === "GET" && path === "/health") {
        if (rateLimited(req, res, "general")) return;
        return sendJson(res, 200, { status: "ok", version: VERSION, storage: (process.env.MEDIA_STORAGE || "local"), db: isPostgres ? "postgres" : "sqlite", instagram_login_configured: Boolean(config.metaIgAppId && config.metaIgAppSecret), unified_login_configured: Boolean(config.metaUnifiedConfigId && config.metaUnifiedAppId && config.metaUnifiedAppSecret) });
      }
      if (method === "GET" && path === "/") {
        if (rateLimited(req, res, "general")) return;
        return sendJson(res, 200, {
          service: "instagram-mcp-bridge-backend",
          version: VERSION,
          docs: "backend/README.md",
          endpoints: [
            "GET /health",
            "GET /oauth/instagram/start?return_to=http://127.0.0.1:8791/oauth-result",
            "GET /oauth/instagram/callback",
            "GET /oauth/unified/start?return_to=http://127.0.0.1:8791/oauth-result",
            "GET /oauth/unified/callback",
            "GET /oauth/instagram-login/start?return_to=http://127.0.0.1:8791/oauth-result",
            "GET /oauth/instagram-login/callback",
            "POST /oauth/instagram/result",
            "POST /media/ticket",
            "POST /media/ticket/refresh",
            "PUT /media/upload",
            "GET /media/:id",
            "DELETE /media/:id",
            "POST /stats/download",
            "GET /stats/downloads",
            "POST /relay/enroll | /relay/poll | /relay/respond | /relay/approval",
            "POST /relay/clients | /relay/clients/revoke | /relay/disable",
            "POST /u/:relay_id/mcp (OAuth 2.1, see /.well-known/oauth-protected-resource/u/:relay_id/mcp)",
          ],
        });
      }

      // --- OAuth: start -----------------------------------------------------
      if (method === "GET" && (path === "/oauth/instagram/start" || path === "/oauth/instagram-login/start" || path === "/oauth/unified/start")) {
        if (rateLimited(req, res, "oauthStart")) return;
        const igLogin = path.startsWith("/oauth/instagram-login/");
        const unified = path.startsWith("/oauth/unified/");
        if (unified && (!config.metaUnifiedConfigId || !config.metaUnifiedAppId || !config.metaUnifiedAppSecret)) {
          return sendJson(res, 503, {
            error: "unified_login_not_configured",
            message: "Unified Login is not set up on this backend yet (META_UNIFIED_CONFIG_ID unset). It needs an Instagram-Login-Compatible Facebook Login for Business configuration in the Meta app (system-user token, never expires, Instagram accounts asset, instagram_basic + instagram_content_publish + instagram_manage_insights), its configuration id in META_UNIFIED_CONFIG_ID, and the redirect URI " + unifiedRedirectUri(config.publicUrl) + " registered exactly. Use the Facebook connection meanwhile.",
          });
        }
        if (igLogin && (!config.metaIgAppId || !config.metaIgAppSecret)) {
          return sendJson(res, 503, {
            error: "instagram_login_not_configured",
            message: "Instagram Login is not set up on this backend yet (META_IG_APP_ID / META_IG_APP_SECRET unset). It needs a separate Meta app with the Instagram product (API setup with Instagram login), its Instagram App ID + Secret in the backend env, and the redirect URI " + igLoginRedirectUri(config.publicUrl) + " registered exactly. Use the Facebook connection meanwhile.",
          });
        }
        if (!igLogin && !unified && (!config.metaAppId || !config.metaAppSecret)) {
          return sendJson(res, 503, {
            error: "oauth_not_configured",
            message: "META_APP_ID / META_APP_SECRET are not set on this backend. Create a Meta App first (see backend/README.md 'Meta App settings'), then set the env vars and restart.",
          });
        }
        const returnTo = u.searchParams.get("return_to") || "";
        const deliveryToken = u.searchParams.get("delivery_token") || "";
        // NOTE: any pickup_hash in the link is IGNORED. The pickup
        // code is generated by this server at callback time and shown
        // only on the callback page; letting the link choose it let an
        // attacker craft a link with their own secret and steal the
        // token after the victim authorized (found 2026-12-16).
        if (!deliveryToken || deliveryToken.length > 512) {
          return sendJson(res, 400, { error: "bad_delivery_token", message: "Start the connection from the bridge app." });
        }
        if (!isLoopbackUrl(returnTo)) {
          return sendJson(res, 400, {
            error: "bad_return_to",
            message: "return_to must be a loopback URL on the user's own PC (http://127.0.0.1:<port>/... or http://localhost:<port>/...). Tokens are never sent anywhere else.",
          });
        }
        const state = randomToken(32);
        await createOAuthState(db, { state, deliveryToken, returnTo });
        // The delivery token is stored ONLY as a hash, so the callback page
        // could not know it later. Meta returns `state` verbatim, so the
        // token travels as the second half of the state value — the callback
        // splits it out and verifies it against the stored hash. Meta sees
        // a random bearer for a loopback POST, never an Instagram token.
        const metaState = `${state}.${deliveryToken}`;
        if (!igLogin && !unified && !config.metaConfigId) {
          logger("WARN", "META_CONFIG_ID is not set — using the legacy scope dialog (no business-asset selection; portfolio-administered Pages can be missed). Create a Facebook Login for Business configuration and set META_CONFIG_ID. See backend/README.md 'Meta App settings'.");
        }
        const authUrl = unified
          ? buildUnifiedAuthUrl({ oauthBase: config.oauthBase, appId: config.metaUnifiedAppId, configId: config.metaUnifiedConfigId, redirectUri: unifiedRedirectUri(config.publicUrl), state: metaState })
          : igLogin
          ? buildIgLoginAuthUrl({ igAppId: config.metaIgAppId, redirectUri: igLoginRedirectUri(config.publicUrl), state: metaState })
          : buildAuthUrl({
              oauthBase: config.oauthBase,
              appId: config.metaAppId,
              apiVersion: config.apiVersion,
              redirectUri: redirectUri(config.publicUrl, config.apiVersion),
              state: metaState,
              configId: config.metaConfigId || undefined,
            });
        logger("INFO", "oauth start", { state: state.slice(0, 8) });
        res.writeHead(302, { ...securityHeaders(), Location: authUrl });
        return res.end();
      }

      // --- OAuth: callback from Meta ----------------------------------------
      if (method === "GET" && (path === "/oauth/instagram/callback" || path === "/oauth/instagram-login/callback" || path === "/oauth/unified/callback")) {
        const igLogin = path.startsWith("/oauth/instagram-login/");
        const unified = path.startsWith("/oauth/unified/");
        if (rateLimited(req, res, "oauthCallback")) return;
        const code = u.searchParams.get("code");
        const metaState = u.searchParams.get("state") || "";
        const [state, deliveryToken] = metaState.split(".");
        const metaError = u.searchParams.get("error");
        if (!state || !deliveryToken || (!code && !metaError)) {
          return sendCallbackError(req, res, 400, {
            code: "missing_code_or_state",
            title: "Instagram connection did not finish",
            message: "Meta did not return a complete approval. Start again from the bridge dashboard — never reuse a callback link.",
          });
        }
        const row = await consumeOAuthState(db, state);
        if (!row) {
          return sendCallbackError(req, res, 400, {
            code: "invalid_or_expired_state",
            title: "This login link has expired",
            message: "This login link is unknown, already used, or older than 10 minutes. Start again from the bridge dashboard — never reuse a callback link.",
          });
        }
        // The delivery token must match the hash stored at /start — a
        // callback URL copied from someone else's login cannot deliver
        // a token to this user's installer.
        if (!hashEquals(hashToken(deliveryToken), row.delivery_token_hash)) {
          return sendCallbackError(req, res, 400, {
            code: "bad_delivery_token",
            title: "Instagram connection did not finish",
            message: "This approval does not match the connection started on your PC. Start again from the bridge dashboard.",
          });
        }
        // State + delivery token verified from here on: failures can be
        // delivered to the local bridge so its dashboard stops waiting.
        if (metaError) {
          const detail = u.searchParams.get("error_description") || metaError;
          logger("WARN", "oauth cancelled at Meta", { error: metaError });
          return sendCallbackError(req, res, 400, {
            code: "oauth_cancelled",
            title: "Instagram connection cancelled",
            message: `Meta said: ${detail}. If you cancelled by mistake, just try again and approve the connection.`,
            returnTo: row.return_to,
            deliveryToken,
          });
        }
        let result;
        try {
          result = unified
            ? await runUnifiedExchange(
                { fetchFn, graphBase: config.graphBase, apiVersion: config.apiVersion,
                  appId: config.metaUnifiedAppId, appSecret: config.metaUnifiedAppSecret,
                  redirectUri: unifiedRedirectUri(config.publicUrl), logger },
                code,
              )
            : igLogin
            ? await runIgLoginExchange(
                { fetchFn, igAppId: config.metaIgAppId, igAppSecret: config.metaIgAppSecret,
                  redirectUri: igLoginRedirectUri(config.publicUrl), apiVersion: config.apiVersion },
                code,
              )
            : await runOAuthExchange(
                {
                  fetchFn,
                  graphBase: config.graphBase,
                  apiVersion: config.apiVersion,
                  appId: config.metaAppId,
                  appSecret: config.metaAppSecret,
                  redirectUri: redirectUri(config.publicUrl, config.apiVersion),
                  logger,
                },
                code,
              );
        } catch (err) {
          logger("ERROR", "oauth exchange failed", { message: err.message });
          return sendCallbackError(req, res, 502, {
            code: "meta_exchange_failed",
            title: "Instagram connection did not finish",
            message: err.message,
            returnTo: row.return_to,
            deliveryToken,
          });
        }
        await completeOAuthState(db, row.state, result.igUserId);
        // Polling delivery: leave the result in memory (hash-keyed,
        // 10-min TTL, one-time pickup) for the bridge to fetch over
        // HTTPS. The callback page's loopback POST stays as fast path.
        const pickupCode = makePickupCode();
        pendingResults.put(deliveryToken, {
          status: "ready",
          result: {
            route: result.route || "facebook",
            pageId: result.pageId ?? null,
            pageName: result.pageName ?? null,
            igUserId: result.igUserId,
            igUsername: result.igUsername,
            accessToken: result.accessToken,
            expiresIn: result.expiresIn,
            expiresAt: result.expiresAt,
          },
        }, hashToken(normalizePickupCode(pickupCode)));
        logger("INFO", "oauth success", { ig: result.igUsername || result.igUserId });
        return sendHtml(res, 200, renderCallbackPage({ result, returnTo: row.return_to, deliveryToken, pickupCode }));
      }

      // --- Connect result pickup (polling delivery) ---------------------------
      // The bridge polls here with its delivery token in the BODY (never
      // the URL, so it stays out of logs/history). One-time: a ready/error
      // answer deletes the server copy. {discard:true} deletes without
      // returning (the browser fast path already delivered).
      if (method === "POST" && path === "/oauth/instagram/result") {
        if (rateLimited(req, res, "resultPoll")) return;
        let body;
        try {
          body = await readJsonBody(req, 16384);
        } catch {
          return sendJson(res, 400, { error: "invalid_json", message: "Send JSON: { delivery_token }." });
        }
        const token = typeof body.delivery_token === "string" ? body.delivery_token : "";
        if (!token || token.length > 512) {
          return sendJson(res, 400, { error: "bad_delivery_token", message: "delivery_token is required." });
        }
        if (body.discard === true) {
          pendingResults.discard(token, body.pickup_code);
          return sendJson(res, 200, { status: "discarded" });
        }
        const payload = pendingResults.take(token, body.pickup_code);
        if (!payload) return sendJson(res, 200, { status: "pending" });
        return sendJson(res, 200, payload);
      }

      // --- Upload ticket ------------------------------------------------------
      if (method === "POST" && path === "/media/ticket") {
        if (rateLimited(req, res, "ticket")) return;
        let body;
        try {
          body = await readJsonBody(req);
        } catch {
          return sendJson(res, 400, { error: "invalid_json", message: "Send JSON: { delivery_token }." });
        }
        const ticket = await issueUploadTicket(db, { findCompletedStateByDeliveryToken }, body.delivery_token);
        if (!ticket) {
          return sendJson(res, 401, { error: "bad_delivery_token", message: "Delivery token is unknown or its OAuth finished over 24h ago. Reconnect Instagram from the installer." });
        }
        return sendJson(res, 201, { upload_ticket: ticket.ticket, expires_at: new Date(ticket.expiresAt).toISOString(), max_uploads: ticket.maxUploads, refresh_token: ticket.refreshToken, refresh_expires_at: new Date(ticket.refreshExpiresAt).toISOString() });
      }

      // --- Upload ticket refresh (rotating credential) -----------------------
      if (method === "POST" && path === "/media/ticket/refresh") {
        if (rateLimited(req, res, "ticket")) return;
        let body;
        try {
          body = await readJsonBody(req);
        } catch {
          return sendJson(res, 400, { error: "invalid_json", message: "Send JSON: { refresh_token }." });
        }
        const ticket = await refreshUploadTicket(db, body.refresh_token);
        if (!ticket) {
          return sendJson(res, 401, { error: "bad_refresh_token", message: "Refresh credential is unknown, expired, already used, or the daily ticket limit is reached. Reconnect Instagram once to get a fresh one." });
        }
        return sendJson(res, 201, { upload_ticket: ticket.ticket, expires_at: new Date(ticket.expiresAt).toISOString(), max_uploads: ticket.maxUploads, refresh_token: ticket.refreshToken, refresh_expires_at: new Date(ticket.refreshExpiresAt).toISOString() });
      }

      // --- Temp media upload / serve / delete ---------------------------------
      if (method === "PUT" && path === "/media/upload") {
        if (rateLimited(req, res, "upload")) return;
        const out = await handleUpload(req, { db, storage, ttlMs: config.mediaTtlMs });
        return sendJson(res, out.status, out.json);
      }
      if (method === "GET" && path.startsWith("/media/") && path.length > 7) {
        if (rateLimited(req, res, "general")) return;
        const out = await handleServe(req, res, { db, storage });
        if (out.streamed) return; // response already streaming
        return sendJson(res, out.status, out.json);
      }
      if (method === "DELETE" && path.startsWith("/media/") && path.length > 7) {
        if (rateLimited(req, res, "general")) return;
        const out = await handleDelete(req, { db, storage });
        return sendJson(res, out.status, out.json);
      }

      // --- Anonymous download stats -------------------------------------------
      if (method === "POST" && path === "/stats/download") {
        if (rateLimited(req, res, "download")) return;
        let body;
        try {
          body = await readJsonBody(req);
        } catch {
          return sendJson(res, 400, { error: "invalid_json", message: "Send JSON: { os, version }." });
        }
        const row = await recordDownload(db, { os: body.os, version: body.version });
        return sendJson(res, 201, { recorded: true, ...row });
      }
      if (method === "GET" && path === "/stats/downloads") {
        if (rateLimited(req, res, "general")) return;
        return sendJson(res, 200, { totals: await downloadStats(db, 30) });
      }

      // --- Web relay + per-user OAuth/MCP (src/relay.js) -------------------
      if (await relay.handle(req, res, u)) return;

      return sendJson(res, 404, { error: "not_found", message: "No such route." });
    } catch (err) {
      logger("ERROR", "request failed", { message: err.message, path: String(path).slice(0, 200) });
      if (!res.headersSent) sendJson(res, 500, { error: "internal_error", message: "Something went wrong on the server. Try again." });
    }
  }

  return { handler, limiter, pendingResults, relay };
}

// ---------------------------------------------------------------------------
// Boot (only when run directly, not when imported by tests)
// ---------------------------------------------------------------------------
export async function startServer() {
  let db;
  try {
    db = await openDatabase({ databaseUrl: config.databaseUrl, dbPath: config.dbPath });
  } catch (err) {
    log("ERROR", `database failed to open: ${err.message}`);
    process.exit(1);
  }
  let storage;
  try {
    storage = createStorageFromEnv(process.env);
  } catch (err) {
    log("ERROR", `storage misconfigured: ${err.message}`);
    process.exit(1);
  }
  storage.init().catch((err) => {
    log("ERROR", `storage init failed: ${err.message}`);
    process.exit(1);
  });
  const { handler, limiter } = createApp({ db, storage });
  const server = createServer(handler);
  // Slowloris / connection-exhaustion bounds for the single instance.
  // requestTimeout must stay above the relay's 90s MCP wait and a slow
  // 8MB bridge respond upload; headers must arrive promptly.
  server.headersTimeout = 30_000;
  server.requestTimeout = 180_000;
  server.keepAliveTimeout = 5_000;
  server.maxConnections = 2000;

  // Hourly housekeeping: purge expired DB rows, delete expired media files,
  // and prune idle rate-limiter buckets so the in-memory map cannot grow
  // forever (one entry per IP seen — added in the 2026-12-03 security audit).
  const sweep = async () => {
    try {
      limiter.prune();
      const purged = await purgeExpired(db);
      const swept = await sweepExpired(db, storage);
      if (purged.states + purged.tickets + (purged.relayCodes ?? 0) + (purged.relayTokens ?? 0) + swept.deleted > 0) {
        log("INFO", "sweep done", { ...purged, mediaDeleted: swept.deleted });
      }
    } catch (err) {
      log("ERROR", "sweep failed", { message: err.message });
    }
  };
  const sweepTimer = setInterval(sweep, 60 * 60 * 1000);
  sweepTimer.unref();

  server.listen(config.port, config.host, () => {
    log("INFO", `backend listening on http://${config.host}:${config.port} (public URL ${config.publicUrl})`);
    log("INFO", `database: ${isPostgres ? "postgres" : "sqlite"}`);
    if (!config.metaAppId || !config.metaAppSecret) {
      log("WARN", "META_APP_ID / META_APP_SECRET are NOT set — /oauth/instagram/start will answer 503 until they are. See backend/README.md.");
    }
    if (!config.publicBaseUrl) {
      log("WARN", "PUBLIC_BASE_URL / BACKEND_PUBLIC_URL is not set — relay issuer/resource URLs will be derived from the request Host header. Set BACKEND_PUBLIC_URL to the public https URL in production.");
    }
    if (!config.publicUrl.startsWith("https://")) {
      log("WARN", "BACKEND_PUBLIC_URL is not https — fine for local dev, NOT for production. Set an https public URL before deploying.");
    }
  });

  const shutdown = () => {
    log("INFO", "shutting down");
    clearInterval(sweepTimer);
    server.close(async () => {
      try {
        await closeDatabase(db);
      } catch {}
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  return { server, db, storage };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) startServer();
