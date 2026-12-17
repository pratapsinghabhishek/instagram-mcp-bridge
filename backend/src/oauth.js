/**
 * oauth.js — one-click Instagram OAuth via Facebook Login (Graph API flow).
 *
 * This is the SAME flow the local bridge already uses (graph.facebook.com +
 * IG user id + Facebook Page). It is NOT the newer "Instagram API with
 * Instagram Login" (instagram.com/oauth/authorize + PKCE) — that API uses
 * a different token model and the bridge's Graph calls would not work with
 * it. If Meta retires the Graph flow, this file is the one place to change.
 *
 * Why there is no PKCE here: Facebook's server-side (web) OAuth flow
 * authenticates with the App Secret on the token exchange, which is the
 * secret-based equivalent. PKCE is for public clients (mobile apps) that
 * cannot hold a secret. CSRF protection comes from the single-use `state`
 * value stored in the database (see db.js).
 *
 * Token handling — the rule this whole file lives by:
 *   The long-lived token is exchanged here and handed to the user's own
 *   bridge ONCE (browser fast path, or the bridge's HTTPS pickup —
 *   see pending-results.js for the brief in-memory handoff). It is
 *   NEVER written to the database, NEVER written to a file, and NEVER
 *   logged (logs go through scrub()). The only things stored are the
 *   state row (hashes only) and, on completion, the SHA-256 hash of
 *   the IG user id.
 *
 * Endpoints (Meta, Graph API v21.0):
 *   GET  www.facebook.com/v21.0/dialog/oauth   (user authorises)
 *   GET  graph.facebook.com/v21.0/oauth/access_token?code=...
 *   GET  graph.facebook.com/v21.0/oauth/access_token?grant_type=fb_exchange_token
 *   GET  graph.facebook.com/v21.0/me/accounts?fields=instagram_business_account{id,username},name
 */
import { scrub } from "./security.js";

export const OAUTH_SCOPES = [
  "instagram_basic",
  "instagram_content_publish",
  "instagram_manage_insights",
  "pages_read_engagement",
  "pages_show_list",
  // Optional Facebook Page cross-posting. The Facebook Login for
  // Business configuration in the Meta dashboard must ALSO list this
  // permission (config_id carries the permissions, not this list),
  // and already-connected users must reconnect to grant it.
  "pages_manage_posts",
];

/** Instagram Login scopes (no Facebook account/Page needed). */
export const IG_LOGIN_SCOPES = [
  "instagram_business_basic",
  "instagram_business_content_publish",
  "instagram_business_manage_insights",
];

/** The redirect URI Meta must have registered for this app (exact match). */
export function redirectUri(publicUrl, apiVersion) {
  return `${String(publicUrl).replace(/\/$/, "")}/oauth/instagram/callback`;
}

/**
 * URL the user's browser is sent to so Meta can ask for permission.
 *
 * With a Facebook Login for Business configuration (`configId`, from the
 * META_CONFIG_ID env var) the configuration carries the permissions and
 * forces the business-asset (portfolio -> Page/Instagram) selection
 * step, so NO `scope` is sent (Meta guidance for Login for Business)
 * and `override_default_response_type=true` makes it return a code.
 * Without a configuration we fall back to the classic scope dialog —
 * that flow has no asset-selection step and can miss Pages that are
 * administered through a business portfolio (the 2026-12-13 live
 * failure); discovery hardening below covers that case as far as it can.
 */
export function buildAuthUrl({ oauthBase, appId, apiVersion, redirectUri: redirect, state, configId }) {
  const u = new URL(`${oauthBase.replace(/\/$/, "")}/${apiVersion}/dialog/oauth`);
  u.searchParams.set("client_id", appId);
  u.searchParams.set("redirect_uri", redirect);
  if (configId) {
    u.searchParams.set("config_id", configId);
    u.searchParams.set("override_default_response_type", "true");
  } else {
    u.searchParams.set("scope", OAUTH_SCOPES.join(","));
  }
  u.searchParams.set("state", state);
  u.searchParams.set("response_type", "code");
  return u.toString();
}

