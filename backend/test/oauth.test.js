import test from "node:test";
import assert from "node:assert/strict";
import { buildAuthUrl, redirectUri, exchangeCodeForShortToken, exchangeForLongLivedToken, resolveInstagramAccount, runOAuthExchange, renderCallbackPage, renderCallbackErrorPage, buildIgLoginAuthUrl, igLoginRedirectUri, runIgLoginExchange, IG_LOGIN_SCOPES } from "../src/oauth.js";

const DEPS = {
  fetchFn: null, // set per test
  graphBase: "https://graph.facebook.com",
  apiVersion: "v21.0",
  appId: "APP123",
  appSecret: "SECRET123",
  redirectUri: "https://bridge.example.com/oauth/instagram/callback",
};

function fakeFetch(routes) {
  return async (url) => {
    for (const [match, body] of routes) {
      if (url.includes(match)) {
        return { ok: true, status: 200, json: async () => body };
      }
    }
    return { ok: false, status: 404, json: async () => ({ error: { message: "not mocked: " + url, code: 404 } }) };
  };
}

test("redirectUri is built from the public URL", () => {
  assert.equal(redirectUri("https://bridge.example.com/", "v21.0"), "https://bridge.example.com/oauth/instagram/callback");
});

test("buildAuthUrl asks for exactly the six permissions the bridge needs", () => {
  const url = new URL(buildAuthUrl({ oauthBase: "https://www.facebook.com", appId: "APP123", apiVersion: "v21.0", redirectUri: DEPS.redirectUri, state: "s.d" }));
  assert.equal(url.hostname, "www.facebook.com");
  assert.equal(url.pathname, "/v21.0/dialog/oauth");
  assert.equal(url.searchParams.get("client_id"), "APP123");
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.deepEqual(url.searchParams.get("scope").split(","), [
    "instagram_basic",
    "instagram_content_publish",
    "instagram_manage_insights",
    "pages_read_engagement",
    "pages_show_list",
    "pages_manage_posts",
  ]);
});

test("code exchange: short token then long-lived token", async () => {
  const fetchFn = fakeFetch([
    ["grant_type=fb_exchange_token", { access_token: "LONG_LIVED", expires_in: 5184000 }],
    ["oauth/access_token", { access_token: "SHORT_LIVED", expires_in: 3600 }],
  ]);
  const short = await exchangeCodeForShortToken({ ...DEPS, fetchFn, code: "AUTHCODE" });
  assert.equal(short.accessToken, "SHORT_LIVED");
  const long = await exchangeForLongLivedToken({ ...DEPS, fetchFn, shortToken: "SHORT_LIVED" });
  assert.equal(long.accessToken, "LONG_LIVED");
  assert.equal(long.expiresIn, 5184000); // ~60 days
});

test("resolveInstagramAccount picks the first Page with an IG account", async () => {
  const fetchFn = fakeFetch([
    [
      "/me/accounts",
      {
        data: [
          { id: "1", name: "No IG here" },
          { id: "2", name: "Studio Page", instagram_business_account: { id: "999888777", username: "stud.playz" } },
        ],
      },
    ],
  ]);
  const ig = await resolveInstagramAccount({ ...DEPS, fetchFn, longToken: "LONG" });
  assert.equal(ig.igUserId, "999888777");
  assert.equal(ig.igUsername, "stud.playz");
  assert.equal(ig.pageName, "Studio Page");
});

test("resolveInstagramAccount fails clearly when no IG account is linked", async () => {
  const fetchFn = fakeFetch([["/me/accounts", { data: [{ id: "1", name: "No IG here" }] }]]);
  await assert.rejects(
    resolveInstagramAccount({ ...DEPS, fetchFn, longToken: "LONG" }),
    /No Instagram Business\/Creator account is connected/,
  );
});

