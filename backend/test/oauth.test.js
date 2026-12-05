import test from "node:test";
import assert from "node:assert/strict";
import { buildAuthUrl, redirectUri, exchangeCodeForShortToken, exchangeForLongLivedToken, resolveInstagramAccount, runOAuthExchange, renderCallbackPage } from "../src/oauth.js";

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

test("buildAuthUrl asks for exactly the five permissions the bridge needs", () => {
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
