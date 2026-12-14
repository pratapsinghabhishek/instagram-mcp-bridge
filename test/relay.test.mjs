/**
 * relay.test.mjs — web-AI relay client + GUI section + headless mode.
 * Backend is stubbed (fetch seam / local HTTP server); no real network,
 * no real token. Run after `npm run build`: node --test test/relay.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const home = mkdtempSync(join(tmpdir(), "ig-bridge-relay-"));
process.env.BRIDGE_HOME = home;
process.env.BRIDGE_TOKEN_STORE = "off"; // plain-text fallback path, deterministic

const { RelayClient, relayBackoffMs, executeMcpRequest, sanitizeRelayHeaders, assertSafeBackendUrl } = await import("../dist/relay.js");
const { startGui } = await import("../dist/gui.js");

const BACKEND = "https://backend.example";
const bridgeRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

async function waitFor(fn, what = "condition", ms = 5000) {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/**
 * Stub backend fetch. `pollQueue` is an array of item-arrays; each poll
 * shifts one, otherwise waits briefly and returns no items (so tests can
 * push more items later). Records every call.
 */
function stubBackend({ pollQueue = [], clients = [], onPoll = null } = {}) {
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : {};
    calls.push({ path, body, headers: init.headers ?? {} });
    const reply = (json, status = 200) => ({
      ok: status < 400,
      status,
      text: async () => JSON.stringify(json),
    });
    const delay = (ms) =>
      new Promise((resolve, reject) => {
        const t = setTimeout(resolve, ms);
        init.signal?.addEventListener("abort", () => {
          clearTimeout(t);
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
    switch (path) {
      case "/relay/enroll":
        return reply({ ok: true, mcp_url: `${BACKEND}/u/${body.relay_id}/mcp` });
      case "/relay/poll": {
        if (onPoll) return onPoll(body, reply, delay);
        if (pollQueue.length) return reply({ items: pollQueue.shift() });
        await delay(25);
        return reply({ items: [] });
      }
      case "/relay/clients":
        return reply({ clients });
      default:
        return reply({ ok: true });
    }
  };
  return { calls, fetchFn, pollQueue };
}

function tempConfig(seed = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-relay-cfg-"));
  const configPath = join(dir, "config.json");
  writeFileSync(configPath, JSON.stringify(seed, null, 2));
  return configPath;
}

const mcpItem = (id, obj) => ({
  kind: "mcp",
  id,
  body: JSON.stringify(obj),
  headers: { "content-type": "application/json", authorization: "Bearer web-client-token" },
});

test("backoff: exponential, jittered, capped at 60s", () => {
  assert.equal(relayBackoffMs(0, () => 1), 1000);
  assert.equal(relayBackoffMs(1, () => 1), 2000);
  assert.equal(relayBackoffMs(2, () => 1), 4000);
  assert.equal(relayBackoffMs(0, () => 0), 500);
  for (let attempt = 0; attempt < 30; attempt++) {
    const v = relayBackoffMs(attempt, Math.random);
    assert.ok(v >= 500 && v <= 60_000, `attempt ${attempt} -> ${v}`);
  }
  assert.equal(relayBackoffMs(20, () => 1), 60_000);
});

test("enable enrolls, identity persisted, MCP initialize + tools/list roundtrip via poll/respond", async () => {
  const configPath = tempConfig({ startup_mode: "auto_start", accounts: [{ id: "a", username: "a", ig_user_id: "1", ig_access_token: "IG_SECRET" }] });
  const stub = stubBackend({
    pollQueue: [
      [mcpItem("req-1", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "Claude.ai", version: "1" } } })],
      [mcpItem("req-2", { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })],
    ],
  });
  const relay = new RelayClient({ backendUrl: BACKEND, configPath, fetchFn: stub.fetchFn, log: () => {} });
  try {
    const st = await relay.enable();
    assert.equal(st.enabled, true);
    assert.match(st.mcpUrl, /^https:\/\/backend\.example\/u\/[A-Za-z0-9_-]{22}\/mcp$/);

    const responds = await waitFor(
      () => stub.calls.filter((c) => c.path === "/relay/respond").length >= 2 && stub.calls.filter((c) => c.path === "/relay/respond"),
      "two MCP responds",
    );
    const enroll = stub.calls.find((c) => c.path === "/relay/enroll");
    assert.ok(enroll, "enrolled on enable");
    assert.equal(enroll.body.relay_id.length, 22); // 16 bytes base64url
    assert.equal(enroll.body.relay_secret.length, 43); // 32 bytes base64url
    const poll = stub.calls.find((c) => c.path === "/relay/poll");
    assert.equal(poll.headers.Authorization, `Bearer ${enroll.body.relay_secret}`);
    assert.equal(poll.body.relay_id, enroll.body.relay_id);

    const init = JSON.parse(responds[0].body.body);
    assert.equal(responds[0].body.id, "req-1");
    assert.equal(responds[0].body.status, 200);
    assert.equal(init.result.serverInfo.name, "instagram-posting-bridge");
    assert.match(init.result.instructions, /approval mode is currently "ask"/);
    assert.match(init.result.instructions, /user_approved:true/);
    assert.match(init.result.instructions, /not controlled by the bridge/);

    const tools = JSON.parse(responds[1].body.body).result.tools;
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    for (const read of ["list_posts", "get_post_insights", "get_account_insights", "list_accounts"]) {
      assert.equal(byName[read].annotations.readOnlyHint, true, `${read} is read-only`);
    }
    for (const write of ["post_reel", "post_feed_image", "post_story", "schedule_post", "update_post_settings", "set_startup_mode", "set_default_account", "request_uninstall"]) {
      assert.notEqual(byName[write].annotations.readOnlyHint, true, `${write} is not read-only`);
    }

    const status = relay.status();
    assert.equal(status.connected, true);
    assert.ok(status.lastPollAt);
    assert.equal(status.lastError, null);
    assert.ok(!JSON.stringify(status).includes(enroll.body.relay_secret), "secret never in status");

    const cfg = JSON.parse(readFileSync(configPath, "utf8"));
    assert.equal(cfg.relay.enabled, true);
    assert.equal(cfg.relay.relay_id, enroll.body.relay_id);
    assert.equal(cfg.startup_mode, "auto_start", "other config keys preserved");
    assert.equal(cfg.accounts[0].ig_access_token, "IG_SECRET", "accounts preserved");
    if (process.platform !== "win32") {
      assert.equal(statSync(configPath).mode & 0o777, 0o600, "config.json is owner-only");
    }
  } finally {
    relay.stop();
  }
});