test("runOAuthExchange runs all three steps in order", async () => {
  const seen = [];
  const fetchFn = async (url) => {
    seen.push(url);
    if (url.includes("grant_type=fb_exchange_token")) return { ok: true, status: 200, json: async () => ({ access_token: "LONG", expires_in: 5184000 }) };
    if (url.includes("oauth/access_token")) return { ok: true, status: 200, json: async () => ({ access_token: "SHORT", expires_in: 3600 }) };
    if (url.includes("/me/accounts")) return { ok: true, status: 200, json: async () => ({ data: [{ id: "2", name: "P", instagram_business_account: { id: "123", username: "u" } }] }) };
    return { ok: false, status: 404, json: async () => ({ error: { message: "?" } }) };
  };
  const out = await runOAuthExchange({ ...DEPS, fetchFn }, "CODE");
  assert.equal(out.accessToken, "LONG");
  assert.equal(out.igUserId, "123");
  assert.equal(out.expiresIn, 5184000);
  // Absolute expiry so the local listener can store it without clock maths.
  assert.equal(typeof out.expiresAt, "number");
  assert.ok(Math.abs(out.expiresAt - (Date.now() + 5184000 * 1000)) < 5000);
  assert.ok(seen[0].includes("oauth/access_token") && !seen[0].includes("fb_exchange_token"));
  assert.ok(seen[1].includes("fb_exchange_token"));
  assert.ok(seen[2].includes("/me/accounts"));
});

test("callback page embeds the result once and escapes script-breaking input", () => {
  const html = renderCallbackPage({
    result: { igUserId: "123", igUsername: "u", accessToken: "TOK</script><script>alert(1)", expiresIn: 1, pageId: "2", pageName: "P" },
    returnTo: "http://127.0.0.1:8791/oauth-result",
    deliveryToken: "deliv",
  });
  // No raw </script> from the token can break out of the script block.
  const withoutFirst = html.replace("window.__OAUTH_RESULT__", "");
  assert.ok(!withoutFirst.includes("</script><script>alert(1)"));
  assert.ok(html.includes("\\u003c/script\\u003e"));
  assert.ok(html.includes("http://127.0.0.1:8791/oauth-result"));
  // The page POSTs username + absolute expiry to the local listener.
  assert.ok(html.includes("igUsername"));
  assert.ok(html.includes("expiresAt"));
  // PNA-safe delivery: simple text/plain request + loopback target.
  assert.ok(html.includes("text/plain;charset=UTF-8"));
  assert.ok(html.includes("targetAddressSpace: 'loopback'"));
  // Loopback POST stays text/plain; only the same-origin discard uses JSON.
  assert.ok(html.includes("discard: true"));
});

test("runOAuthExchange: no expiry from Meta -> expiresAt is null", async () => {
  const fetchFn = async (url) => {
    if (url.includes("grant_type=fb_exchange_token")) return { ok: true, status: 200, json: async () => ({ access_token: "LONG" }) };
    if (url.includes("oauth/access_token")) return { ok: true, status: 200, json: async () => ({ access_token: "SHORT" }) };
    if (url.includes("/me/accounts")) return { ok: true, status: 200, json: async () => ({ data: [{ id: "2", name: "P", instagram_business_account: { id: "123", username: "u" } }] }) };
    return { ok: false, status: 404, json: async () => ({ error: { message: "?" } }) };
  };
  const out = await runOAuthExchange({ ...DEPS, fetchFn }, "CODE");
  assert.equal(out.expiresIn, null);
  assert.equal(out.expiresAt, null);
});

test("buildAuthUrl with configId: config_id + override, NO scope", () => {
  const url = new URL(buildAuthUrl({ oauthBase: "https://www.facebook.com", appId: "APP123", apiVersion: "v21.0", redirectUri: DEPS.redirectUri, state: "s.d", configId: "CFG42" }));
  assert.equal(url.searchParams.get("config_id"), "CFG42");
  assert.equal(url.searchParams.get("override_default_response_type"), "true");
  assert.equal(url.searchParams.get("scope"), null);
  assert.equal(url.searchParams.get("response_type"), "code");
});

