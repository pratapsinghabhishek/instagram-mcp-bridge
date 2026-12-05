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
 *   browser/installer ONCE. It is NEVER written to the database, NEVER
 *   written to a file, and NEVER logged (logs go through scrub()).
 *   The only things stored are the state row (hashes only) and, on
 *   completion, the SHA-256 hash of the IG user id.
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
];

/** The redirect URI Meta must have registered for this app (exact match). */
export function redirectUri(publicUrl, apiVersion) {
  return `${String(publicUrl).replace(/\/$/, "")}/oauth/instagram/callback`;
}

/** URL the user's browser is sent to so Meta can ask for permission. */
export function buildAuthUrl({ oauthBase, appId, apiVersion, redirectUri: redirect, state }) {
  const u = new URL(`${oauthBase.replace(/\/$/, "")}/${apiVersion}/dialog/oauth`);
  u.searchParams.set("client_id", appId);
  u.searchParams.set("redirect_uri", redirect);
  u.searchParams.set("scope", OAUTH_SCOPES.join(","));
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
export async function resolveInstagramAccount({ fetchFn, graphBase, apiVersion, longToken }) {
  const json = await graphGet({
    fetchFn,
    graphBase,
    apiVersion,
    path: "/me/accounts",
    params: {
      fields: "instagram_business_account{id,username},name",
      access_token: longToken,
    },
  });
  const pages = Array.isArray(json.data) ? json.data : [];
  for (const page of pages) {
    const ig = page?.instagram_business_account;
    if (ig?.id) {
      return { igUserId: String(ig.id), igUsername: ig.username ?? null, pageId: String(page.id), pageName: page.name ?? null };
    }
  }
  throw new Error(
    "No Instagram Business/Creator account is connected to any Facebook Page on this login. " +
      "In the Instagram app, switch the account to Business/Creator and connect it to a Facebook Page, then try again.",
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

/**
 * Render the callback success page. The page POSTs the result from the
 * USER'S OWN BROWSER to the local installer listener (return_to), because
 * a hosted backend cannot reach the user's 127.0.0.1 itself.
 * The token is embedded once, as JSON, with `<` escaped so it cannot break
 * out of the script tag. The page is served with Cache-Control: no-store
 * and the OAuth state is already consumed, so the URL cannot be replayed
 * to fetch the token again.
 */
export function renderCallbackPage({ result, returnTo, deliveryToken }) {
  const payload = JSON.stringify({ ...result, deliveryToken });
  const safePayload = payload.replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Instagram connected — Instagram MCP Bridge</title>
<style>body{font-family:system-ui,sans-serif;max-width:560px;margin:48px auto;padding:0 20px;color:#111}code{background:#f0f0f0;padding:2px 6px;border-radius:4px}.ok{color:#0a7a2f}.err{color:#b00020}textarea{width:100%;height:88px;font-family:monospace}button{padding:10px 16px;font-size:15px;cursor:pointer}</style>
</head><body>
<h1>Instagram connected</h1>
<p id="status">Sending the token to your installer on this PC…</p>
<div id="fallback" hidden>
<p class="err">The installer on this PC did not answer. Your token was <strong>not</strong> saved anywhere on our server. Copy it below and paste it into the installer's token box (or into <code>.env</code> as <code>IG_ACCESS_TOKEN</code>), then close this tab.</p>
<p>Instagram user id: <code id="ig-id"></code></p>
<textarea id="token" readonly></textarea><br><br>
<button id="copy" type="button">Copy token</button>
</div>
<p id="done" class="ok" hidden>Done — the installer has your token. You can close this tab.</p>
<script>
window.__OAUTH_RESULT__ = ${safePayload};
(function () {
  var result = window.__OAUTH_RESULT__;
  var status = document.getElementById('status');
  fetch(${JSON.stringify(returnTo).replace(/</g, "\\u003c").replace(/>/g, "\\u003e")}, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deliveryToken: result.deliveryToken, igUserId: result.igUserId, igUsername: result.igUsername, accessToken: result.accessToken, expiresIn: result.expiresIn, expiresAt: result.expiresAt ?? null })
  }).then(function (r) {
    if (!r.ok) throw new Error('installer answered ' + r.status);
    status.textContent = 'Connected as @' + (result.igUsername || result.igUserId) + '.';
    document.getElementById('done').hidden = false;
  }).catch(function () {
    status.textContent = 'Could not reach the installer automatically.';
    document.getElementById('ig-id').textContent = result.igUserId;
    document.getElementById('token').value = result.accessToken;
    document.getElementById('fallback').hidden = false;
    document.getElementById('copy').addEventListener('click', function () {
      document.getElementById('token').select();
      document.execCommand('copy');
    });
  });
})();
</script>
</body></html>`;
}