test("approvals: held for GUI, approve/deny posted, expired pruned", async () => {
  const stub = stubBackend({
    pollQueue: [[
      { kind: "approval", id: "ap-1", client_name: "Claude.ai", scope: "instagram", code: "482913", expires_at: new Date(Date.now() + 300_000).toISOString() },
      { kind: "approval", id: "ap-old", client_name: "ChatGPT", scope: "", code: "000000", expires_at: new Date(Date.now() - 1000).toISOString() },
    ]],
  });
  const relay = new RelayClient({ backendUrl: BACKEND, configPath: tempConfig(), fetchFn: stub.fetchFn, log: () => {} });
  try {
    await relay.enable();
    const pending = await waitFor(() => relay.status().pendingApprovals.length === 1 && relay.status().pendingApprovals, "one pending approval");
    assert.equal(pending[0].client_name, "Claude.ai");
    assert.equal(pending[0].code, "482913");

    await relay.decideApproval("ap-1", "approve");
    const decision = stub.calls.find((c) => c.path === "/relay/approval");
    assert.equal(decision.body.id, "ap-1");
    assert.equal(decision.body.decision, "approve");
    assert.match(decision.headers.Authorization, /^Bearer /);
    assert.equal(relay.status().pendingApprovals.length, 0);

    stub.pollQueue.push([{ kind: "approval", id: "ap-2", client_name: "Gemini", scope: "", code: "111111", expires_at: Date.now() + 300_000 }]);
    await waitFor(() => relay.status().pendingApprovals.length === 1, "second approval");
    await relay.decideApproval("ap-2", "deny");
    assert.equal(stub.calls.filter((c) => c.path === "/relay/approval")[1].body.decision, "deny");

    await assert.rejects(relay.decideApproval("ap-2", "approve"), /no longer waiting/);
  } finally {
    relay.stop();
  }
});

