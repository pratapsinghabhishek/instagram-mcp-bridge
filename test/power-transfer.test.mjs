/**
 * power-transfer.test.mjs — master power switch, GUI-approved
 * transfer_access, default-account GUI route, desktop/print-url.
 * Fake backend + fake post; no real token, no real Instagram call.
 * Run after `npm run build`: node --test test/power-transfer.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const home = mkdtempSync(join(tmpdir(), "ig-bridge-power-"));
const aiHome = mkdtempSync(join(tmpdir(), "ig-bridge-power-ai-"));
mkdirSync(join(aiHome, ".cursor"), { recursive: true });
mkdirSync(join(aiHome, ".codeium", "windsurf"), { recursive: true });
mkdirSync(join(aiHome, ".codex"), { recursive: true });

const configPath = join(home, "config.json");
const IG_TOKEN = "IG_SECRET_TOKEN_XYZ";
writeFileSync(configPath, JSON.stringify({
  accounts: [
    { id: "creator", username: "creator.one", ig_user_id: "17840001", ig_access_token: IG_TOKEN },
    { id: "second", username: "second.user", ig_user_id: "17840002", ig_access_token: "IG_SECOND_TOKEN_XYZ" },
  ],
  default_account_id: "creator",
  startup_mode: "on_demand",
}, null, 2));
process.env.BRIDGE_HOME = home;
process.env.BRIDGE_TOKEN_STORE = "off";
process.env.WAKE_SECRET = "test-wake-secret";

const { isBridgeEnabled, setBridgeEnabled, bridgePowerStatus } = await import("../dist/power.js");
const { createTransferRequest, getPendingTransfer, approveTransfer } = await import("../dist/transfer.js");
const { registerTools } = await import("../dist/tools.js");
const { RelayClient } = await import("../dist/relay.js");
const { startGui } = await import("../dist/gui.js");
const { startWakeHelper } = await import("../dist/wake.js");

const bridgeRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const readCfg = () => JSON.parse(readFileSync(configPath, "utf8"));
const payload = (r) => JSON.parse(r.content[0].text);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, what = "condition", ms = 5000) {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error(`Timed out waiting for ${what}`);
    await sleep(20);
  }
}

// Capture MCP tool handlers without a real server (wrapper included).
const tools = new Map();
registerTools(
  { tool: (name, description, schema, annotations, handler) => tools.set(name, { description, schema, annotations, handler }) },
  { poke: () => {} },
);

// Stub relay backend.
const relayCalls = [];
const relayFetch = async (url, init = {}) => {
  const path = new URL(url).pathname;
  const body = init.body ? JSON.parse(init.body) : {};
  relayCalls.push({ path, body });
  const reply = (json) => ({ ok: true, status: 200, text: async () => JSON.stringify(json) });
  if (path === "/relay/enroll") return reply({ ok: true, mcp_url: `https://backend.example/u/${body.relay_id}/mcp` });
  if (path === "/relay/poll") {
    await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, 25);
      init.signal?.addEventListener("abort", () => { clearTimeout(t); reject(new Error("aborted")); });
    });
    return reply({ items: [] });
  }
  if (path === "/relay/clients") return reply({ clients: [] });
  return reply({ ok: true });
};
const relay = new RelayClient({
  backendUrl: "https://backend.example", configPath, fetchFn: relayFetch, log: () => {}, powerPollMs: 30,
});
const pollCount = () => relayCalls.filter((c) => c.path === "/relay/poll").length;

async function withGui(fn, extra = {}) {
  const posts = [];
  const gui = await startGui({
    openBrowser: false,
    idleMs: 60_000,
    log: () => {},
    uploadDir: join(home, "uploads"),
    oauthPort: 0,
    configPath,
    relayClient: relay,
    aiClientsOpts: { homeDir: aiHome, platform: "linux", env: {}, whichFn: () => null },
    postReelFn: async (args) => { posts.push(args); return { ok: true, media_id: "123" }; },
    listPostsFn: async () => ({ ok: true, data: [] }),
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

test("power: default ON for back-compat, atomic set preserves every other key, fresh read", () => {
  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-power-unit-"));
  const p = join(dir, "config.json");
  assert.equal(isBridgeEnabled(p), true, "missing file = ON");
  writeFileSync(p, JSON.stringify({ accounts: [{ id: "a" }], relay: { enabled: true }, startup_mode: "auto_start" }));
  assert.equal(isBridgeEnabled(p), true, "missing flag = ON");
  setBridgeEnabled(false, p);
  assert.equal(isBridgeEnabled(p), false);
  let cfg = JSON.parse(readFileSync(p, "utf8"));
  assert.equal(cfg.bridge_enabled, false);
  assert.deepEqual(cfg.accounts, [{ id: "a" }]);
  assert.deepEqual(cfg.relay, { enabled: true });
  assert.equal(cfg.startup_mode, "auto_start");
  setBridgeEnabled(true, p);
  assert.equal(isBridgeEnabled(p), true);
  // Corrupt config: decision fails open to the default, writer refuses to clobber.
  writeFileSync(p, "{not json");
  assert.equal(isBridgeEnabled(p), true);
  assert.throws(() => setBridgeEnabled(false, p), /could not be read/);
  assert.equal(readFileSync(p, "utf8"), "{not json", "corrupt config untouched");
  const st = bridgePowerStatus(configPath);
  assert.match(st.note, /already scheduled with Meta/);
});

test("tool gating: OFF blocks everything except list_accounts + bridge_status", async () => {
  setBridgeEnabled(false, configPath);
  try {
    const blocked = payload(await tools.get("post_reel").handler({ file: "x.mp4", caption: "", hashtags: [] }));
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /Bridge is OFF/);
    assert.match(blocked.error, /open the Instagram Posting MCP Bridge app and turn it on/i);
    for (const name of ["list_posts", "schedule_post", "set_default_account", "transfer_access", "request_uninstall"]) {
      const r = payload(await tools.get(name).handler({ target: "cursor", account: "second", confirm: true }));
      assert.equal(r.ok, false, `${name} blocked while OFF`);
      assert.match(r.error, /Bridge is OFF/);
    }
    const accounts = payload(await tools.get("list_accounts").handler({}));
    assert.equal(accounts.ok, true, "list_accounts allowed while OFF");
    assert.equal(accounts.bridge_enabled, false);
    assert.equal(accounts.count, 2);
    assert.ok(!JSON.stringify(accounts).includes(IG_TOKEN));
    const status = payload(await tools.get("bridge_status").handler({}));
    assert.equal(status.ok, true, "bridge_status allowed while OFF");
    assert.equal(status.bridge_enabled, false);
    assert.match(status.note, /already scheduled with Meta/);
    assert.match(status.instruction_for_ai, /turn it on/i);
    assert.equal(getPendingTransfer({ configPath }), null, "blocked transfer created nothing");
  } finally {
    setBridgeEnabled(true, configPath);
  }
  const status = payload(await tools.get("bridge_status").handler({}));
  assert.equal(status.bridge_enabled, true);
  assert.equal(tools.get("bridge_status").annotations.readOnlyHint, true);
  assert.notEqual(tools.get("transfer_access").annotations.readOnlyHint, true);
});

test("transfer local: tool never executes (even confirm=true); GUI approve executes; GUI tick decides revoke", async () => {
  setBridgeEnabled(true, configPath);
  await withGui(async ({ call }) => {
    // Another local AI already connected, to prove unticked = kept.
    const addWindsurf = await call("/api/ai-clients/add", { id: "windsurf" });
    assert.equal(addWindsurf.j.ok, true);

    const asked = payload(await tools.get("transfer_access").handler({ target: "cursor", revoke_old: true, confirm: true }));
    assert.equal(asked.ok, true);
    assert.equal(asked.executed, false);
    assert.equal(asked.transferred, false);
    assert.equal(asked.needs_gui_approval, true);
    assert.equal(asked.pending_transfer.target, "cursor");
    assert.match(asked.instruction_for_ai, /click Approve/);
    assert.ok(!existsSync(join(aiHome, ".cursor", "mcp.json")), "tool call alone wrote no client config");
    assert.ok(!JSON.stringify(asked).includes(IG_TOKEN));

    const pending = await call("/api/transfer/pending");
    assert.equal(pending.j.pending.target, "cursor");
    assert.equal(pending.j.pending.revoke_old_requested, true);
    const badTok = await call("/api/transfer/pending", undefined, "wrong-token-wrong-token-wrong-token-0000");
    assert.equal(badTok.status, 401);

    // Approve WITHOUT the GUI tick: AI asked revoke_old=true, but old access stays.
    const approved = await call("/api/transfer/approve", { id: pending.j.pending.id });
    assert.equal(approved.j.ok, true);
    assert.equal(approved.j.revoke_old_applied, false);
    assert.deepEqual(approved.j.revoked, []);
    assert.match(approved.j.prompt, /Instagram Bridge access has been transferred to you \(Cursor\)/);
    assert.match(approved.j.prompt, /only call the posting tool after I explicitly approve/);
    assert.ok(!approved.j.prompt.includes(IG_TOKEN), "prompt carries no IG token");
    const cursorCfg = JSON.parse(readFileSync(join(aiHome, ".cursor", "mcp.json"), "utf8"));
    assert.ok(cursorCfg.mcpServers["instagram-bridge"].command, "cursor entry written on GUI approve");
    const clients = await call("/api/ai-clients");
    assert.equal(clients.j.clients.find((c) => c.id === "windsurf").connected, true, "unticked: windsurf kept");
    assert.equal((await call("/api/transfer/pending")).j.pending, null, "pending cleared after approve");
    const audit = readCfg().transfer_audit;
    assert.ok(audit.some((a) => a.target === "cursor" && a.result === "requested"));
    assert.ok(audit.some((a) => a.target === "cursor" && a.result === "approved" && a.revoke_old === false));
    assert.ok(!JSON.stringify(audit).includes(IG_TOKEN), "audit has no tokens");

    // Second transfer WITH the GUI tick: other local clients removed.
    createTransferRequest({ target: "codex", revoke_old: false }, { configPath });
    const pending2 = await call("/api/transfer/pending");
    const approved2 = await call("/api/transfer/approve", { id: pending2.j.pending.id, revoke_old: true });
    assert.equal(approved2.j.ok, true);
    assert.equal(approved2.j.revoke_old_applied, true);
    assert.ok(approved2.j.revoked.includes("Cursor") && approved2.j.revoked.includes("Windsurf"));
    const clients2 = await call("/api/ai-clients");
    assert.equal(clients2.j.clients.find((c) => c.id === "codex").connected, true);
    assert.equal(clients2.j.clients.find((c) => c.id === "cursor").connected, false);
    assert.equal(clients2.j.clients.find((c) => c.id === "windsurf").connected, false);
  });
});

test("transfer deny + expiry: nothing executes, audit records both", async () => {
  setBridgeEnabled(true, configPath);
  await withGui(async ({ call }) => {
    createTransferRequest({ target: "vscode" }, { configPath });
    const pending = await call("/api/transfer/pending");
    assert.equal(pending.j.pending.target, "vscode");
    const denied = await call("/api/transfer/deny", { id: pending.j.pending.id });
    assert.equal(denied.j.ok, true);
    assert.equal((await call("/api/transfer/pending")).j.pending, null);
    assert.ok(!existsSync(join(aiHome, ".copilot", "mcp-config.json")), "deny wrote nothing");
    assert.ok(readCfg().transfer_audit.some((a) => a.target === "vscode" && a.result === "denied"));
    const approveNothing = await call("/api/transfer/approve", {});
    assert.equal(approveNothing.status, 400);

    // Expired request (created 11 minutes ago): invisible + unapprovable.
    createTransferRequest({ target: "cursor" }, { configPath, nowFn: () => Date.now() - 11 * 60_000 });
    assert.equal(getPendingTransfer({ configPath }), null);
    assert.equal((await call("/api/transfer/pending")).j.pending, null);
    assert.equal((await call("/api/transfer/approve", {})).status, 400);
    assert.ok(readCfg().transfer_audit.some((a) => a.target === "cursor" && a.result === "expired"));
  });
});

test("transfer web: approve enables relay, returns Server URL + step prompt, no secrets; ai-prompt route", async () => {
  setBridgeEnabled(true, configPath);
  await withGui(async ({ call }) => {
    createTransferRequest({ target: "claude-web" }, { configPath });
    const pending = await call("/api/transfer/pending");
    const approved = await call("/api/transfer/approve", { id: pending.j.pending.id, revoke_old: false });
    assert.equal(approved.j.ok, true);
    assert.match(approved.j.server_url, /^https:\/\/backend\.example\/u\/[A-Za-z0-9_-]+\/mcp$/);
    assert.match(approved.j.prompt, /transferred to you \(Claude\.ai/);
    assert.match(approved.j.prompt, /Settings → Connectors → Add custom connector/);
    assert.ok(approved.j.prompt.includes(approved.j.server_url));
    const relaySecret = readCfg().relay.relay_secret;
    assert.ok(relaySecret, "relay identity persisted");
    const text = JSON.stringify(approved.j);
    assert.ok(!text.includes(IG_TOKEN) && !text.includes(relaySecret), "no IG token / relay secret in approve result");
    await waitFor(() => pollCount() > 0, "relay polling after web transfer");

    const localPrompt = await call("/api/ai-prompt?target=cursor");
    assert.equal(localPrompt.j.ok, true);
    assert.match(localPrompt.j.prompt, /mcpServers/);
    assert.match(localPrompt.j.prompt, /instagram-bridge/);
    assert.ok(!localPrompt.j.prompt.includes(IG_TOKEN) && !localPrompt.j.prompt.includes(relaySecret));
    const codexPrompt = await call("/api/ai-prompt?target=codex");
    assert.match(codexPrompt.j.prompt, /\[mcp_servers\.instagram-bridge\]/);
    const webPrompt = await call("/api/ai-prompt?target=chatgpt-web");
    assert.match(webPrompt.j.prompt, /Add custom MCP server/);
    assert.ok(webPrompt.j.prompt.includes(approved.j.server_url));
    assert.equal((await call("/api/ai-prompt?target=nope")).status, 400);
  });
});

test("web revoke_old: identifiable others revoked, unidentifiable kept with a note", async () => {
  const revoked = [];
  createTransferRequest({ target: "claude-web" }, { configPath });
  const r = await approveTransfer(undefined, { revokeOld: true }, {
    addLocal: async () => ({ ok: true, message: "" }),
    removeLocal: async () => ({ ok: true, message: "" }),
    listConnectedLocal: () => [],
    ensureWeb: async () => ({ serverUrl: "https://backend.example/u/abc/mcp" }),
    listWebClients: async () => [
      { id: "c1", client_name: "Claude.ai" },
      { id: "c2", client_name: "ChatGPT" },
      { id: "c3", client_name: "Mystery AI" },
    ],
    revokeWebClient: async (id) => { revoked.push(id); },
    bridgeCommand: { command: "node", args: ["/x/index.js"] },
  }, { configPath });
  assert.equal(r.ok, true);
  assert.deepEqual(revoked, ["c2"], "only the identifiable other web AI revoked");
  assert.deepEqual(r.revoked, ["ChatGPT"]);
  assert.ok(r.notes.some((n) => /could not be identified/.test(n)));
});

test("GUI power route gates post-reel/test-read and stops/resumes relay polling", async () => {
  setBridgeEnabled(true, configPath);
  await withGui(async ({ call, posts }) => {
    assert.equal((await call("/api/power")).j.bridge_enabled, true);
    assert.equal((await call("/api/test-read", {})).j.ok, true);

    const off = await call("/api/power", { enabled: false });
    assert.equal(off.j.ok, true);
    assert.equal(off.j.bridge_enabled, false);
    assert.match(off.j.note, /already scheduled with Meta/);
    assert.equal(readCfg().bridge_enabled, false);
    assert.equal((await call("/api/power")).j.bridge_enabled, false);

    const read = await call("/api/test-read", {});
    assert.equal(read.status, 403);
    assert.match(read.j.error, /Bridge is OFF/);
    const post = await call("/api/post-reel", { confirm: true, uploadId: "x", caption: "hi" });
    assert.equal(post.status, 403);
    assert.equal(posts.length, 0, "nothing posted while OFF");

    // Transfer approval is also refused while OFF; request stays pending.
    createTransferRequest({ target: "cursor" }, { configPath });
    const approveOff = await call("/api/transfer/approve", {});
    assert.equal(approveOff.status, 403);
    assert.ok((await call("/api/transfer/pending")).j.pending, "pending survives OFF refusal");
    await call("/api/transfer/deny", {});

    await sleep(80);
    const stoppedAt = pollCount();
    await sleep(120);
    assert.equal(pollCount(), stoppedAt, "relay not polling while OFF");

    const on = await call("/api/power", { enabled: true });
    assert.equal(on.j.bridge_enabled, true);
    await waitFor(() => pollCount() > stoppedAt, "relay polling resumes when turned ON");
    assert.equal((await call("/api/test-read", {})).j.ok, true);
    assert.equal((await call("/api/power", {})).status, 400, "missing enabled rejected");
  });
});

test("relay loop pauses on external power-off and resumes on power-on (fresh read)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-relay-power-"));
  const p = join(dir, "config.json");
  writeFileSync(p, JSON.stringify({
    bridge_enabled: false,
    relay: { relay_id: "relaypowerid123456", relay_secret: "s".repeat(43), enabled: true },
  }));
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    const path = new URL(url).pathname;
    calls.push(path);
    const reply = (json) => ({ ok: true, status: 200, text: async () => JSON.stringify(json) });
    if (path === "/relay/poll") {
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, 20);
        init.signal?.addEventListener("abort", () => { clearTimeout(t); reject(new Error("aborted")); });
      });
      return reply({ items: [] });
    }
    return reply({ ok: true });
  };
  const client = new RelayClient({ backendUrl: "https://backend.example", configPath: p, fetchFn, log: () => {}, powerPollMs: 30 });
  const polls = () => calls.filter((c) => c === "/relay/poll").length;
  try {
    assert.equal(client.startIfEnabled(), false, "no start while OFF");
    assert.equal(client.status().bridgeEnabled, false);
    await client.enable();
    await sleep(80);
    assert.equal(polls(), 0, "enable() while OFF saves the flag but does not poll");

    setBridgeEnabled(true, p);
    assert.equal(client.startIfEnabled(), true);
    await waitFor(() => polls() > 0, "polling after power ON");

    setBridgeEnabled(false, p); // flipped in "another process"
    await sleep(100); // in-flight poll finishes, loop parks
    const parkedAt = polls();
    await sleep(150);
    assert.equal(polls(), parkedAt, "loop stopped polling while OFF");
    assert.equal(client.status().connected, false);

    setBridgeEnabled(true, p);
    await waitFor(() => polls() > parkedAt, "loop resumes by itself when power returns");
  } finally {
    client.stop();
  }
});

test("wake: /status reports enabled, /wake refused while OFF, /stop still works", async () => {
  let spawns = 0;
  const server = startWakeHelper({
    port: 0,
    dir: home,
    log: () => {},
    spawnBridge: () => { spawns++; return { exitCode: null, on() {}, kill() { this.exitCode = 0; } }; },
  });
  await new Promise((r) => (server.listening ? r() : server.once("listening", r)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body) => {
    const r = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, j: await r.json() };
  };
  try {
    setBridgeEnabled(false, configPath);
    const st = await (await fetch(base + "/status")).json();
    assert.equal(st.bridge_enabled, false);
    assert.equal(st.enabled, false);
    const wake = await post("/wake", { token: "test-wake-secret" });
    assert.equal(wake.status, 403);
    assert.match(wake.j.error, /Bridge is OFF/);
    assert.equal(spawns, 0, "bridge not spawned while OFF");
    assert.equal((await post("/stop", { token: "test-wake-secret" })).status, 200, "stop allowed while OFF");

    setBridgeEnabled(true, configPath);
    const st2 = await (await fetch(base + "/status")).json();
    assert.equal(st2.bridge_enabled, true);
    const wake2 = await post("/wake", { token: "test-wake-secret" });
    assert.equal(wake2.status, 200);
    assert.equal(spawns, 1);
  } finally {
    setBridgeEnabled(true, configPath);
    server.close();
    server.closeAllConnections?.();
  }
});

test("default account GUI route: confirm gate, switch persists, unknown rejected", async () => {
  setBridgeEnabled(true, configPath);
  await withGui(async ({ call }) => {
    const noConfirm = await call("/api/accounts/default", { account: "second" });
    assert.equal(noConfirm.j.ok, true);
    assert.equal(noConfirm.j.needs_confirmation, true);
    assert.equal(noConfirm.j.switched, false);
    assert.equal(readCfg().default_account_id, "creator", "no switch without confirm");

    const yes = await call("/api/accounts/default", { account: "second", confirm: true });
    assert.equal(yes.j.ok, true);
    assert.equal(yes.j.switched, true);
    assert.equal(yes.j.default_account_id, "second");
    assert.equal(yes.j.accounts.find((a) => a.id === "second").is_default, true);
    assert.equal(readCfg().default_account_id, "second");
    assert.ok(!JSON.stringify(yes.j).includes(IG_TOKEN));

    const unknown = await call("/api/accounts/default", { account: "nope", confirm: true });
    assert.equal(unknown.status, 400);
    assert.equal(readCfg().default_account_id, "second", "unknown account changed nothing");

    // Restore for any later test.
    await call("/api/accounts/default", { account: "creator", confirm: true });
  });
});

test("desktop mode: no idle shutdown, GUI close does not stop relay; normal close does", async () => {
  setBridgeEnabled(true, configPath);
  const gui = await startGui({
    openBrowser: false, desktop: true, idleMs: 30, log: () => {},
    uploadDir: join(home, "uploads"), oauthPort: 0, configPath, relayClient: relay,
  });
  const base = `http://127.0.0.1:${gui.port}`;
  const call = async (path, body) => {
    const r = await fetch(base + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", "X-Gui-Token": gui.token },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, j: await r.json() };
  };
  await call("/api/relay/enable", {});
  await waitFor(() => relay.isRunning, "relay running in desktop GUI");
  await sleep(120); // well past the 30ms idle limit
  assert.equal((await call("/api/power")).status, 200, "desktop GUI did not idle-shutdown");
  await gui.close();
  assert.equal(relay.isRunning, true, "desktop GUI close left the relay running");

  // Normal GUI close stops the relay again.
  await withGui(async () => {});
  assert.equal(relay.isRunning, false, "normal GUI close stopped the relay");
});

function runBridge(args, env) {
  const child = spawn(process.execPath, [join(bridgeRoot, "dist", "index.js"), ...args], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
  return { child, exited, stdout: () => out, stderr: () => err };
}

test("--desktop --print-url: exactly one stdout JSON line {url,port}, token inside url, dashboard loads", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-desktop-"));
  const { child, stdout } = runBridge(["--desktop", "--print-url"], {
    BRIDGE_HOME: dir, BRIDGE_TOKEN_STORE: "off",
  });
  try {
    const line = await waitFor(() => stdout().split("\n").find((l) => l.trim()), "print-url line", 10_000);
    const handshake = JSON.parse(line);
    assert.equal(typeof handshake.port, "number");
    assert.ok(handshake.port > 0);
    const url = new URL(handshake.url);
    assert.equal(url.hostname, "127.0.0.1");
    assert.equal(Number(url.port), handshake.port);
    assert.ok(url.searchParams.get("t"), "session token inside the URL");
    const page = await fetch(handshake.url);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Bridge power/);
    await sleep(400);
    const lines = stdout().split("\n").filter((l) => l.trim());
    assert.equal(lines.length, 1, `stdout must be exactly one line, got: ${JSON.stringify(stdout())}`);
  } finally {
    child.kill("SIGTERM");
  }
});

test("--relay exits 0 when the master switch is OFF", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-relay-power-off-"));
  writeFileSync(join(dir, "config.json"), JSON.stringify({
    bridge_enabled: false,
    relay: { relay_id: "relaypoweroff12345", relay_secret: "s".repeat(43), enabled: true },
  }));
  const { exited, stdout, stderr } = runBridge(["--relay"], {
    BRIDGE_HOME: dir, BRIDGE_TOKEN_STORE: "off", BRIDGE_BACKEND_URL: "https://backend.example",
  });
  const code = await Promise.race([exited, sleep(10_000).then(() => "timeout")]);
  assert.equal(code, 0);
  assert.match(stdout() + stderr(), /Bridge is OFF/);
});
