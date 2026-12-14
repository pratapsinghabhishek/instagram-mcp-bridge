/**
 * ai-matrix-simulation.test.mjs — FINAL BUNDLE simulation matrix.
 *
 * Simulates every supported AI client connecting to the bridge and
 * making a READ tool call, without any real AI account, real token,
 * or real Instagram call:
 *
 *  Local (stdio MCP): Codex, Claude Code, Cursor, VS Code / Copilot,
 *    Gemini CLI, Claude Desktop, Windsurf — each via the real
 *    ai-clients add/remove config merge in a temp HOME, then a real
 *    spawned bridge (dist/index.js) speaking MCP JSON-RPC over stdio:
 *    initialize -> tools/list -> list_accounts / list_posts (dry-run).
 *  Web (OAuth relay): real backend (backend/src/server.js) on an
 *    ephemeral 127.0.0.1 port + temp SQLite; the "bridge side" of the
 *    relay poll/respond cycle executes the real bridge tools via
 *    executeMcpRequest, so tools/list + list_accounts are genuine.
 *    - ChatGPT (web): CIMD client-metadata document with
 *      token_endpoint_auth_method=private_key_jwt, fake RSA JWKS
 *      served by a stubbed fetch (no network), RFC 7523 assertion.
 *    - Claude.ai (web): Dynamic Client Registration, public client
 *      (token_endpoint_auth_method=none) + PKCE S256.
 *    - Gemini (web): same DCR + PKCE flow. HONEST LIMIT: this proves
 *      OUR server side accepts Gemini-shaped registration; whether a
 *      given Gemini account even shows a custom-MCP option is
 *      Google-side (officially US-only, 18+, personal, English) and
 *      cannot be simulated here — the user-facing prompt must say so.
 *    - DeepSeek (web): NO MCP. Fallback is the dashboard copy-paste
 *      prompt card only; asserted as content, never as a connection.
 *  Transfer between two AIs, master power OFF blocking every path,
 *  and approval modes ask / draft / auto (fresh-read per call).
 *
 * Run after `npm run build`: node --test test/ai-matrix-simulation.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIST_INDEX = join(ROOT, "dist", "index.js");
const FAKE_TOKEN = "FAKE_MATRIX_TOKEN_never_real";
const b64url = (n) => randomBytes(n).toString("base64url");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- Isolated bridge settings BEFORE importing any bridge/backend code:
// both snapshot env at import. Temp dirs only; no real config is read.
const tmpRoot = mkdtempSync(join(tmpdir(), "ig-bridge-matrix-"));
const configDir = join(tmpRoot, "bridge-config");
const aiHome = join(tmpRoot, "ai-home");
mkdirSync(configDir, { recursive: true });
mkdirSync(aiHome, { recursive: true });
const configPath = join(configDir, "config.json");
writeFileSync(configPath, JSON.stringify({
  accounts: [{ id: "matrix", username: "matrix.creator", ig_user_id: "17840000000000001", ig_access_token: FAKE_TOKEN }],
  default_account_id: "matrix",
  startup_mode: "on_demand",
}, null, 2));

process.env.BRIDGE_CONFIG_DIR = configDir;
delete process.env.BRIDGE_HOME;
process.env.BRIDGE_TOKEN_STORE = "off";
process.env.IG_DRY_RUN = "true";
delete process.env.IG_USER_ID;
delete process.env.IG_ACCESS_TOKEN;
process.env.HOME = aiHome;
process.env.PUBLIC_BASE_URL = "http://127.0.0.1"; // exact ephemeral URL set per boot
process.env.DATABASE_URL = ""; // force local SQLite, never a hosted DB

const { listAiClients, addAiClient, removeAiClient } = await import("../dist/ai-clients.js");
const { setBridgeEnabled, isBridgeEnabled, bridgePowerStatus, BRIDGE_OFF_ERROR } = await import("../dist/power.js");
const { setApprovalMode, getApprovalMode, approvalGate, HOST_APP_ALLOW_CARD_NOTE } = await import("../dist/approval.js");
const {
  createTransferRequest, approveTransfer, buildAiConnectPrompt, TRANSFER_TARGETS,
} = await import("../dist/transfer.js");
const { executeMcpRequest } = await import("../dist/relay.js");
const { TOOL_NAMES } = await import("../dist/tools.js");
const { createApp, config: backendConfig } = await import("../backend/src/server.js");
const { openDb } = await import("../backend/src/db.js");

const BRIDGE_CMD = { command: process.execPath, args: [DIST_INDEX] };
const aiOpts = () => ({
  homeDir: aiHome, platform: "linux", env: {}, bridgeCommand: BRIDGE_CMD, whichFn: () => null,
});
const clientStatus = (id) => listAiClients(aiOpts()).find((c) => c.id === id);
const assertNoFakeToken = (raw, where) =>
  assert.ok(!String(raw).includes(FAKE_TOKEN), `fake token leaked into ${where}`);

/* ---------------- stdio MCP client (local AIs) ---------------- */