test("poll failures back off, status shows error then recovers", async () => {
  let pollAttempts = 0;
  const sleeps = [];
  const stub = stubBackend({
    onPoll: async (_body, reply, delay) => {
      pollAttempts++;
      if (pollAttempts <= 2) throw new Error("network down");
      await delay(25);
      return reply({ items: [] });
    },
  });
  const relay = new RelayClient({
    backendUrl: BACKEND,
    configPath: tempConfig(),
    fetchFn: stub.fetchFn,
    log: () => {},
    sleepFn: async (ms) => { sleeps.push(ms); },
    randomFn: () => 1,
  });
  try {
    await relay.enable();
    await waitFor(() => relay.status().connected, "reconnected after failures");
    assert.deepEqual(sleeps.slice(0, 2), [1000, 2000]);
    assert.equal(relay.status().lastError, null);
    assert.ok(relay.status().lastPollAt);
  } finally {
    relay.stop();
  }
});

test("clients list + revoke; disable revokes server-side, re-enable reuses identity/URL", async () => {
  const stub = stubBackend({
    clients: [{ id: "client-1", client_name: "Claude.ai", scope: "instagram", created_at: "2026-12-13T00:00:00Z", last_used_at: null }],
  });
  const configPath = tempConfig();
  const relay = new RelayClient({ backendUrl: BACKEND, configPath, fetchFn: stub.fetchFn, log: () => {} });
  try {
    const on = await relay.enable();
    await waitFor(() => stub.calls.some((c) => c.path === "/relay/enroll"), "enroll");

    const clients = await relay.listClients(true);
    assert.equal(clients[0].client_name, "Claude.ai");
    await relay.revokeClient("client-1");
    const revoke = stub.calls.find((c) => c.path === "/relay/clients/revoke");
    assert.equal(revoke.body.client_record_id, "client-1");
    assert.match(revoke.headers.Authorization, /^Bearer /);

    const off = await relay.disable();
    assert.equal(off.enabled, false);
    assert.ok(stub.calls.some((c) => c.path === "/relay/disable"), "server-side disable called");
    let cfg = JSON.parse(readFileSync(configPath, "utf8"));
    assert.equal(cfg.relay.enabled, false);
    assert.ok(cfg.relay.relay_id, "identity kept after disable");

    const onAgain = await relay.enable();
    assert.equal(onAgain.mcpUrl, on.mcpUrl, "Server URL survives disable/enable");
    const enrolls = stub.calls.filter((c) => c.path === "/relay/enroll");
    await waitFor(() => stub.calls.filter((c) => c.path === "/relay/enroll").length >= 2, "re-enroll");
    assert.equal(enrolls[0].body.relay_id, stub.calls.filter((c) => c.path === "/relay/enroll")[1].body.relay_id);
    cfg = JSON.parse(readFileSync(configPath, "utf8"));
    assert.equal(cfg.relay.enabled, true);
  } finally {
    relay.stop();
  }
});