async function graphGet({ fetchFn, graphBase, apiVersion, path, params }) {
  const u = new URL(`${graphBase.replace(/\/$/, "")}/${apiVersion}${path}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
  const res = await fetchFn(u.toString(), { method: "GET" });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) {
    const e = json.error ?? {};
    throw new Error(
      `Meta Graph API error (${res.status}${e.code ? ` / code ${e.code}` : ""}): ${scrub(e.message ?? JSON.stringify(json))}`,
    );
  }
  return json;
}

/** Step 1: trade the one-time `code` for a short-lived user token (~1 hour). */
export async function exchangeCodeForShortToken({ fetchFn, graphBase, apiVersion, appId, appSecret, redirectUri: redirect, code }) {
  const json = await graphGet({
    fetchFn,
    graphBase,
    apiVersion,
    path: "/oauth/access_token",
    params: { client_id: appId, client_secret: appSecret, redirect_uri: redirect, code },
  });
  if (!json.access_token) throw new Error("Meta did not return an access token for the code.");
  return { accessToken: json.access_token, expiresIn: json.expires_in ?? null };
}

/** Step 2: trade the short-lived token for a long-lived one (~60 days). */
export async function exchangeForLongLivedToken({ fetchFn, graphBase, apiVersion, appId, appSecret, shortToken }) {
  const json = await graphGet({
    fetchFn,
    graphBase,
    apiVersion,
    path: "/oauth/access_token",
    params: {
      grant_type: "fb_exchange_token",
      client_id: appId,
      client_secret: appSecret,
      fb_exchange_token: shortToken,
    },
  });
  if (!json.access_token) throw new Error("Meta did not return a long-lived access token.");
  return { accessToken: json.access_token, expiresIn: json.expires_in ?? null };
}

/**
 * Step 3: find the Instagram Business/Creator account linked to a Page.
 * A user can have several Pages — we take the FIRST page that has an
 * instagram_business_account. If the user has several IG accounts on
 * different Pages, they pick the right one by connecting that Page first
 * (documented in backend/README.md; a multi-account picker is future work,
 * not silent guessing).
 */
function igFromPage(page) {
  const ig = page?.instagram_business_account;
  if (!ig?.id) return null;
  return { igUserId: String(ig.id), igUsername: ig.username ?? null, pageId: String(page.id), pageName: page.name ?? null };
}

/**
 * Safe diagnostics for a failed discovery: permission NAMES and counts
 * only — never the token, never the secret. Best-effort: any failure
 * here must not mask the real discovery result.
 */
async function logDiscoveryDiagnostics({ fetchFn, graphBase, apiVersion, longToken, logger, accountsCount }) {
  if (!logger) return;
  let granted = [];
  let declined = [];
  try {
    const json = await graphGet({ fetchFn, graphBase, apiVersion, path: "/me/permissions", params: { access_token: longToken } });
    for (const p of Array.isArray(json.data) ? json.data : []) {
      if (p?.status === "granted") granted.push(p.permission);
      else if (p?.status === "declined") declined.push(p.permission);
    }
  } catch { /* diagnostics only */ }
  logger("WARN", "oauth discovery: /me/accounts had no Page with an Instagram account", {
    accountsCount,
    grantedPermissions: granted,
    declinedPermissions: declined,
  });
}

/**
 * Fallback discovery via debug_token granular_scopes: when permissions
 * were granted scoped to specific assets (granular login), the target
 * ids name the Pages/Instagram accounts the user actually approved,
 * even when /me/accounts does not enumerate them (Page administered
 * through a business portfolio — the 2026-12-13 live failure).
 * debug_token needs an app access token (appId|appSecret); the user
 * token itself is only sent as input_token, never logged.
 */
async function resolveViaGranularTargets({ fetchFn, graphBase, apiVersion, longToken, appId, appSecret, logger }) {
  if (!appId || !appSecret) return null;
  let targetIds = [];
  try {
    const json = await graphGet({
      fetchFn, graphBase, apiVersion, path: "/debug_token",
      params: { input_token: longToken, access_token: `${appId}|${appSecret}` },
    });
    const granular = json?.data?.granular_scopes;
    const seen = new Set();
    for (const g of Array.isArray(granular) ? granular : []) {
      for (const id of Array.isArray(g?.target_ids) ? g.target_ids : []) {
        const s = String(id);
        if (!seen.has(s)) { seen.add(s); targetIds.push(s); }
      }
    }
  } catch { return null; }
  if (logger) logger("WARN", "oauth discovery: trying granular target ids", { targetIdCount: targetIds.length });
  for (const id of targetIds) {
    // Candidate Page: read it directly (works when /me/accounts omits it).
    try {
      const page = await graphGet({
        fetchFn, graphBase, apiVersion, path: `/${id}`,
        params: { fields: "name,instagram_business_account{id,username}", access_token: longToken },
      });
      const found = igFromPage(page);
      if (found) return found;
    } catch { /* not a readable Page — try as an Instagram account below */ }
    // Candidate Instagram account id itself (asset selection can grant
    // the IG account directly). account_type distinguishes it from a Page.
    try {
      const acct = await graphGet({
        fetchFn, graphBase, apiVersion, path: `/${id}`,
        params: { fields: "id,username,account_type", access_token: longToken },
      });
      const type = String(acct?.account_type ?? "").toUpperCase();
      if (acct?.id && (type === "BUSINESS" || type === "CREATOR" || type === "MEDIA_CREATOR")) {
        return { igUserId: String(acct.id), igUsername: acct.username ?? null, pageId: null, pageName: null };
      }
    } catch { /* not an Instagram account either — next candidate */ }
  }
  return null;
}

export async function resolveInstagramAccount({ fetchFn, graphBase, apiVersion, longToken, appId, appSecret, logger }) {
  const json = await graphGet({
    fetchFn,
    graphBase,
    apiVersion,
    path: "/me/accounts",
    params: {
      fields: "instagram_business_account{id,username},name",
      access_token: longToken,
      limit: "100",
    },
  });
  const pages = Array.isArray(json.data) ? json.data : [];
  for (const page of pages) {
    const found = igFromPage(page);
    if (found) return found;
  }
  await logDiscoveryDiagnostics({ fetchFn, graphBase, apiVersion, longToken, logger, accountsCount: pages.length });
  const viaTargets = await resolveViaGranularTargets({ fetchFn, graphBase, apiVersion, longToken, appId, appSecret, logger });
  if (viaTargets) return viaTargets;
  throw new Error(
    "No Instagram Business/Creator account is connected to any Facebook Page on this login. " +
      "Check three things, then try again: (1) you approved with the Facebook account that manages your Page, " +
      "(2) in the Facebook approval screen you selected your Page and Instagram account (tap Edit settings if they are not shown), " +
      "and (3) the Instagram account is Business/Creator and connected to that Facebook Page.",
  );
}

/**
 * The full exchange, in order. `fetchFn` is injectable so tests can use a
 * fake Meta server (no real network in tests). Returns everything the
 * local installer needs — and nothing else. The caller must deliver this
 * to the user's browser/installer and then forget it.
 */
export async function runOAuthExchange(deps, code) {
  const short = await exchangeCodeForShortToken({ ...deps, code });
  const long = await exchangeForLongLivedToken({ ...deps, shortToken: short.accessToken });
  const ig = await resolveInstagramAccount({ ...deps, longToken: long.accessToken });
  return {
    route: "facebook",
    igUserId: ig.igUserId,
    igUsername: ig.igUsername,
    pageId: ig.pageId,
    pageName: ig.pageName,
    accessToken: long.accessToken,
    expiresIn: long.expiresIn,
    // Absolute expiry (epoch ms) so the local listener can store it
    // without clock maths of its own. Null when Meta gave no expiry.
    expiresAt: long.expiresIn ? Date.now() + long.expiresIn * 1000 : null,
  };
}

const BRAND_HEADER = `<header style="border-bottom:1px solid #e5e5e5;padding-bottom:12px;margin-bottom:20px">
<p style="margin:0;font-weight:700;font-size:18px">Instagram Posting MCP Bridge</p>
<p style="margin:4px 0 0;color:#555;font-size:14px">Official connection page for the desktop app. This page never asks for your password — Meta handled the sign-in. Project: <a href="https://github.com/pratapsinghabhishek/instagram-mcp-bridge">github.com/pratapsinghabhishek/instagram-mcp-bridge</a></p>
</header>`;

/**
 * Render the callback success page. The page POSTs the result from the
 * USER'S OWN BROWSER to the local installer listener (return_to), because
 * a hosted backend cannot reach the user's 127.0.0.1 itself.
 * The token is embedded once, as JSON, with `<` escaped so it cannot break
 * out of the script tag. The page is served with Cache-Control: no-store
 * and the OAuth state is already consumed, so the URL cannot be replayed
 * to fetch the token again.
 */
export function renderCallbackPage({ result, returnTo, deliveryToken, pickupCode = null }) {
const pickupBox = pickupCode ? `<div style="border:2px solid #111;border-radius:12px;padding:16px;margin:20px 0;text-align:center">
<p style="margin:0 0 8px">If the bridge app asks for a code, type this one there:</p>
<p style="font-size:32px;font-weight:700;letter-spacing:3px;margin:0">${escapeHtmlText(pickupCode)}</p>
<p style="margin:8px 0 0;color:#555">Never share this code with anyone. It works once and expires in 10 minutes.</p></div>` : "";

  const payload = JSON.stringify({ ...result, deliveryToken, pickupCode });
  const safePayload = payload.replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Instagram connected — Instagram MCP Bridge</title>
<style>body{font-family:system-ui,sans-serif;max-width:560px;margin:48px auto;padding:0 20px;color:#111}code{background:#f0f0f0;padding:2px 6px;border-radius:4px}.ok{color:#0a7a2f}.err{color:#b00020}textarea{width:100%;height:88px;font-family:monospace}button{padding:10px 16px;font-size:15px;cursor:pointer}</style>
</head><body>
${BRAND_HEADER}<h1>Instagram connected</h1>
<p id="status">Finishing the connection with the bridge on your PC…</p>${pickupBox}
<div id="fallback" hidden>
<p>Your browser could not hand the connection to the bridge directly — that is normal in some browsers. <strong>Go back to the bridge app and type the code above</strong> where it asks. You can close this tab once it shows connected.</p>
<p>Only if the dashboard still does not show connected after a minute, reveal the token below and paste it into the dashboard's token box (Advanced: paste a token instead), together with the Instagram account ID. Never paste the token into any chat.</p>
<button id="reveal" type="button">Still not connected — show token</button>
<div id="tokenbox" hidden>
<p>Instagram user id: <code id="ig-id"></code></p>
<textarea id="token" readonly></textarea><br><br>
<button id="copy" type="button">Copy token</button>
</div>
</div>
<p id="done" class="ok" hidden>Done — the installer has your token. You can close this tab.</p>
<script>
window.__OAUTH_RESULT__ = ${safePayload};
(function () {
  var result = window.__OAUTH_RESULT__;
  var status = document.getElementById('status');
  fetch(${JSON.stringify(returnTo).replace(/</g, "\\u003c").replace(/>/g, "\\u003e")}, {
    method: 'POST',
    // text/plain keeps this a CORS-simple request (no JSON preflight);
    // the listener parses the body as JSON regardless of content type
    // and still verifies the deliveryToken. targetAddressSpace tells
    // Chrome this public page intentionally targets loopback
    // (Private Network Access); the listener answers its preflight
    // with Access-Control-Allow-Private-Network: true.
    headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
    targetAddressSpace: 'loopback',
    body: JSON.stringify({ deliveryToken: result.deliveryToken, route: result.route || 'facebook', pageId: result.pageId || null, pageName: result.pageName || null, igUserId: result.igUserId, igUsername: result.igUsername, accessToken: result.accessToken, expiresIn: result.expiresIn, expiresAt: result.expiresAt ?? null })
  }).then(function (r) {
    if (!r.ok) throw new Error('installer answered ' + r.status);
    // Fast path delivered: delete the server-memory copy now (with the
    // pickup code only this page knows) instead of letting the token
    // linger until the 10-minute TTL. Best-effort; TTL is the backstop.
    fetch('/oauth/instagram/result', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ delivery_token: result.deliveryToken, pickup_code: result.pickupCode || '', discard: true }) }).catch(function () {});
    status.textContent = 'Connected as @' + (result.igUsername || result.igUserId) + '.';
    document.getElementById('done').hidden = false;
  }).catch(function () {
    status.textContent = 'Almost done — return to the bridge dashboard.';
    document.getElementById('ig-id').textContent = result.igUserId;
    document.getElementById('token').value = result.accessToken;
    document.getElementById('fallback').hidden = false;
    document.getElementById('reveal').addEventListener('click', function () {
      document.getElementById('tokenbox').hidden = false;
      document.getElementById('reveal').hidden = true;
    });
    document.getElementById('copy').addEventListener('click', function () {
      document.getElementById('token').select();
      document.execCommand('copy');
    });
  });
})();
</script>
</body></html>`;
}

function escapeHtmlText(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/**
 * Friendly HTML page for a failed callback (the user lands here from
 * Facebook — raw JSON told them nothing). Plain reason + what to do +
 * close-the-tab guidance, professional English. When the login state
 * was verified (returnTo + deliveryToken known-good), the page also
 * POSTs the error to the local bridge listener from the user's own
 * browser — same delivery channel as success — so the dashboard shows
 * the error immediately instead of waiting out its 10-minute timeout.
 * No token exists on this path, so nothing sensitive is embedded.
 */
export function renderCallbackErrorPage({ title = "Instagram connection did not finish", message, returnTo = null, deliveryToken = null, errorCode = "connect_failed", pickupCode = null }) {
const pickupBox = pickupCode ? `<div style="border:2px solid #111;border-radius:12px;padding:16px;margin:20px 0;text-align:center">
<p style="margin:0 0 8px">If the bridge app asks for a code, type this one there:</p>
<p style="font-size:32px;font-weight:700;letter-spacing:3px;margin:0">${escapeHtmlText(pickupCode)}</p>
<p style="margin:8px 0 0;color:#555">Never share this code with anyone. It works once and expires in 10 minutes.</p></div>` : "";

  const canDeliver = Boolean(returnTo && deliveryToken);
  const payload = canDeliver
    ? JSON.stringify({ deliveryToken, error: errorCode, message, pickupCode }).replace(/</g, "\\u003c").replace(/>/g, "\\u003e")
    : "null";
  const target = canDeliver
    ? JSON.stringify(returnTo).replace(/</g, "\\u003c").replace(/>/g, "\\u003e")
    : "null";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtmlText(title)} — Instagram MCP Bridge</title>
<style>body{font-family:system-ui,sans-serif;max-width:560px;margin:48px auto;padding:0 20px;color:#111;line-height:1.5}h1{font-size:22px}.err{color:#b00020}</style>
</head><body>
${BRAND_HEADER}<h1 class="err">${escapeHtmlText(title)}</h1>
<p>${escapeHtmlText(message)}</p>
<p>Nothing was saved. Go back to the bridge app, type the code above if it asks, then click <strong>Connect Instagram</strong> to try again.</p>${pickupBox}
<script>
(function () {
  var payload = ${payload};
  var target = ${target};
  if (!payload || !target) return;
  fetch(target, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
    targetAddressSpace: 'loopback',
    body: JSON.stringify({ deliveryToken: payload.deliveryToken, error: payload.error, message: payload.message })
  }).then(function (r) {
    if (!r.ok) return;
    // Delivered: delete the server-memory copy with the pickup code.
    fetch('/oauth/instagram/result', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ delivery_token: payload.deliveryToken, pickup_code: payload.pickupCode || '', discard: true }) }).catch(function () {});
  }).catch(function () { /* dashboard timeout remains the fallback */ });
})();
</script>
</body></html>`;
}


// ---------------------------------------------------------------------------
// Meta Unified Login (MAIN connect route since v1.3.0).
//
// Meta retired "Instagram API with Instagram Login" for new apps and
// pushes Unified Login: a Facebook Login for Business (FLB) dialog with
// an Instagram-Login-Compatible configuration. `prompt=login` makes the
// dialog offer BOTH "Continue with Instagram" and Facebook sign-in, so a
// creator with no Facebook account and no Page can connect. The config
// (created in the Meta dashboard, id in META_UNIFIED_CONFIG_ID) carries
// the permissions + the required Instagram-account asset, so NO `scope`
// parameter is sent. The code exchange returns a Business Integration
// System User token: graph.facebook.com host (same as the Facebook
// route, so resumable upload / publishing / insights all work), set to
// never expire in the config — there is NO long-lived exchange step.
// /me is the system user; the granted Instagram account(s) come from
// /me/assigned_instagram_accounts. The Instagram account must be
// professional (Business/Creator) and live in a business portfolio;
// Meta may show a portfolio select/create step during onboarding.
// Redirect URI must be registered exactly:
//   <BACKEND_PUBLIC_URL>/oauth/unified/callback
// ---------------------------------------------------------------------------
export function unifiedRedirectUri(publicUrl) {
  return `${String(publicUrl).replace(/\/$/, "")}/oauth/unified/callback`;
}

export function buildUnifiedAuthUrl({ oauthBase, appId, configId, redirectUri: redirect, state }) {
  const u = new URL(`${oauthBase.replace(/\/$/, "")}/dialog/oauth`);
  u.searchParams.set("client_id", appId);
  u.searchParams.set("config_id", configId);
  u.searchParams.set("redirect_uri", redirect);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("override_default_response_type", "true");
  // prompt=login is what surfaces the Instagram-or-Facebook choice.
  u.searchParams.set("prompt", "login");
  u.searchParams.set("state", state);
  return u.toString();
}

export async function runUnifiedExchange({ fetchFn, graphBase, apiVersion, appId, appSecret, redirectUri: redirect, logger }, code) {
  // Code -> Business Integration System User token (never expires when
  // the config says so; expires_in is normally absent).
  const tok = await graphGet({
    fetchFn, graphBase, apiVersion,
    path: "/oauth/access_token",
    params: { client_id: appId, client_secret: appSecret, redirect_uri: redirect, code },
  });
  if (!tok.access_token) throw new Error("Meta did not return an access token for the code.");
  const accessToken = tok.access_token;
  // Discovery: /me is the system user, not a person.
  const json = await graphGet({
    fetchFn, graphBase, apiVersion,
    path: "/me/assigned_instagram_accounts",
    params: { fields: "id,username", access_token: accessToken, limit: "100" },
  });
  const accounts = (Array.isArray(json.data) ? json.data : []).filter((a) => a?.id);
  if (accounts.length === 0) {
    if (logger) logger("WARN", "unified oauth discovery: no assigned Instagram accounts", { accountsCount: 0 });
    throw new Error(
      "Meta approved the login but did not assign any Instagram account to the bridge. " +
        "Check three things, then try again: (1) your Instagram account is a professional (Business or Creator) account, " +
        "(2) it belongs to a business portfolio — if Meta showed a portfolio step, select or create the portfolio that owns your Instagram account, " +
        "and (3) in the approval screen you selected your Instagram account. No Facebook Page is needed for this route.",
    );
  }
  // First assigned account (same first-match rule as the Facebook route;
  // a multi-account picker is future work, not silent guessing).
  const ig = accounts[0];
  return {
    route: "unified",
    igUserId: String(ig.id),
    igUsername: ig.username ?? null,
    pageId: null,
    pageName: null,
    accessToken,
    expiresIn: tok.expires_in ?? null,
    expiresAt: tok.expires_in ? Date.now() + tok.expires_in * 1000 : null,
  };
}

// ---------------------------------------------------------------------------
// Instagram API with Instagram Login (LEGACY route, kept for apps that
// already have it; new apps cannot use it — Unified Login above is main). (no Facebook account/Page needed).
// Separate Instagram App ID + Secret from the Meta dashboard (Instagram
// product -> API setup with Instagram login). NOTE (Dec 2026): Meta made
// this legacy for new apps and pushes Unified Login; existing/eligible
// apps keep working. One app can use Facebook Login OR Instagram Login,
// not both — so this route needs its own app credentials in env
// (META_IG_APP_ID / META_IG_APP_SECRET). Redirect URI must be HTTPS and
// registered exactly: <BACKEND_PUBLIC_URL>/oauth/instagram-login/callback
// Limits vs Facebook route: no resumable upload (public video_url only,
// bridge temp-upload covers local files), no published_at scheduling,
// no Facebook cross-post.
// ---------------------------------------------------------------------------
export function igLoginRedirectUri(publicUrl) {
  return `${String(publicUrl).replace(/\/$/, "")}/oauth/instagram-login/callback`;
}

export function buildIgLoginAuthUrl({ igAppId, redirectUri: redirect, state }) {
  const u = new URL("https://www.instagram.com/oauth/authorize");
  u.searchParams.set("client_id", igAppId);
  u.searchParams.set("redirect_uri", redirect);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("scope", IG_LOGIN_SCOPES.join(","));
  u.searchParams.set("state", state);
  u.searchParams.set("enable_fb_login", "false");
  return u.toString();
}

export async function runIgLoginExchange({ fetchFn, igAppId, igAppSecret, redirectUri: redirect, apiVersion = "v21.0",
  igApiBase = "https://api.instagram.com", igGraphBase = "https://graph.instagram.com" }, code) {
  // Code -> short-lived token (1h). Meta documents a data:[{...}] wrapper;
  // production also sees the flat shape — parse both.
  const form = new URLSearchParams({
    client_id: igAppId, client_secret: igAppSecret,
    grant_type: "authorization_code", redirect_uri: redirect, code: String(code).replace(/#_$/, ""),
  });
  const res = await fetchFn(`${igApiBase}/oauth/access_token`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: form,
  });
  const json = await res.json().catch(() => ({}));
  const first = Array.isArray(json.data) ? json.data[0] ?? {} : json;
  if (!res.ok || !first.access_token) {
    throw new Error(`Instagram login token exchange failed (${res.status}): ${scrub(first.error_message ?? json.error_message ?? "no access token returned")}`);
  }
  // Short -> long-lived (60 days).
  const u = new URL(`${igGraphBase}/access_token`);
  u.searchParams.set("grant_type", "ig_exchange_token");
  u.searchParams.set("client_secret", igAppSecret);
  u.searchParams.set("access_token", first.access_token);
  const res2 = await fetchFn(u.toString(), { method: "GET" });
  const long = await res2.json().catch(() => ({}));
  if (!res2.ok || !long.access_token) {
    throw new Error(`Instagram long-lived token exchange failed (${res2.status}): ${scrub(long.error?.message ?? "no access token returned")}`);
  }
  // Profile: user_id is the id used in later graph.instagram.com calls.
  const pu = new URL(`${igGraphBase}/${apiVersion}/me`);
  pu.searchParams.set("fields", "user_id,username,account_type");
  pu.searchParams.set("access_token", long.access_token);
  const res3 = await fetchFn(pu.toString(), { method: "GET" });
  const profile = await res3.json().catch(() => ({}));
  const igUserId = String(profile.user_id ?? first.user_id ?? "");
  if (!igUserId) throw new Error("Instagram did not return the account id for this login.");
  return {
    route: "instagram",
    igUserId,
    igUsername: profile.username ?? null,
    pageId: null,
    pageName: null,
    accessToken: long.access_token,
    expiresIn: long.expires_in ?? null,
    expiresAt: long.expires_in ? Date.now() + long.expires_in * 1000 : null,
  };
}