test("resolveInstagramAccount falls back to debug_token granular target Page", async () => {
  const logs = [];
  const fetchFn = fakeFetch([
    ["/me/accounts", { data: [] }],
    ["/me/permissions", { data: [
      { permission: "instagram_basic", status: "granted" },
      { permission: "pages_show_list", status: "granted" },
    ] }],
    ["/debug_token", { data: { granular_scopes: [
      { scope: "pages_show_list", target_ids: ["555"] },
      { scope: "instagram_basic", target_ids: ["555", "999888777"] },
    ] } }],
    ["/v21.0/555", { id: "555", name: "Stud Plays", instagram_business_account: { id: "999888777", username: "stud.playz" } }],
  ]);
  const ig = await resolveInstagramAccount({ ...DEPS, fetchFn, longToken: "LONG_SECRET_TOKEN", logger: (l, m, meta) => logs.push(`${l} ${m} ${JSON.stringify(meta)}`) });
  assert.equal(ig.igUserId, "999888777");
  assert.equal(ig.pageId, "555");
  const logText = logs.join("\n");
  assert.ok(logText.includes("instagram_basic"), "diagnostics log granted permission names");
  assert.ok(logText.includes('"accountsCount":0'));
  assert.ok(logText.includes('"targetIdCount":2'));
  assert.ok(!logText.includes("LONG_SECRET_TOKEN"), "token never logged");
  assert.ok(!logText.includes("SECRET123"), "secret never logged");
});

test("resolveInstagramAccount falls back to granular Instagram account id", async () => {
  const fetchFn = async (url) => {
    const json = (obj, status = 200) => ({ ok: status < 400, status, json: async () => obj });
    if (url.includes("/me/accounts")) return json({ data: [] });
    if (url.includes("/me/permissions")) return json({ data: [] });
    if (url.includes("/debug_token")) return json({ data: { granular_scopes: [{ scope: "instagram_basic", target_ids: ["777"] }] } });
    if (url.includes("account_type")) return json({ id: "777", username: "direct.ig", account_type: "CREATOR" });
    if (url.includes("/v21.0/777")) return json({ error: { message: "not a page", code: 100 } }, 400);
    return json({ error: { message: "?" } }, 404);
  };
  const ig = await resolveInstagramAccount({ ...DEPS, fetchFn, longToken: "LONG" });
  assert.equal(ig.igUserId, "777");
  assert.equal(ig.igUsername, "direct.ig");
  assert.equal(ig.pageId, null);
});

test("callback error page: friendly HTML, error delivery POST, escaped message", () => {
  const html = renderCallbackErrorPage({
    message: "No account found <script>alert(1)</script>. Select your Page and try again.",
    returnTo: "http://127.0.0.1:8791/oauth-result",
    deliveryToken: "deliv",
    errorCode: "meta_exchange_failed",
  });
  assert.ok(html.includes("Instagram connection did not finish"));
  assert.ok(html.includes("Connect Instagram"));
  assert.ok(html.includes("Connect Instagram"));
  assert.ok(!html.includes("<script>alert(1)</script>"), "message is escaped");
  assert.ok(html.includes("meta_exchange_failed"));
  assert.ok(html.includes("http://127.0.0.1:8791/oauth-result"));
  assert.ok(!html.includes('{"error"'), "no raw JSON error body");
  assert.ok(html.includes("text/plain;charset=UTF-8"));
  assert.ok(html.includes("targetAddressSpace: 'loopback'"));
  // Without a verified returnTo there is no delivery attempt.
  const plain = renderCallbackErrorPage({ message: "Expired." });
  assert.ok(plain.includes("Expired."));
  assert.ok(plain.includes("var payload = null"));
});

test("Instagram Login: auth URL, scopes, redirect URI", () => {
  assert.equal(igLoginRedirectUri("https://bridge.example.com/"), "https://bridge.example.com/oauth/instagram-login/callback");
  const url = new URL(buildIgLoginAuthUrl({ igAppId: "IGAPP", redirectUri: igLoginRedirectUri("https://bridge.example.com"), state: "s.d" }));
  assert.equal(url.hostname, "www.instagram.com");
  assert.equal(url.pathname, "/oauth/authorize");
  assert.equal(url.searchParams.get("client_id"), "IGAPP");
  assert.deepEqual(url.searchParams.get("scope").split(","), IG_LOGIN_SCOPES);
  assert.ok(IG_LOGIN_SCOPES.includes("instagram_business_manage_insights"));
});