test("executeMcpRequest: notification 202, bad JSON 400", async () => {
  const notif = await executeMcpRequest(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
  assert.equal(notif.status, 202);
  const bad = await executeMcpRequest("{not json");
  assert.equal(bad.status, 400);
  assert.match(bad.body, /Parse error/);
});

test("GUI Web AI section, relay routes auth, secret never reaches browser, token-expiry reconnect", async () => {
  // Seed BRIDGE_HOME config: account expiring in ~3 days.
  const configPath = join(home, "config.json");
  writeFileSync(configPath, JSON.stringify({
    accounts: [{ id: "creator", username: "creator.one", ig_user_id: "17840001", ig_access_token: "IG_SECRET_TOKEN", token_expires_at: Date.now() + 3 * 86_400_000 }],
    default_account_id: "creator",
  }, null, 2));
  const stub = stubBackend({
    pollQueue: [[{ kind: "approval", id: "gui-ap-1", client_name: "Claude.ai", scope: "instagram", code: "731204", expires_at: new Date(Date.now() + 300_000).toISOString() }]],
    clients: [{ id: "gui-client-1", client_name: "Claude.ai", scope: "instagram", created_at: null, last_used_at: null }],
  });
  const gui = await startGui({
    openBrowser: false,
    idleMs: 60_000,
    log: () => {},
    uploadDir: join(home, "uploads"),
    oauthPort: 0,
    relayOpts: { backendUrl: BACKEND, configPath, fetchFn: stub.fetchFn, log: () => {} },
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
    const html = await (await fetch(gui.url)).text();
    assert.match(html, /Web AI/);
    assert.ok(!/coming soon/i.test(html));
    assert.match(html, /Enable web access/);
    assert.match(html, /Settings → Connectors → Add custom connector/);
    assert.match(html, /free plan includes 1 custom connector/i);
    assert.match(html, /Add custom MCP server/);
    assert.match(html, /may require a paid ChatGPT plan/);
    assert.match(html, /US only, 18\+, personal accounts, English/);
    assert.match(html, /most likely <b>not<\/b> appear/);
    assert.match(html, /keep this computer on and the bridge running/i);
    assert.match(html, /Auto-start at login/);
    assert.match(html, /Approval needed/);
    assert.match(html, /Connected web AIs/);
    assert.match(html, /Reconnect Instagram/);
    assert.match(html, /Instagram connection expires in/);
    assert.ok(!html.includes("IG_SECRET_TOKEN"));

    // Token-expiry data behind the warning + Reconnect button.
    const status = await call("/api/status");
    assert.equal(status.j.accounts[0].token_expires_soon, true);
    assert.ok(status.j.accounts[0].token_expires_in_days <= 3);

    // Relay routes need the session token.
    for (const [path, body] of [["/api/relay/status", undefined], ["/api/relay/enable", {}], ["/api/relay/disable", {}], ["/api/relay/approval", { id: "x", decision: "approve" }], ["/api/relay/clients/revoke", { client_record_id: "x" }]]) {
      const bad = await call(path, body, "wrong-token-wrong-token-wrong-token-0000");
      assert.equal(bad.status, 401, `${path} rejects wrong token`);
    }

    const enabled = await call("/api/relay/enable", {});
    assert.equal(enabled.j.ok, true);
    assert.match(enabled.j.mcpUrl, /\/u\/[A-Za-z0-9_-]{22}\/mcp$/);

    let relayStatus;
    for (let i = 0; i < 100; i++) {
      relayStatus = await call("/api/relay/status");
      if (relayStatus.j.connected && relayStatus.j.pendingApprovals.length === 1) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(relayStatus.j.connected, true);
    assert.equal(relayStatus.j.pendingApprovals[0].code, "731204");
    assert.equal(relayStatus.j.clients[0].client_name, "Claude.ai");

    const cfg = JSON.parse(readFileSync(configPath, "utf8"));
    const secret = cfg.relay.relay_secret;
    assert.ok(secret, "secret persisted (plain-text fallback in tests)");
    const browserText = html + JSON.stringify(enabled.j) + JSON.stringify(relayStatus.j) + JSON.stringify(status.j);
    assert.ok(!browserText.includes(secret), "relay secret never reaches the browser");
    assert.ok(!browserText.includes("IG_SECRET_TOKEN"), "IG token never reaches the browser");

    const approved = await call("/api/relay/approval", { id: "gui-ap-1", decision: "approve" });
    assert.equal(approved.j.ok, true);
    assert.equal(stub.calls.find((c) => c.path === "/relay/approval").body.decision, "approve");

    const revoked = await call("/api/relay/clients/revoke", { client_record_id: "gui-client-1" });
    assert.equal(revoked.j.ok, true);
    assert.equal(stub.calls.find((c) => c.path === "/relay/clients/revoke").body.client_record_id, "gui-client-1");

    const disabled = await call("/api/relay/disable", {});
    assert.equal(disabled.j.ok, true);
    assert.equal(disabled.j.enabled, false);
    assert.ok(stub.calls.some((c) => c.path === "/relay/disable"));
  } finally {
    await gui.close();
  }
});

function runBridge(args, env) {
  const child = spawn(process.execPath, [join(bridgeRoot, "dist", "index.js"), ...args], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { out += d; });
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  return { child, exited, output: () => out };
}

test("headless --relay: disabled prints clear message and exits 0", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-relay-off-"));
  const { exited, output } = runBridge(["--relay"], { BRIDGE_HOME: dir, BRIDGE_TOKEN_STORE: "off" });
  const { code } = await exited;
  assert.equal(code, 0);
  assert.match(output(), /Web AI access is OFF/);
});

test("headless --relay: enabled enrolls + polls, SIGTERM exits cleanly", async () => {
  const seen = [];
  const backend = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const parsed = body ? JSON.parse(body) : {};
      seen.push({ path: req.url, body: parsed, auth: req.headers.authorization });
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url === "/relay/enroll") {
        res.end(JSON.stringify({ ok: true, mcp_url: `http://127.0.0.1:${backend.address().port}/u/${parsed.relay_id}/mcp` }));
      } else if (req.url === "/relay/poll") {
        setTimeout(() => { if (!res.destroyed) res.end(JSON.stringify({ items: [] })); }, 150);
      } else {
        res.end(JSON.stringify({ ok: true }));
      }
    });
  });
  await new Promise((r) => backend.listen(0, "127.0.0.1", r));
  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-relay-on-"));
  writeFileSync(join(dir, "config.json"), JSON.stringify({
    relay: { relay_id: "headlesstestrelayid123", relay_secret: "s".repeat(43), enabled: true },
  }));
  const { child, exited, output } = runBridge(["--relay"], {
    BRIDGE_HOME: dir,
    BRIDGE_TOKEN_STORE: "off",
    BRIDGE_BACKEND_URL: `http://127.0.0.1:${backend.address().port}`,
  });
  try {
    await waitFor(() => seen.some((s) => s.path === "/relay/poll"), "headless poll");
    const enroll = seen.find((s) => s.path === "/relay/enroll");
    assert.equal(enroll.body.relay_id, "headlesstestrelayid123");
    assert.equal(seen.find((s) => s.path === "/relay/poll").auth, `Bearer ${"s".repeat(43)}`);
    assert.match(output(), /Web AI relay running\. Server URL: http:\/\/127\.0\.0\.1:\d+\/u\/headlesstestrelayid123\/mcp/);
    child.kill("SIGTERM");
    const { code } = await exited;
    assert.equal(code, 0);
  } finally {
    child.kill("SIGKILL");
    backend.close();
    backend.closeAllConnections?.();
  }
});

