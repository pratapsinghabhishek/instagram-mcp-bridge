/**
 * relay-integration.test.mjs — END-TO-END web-AI relay integration test.
 *
 * Unlike relay.test.mjs (stubbed backend) and backend/test/relay.test.js
 * (simulated bridge), this boots BOTH real halves together:
 *
 *   real backend server (backend/src/server.js createApp + temp SQLite)
 *     on an ephemeral 127.0.0.1 port, PUBLIC_BASE_URL=http://127.0.0.1:<port>
 *   real bridge GUI (dist/gui.js) with a temp BRIDGE_CONFIG_DIR, web
 *     access enabled through the GUI API with its session token
 *   a simulated web-AI client doing the full OAuth 2.1 dance over HTTP:
 *     unauth MCP 401 -> PRM/AS discovery -> DCR -> PKCE authorize ->
 *     waiting page -> approval in the GUI API -> approve -> status poll
 *     -> code -> token -> MCP initialize/tools/list/list_accounts through
 *     the relay -> refresh rotation -> revoke in the GUI -> MCP 401,
 *     then bridge offline (GUI closed, polling stopped) -> fast 503.
 *
 * No network beyond localhost: the backend's outbound fetch is stubbed
 * to throw, the redirect_uri is never fetched, IG_DRY_RUN=true and the
 * only account is a fake one with a fake token (asserted never to leak
 * into GUI responses, MCP results, or the backend). No real tokens.
 *
 * Run after `npm run build`:  node --test test/relay-integration.test.mjs
 * Skips gracefully if loopback ports are unavailable or dist/ is missing.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const bridgeRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_IG_TOKEN = "FAKE_DRY_RUN_TOKEN_NOT_REAL";
const REDIRECT_URI = "https://client.example.com/oauth/callback"; // never fetched
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, what, ms = 10_000) {
  const start = Date.now();
  let last;
  for (;;) {
    last = await fn();
    if (last) return last;
    if (Date.now() - start > ms) throw new Error(`Timed out waiting for ${what}`);
    await sleep(50);
  }
}

test("end-to-end: backend + GUI relay + web-AI OAuth/MCP, revoke, offline 503", { timeout: 55_000 }, async (t) => {
  if (!existsSync(join(bridgeRoot, "dist", "gui.js"))) {
    t.skip("dist/gui.js missing — run `npm run build` first");
    return;
  }

  const tmpRoot = mkdtempSync(join(tmpdir(), "ig-bridge-e2e-"));
  const configDir = join(tmpRoot, "bridge-config");
  const dbPath = join(tmpRoot, "backend.db");

  // Env must be set BEFORE importing either half: backend server.js and
  // bridge config.ts snapshot env at import. PUBLIC_BASE_URL gets a
  // placeholder now (so a developer backend/.env cannot inject a real
  // production URL) and the exact ephemeral URL once we are listening —
  // the relay reads it per-request (server.js baseUrlFor).
  const savedEnv = {};
  const setEnv = (k, v) => {
    if (!(k in savedEnv)) savedEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  };
  setEnv("PUBLIC_BASE_URL", "http://127.0.0.1");
  setEnv("BACKEND_PUBLIC_URL", "http://127.0.0.1");
  setEnv("DATABASE_URL", ""); // force local SQLite, never a hosted DB
  setEnv("BRIDGE_CONFIG_DIR", configDir);
  setEnv("BRIDGE_HOME", undefined);
  setEnv("BRIDGE_TOKEN_STORE", "off"); // deterministic plain-text fallback
  setEnv("IG_DRY_RUN", "true");
  setEnv("IG_USER_ID", undefined);
  setEnv("IG_ACCESS_TOKEN", undefined);
  setEnv("HOME", tmpRoot); // autostart status reads stay inside the sandbox

  let backendServer = null;
  let relayHandler = null;
  let db = null;
  let gui = null;
  let guiClosed = false;
  t.after(async () => {
    if (gui && !guiClosed) await gui.close().catch(() => {});
    relayHandler?.close();
    backendServer?.closeAllConnections?.();
    await new Promise((r) => (backendServer ? backendServer.close(r) : r()));
    try { db?.close(); } catch { /* already closed */ }
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  // --- 1. Real backend on an ephemeral localhost port, temp SQLite ---
  const { createApp } = await import("../backend/src/server.js");
  const { openDb } = await import("../backend/src/db.js");
  db = openDb(dbPath);
  const backendLogs = [];
  const app = createApp({
    db,
    storage: { init: async () => {} },
    // Any outbound call (Meta, CIMD) is a test failure, not a network call.
    fetchFn: async (url) => { throw new Error(`unexpected outbound fetch in e2e test: ${url}`); },
    logger: (level, msg, meta) => backendLogs.push(`${level} ${msg} ${JSON.stringify(meta ?? {})}`),
    relayOptions: {
      pollTimeoutMs: 500, // bridge re-polls often; keeps the test snappy
      approvalPollHoldMs: 100,
      mcpTimeoutMs: 10_000,
      offlineMs: 1_200, // > poll cycle, short enough to test offline fast
    },
  });
  relayHandler = app.relay;
  backendServer = createServer(app.handler);
  try {
    await new Promise((resolve, reject) => {
      backendServer.once("error", reject);
      backendServer.listen(0, "127.0.0.1", resolve);
    });
  } catch (err) {
    if (["EACCES", "EPERM", "EADDRNOTAVAIL", "EADDRINUSE"].includes(err.code)) {
      t.skip(`loopback port unavailable (${err.code})`);
      return;
    }
    throw err;
  }
  const backendBase = `http://127.0.0.1:${backendServer.address().port}`;
  setEnv("PUBLIC_BASE_URL", backendBase);
  setEnv("BACKEND_PUBLIC_URL", backendBase);
  setEnv("BRIDGE_BACKEND_URL", backendBase);

  // Seed the bridge config with one fake account (dry-run; the fake token
  // must never reach the GUI browser, the web AI, or the backend).
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "config.json"), JSON.stringify({
    accounts: [{
      id: "dry", username: "dry.user", ig_user_id: "17840000000000000",
      ig_access_token: FAKE_IG_TOKEN, token_expires_at: Date.now() + 30 * 86_400_000,
    }],
    default_account_id: "dry",
    startup_mode: "on_demand",
  }, null, 2));

  // --- 2. Real bridge GUI; enable web access via the GUI API ---
  let startGui;
  try {
    ({ startGui } = await import("../dist/gui.js"));
    gui = await startGui({ openBrowser: false, idleMs: 60_000, log: () => {}, oauthPort: 0, uploadDir: join(tmpRoot, "uploads") });
  } catch (err) {
    if (["EACCES", "EPERM", "EADDRNOTAVAIL", "EADDRINUSE"].includes(err.code)) {
      t.skip(`loopback port unavailable for GUI (${err.code})`);
      return;
    }
    throw err;
  }
  const guiBase = `http://127.0.0.1:${gui.port}`;
  const guiTexts = []; // everything the browser would see, for leak checks
  const guiCall = async (path, body, token = gui.token) => {
    const r = await fetch(guiBase + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", "X-Gui-Token": token },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await r.text();
    guiTexts.push(text);
    return { status: r.status, j: JSON.parse(text) };
  };

  // GUI API really is session-token gated.
  assert.equal((await guiCall("/api/relay/status", undefined, "wrong-token-wrong-token-wrong-token-0000")).status, 401);
  assert.equal((await guiCall("/api/relay/enable", {}, "wrong-token-wrong-token-wrong-token-0000")).status, 401);

  const enabled = await guiCall("/api/relay/enable", {});
  assert.equal(enabled.status, 200, JSON.stringify(enabled.j));
  assert.equal(enabled.j.ok, true);
  assert.equal(enabled.j.enabled, true);
  // Server URL shape: <backend>/u/<22-char relay_id>/mcp
  const urlMatch = enabled.j.mcpUrl?.match(new RegExp(`^${backendBase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/u/([A-Za-z0-9_-]{22})/mcp$`));
  assert.ok(urlMatch, `Server URL shape: ${enabled.j.mcpUrl}`);
  const relayId = urlMatch[1];
  const mcpUrl = enabled.j.mcpUrl;
  const issuer = `${backendBase}/u/${relayId}`;

  // Enroll + poll loop actually reach the backend (connected, no error).
  const connected = await waitFor(async () => {
    const s = await guiCall("/api/relay/status");
    return s.j.connected && s.j.lastPollAt ? s.j : null;
  }, "relay connected after enroll");
  assert.equal(connected.mcpUrl, mcpUrl);
  assert.equal(connected.lastError, null);
  assert.deepEqual(connected.pendingApprovals, []);

  // Identity persisted in the temp config dir; account preserved.
  const cfg = JSON.parse(readFileSync(join(configDir, "config.json"), "utf8"));
  assert.equal(cfg.relay.enabled, true);
  assert.equal(cfg.relay.relay_id, relayId);
  assert.ok(cfg.relay.relay_secret?.length >= 40, "relay secret persisted (token store off)");
  assert.equal(cfg.accounts[0].username, "dry.user");
  const relaySecret = cfg.relay.relay_secret;

  // --- 3. Simulated web-AI client ---
  const mcpCall = async (accessToken, rpc) => {
    const started = Date.now();
    const r = await fetch(mcpUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-03-26",
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
      },
      body: JSON.stringify(rpc),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await r.text();
    let j = null;
    try { j = JSON.parse(text); } catch { /* asserted by caller */ }
    return { status: r.status, headers: r.headers, j, text, elapsedMs: Date.now() - started };
  };

  // Unauthenticated MCP -> 401 + resource_metadata discovery pointer.
  const unauth = await mcpCall(null, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  assert.equal(unauth.status, 401);
  const www = unauth.headers.get("www-authenticate") ?? "";
  const prmUrl = www.match(/resource_metadata="([^"]+)"/)?.[1];
  assert.equal(prmUrl, `${issuer}/.well-known/oauth-protected-resource`);
  assert.match(www, /scope="mcp"/);

  // Protected Resource Metadata (via the advertised URL + path-suffixed shape).
  const prm = await (await fetch(prmUrl)).json();
  assert.equal(prm.resource, mcpUrl);
  assert.deepEqual(prm.authorization_servers, [issuer]);
  assert.deepEqual(prm.scopes_supported, ["mcp", "offline_access"]);
  const prm2 = await (await fetch(`${backendBase}/.well-known/oauth-protected-resource/u/${relayId}/mcp`)).json();
  assert.deepEqual(prm2, prm);

  // Authorization Server Metadata from the advertised issuer.
  const as = await (await fetch(`${prm.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json();
  assert.equal(as.issuer, issuer);
  assert.equal(as.authorization_endpoint, `${issuer}/oauth/authorize`);
  assert.equal(as.token_endpoint, `${issuer}/oauth/token`);
  assert.equal(as.registration_endpoint, `${issuer}/oauth/register`);
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(as.grant_types_supported, ["authorization_code", "refresh_token"]);

  // Dynamic Client Registration (public client, PKCE).
  async function registerClient() {
    const regRes = await fetch(as.registration_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "E2E Test AI",
        redirect_uris: [REDIRECT_URI],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        application_type: "web",
        scope: "mcp offline_access",
      }),
    });
    const reg = await regRes.json();
    assert.equal(regRes.status, 201, JSON.stringify(reg));
    assert.ok(reg.client_id);
    assert.equal(reg.client_secret, undefined);
    return reg;
  }
  const reg = await registerClient();

  /** Full authorize -> GUI approval -> code -> token dance. */
  async function connectViaGui(reg) {
    const verifier = randomBytes(48).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const authUrl = new URL(as.authorization_endpoint);
    authUrl.search = new URLSearchParams({
      response_type: "code",
      client_id: reg.client_id,
      redirect_uri: REDIRECT_URI,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "e2e-state",
      scope: "mcp offline_access",
      resource: mcpUrl,
    }).toString();

    const pageRes = await fetch(authUrl);
    const page = await pageRes.text();
    assert.equal(pageRes.status, 200, page);
    assert.match(page, /Approve this connection in the Instagram Bridge app on your PC/);
    assert.match(page, /E2E Test AI/);
    const requestId = page.match(/request_id=([A-Za-z0-9_-]+)/)?.[1];
    const shownCode = page.match(/class="code">([A-Z2-9-]+)</)?.[1];
    assert.ok(requestId && shownCode, "waiting page carries request_id + approval code");

    const statusUrl = `${issuer}/oauth/authorize/status?request_id=${requestId}`;
    assert.equal((await (await fetch(statusUrl)).json()).status, "pending");

    // The approval surfaces in the GUI API with the same code the
    // browser page shows — that match is what the user verifies.
    const approval = await waitFor(async () => {
      const s = await guiCall("/api/relay/status");
      return s.j.pendingApprovals.find((a) => a.code === shownCode) ?? null;
    }, "approval to appear in GUI API");
    assert.equal(approval.client_name, "E2E Test AI");
    assert.equal(approval.scope, "mcp offline_access");
    assert.ok(approval.expires_at);

    const decided = await guiCall("/api/relay/approval", { id: approval.id, decision: "approve" });
    assert.equal(decided.status, 200, JSON.stringify(decided.j));
    assert.equal(decided.j.ok, true);
    assert.ok(!decided.j.pendingApprovals.some((a) => a.id === approval.id), "approval cleared after approve");

    const status = await (await fetch(statusUrl)).json();
    assert.equal(status.status, "approved");
    const redirect = new URL(status.redirect_to);
    assert.equal(`${redirect.origin}${redirect.pathname}`, REDIRECT_URI);
    assert.equal(redirect.searchParams.get("state"), "e2e-state");
    assert.equal(redirect.searchParams.get("iss"), issuer);
    const code = redirect.searchParams.get("code");
    assert.ok(code);

    const tokenRes = await fetch(as.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: REDIRECT_URI,
        client_id: reg.client_id,
        resource: mcpUrl,
      }).toString(),
    });
    const tokens = await tokenRes.json();
    assert.equal(tokenRes.status, 200, JSON.stringify(tokens));
    assert.equal(tokens.token_type, "Bearer");
    assert.equal(tokens.scope, "mcp offline_access");
    assert.ok(tokens.access_token && tokens.refresh_token);
    assert.ok(tokens.expires_in > 0);
    return tokens;
  }

  const tokens = await connectViaGui(reg);

  // MCP initialize through the relay: real bridge serverInfo + instructions.
  const init = await mcpCall(tokens.access_token, {
    jsonrpc: "2.0", id: 2, method: "initialize",
    params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "E2E Test AI", version: "1" } },
  });
  assert.equal(init.status, 200, init.text);
  assert.equal(init.j.id, 2);
  assert.equal(init.j.result.serverInfo.name, "instagram-posting-bridge");
  assert.match(init.j.result.instructions, /approval mode is currently "ask"/);
  assert.match(init.j.result.instructions, /user_approved:true/);
  assert.match(init.j.result.instructions, /not controlled by the bridge/);
  assert.match(init.j.result.instructions, /Read tools/);

  // tools/list through the relay: annotations on every tool.
  const list = await mcpCall(tokens.access_token, { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
  assert.equal(list.status, 200, list.text);
  const tools = list.j.result.tools;
  assert.ok(tools.length >= 12, `expected >=12 tools, got ${tools.length}`);
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  for (const tool of tools) assert.ok(tool.annotations, `${tool.name} has annotations`);
  for (const read of ["list_posts", "get_post_insights", "get_account_insights", "list_accounts"]) {
    assert.equal(byName[read]?.annotations.readOnlyHint, true, `${read} read-only`);
  }
  for (const write of ["post_reel", "post_feed_image", "post_story", "schedule_post", "update_post_settings", "set_startup_mode", "set_default_account", "request_uninstall"]) {
    assert.equal(byName[write]?.annotations.readOnlyHint, false, `${write} not read-only`);
  }

  // A read tool call through the relay (dry: local config only).
  const accounts = await mcpCall(tokens.access_token, {
    jsonrpc: "2.0", id: 4, method: "tools/call",
    params: { name: "list_accounts", arguments: {} },
  });
  assert.equal(accounts.status, 200, accounts.text);
  const accountsResult = JSON.parse(accounts.j.result.content[0].text);
  assert.equal(accountsResult.ok, true);
  assert.equal(accountsResult.count, 1);
  assert.equal(accountsResult.accounts[0].username, "dry.user");
  assert.equal(accountsResult.accounts[0].is_default, true);
  assert.ok(!accounts.text.includes(FAKE_IG_TOKEN), "IG token never reaches the web AI");

  // Refresh rotation: new pair, and the new access token works.
  const refreshRes = await fetch(as.token_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: reg.client_id,
      resource: mcpUrl,
    }).toString(),
  });
  const rotated = await refreshRes.json();
  assert.equal(refreshRes.status, 200, JSON.stringify(rotated));
  assert.notEqual(rotated.access_token, tokens.access_token);
  assert.notEqual(rotated.refresh_token, tokens.refresh_token);
  const afterRefresh = await mcpCall(rotated.access_token, { jsonrpc: "2.0", id: 5, method: "tools/list", params: {} });
  assert.equal(afterRefresh.status, 200, afterRefresh.text);

  // Revoke the client via the GUI API; its token dies immediately.
  const client = await waitFor(async () => {
    const s = await guiCall("/api/relay/status");
    return s.j.clients.find((c) => c.client_name === "E2E Test AI") ?? null;
  }, "connected client to appear in GUI API");
  const revoked = await guiCall("/api/relay/clients/revoke", { client_record_id: client.id });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.j));
  assert.equal(revoked.j.ok, true);
  assert.deepEqual(revoked.j.clients, []);

  const afterRevoke = await mcpCall(rotated.access_token, { jsonrpc: "2.0", id: 6, method: "tools/list", params: {} });
  assert.equal(afterRevoke.status, 401);
  assert.match(afterRevoke.headers.get("www-authenticate") ?? "", /resource_metadata=/);

  // --- 4. Bridge offline: reconnect, then stop the relay ---
  // (Revoke deletes tokens/codes but KEEPS the client registration, so
  // the same client_id reconnects through a fresh approval with no
  // re-registration — no "Unknown client" dead end. Closing the GUI
  // then stops polling without revoking: the token stays valid
  // server-side, which is exactly the "PC off / app closed" case.)
  const tokens2 = await connectViaGui(reg);
  const online = await mcpCall(tokens2.access_token, { jsonrpc: "2.0", id: 7, method: "tools/list", params: {} });
  assert.equal(online.status, 200, online.text);

  await gui.close();
  guiClosed = true;
  // Wait past the backend's offline window (plus one poll cycle, in case
  // a poll was still held when the GUI closed).
  await sleep(1_200 + 700);
  const offline = await mcpCall(tokens2.access_token, { jsonrpc: "2.0", id: 8, method: "tools/list", params: {} });
  assert.equal(offline.status, 503, offline.text);
  assert.equal(offline.j.id, 8);
  assert.match(offline.j.error.message, /bridge offline, open the app on your PC/);
  assert.ok(offline.elapsedMs < 2_000, `offline 503 must be fast, took ${offline.elapsedMs}ms`);

  // Leak checks across the whole run: relay secret + IG token never
  // reached the GUI browser or the backend logs.
  const browserText = guiTexts.join("\n");
  assert.ok(!browserText.includes(relaySecret), "relay secret never reaches the browser");
  assert.ok(!browserText.includes(FAKE_IG_TOKEN), "IG token never reaches the browser");
  const logText = backendLogs.join("\n");
  assert.ok(!logText.includes(relaySecret), "relay secret never in backend logs");
  assert.ok(!logText.includes(FAKE_IG_TOKEN), "IG token never in backend logs");
  assert.ok(!logText.includes(tokens.access_token) && !logText.includes(tokens2.access_token), "access tokens never in backend logs");
});
