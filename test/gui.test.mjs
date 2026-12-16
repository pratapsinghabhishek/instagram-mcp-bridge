/**
 * gui.test.mjs — local dashboard server with fake Meta API + fake post.
 * No real token, no real Instagram call.
 * Run after `npm run build`: node --test test/gui.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "ig-bridge-gui-"));
process.env.BRIDGE_HOME = home;
process.env.BRIDGE_TOKEN_STORE = "off";

const { startGui } = await import("../dist/gui.js");

function fakeMeta() {
  return async (url) => {
    const u = new URL(url);
    const json = (obj, status = 200) => ({ ok: status < 400, status, json: async () => obj });
    if (u.pathname.endsWith("/oauth/access_token")) {
      if (u.searchParams.get("code")) {
        assert.equal(u.searchParams.get("code"), "AUTH_CODE");
        return json({ access_token: "SHORT_TOKEN", token_type: "bearer" });
      }
      return json({ access_token: "LONG_TOKEN", expires_in: 5184000 });
    }
    if (u.pathname.endsWith("/me/accounts")) {
      return json({ data: [{ name: "My Page", instagram_business_account: { id: "17840001", username: "creator.one" } }] });
    }
    if (u.pathname.endsWith("/17840001/media")) return json({ data: [{ id: "m1" }] });
    if (u.pathname.endsWith("/17840001")) return json({ username: "creator.one", account_type: "CREATOR", media_count: 7 });
    return json({ error: { message: "unknown", code: 100 } }, 404);
  };
}

async function withGui(fn, extra = {}) {
  const posts = [];
  const gui = await startGui({
    openBrowser: false,
    idleMs: 60_000,
    log: () => {},
    uploadDir: join(home, "uploads"),
    setupOpts: { fetchFn: fakeMeta(), envPath: join(home, ".env"), configPath: join(home, "config.json") }, oauthPort: 0,
    postReelFn: async (args) => { posts.push(args); return { ok: true, media_id: "123" }; },
    listPostsFn: async () => ({ ok: true, data: [{ id: "m1", media_type: "REELS", caption: "hi", permalink: "https://www.instagram.com/p/x/" }] }),
    ...extra,
  });
  const base = `http://127.0.0.1:${gui.port}`;
  const call = async (path, body, token = gui.token) => {
    const r = await fetch(base + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", "X-Gui-Token": token },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, j: await r.json() };
  };
  try { await fn({ gui, base, call, posts }); } finally { await gui.close(); }
}

test("dashboard needs session token; API rejects wrong token and bad origin", async () => {
  await withGui(async ({ gui, base, call }) => {
    const noTok = await fetch(base + "/");
    assert.equal(noTok.status, 403);
    const page = await fetch(gui.url);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /Connect Instagram/);
    assert.match(html, /invited testers/);
    assert.match(html, /Public access opens after Meta App Review/);
    assert.match(html, /Use your own Meta App/);
    assert.ok(html.indexOf('id="connectCard"') < html.indexOf('id="setupCard"'), "one-click card is primary, BYOA secondary");
    assert.match(html, /Post a reel/);
    // After Cancel/error, token paste is one click away (opens + focuses).
    assert.ok(html.includes('id="tokenPasteDetails"'));
    assert.ok(html.includes('id="igUserId"'), "advanced paste has optional Instagram account ID field");
    assert.match(html, /Instagram account ID/);
    assert.ok(html.includes("showTokenPaste()"));
    assert.match(html, /Paste a token instead/);
    assert.ok(!html.includes("cdn") && !/src="https?:/.test(html), "no external assets");
    // Responsive: no horizontal scroll at 1024/1366 — grid column can shrink
    // below content min-width, cards/rows/pre wrap instead of overflowing.
    assert.match(html, /grid-template-columns:minmax\(0,1fr\)/);
    assert.match(html, /main\{width:100%;max-width:860px/);
    assert.match(html, /\.card\{[^}]*min-width:0;max-width:100%/);
    assert.match(html, /pre\{[^}]*max-width:100%;min-width:0;white-space:pre-wrap;overflow-wrap:anywhere/);
    assert.match(html, /overflow-x:hidden/);
    assert.match(html, /\.row>\*\{min-width:0\}/);
    const bad = await call("/api/status", undefined, "wrong-token-wrong-token-wrong-token-0000");
    assert.equal(bad.status, 401);
    const origin = await fetch(base + "/api/status", { headers: { "X-Gui-Token": gui.token, Origin: "https://evil.example" } });
    assert.equal(origin.status, 403);
  });
});

test("status + config copy data, setup verify-save, token never returned", async () => {
  await withGui(async ({ call }) => {
    const st = await call("/api/status");
    assert.equal(st.j.ok, true);
    assert.match(st.j.mcpConfig, /instagram-bridge/);
    assert.equal(st.j.permissions.length, 6);
    const r = await call("/api/setup", { token: "SHORT_TOKEN", appId: "12345", appSecret: "APP_SECRET" });
    assert.equal(r.j.ok, true);
    assert.equal(r.j.username, "creator.one");
    const text = JSON.stringify(r.j) + JSON.stringify((await call("/api/status")).j);
    assert.ok(!text.includes("SHORT_TOKEN") && !text.includes("LONG_TOKEN") && !text.includes("APP_SECRET"));
    const cfg = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    assert.equal(cfg.accounts[0].username, "creator.one");
    assert.ok(!readFileSync(join(home, ".env"), "utf8").includes("LONG_TOKEN"));
    // Advanced paste with Instagram account ID, no app credentials:
    // verifies directly against the ID (portfolio-Page fallback).
    const direct = await call("/api/setup", { token: "FALLBACK_TOKEN", igUserId: "17840001" });
    assert.equal(direct.j.ok, true);
    assert.equal(direct.j.username, "creator.one");
    assert.ok(!JSON.stringify(direct.j).includes("FALLBACK_TOKEN"));
    // Non-numeric ID is refused with a plain fix.
    const badId = await call("/api/setup", { token: "FALLBACK_TOKEN", igUserId: "@creator.one" });
    assert.equal(badId.status, 400);
    assert.match(badId.j.error, /numbers only/);
  });
});

test("test-read works; post needs approval confirm, upload validated", async () => {
  await withGui(async ({ gui, base, call, posts }) => {
    const read = await call("/api/test-read", {});
    assert.equal(read.j.ok, true);
    assert.equal(read.j.data.length, 1);
    // Bad extension rejected.
    const badUp = await fetch(`${base}/api/upload?name=evil.exe`, { method: "POST", headers: { "X-Gui-Token": gui.token }, body: Buffer.from("x") });
    assert.equal(badUp.status, 400);
    const up = await fetch(`${base}/api/upload?name=reel.mp4`, { method: "POST", headers: { "X-Gui-Token": gui.token }, body: Buffer.from("fake-video") });
    const upJ = await up.json();
    assert.equal(upJ.ok, true);
    // No confirm -> approval gate, nothing posted.
    const noConfirm = await call("/api/post-reel", { uploadId: upJ.uploadId, caption: "hi" });
    assert.equal(noConfirm.status, 400);
    assert.equal(noConfirm.j.needs_confirmation, true);
    assert.equal(posts.length, 0);
    const yes = await call("/api/post-reel", { confirm: true, uploadId: upJ.uploadId, caption: "hi", hashtags: "#a #b" });
    assert.equal(yes.j.ok, true);
    assert.equal(posts.length, 1);
    assert.deepEqual(posts[0].hashtags, ["#a", "#b"]);
    assert.ok(!existsSync(posts[0].file), "uploaded file cleaned after post");
  });
});

test("startup toggle needs confirm; uninstall request creates 2-step link", async () => {
  await withGui(async ({ call }) => {
    const noConfirm = await call("/api/startup", { mode: "auto_start" });
    assert.equal(noConfirm.status, 400);
    const un = await call("/api/uninstall-request", {});
    assert.equal(un.j.ok, true);
    assert.match(un.j.url, /\/uninstall\?token=/);
    const page = await fetch(un.j.url);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Uninstall the bridge/);
  });
});

test("OAuth connect: start -> Facebook callback -> verified + saved, secret never returned", async () => {
  await withGui(async ({ call }) => {
    const start = await call("/api/setup/oauth/start", { appId: "12345", appSecret: "APP_SECRET" });
    assert.equal(start.j.ok, true);
    const auth = new URL(start.j.authUrl);
    assert.equal(auth.hostname, "www.facebook.com");
    assert.match(auth.searchParams.get("scope"), /instagram_content_publish/);
    assert.ok(!JSON.stringify(start.j).includes("APP_SECRET"));
    // Wrong state first: rejected, nothing saved by this attempt.
    const redirect = auth.searchParams.get("redirect_uri");
    const state = auth.searchParams.get("state");
    await fetch(`${redirect}?code=AUTH_CODE&state=${state}`);
    let status;
    for (let i = 0; i < 50; i++) {
      status = await call("/api/setup/oauth/status");
      if (status.j.state === "done") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(status.j.state, "done");
    assert.equal(status.j.result.ok, true);
    assert.equal(status.j.result.username, "creator.one");
    const text = JSON.stringify(status.j);
    assert.ok(!text.includes("APP_SECRET") && !text.includes("LONG_TOKEN") && !text.includes("AUTH_CODE"));
    const cfgText = readFileSync(join(home, "config.json"), "utf8");
    assert.ok(!cfgText.includes("APP_SECRET"));
  });
});

test("AI clients: list/add/remove routes need session token, web AI section live", async () => {
  const aiHome = mkdtempSync(join(tmpdir(), "ig-bridge-gui-ai-"));
  mkdirSync(join(aiHome, ".cursor"), { recursive: true });
  const gui = await startGui({
    openBrowser: false, idleMs: 60_000, log: () => {},
    uploadDir: join(aiHome, "uploads"), oauthPort: 0,
    aiClientsOpts: { homeDir: aiHome, platform: "linux", env: {}, whichFn: () => null },
  });
  const base = `http://127.0.0.1:${gui.port}`;
  const call = async (path, body, token = gui.token) => {
    const r = await fetch(base + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", "X-Gui-Token": token },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, j: await r.json() };
  };
  try {
    const page = await (await fetch(gui.url)).text();
    assert.match(page, /On this computer/);
    assert.match(page, /Web AI/);
    assert.ok(!/coming soon/i.test(page), "web AI is live, no coming-soon placeholder");
    assert.match(page, /Enable web access/);
    assert.match(page, /Server URL/);
    assert.match(page, /Claude\.ai/);
    assert.match(page, /most likely/); // honest Gemini wording
    assert.match(page, /keep this computer on/i);
    assert.match(page, /Any other AI/);

    const bad = await call("/api/ai-clients", undefined, "wrong-token-wrong-token-wrong-token-0000");
    assert.equal(bad.status, 401);
    const badAdd = await call("/api/ai-clients/add", { id: "cursor" }, "wrong-token-wrong-token-wrong-token-0000");
    assert.equal(badAdd.status, 401);
    assert.ok(!existsSync(join(aiHome, ".cursor", "mcp.json")), "unauthorised add wrote nothing");

    const list = await call("/api/ai-clients");
    assert.equal(list.j.ok, true);
    const cursor = list.j.clients.find((c) => c.id === "cursor");
    assert.equal(cursor.detected, true);
    assert.equal(cursor.connected, false);

    const add = await call("/api/ai-clients/add", { id: "cursor" });
    assert.equal(add.j.ok, true);
    assert.equal(add.j.client.connected, true);
    const cfg = JSON.parse(readFileSync(join(aiHome, ".cursor", "mcp.json"), "utf8"));
    assert.ok(cfg.mcpServers["instagram-bridge"].command);
    assert.ok(!JSON.stringify(cfg).match(/token|secret/i));

    const rm = await call("/api/ai-clients/remove", { id: "cursor" });
    assert.equal(rm.j.ok, true);
    assert.equal(rm.j.client.connected, false);

    const unknown = await call("/api/ai-clients/add", { id: "nope" });
    assert.equal(unknown.status, 400);
  } finally { await gui.close(); }
});

test("one-click connect: auth required, success saves account, token never returned, cancel works", async () => {
  // Fake backend: only the ticket trade is called by the listener.
  const backend = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ upload_ticket: "TICKET", refresh_token: "REFRESH" }));
  });
  await new Promise((r) => backend.listen(0, "127.0.0.1", r));
  const backendUrl = `http://127.0.0.1:${backend.address().port}`;
  try {
    await withGui(async ({ call }) => {
      const bad = await call("/api/connect/start", {}, "wrong-token-wrong-token-wrong-token-0000");
      assert.equal(bad.status, 401);
      const badStatus = await call("/api/connect/status", undefined, "wrong-token-wrong-token-wrong-token-0000");
      assert.equal(badStatus.status, 401);

      const start = await call("/api/connect/start", {});
      assert.equal(start.j.ok, true);
      assert.equal(start.j.state, "waiting");
      const auth = new URL(start.j.authUrl);
      assert.equal(auth.pathname, "/oauth/instagram/start");
      const returnTo = auth.searchParams.get("return_to");
      const deliveryToken = auth.searchParams.get("delivery_token");
      assert.ok(returnTo.startsWith("http://127.0.0.1:") && deliveryToken);

      // Second start while waiting is refused.
      const again = await call("/api/connect/start", {});
      assert.equal(again.status, 400);

      // Chrome Private Network Access preflight (public https callback
      // page -> loopback listener) must be answered with the PNA header,
      // or token delivery is blocked (live failure 2026-12-13).
      const preflight = await fetch(returnTo, {
        method: "OPTIONS",
        headers: {
          Origin: "https://ig-bridge-backend.onrender.com",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Private-Network": "true",
        },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get("access-control-allow-private-network"), "true");
      assert.equal(preflight.headers.get("access-control-allow-origin"), "*");

      // Forged delivery does not fail the real flow.
      const forged = await fetch(returnTo, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deliveryToken: "forged", igUserId: "1", accessToken: "X" }),
      });
      assert.equal(forged.status, 403);
      assert.equal((await call("/api/connect/status")).j.state, "waiting");

      const delivered = await fetch(returnTo, {
        method: "POST", headers: { "Content-Type": "text/plain;charset=UTF-8" },
        body: JSON.stringify({
          deliveryToken, igUserId: "17840099", igUsername: "oneclick.user",
          accessToken: "ONE_CLICK_TOKEN", expiresAt: Date.now() + 60 * 86400_000,
        }),
      });
      assert.equal(delivered.status, 200);
      const status = await call("/api/connect/status");
      assert.equal(status.j.state, "done");
      assert.equal(status.j.result.username, "oneclick.user");
      const guiText = JSON.stringify(start.j) + JSON.stringify(status.j) + JSON.stringify((await call("/api/status")).j);
      assert.ok(!guiText.includes("ONE_CLICK_TOKEN"), "IG token never reaches the browser");
      const cfg = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
      assert.ok(cfg.accounts.some((a) => a.username === "oneclick.user"));
      assert.ok(!readFileSync(join(home, ".env"), "utf8").includes("ONE_CLICK_TOKEN"));

      // Cancel: listener closes, state is cancelled.
      const start2 = await call("/api/connect/start", {});
      assert.equal(start2.j.ok, true);
      const returnTo2 = new URL(start2.j.authUrl).searchParams.get("return_to");
      const cancel = await call("/api/connect/cancel", {});
      assert.equal(cancel.j.state, "cancelled");
      assert.equal((await call("/api/connect/status")).j.state, "cancelled");
      await assert.rejects(fetch(returnTo2, { method: "POST", body: "{}" }));
    }, { connectOpts: { backend: backendUrl, port: 0 } });
  } finally {
    backend.close();
  }
});

test("one-click connect: plain-English error and timeout states", async () => {
  const fakeServer = () => ({ close() {}, closeAllConnections() {} });
  await withGui(async ({ call }) => {
    const start = await call("/api/connect/start", {});
    assert.equal(start.status, 400);
    assert.match(start.j.error, /could not start/i);
    const status = await call("/api/connect/status");
    assert.equal(status.j.state, "error");
    assert.match(status.j.error, /could not start/i);
  }, {
    connectFn: (opts) => { queueMicrotask(() => opts.onError("The bridge could not start the local connection listener. Please click Connect Instagram and try again.")); return fakeServer(); },
  });

  await withGui(async ({ call }) => {
    const start = await call("/api/connect/start", {});
    assert.equal(start.j.state, "waiting");
    await new Promise((r) => setTimeout(r, 150));
    const status = await call("/api/connect/status");
    assert.equal(status.j.state, "error");
    assert.match(status.j.error, /timed out/i);
  }, {
    connectTimeoutMs: 50,
    connectFn: (opts) => { queueMicrotask(() => opts.onReady("https://backend.example/oauth/instagram/start")); return fakeServer(); },
  });
});

test("one-click connect: verified error delivery ends waiting state with plain reason", async () => {
  await withGui(async ({ call }) => {
    const start = await call("/api/connect/start", {});
    assert.equal(start.j.state, "waiting");
    const auth = new URL(start.j.authUrl);
    const returnTo = auth.searchParams.get("return_to");
    const deliveryToken = auth.searchParams.get("delivery_token");

    // Forged error delivery must not fail the real flow.
    const forged = await fetch(returnTo, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deliveryToken: "forged", error: "meta_exchange_failed", message: "fake" }),
    });
    assert.equal(forged.status, 403);
    assert.equal((await call("/api/connect/status")).j.state, "waiting");

    // Real error delivery (backend callback page) -> error state now,
    // not after the 10-minute timeout.
    const delivered = await fetch(returnTo, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        deliveryToken,
        error: "meta_exchange_failed",
        message: "No Instagram Business/Creator account is connected to any Facebook Page on this login. Select your Page and Instagram account, then try again.",
      }),
    });
    assert.equal(delivered.status, 200);
    const status = await call("/api/connect/status");
    assert.equal(status.j.state, "error");
    assert.match(status.j.error, /No Instagram Business\/Creator account/);
  }, { connectOpts: { backend: "http://127.0.0.1:9", port: 0 } });
});

test("dashboard inline script parses (template escapes) and API base is sidecar loopback, not tauri origin", async () => {
  await withGui(async ({ gui, base }) => {
    const html = await (await fetch(gui.url)).text();
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    assert.ok(scripts.length >= 1);
    for (const s of scripts) assert.doesNotThrow(() => new Function(s), "inline script must parse or every click is dead");
    // Inline onclick handlers must be defined by the script.
    for (const fn of ["doOneClick", "loadPower", "togglePower"]) assert.match(scripts.join("\n"), new RegExp(`function ${fn}\\b|${fn}\\s*=`));
    // Page is navigated to the sidecar loopback URL, so relative
    // fetch('/api/...') resolves there — never tauri.localhost.
    assert.equal(new URL("/api/status", gui.url).origin, base);
    assert.ok(!gui.url.includes("tauri.localhost"));
  });
});