class McpStdio {
  constructor(clientName) {
    const env = { ...process.env, BRIDGE_CONFIG_DIR: configDir, HOME: aiHome, IG_DRY_RUN: "true", IDLE_TIMEOUT_MINUTES: "60" };
    delete env.IG_USER_ID; delete env.IG_ACCESS_TOKEN; delete env.BRIDGE_HOME;
    this.proc = spawn(process.execPath, [DIST_INDEX], { env, stdio: ["pipe", "pipe", "pipe"] });
    this.clientName = clientName;
    this.buf = ""; this.nextId = 1; this.pending = new Map(); this.stderr = "";
    this.proc.stderr.on("data", (d) => { this.stderr += d.toString(); });
    this.proc.stdout.on("data", (d) => {
      this.buf += d.toString();
      let idx;
      while ((idx = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(`MCP error: ${JSON.stringify(msg.error)}`));
          else resolve(msg.result);
        }
      }
    });
  }
  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`Timed out waiting for ${method} (stderr: ${this.stderr.slice(-400)})`));
        }
      }, 15_000).unref?.();
    });
  }
  async init() {
    const r = await this.request("initialize", {
      protocolVersion: "2025-03-26", capabilities: {},
      clientInfo: { name: this.clientName, version: "simulation" },
    });
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    return r;
  }
  async call(name, args = {}) {
    const r = await this.request("tools/call", { name, arguments: args });
    const text = r.content?.[0]?.text ?? "";
    let payload; try { payload = JSON.parse(text); } catch { payload = { raw: text }; }
    return { payload, raw: text, isError: r.isError === true };
  }
  async stop() {
    if (this.proc.exitCode === null) this.proc.kill("SIGTERM");
    await Promise.race([
      new Promise((r) => this.proc.once("exit", r)),
      sleep(3000).then(() => { try { this.proc.kill("SIGKILL"); } catch { /* gone */ } }),
    ]);
  }
}

/* ---------------- local matrix: 7 clients ---------------- */

const LOCAL_CLIENTS = [
  ["codex", "Codex"],
  ["claude-code", "Claude Code"],
  ["cursor", "Cursor"],
  ["vscode", "VS Code / Copilot"],
  ["gemini-cli", "Gemini CLI"],
  ["claude-desktop", "Claude Desktop"],
  ["windsurf", "Windsurf"],
];

for (const [id, name] of LOCAL_CLIENTS) {
  test(`local ${name}: ai-clients add (temp HOME) + stdio initialize/tools/list + read tool + remove`, async () => {
    assert.equal(clientStatus(id).connected, false, `${id} starts disconnected`);
    const added = await addAiClient(id, aiOpts());
    assert.equal(added.ok, true, JSON.stringify(added));
    const status = clientStatus(id);
    assert.equal(status.connected, true, `${id} connected after add`);
    // The written config carries only the launch command — never a token.
    for (const p of status.configPaths) {
      if (existsSync(p)) assertNoFakeToken(readFileSync(p, "utf8"), `${id} config ${p}`);
    }
    const mcp = new McpStdio(name);
    try {
      const init = await mcp.init();
      assert.ok(init.serverInfo?.name, "initialize returns serverInfo");
      const { tools } = await mcp.request("tools/list", {});
      const names = tools.map((t) => t.name);
      assert.deepEqual([...names].sort(), [...TOOL_NAMES].sort(), "tools/list = full bridge tool set");
      const accounts = await mcp.call("list_accounts");
      assertNoFakeToken(accounts.raw, `${name} list_accounts`);
      assert.match(accounts.raw, /matrix\.creator/);
      const posts = await mcp.call("list_posts", { limit: 5 });
      assert.equal(posts.payload.dry_run, true, "read tool is dry-run simulated, no Instagram call");
      assertNoFakeToken(posts.raw, `${name} list_posts`);
    } finally {
      await mcp.stop();
    }
    const removed = await removeAiClient(id, aiOpts());
    assert.equal(removed.ok, true);
    assert.equal(clientStatus(id).connected, false, `${id} disconnected after remove`);
  });
}