test("relay header allowlist + backend URL guard + oversized MCP item", async () => {
  // Only MCP framing headers survive; credentials/host/cookies and
  // CR/LF values are dropped before the local transport sees them.
  assert.deepEqual(
    sanitizeRelayHeaders({
      "Content-Type": "application/json",
      "MCP-Protocol-Version": "2025-06-18",
      Authorization: "Bearer <redacted>",
      Cookie: "session=abc",
      Host: "evil.example",
      "X-Forwarded-For": "1.2.3.4",
      "Mcp-Session-Id": "ok\r\nInjected: yes",
    }),
    { "content-type": "application/json", "mcp-protocol-version": "2025-06-18" },
  );
  // The relay secret must never go to a plain-http non-loopback backend.
  assert.throws(() => assertSafeBackendUrl("http://evil.example"), /non-https/);
  assert.throws(() => new RelayClient({ backendUrl: "http://evil.example", configPath: tempConfig(), log: () => {} }), /non-https/);
  assert.equal(assertSafeBackendUrl("http://127.0.0.1:3000/"), "http://127.0.0.1:3000");
  assert.equal(assertSafeBackendUrl("https://backend.example/"), "https://backend.example");

  // An oversized MCP item is answered 413, never executed.
  const big = { kind: "mcp", id: "big-1", body: "x".repeat(2 * 1024 * 1024 + 1), headers: {} };
  const stub = stubBackend({ pollQueue: [[big]] });
  const relay = new RelayClient({ backendUrl: BACKEND, configPath: tempConfig(), fetchFn: stub.fetchFn, log: () => {} });
  try {
    await relay.enable();
    await waitFor(() => stub.calls.some((c) => c.path === "/relay/respond"), "413 respond");
    const respond = stub.calls.find((c) => c.path === "/relay/respond");
    assert.equal(respond.body.status, 413);
    assert.equal(respond.body.id, "big-1");
  } finally {
    relay.stop();
  }
});