test("Instagram Login exchange: code -> short -> long -> profile (data wrapper)", async () => {
  const fetchFn = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith("https://api.instagram.com/oauth/access_token")) {
      assert.equal(init.method, "POST");
      return { ok: true, status: 200, json: async () => ({ data: [{ access_token: "IG_SHORT", user_id: 111, permissions: "x" }] }) };
    }
    if (u.startsWith("https://graph.instagram.com/access_token")) {
      return { ok: true, status: 200, json: async () => ({ access_token: "IG_LONG", token_type: "bearer", expires_in: 5183944 }) };
    }
    if (u.includes("/me?")) {
      return { ok: true, status: 200, json: async () => ({ user_id: "111", username: "iguser", account_type: "Business" }) };
    }
    return { ok: false, status: 404, json: async () => ({ error: { message: "not mocked " + u } }) };
  };
  const r = await runIgLoginExchange(
    { fetchFn, igAppId: "IGAPP", igAppSecret: "IGSECRET", redirectUri: "https://bridge.example.com/oauth/instagram-login/callback" },
    "CODE#_",
  );
  assert.equal(r.route, "instagram");
  assert.equal(r.igUserId, "111");
  assert.equal(r.igUsername, "iguser");
  assert.equal(r.pageId, null);
  assert.ok(r.expiresAt > Date.now());
});

import { buildUnifiedAuthUrl, unifiedRedirectUri, runUnifiedExchange } from "../src/oauth.js";

test("Unified Login: auth URL is FLB dialog with prompt=login, config_id, NO scope", () => {
  assert.equal(unifiedRedirectUri("https://bridge.example.com/"), "https://bridge.example.com/oauth/unified/callback");
  const url = new URL(buildUnifiedAuthUrl({
    oauthBase: "https://www.facebook.com", appId: "APP123", configId: "CFG42",
    redirectUri: "https://bridge.example.com/oauth/unified/callback", state: "s.d",
  }));
  assert.equal(url.hostname, "www.facebook.com");
  assert.equal(url.pathname, "/dialog/oauth");
  assert.equal(url.searchParams.get("client_id"), "APP123");
  assert.equal(url.searchParams.get("config_id"), "CFG42");
  assert.equal(url.searchParams.get("redirect_uri"), "https://bridge.example.com/oauth/unified/callback");
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("override_default_response_type"), "true");
  assert.equal(url.searchParams.get("prompt"), "login");
  assert.equal(url.searchParams.get("state"), "s.d");
  assert.equal(url.searchParams.get("scope"), null);
});

test("Unified exchange: code -> system-user token -> assigned Instagram account", async () => {
  const seen = [];
  const fetchFn = async (url) => {
    const u = String(url); seen.push(u);
    if (u.includes("/oauth/access_token")) {
      assert.ok(!u.includes("fb_exchange_token"), "no long-lived exchange for system-user token");
      return { ok: true, status: 200, json: async () => ({ access_token: "SYS_TOKEN", token_type: "bearer" }) };
    }
    if (u.includes("/me/assigned_instagram_accounts")) {
      return { ok: true, status: 200, json: async () => ({ data: [{ id: "17840001", username: "creator.one" }, { id: "17840002", username: "second" }] }) };
    }
    return { ok: false, status: 404, json: async () => ({ error: { message: "not mocked " + u } }) };
  };
  const r = await runUnifiedExchange(
    { fetchFn, graphBase: "https://graph.facebook.com", apiVersion: "v21.0", appId: "APP123", appSecret: "SECRET123", redirectUri: "https://bridge.example.com/oauth/unified/callback" },
    "CODE",
  );
  assert.equal(r.route, "unified");
  assert.equal(r.igUserId, "17840001");
  assert.equal(r.igUsername, "creator.one");
  assert.equal(r.pageId, null);
  assert.equal(r.accessToken, "SYS_TOKEN");
  assert.equal(r.expiresIn, null);
  assert.equal(r.expiresAt, null);
  assert.equal(seen.length, 2);
});

test("Unified exchange: no assigned account fails with portfolio guidance", async () => {
  const fetchFn = async (url) => String(url).includes("/oauth/access_token")
    ? { ok: true, status: 200, json: async () => ({ access_token: "SYS_TOKEN" }) }
    : { ok: true, status: 200, json: async () => ({ data: [] }) };
  await assert.rejects(
    runUnifiedExchange(
      { fetchFn, graphBase: "https://graph.facebook.com", apiVersion: "v21.0", appId: "APP123", appSecret: "SECRET123", redirectUri: "https://bridge.example.com/oauth/unified/callback" },
      "CODE",
    ),
    /business portfolio/,
  );
});