/* ---------------- web relay harness (real backend) ---------------- */

async function bootBackend(t, { fetchFn = null, dnsLookup = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-matrix-be-"));
  const db = openDb(join(dir, "test.db"));
  const app = createApp({
    db,
    storage: { init: async () => {} },
    fetchFn: fetchFn ?? (async (url) => { throw new Error(`unexpected outbound fetch in simulation: ${url}`); }),
    dnsLookup,
    logger: () => {},
    relayOptions: { pollTimeoutMs: 400, approvalPollHoldMs: 30, mcpTimeoutMs: 10_000 },
  });
  const server = createServer(app.handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const prevBase = backendConfig.publicBaseUrl;
  const prevEnvBase = process.env.PUBLIC_BASE_URL;
  backendConfig.publicBaseUrl = base;
  // server.js baseUrlFor reads the env var first — set both.
  process.env.PUBLIC_BASE_URL = base;
  t.after(() => {
    app.relay.close();
    server.closeAllConnections?.();
    server.close();
    db.close();
    backendConfig.publicBaseUrl = prevBase;
    if (prevEnvBase === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = prevEnvBase;
    rmSync(dir, { recursive: true, force: true });
  });
  return { base };
}

async function enroll(base) {
  const relayId = b64url(18); const secret = b64url(32);
  const res = await fetch(`${base}/relay/enroll`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ relay_id: relayId, relay_secret: secret }),
  });
  assert.equal(res.status, 200);
  return { relayId, secret };
}
const bridgePost = (base, path, secret, body) => fetch(`${base}${path}`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
  body: JSON.stringify(body),
});
async function poll(base, relayId, secret) {
  const res = await bridgePost(base, "/relay/poll", secret, { relay_id: relayId });
  assert.equal(res.status, 200);
  return (await res.json()).items;
}
function pkce() {
  const verifier = b64url(48);
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

/** authorize -> bridge approval (poll) -> code. Returns code + verifier. */
async function authorizeAndApprove(base, relayId, secret, { clientId, redirectUri }) {
  const { verifier, challenge } = pkce();
  const issuer = `${base}/u/${relayId}`;
  const authUrl = new URL(`${issuer}/oauth/authorize`);
  authUrl.search = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: redirectUri,
    code_challenge: challenge, code_challenge_method: "S256",
    state: "matrix-state", scope: "mcp offline_access", resource: `${issuer}/mcp`,
  }).toString();
  const pageRes = await fetch(authUrl);
  const page = await pageRes.text();
  assert.equal(pageRes.status, 200, page);
  const requestId = page.match(/request_id=([A-Za-z0-9_-]+)/)?.[1];
  assert.ok(requestId, "waiting page carries request_id");
  const approval = (await poll(base, relayId, secret)).find((i) => i.kind === "approval");
  assert.ok(approval, "approval item delivered to bridge by poll");
  const decision = await bridgePost(base, "/relay/approval", secret, {
    relay_id: relayId, id: approval.id, decision: "approve",
  });
  assert.equal(decision.status, 200);
  const status = await (await fetch(`${issuer}/oauth/authorize/status?request_id=${requestId}`)).json();
  assert.equal(status.status, "approved");
  const code = new URL(status.redirect_to).searchParams.get("code");
  assert.ok(code);
  return { code, verifier, issuer };
}

const tokenExchange = (issuer, params) => fetch(`${issuer}/oauth/token`, {
  method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(params).toString(),
});

/** One web-AI MCP call through the relay; bridge side = real tools. */
async function mcpViaRelay(base, relayId, secret, accessToken, rpc) {
  const pollPromise = poll(base, relayId, secret);
  const mcpPromise = fetch(`${base}/u/${relayId}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(rpc),
  });
  const item = (await pollPromise).find((i) => i.kind === "mcp");
  assert.ok(item, "mcp item delivered to bridge by poll");
  const executed = await executeMcpRequest(item.body, item.headers ?? {});
  const respond = await bridgePost(base, "/relay/respond", secret, {
    relay_id: relayId, id: item.id, status: executed.status,
    headers: executed.headers, body: executed.body,
  });
  assert.equal(respond.status, 200);
  const res = await mcpPromise;
  const body = await res.json();
  assertNoFakeToken(JSON.stringify(body), "web MCP response");
  return { res, body };
}

/** Shared web assertions: initialize + tools/list + list_accounts read. */
async function assertWebReadTools(base, relayId, secret, accessToken, clientName) {
  const init = await mcpViaRelay(base, relayId, secret, accessToken, {
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: clientName, version: "simulation" } },
  });
  assert.equal(init.res.status, 200);
  assert.ok(init.body.result?.serverInfo?.name, "web initialize returns serverInfo");
  const list = await mcpViaRelay(base, relayId, secret, accessToken, {
    jsonrpc: "2.0", id: 2, method: "tools/list", params: {},
  });
  assert.deepEqual(
    list.body.result.tools.map((x) => x.name).sort(), [...TOOL_NAMES].sort(),
    "web tools/list = full bridge tool set",
  );
  const read = await mcpViaRelay(base, relayId, secret, accessToken, {
    jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: "list_accounts", arguments: {} },
  });
  assert.match(JSON.stringify(read.body), /matrix\.creator/);
}

/** DCR (public client, auth method "none") + PKCE connect. */
async function dcrConnect(base, relayId, secret, { clientName, redirectUri }) {
  const regRes = await fetch(`${base}/u/${relayId}/oauth/register`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: clientName, redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      token_endpoint_auth_method: "none", application_type: "web",
    }),
  });
  const reg = await regRes.json();
  assert.equal(regRes.status, 201, JSON.stringify(reg));
  assert.ok(reg.client_id);
  assert.equal(reg.client_secret, undefined, "public client: no secret issued");
  const { code, verifier, issuer } = await authorizeAndApprove(base, relayId, secret, {
    clientId: reg.client_id, redirectUri,
  });
  const tokenRes = await tokenExchange(issuer, {
    grant_type: "authorization_code", code, code_verifier: verifier,
    redirect_uri: redirectUri, client_id: reg.client_id, resource: `${issuer}/mcp`,
  });
  const tokens = await tokenRes.json();
  assert.equal(tokenRes.status, 200, JSON.stringify(tokens));
  assert.ok(tokens.access_token && tokens.refresh_token);
  return tokens;
}

/* ---------------- web matrix ---------------- */

test("web ChatGPT: CIMD private_key_jwt (fake JWKS) connect + read tool", async (t) => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "matrix-key-1", use: "sig", alg: "RS256" };
  const clientId = "https://chatgpt.example.com/oauth/matrix/client.json";
  const redirectUri = "https://chatgpt.example.com/connector/oauth/matrix";
  const jwksUri = "https://chatgpt.example.com/oauth/jwks.json";
  // ChatGPT's published shape: singular private_key_jwt preference,
  // plural list also offering "none", RS256 + jwks_uri.
  const doc = {
    client_id: clientId, client_name: "ChatGPT", redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
    token_endpoint_auth_method: "private_key_jwt",
    token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
    token_endpoint_auth_signing_alg: "RS256", jwks_uri: jwksUri,
  };
  const fetchFn = async (url) => {
    if (url === clientId) return new Response(JSON.stringify(doc), { status: 200, headers: { "Content-Type": "application/json" } });
    if (url === jwksUri) return new Response(JSON.stringify({ keys: [jwk] }), { status: 200, headers: { "Content-Type": "application/json" } });
    throw new Error(`unexpected fetch ${url}`);
  };
  const { base } = await bootBackend(t, {
    fetchFn, dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  const { relayId, secret } = await enroll(base);
  const issuer = `${base}/u/${relayId}`;
  const asMeta = await (await fetch(`${issuer}/.well-known/oauth-authorization-server`)).json();
  assert.ok(asMeta.token_endpoint_auth_methods_supported.includes("private_key_jwt"));
  assert.deepEqual(asMeta.token_endpoint_auth_signing_alg_values_supported, ["RS256", "ES256"]);

  const { code, verifier } = await authorizeAndApprove(base, relayId, secret, { clientId, redirectUri });
  const baseParams = {
    grant_type: "authorization_code", code, code_verifier: verifier,
    redirect_uri: redirectUri, client_id: clientId,
  };
  // No assertion: rejected, and the code is not consumed.
  let res = await tokenExchange(issuer, baseParams);
  assert.equal(res.status, 401);
  assert.equal((await res.json()).error, "invalid_client");
  // Signed RFC 7523 client_assertion: accepted.
  const now = Math.floor(Date.now() / 1000);
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const input = `${enc({ alg: "RS256", kid: "matrix-key-1", typ: "JWT" })}.${enc({
    iss: clientId, sub: clientId, aud: `${issuer}/oauth/token`, iat: now, exp: now + 300, jti: b64url(12),
  })}`;
  const assertion = `${input}.${sign("sha256", Buffer.from(input), privateKey).toString("base64url")}`;
  res = await tokenExchange(issuer, {
    ...baseParams,
    client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    client_assertion: assertion,
  });
  const tokens = await res.json();
  assert.equal(res.status, 200, JSON.stringify(tokens));
  assert.ok(tokens.access_token);
  await assertWebReadTools(base, relayId, secret, tokens.access_token, "ChatGPT");
});

test("web Claude.ai: DCR + PKCE (auth method none) connect + read tool", async (t) => {
  const { base } = await bootBackend(t);
  const { relayId, secret } = await enroll(base);
  const tokens = await dcrConnect(base, relayId, secret, {
    clientName: "Claude.ai",
    redirectUri: "https://claude.example.com/api/mcp/auth_callback",
  });
  await assertWebReadTools(base, relayId, secret, tokens.access_token, "Claude.ai");
});

test("web Gemini: DCR + PKCE flow works server-side (availability is Google-side, US-only — prompt must say so)", async (t) => {
  const { base } = await bootBackend(t);
  const { relayId, secret } = await enroll(base);
  const tokens = await dcrConnect(base, relayId, secret, {
    clientName: "Gemini",
    redirectUri: "https://oauth-redirect.googleusercontent.example.com/r/matrix",
  });
  await assertWebReadTools(base, relayId, secret, tokens.access_token, "Gemini");
  // Honest limit, in the exact text a user would paste into Gemini:
  const prompt = buildAiConnectPrompt("gemini-web", {
    bridgeCommand: BRIDGE_CMD, serverUrl: `${base}/u/${relayId}/mcp`,
  });
  assert.match(prompt, /US only/);
  assert.match(prompt, /may not appear/);
  assertNoFakeToken(prompt, "Gemini connect prompt");
});

test("DeepSeek fallback: prompt card content only — no MCP client, no transfer target", () => {
  assert.ok(!listAiClients(aiOpts()).some((c) => /deepseek/i.test(`${c.id} ${c.name}`)),
    "DeepSeek is not a local MCP client");
  assert.ok(!TRANSFER_TARGETS.some((x) => /deepseek/i.test(x)),
    "DeepSeek is not a transfer target");
  // The dashboard card is the whole fallback: copy prompt -> AI writes
  // caption/hashtags -> user pastes into the bridge post form.
  const gui = readFileSync(join(ROOT, "dist", "gui.js"), "utf8");
  assert.match(gui, /DeepSeek in the browser/);
  assert.match(gui, /Copy this prompt to your AI, then paste its caption into the post form/);
  assert.match(gui, /write a strong caption and 5–10 relevant hashtags/);
  assert.match(gui, /your AI prepares, the bridge publishes/);
});

/* ---------------- transfer between two AIs ---------------- */

test("transfer Cursor -> Codex: request executes nothing; GUI approve moves access, revoke-old removes Cursor", async () => {
  await addAiClient("cursor", aiOpts());
  assert.equal(clientStatus("cursor").connected, true);
  assert.equal(clientStatus("codex").connected, false);
  try {
    const req = createTransferRequest({ target: "codex", revoke_old: true, confirm: true }, { configPath });
    assert.equal(req.executed, false, "AI cannot self-approve, even with confirm=true");
    assert.equal(req.needs_gui_approval, true);
    assert.equal(clientStatus("codex").connected, false, "nothing moved before GUI approval");

    const deps = {
      addLocal: async (target) => { const r = await addAiClient(target, aiOpts()); return { ok: r.ok, message: r.message ?? "" }; },
      removeLocal: async (target) => { const r = await removeAiClient(target, aiOpts()); return { ok: r.ok, message: r.message ?? "" }; },
      listConnectedLocal: () => listAiClients(aiOpts()).filter((c) => c.connected).map((c) => c.id),
      ensureWeb: async () => ({ serverUrl: null }),
      listWebClients: async () => [],
      revokeWebClient: async () => {},
      bridgeCommand: BRIDGE_CMD,
    };
    const approved = await approveTransfer(req.pending.id, { revokeOld: true }, deps, { configPath });
    assert.equal(approved.ok, true, JSON.stringify(approved));
    assert.equal(clientStatus("codex").connected, true, "Codex gained access");
    assert.equal(clientStatus("cursor").connected, false, "Cursor revoked by GUI tick");
    assert.match(approved.prompt, /Codex/);
    assert.match(approved.prompt, /list_accounts/);
    assertNoFakeToken(approved.prompt, "transfer prompt");
  } finally {
    await removeAiClient("cursor", aiOpts()).catch(() => {});
    await removeAiClient("codex", aiOpts()).catch(() => {});
  }
});

/* ---------------- power OFF blocks all ---------------- */

test("power OFF blocks stdio + web-execute paths; status/accounts still explain; ON restores", async () => {
  setBridgeEnabled(false, configPath);
  try {
    assert.equal(isBridgeEnabled(configPath), false);
    assert.match(bridgePowerStatus(configPath).status, /OFF/);
    const mcp = new McpStdio("Power Matrix");
    try {
      await mcp.init();
      const read = await mcp.call("list_posts", { limit: 5 });
      assert.match(read.raw, /Bridge is OFF/);
      const post = await mcp.call("post_reel", {
        file: "https://example.com/v.mp4", caption: "x", hashtags: [], user_approved: true,
      });
      assert.match(post.raw, /Bridge is OFF/);
      // The two explanatory tools stay available while OFF.
      assert.match((await mcp.call("bridge_status")).raw, /OFF/);
      assert.match((await mcp.call("list_accounts")).raw, /matrix\.creator/);
    } finally {
      await mcp.stop();
    }
    // Web path: same gate inside executeMcpRequest (relay executes this).
    const web = await executeMcpRequest(JSON.stringify({
      jsonrpc: "2.0", id: 9, method: "tools/call",
      params: { name: "list_posts", arguments: { limit: 5 } },
    }));
    assert.match(web.body, /Bridge is OFF/);
    assert.ok(BRIDGE_OFF_ERROR.includes("Nothing was posted"));
  } finally {
    setBridgeEnabled(true, configPath);
  }
  assert.equal(isBridgeEnabled(configPath), true);
  const mcp = new McpStdio("Power Matrix");
  try {
    await mcp.init();
    assert.equal((await mcp.call("list_posts", { limit: 5 })).payload.dry_run, true);
  } finally {
    await mcp.stop();
  }
});

/* ---------------- approval modes ask / draft / auto ---------------- */

test("approval modes ask/draft/auto gate posting, fresh-read per call, auto needs consent", async () => {
  const reel = { file: "https://example.com/v.mp4", caption: "Matrix caption", hashtags: ["test"] };
  const mcp = new McpStdio("Approval Matrix");
  try {
    await mcp.init();
    // ask (default): unapproved publishes nothing; approved dry-runs.
    assert.equal(getApprovalMode(configPath), "ask");
    let r = await mcp.call("post_reel", reel);
    assert.equal(r.payload.needs_approval, true);
    assert.equal(r.payload.posted, false);
    assert.equal(r.payload.approval_mode, "ask");
    assert.ok(r.payload.approval_id, "draft carries approval_id");
    r = await mcp.call("post_reel", { ...reel, user_approved: true, approval_id: r.payload.approval_id });
    assert.equal(r.payload.ok, false, "MCP approval refused, GUI only");

    // draft: clean draft card verbatim, still nothing published.
    assert.equal(setApprovalMode("draft", { configPath }).ok, true);
    r = await mcp.call("post_reel", reel);
    assert.equal(r.payload.needs_approval, true);
    assert.equal(r.payload.approval_mode, "draft");
    assert.match(r.payload.draft_card, /Matrix caption/);
    assert.match(r.payload.draft_card, /Approve.*Edit.*Cancel/);

    // auto: refused without explicit consent, then publishes directly.
    const refused = setApprovalMode("auto", { configPath });
    assert.equal(refused.ok, false);
    assert.equal(refused.needs_consent, true);
    assert.equal(getApprovalMode(configPath), "draft", "refused switch changes nothing");
    assert.equal(setApprovalMode("auto", { configPath, consent: true }).ok, true);
    r = await mcp.call("post_reel", reel);
    assert.equal(r.payload.dry_run, true, "auto publishes (dry-run simulated) without user_approved");
    assert.equal(r.payload.needs_approval, undefined);

    // Host-app allow card honesty is part of every gate payload/note.
    assert.match(HOST_APP_ALLOW_CARD_NOTE, /may still show its own allow\/permission card/);
    assert.equal(approvalGate({ summary: { kind: "reel", file: reel.file, caption: "c", hashtags: [] }, configPath }), null,
      "auto gate passes");
  } finally {
    setApprovalMode("ask", { configPath });
    await mcp.stop();
  }
  assert.equal(getApprovalMode(configPath), "ask", "restored to safe default");
});
