/**
 * accounts.test.mjs — stdio smoke tests for multi-account selection.
 *
 * Run:  node --test test/accounts.test.mjs   (from the repo root, after `npm run build`)
 *
 * How it works: each test copies the built dist/ into a fresh temp dir,
 * writes its own config.json there, and spawns the real bridge over
 * stdio speaking MCP JSON-RPC. No test file in this repo is touched.
 *
 * NO REAL INSTAGRAM CALLS: every test runs with IG_DRY_RUN=true and
 * FAKE tokens / FAKE ig user ids. If any code path tried a live call,
 * the response would be a Graph API error instead of the simulated
 * dry-run payload — so asserting `dry_run: true` on the responses
 * proves zero calls to graph.facebook.com. The fake secrets are also
 * asserted to never appear in any tool output.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, cpSync, writeFileSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DIST = join(ROOT, "dist");

const FAKE = {
  legacyId: "12345678901234567",
  legacyToken: "EAA_LEGACY_FAKE_TOKEN_abc123",
  aId: "17841430973556001",
  aToken: "EAA_FAKE_TOKEN_STUDPLAYZ_abc123",
  bId: "17841430973556002",
  bToken: "EAA_FAKE_TOKEN_BUILDERJI_xyz789",
};

const MULTI_CONFIG = {
  startup_mode: "on_demand",
  accounts: [
    { id: "stud-playz", username: "stud.playz", ig_user_id: FAKE.aId, ig_access_token: FAKE.aToken },
    { id: "builderji", username: "w.builderji", ig_user_id: FAKE.bId, ig_access_token: FAKE.bToken },
  ],
  default_account_id: "stud-playz",
};

/** Minimal MCP client over the bridge's stdio transport. */
class Mcp {
  constructor(proc) {
    this.proc = proc;
    this.buf = "";
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = "";
    proc.stderr.on("data", (d) => {
      this.stderr += d.toString();
    });
    proc.stdout.on("data", (d) => {
      this.buf += d.toString();
      let idx;
      while ((idx = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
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
          reject(new Error(`Timed out waiting for ${method} (stderr so far: ${this.stderr.slice(-500)})`));
        }
      }, 15_000);
    });
  }

  notify(method, params) {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async init() {
    await this.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "accounts-test", version: "1.0.0" },
    });
    this.notify("notifications/initialized");
  }

  async toolsList() {
    const r = await this.request("tools/list", {});
    return r.tools;
  }

  /** Call a tool and parse its JSON text payload. Also returns the raw text for leak checks. */
  async call(name, args) {
    const r = await this.request("tools/call", { name, arguments: args });
    const text = r.content?.[0]?.text ?? "";
    return { payload: JSON.parse(text), raw: text };
  }
}

/** Wait for a child to exit, with a SIGKILL fallback — never hangs if the child already died. */
async function waitExit(proc, ms = 5000) {
  if (proc.exitCode !== null) return proc.exitCode;
  return await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {}
      resolve(proc.exitCode);
    }, ms);
    proc.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

/**
 * Spin up a bridge in a temp dir with the given config.json + env.
 * Returns { client, dir, proc, readConfig, stop }.
 */
async function startBridge({ configJson, env = {} }) {
  const dir = mkdtempSync(join(tmpdir(), "bridge-acct-"));
  cpSync(DIST, join(dir, "dist"), { recursive: true });
  // dist/ imports @modelcontextprotocol/sdk + zod from node_modules — the
  // temp dir has none, so symlink the repo's node_modules in (a copy
  // would be slow and huge; a symlink resolves fine).
  symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"), "dir");
  writeFileSync(join(dir, "config.json"), `${JSON.stringify(configJson, null, 2)}\n`);
  const childEnv = { ...process.env };
  for (const k of ["IG_USER_ID", "IG_ACCESS_TOKEN", "IG_DRY_RUN", "MCP_SECRET_TOKEN", "IG_PUBLIC_BASE_URL"]) delete childEnv[k];
  Object.assign(childEnv, { IG_DRY_RUN: "true", IDLE_TIMEOUT_MINUTES: "60" }, env);
  const proc = spawn("node", [join(dir, "dist", "index.js")], { env: childEnv, stdio: ["pipe", "pipe", "pipe"] });
  const client = new Mcp(proc);
  await client.init();
  return {
    client,
    dir,
    proc,
    readConfig: () => JSON.parse(readFileSync(join(dir, "config.json"), "utf-8")),
    stop: async () => {
      if (proc.exitCode === null) proc.kill("SIGTERM");
      await waitExit(proc);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function assertNoSecrets(raw) {
  for (const secret of [FAKE.legacyToken, FAKE.aToken, FAKE.bToken, FAKE.legacyId, FAKE.aId, FAKE.bId]) {
    assert.ok(!raw.includes(secret), `Tool output leaked a secret/id: ${secret.slice(0, 12)}…`);
  }
}

const REEL_ARGS = {
  file: "https://example.com/video.mp4",
  cover: "https://example.com/cover.jpg",
  caption: "test",
  hashtags: [],
};
/** Ask mode: first call returns a draft + approval_id; approved re-call publishes. */
async function approvedCall(client, name, args) {
  const draft = await client.call(name, args);
  if (!draft.payload.approval_id) return draft;
  return client.call(name, { ...args, user_approved: true, approval_id: draft.payload.approval_id });
}

test("tools/list shows 14 tools including list_accounts, set_default_account, bridge_status and transfer_access", async () => {
  const b = await startBridge({ configJson: { startup_mode: "on_demand" } });
  try {
    const tools = await b.client.toolsList();
    const names = tools.map((t) => t.name);
    assert.equal(names.length, 14);
    assert.ok(names.includes("list_accounts"));
    assert.ok(names.includes("set_default_account"));
    assert.ok(names.includes("bridge_status"));
    assert.ok(names.includes("transfer_access"));
  } finally {
    await b.stop();
  }
});

test("backward compat: .env single account appears as default 'default'", async () => {
  const b = await startBridge({
    configJson: { startup_mode: "on_demand" },
    env: { IG_USER_ID: FAKE.legacyId, IG_ACCESS_TOKEN: FAKE.legacyToken },
  });
  try {
    const { payload, raw } = await b.client.call("list_accounts", {});
    assert.equal(payload.ok, true);
    assert.equal(payload.count, 1);
    assert.deepEqual(payload.accounts, [{ id: "default", username: "default", is_default: true, token_expires_in_days: null, token_expires_soon: false }]);
    assert.equal(payload.default_account_id, "default");
    assertNoSecrets(raw);
  } finally {
    await b.stop();
  }
});

test("backward compat: post_reel with no account uses the legacy .env account (dry-run)", async () => {
  const b = await startBridge({
    configJson: { startup_mode: "on_demand" },
    env: { IG_USER_ID: FAKE.legacyId, IG_ACCESS_TOKEN: FAKE.legacyToken },
  });
  try {
    const { payload, raw } = await approvedCall(b.client, "post_reel", REEL_ARGS);
    assert.equal(payload.ok, true);
    assert.equal(payload.dry_run, true);
    assert.deepEqual(payload.account, { id: "default", username: "default" });
    assertNoSecrets(raw);
  } finally {
    await b.stop();
  }
});

test("multi-account: list_accounts shows both, default is stud-playz, no secrets", async () => {
  const b = await startBridge({ configJson: MULTI_CONFIG });
  try {
    const { payload, raw } = await b.client.call("list_accounts", {});
    assert.equal(payload.ok, true);
    assert.equal(payload.count, 2);
    assert.deepEqual(payload.accounts, [
      { id: "stud-playz", username: "stud.playz", is_default: true, token_expires_in_days: null, token_expires_soon: false },
      { id: "builderji", username: "w.builderji", is_default: false, token_expires_in_days: null, token_expires_soon: false },
    ]);
    assert.equal(payload.default_account_id, "stud-playz");
    assertNoSecrets(raw);
  } finally {
    await b.stop();
  }
});

test("default resolution: post_reel with no account goes to the default account", async () => {
  const b = await startBridge({ configJson: MULTI_CONFIG });
  try {
    const { payload } = await approvedCall(b.client, "post_reel", REEL_ARGS);
    assert.equal(payload.ok, true);
    assert.equal(payload.dry_run, true);
    assert.deepEqual(payload.account, { id: "stud-playz", username: "stud.playz" });
  } finally {
    await b.stop();
  }
});

test("per-call override: account by id and by username", async () => {
  const b = await startBridge({ configJson: MULTI_CONFIG });
  try {
    const byId = await approvedCall(b.client, "post_reel", { ...REEL_ARGS, account: "builderji" });
    assert.deepEqual(byId.payload.account, { id: "builderji", username: "w.builderji" });
    const byName = await approvedCall(b.client, "post_reel", { ...REEL_ARGS, account: "w.builderji" });
    assert.deepEqual(byName.payload.account, { id: "builderji", username: "w.builderji" });
    const byNameCase = await b.client.call("list_posts", { account: "W.BUILDERJI" });
    assert.deepEqual(byNameCase.payload.account, { id: "builderji", username: "w.builderji" });
    assert.equal(byNameCase.payload.dry_run, true);
  } finally {
    await b.stop();
  }
});

test("unknown account: clear error, no Instagram call, no secrets", async () => {
  const b = await startBridge({ configJson: MULTI_CONFIG });
  try {
    const { payload, raw } = await b.client.call("post_reel", { ...REEL_ARGS, account: "nope" });
    assert.equal(payload.ok, false);
    assert.match(payload.error, /Unknown account "nope"/);
    assert.match(payload.error, /stud-playz/);
    assertNoSecrets(raw);
    // Same for a read tool and a settings tool.
    const insights = await b.client.call("get_account_insights", { account: "ghost" });
    assert.equal(insights.payload.ok, false);
    assert.match(insights.payload.error, /Unknown account "ghost"/);
    const settings = await b.client.call("update_post_settings", { media_id: "123", comments_enabled: false, account: "ghost" });
    assert.equal(settings.payload.ok, false);
    assert.match(settings.payload.error, /Unknown account "ghost"/);
  } finally {
    await b.stop();
  }
});

test("schedule_post dry-run honours the per-call account override", async () => {
  const b = await startBridge({ configJson: MULTI_CONFIG });
  try {
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const { payload } = await approvedCall(b.client, "schedule_post", {
      file: "https://example.com/video.mp4",
      kind: "reel",
      cover: "https://example.com/cover.jpg",
      publish_at: future,
      account: "builderji",
    });
    assert.equal(payload.ok, true);
    assert.equal(payload.dry_run, true);
    assert.deepEqual(payload.account, { id: "builderji", username: "w.builderji" });
  } finally {
    await b.stop();
  }
});

test("confirm gate: confirm=false changes NOTHING in config.json", async () => {
  const b = await startBridge({ configJson: MULTI_CONFIG });
  try {
    const before = b.readConfig();
    const { payload } = await b.client.call("set_default_account", { account: "builderji", confirm: false });
    assert.equal(payload.ok, true);
    assert.equal(payload.switched, false);
    assert.equal(payload.needs_confirmation, true);
    assert.match(payload.question_to_ask_user, /@w\.builderji/);
    assert.deepEqual(b.readConfig(), before);
    // Also with confirm omitted (default false).
    const omitted = await b.client.call("set_default_account", { account: "builderji" });
    assert.equal(omitted.payload.needs_confirmation, true);
    assert.deepEqual(b.readConfig(), before);
  } finally {
    await b.stop();
  }
});

test("confirm gate: confirm=true persists the new default and keeps other config keys", async () => {
  const b = await startBridge({ configJson: MULTI_CONFIG });
  try {
    const { payload } = await b.client.call("set_default_account", { account: "builderji", confirm: true });
    assert.equal(payload.ok, true);
    assert.equal(payload.switched, true);
    assert.equal(payload.default_account_id, "builderji");
    assert.equal(payload.default_username, "w.builderji");
    const cfg = b.readConfig();
    assert.equal(cfg.default_account_id, "builderji");
    assert.equal(cfg.startup_mode, "on_demand");
    assert.equal(cfg.accounts.length, 2);
    // list_accounts now shows the new default, and posts follow it.
    const list = await b.client.call("list_accounts", {});
    assert.deepEqual(
      list.payload.accounts.find((a) => a.id === "builderji"),
      { id: "builderji", username: "w.builderji", is_default: true, token_expires_in_days: null, token_expires_soon: false },
    );
    const reel = await approvedCall(b.client, "post_reel", REEL_ARGS);
    assert.deepEqual(reel.payload.account, { id: "builderji", username: "w.builderji" });
  } finally {
    await b.stop();
  }
});

test("set_default_account: unknown account errors and changes nothing; already-default is a no-op", async () => {
  const b = await startBridge({ configJson: MULTI_CONFIG });
  try {
    const before = b.readConfig();
    const bad = await b.client.call("set_default_account", { account: "ghost", confirm: true });
    assert.equal(bad.payload.ok, false);
    assert.match(bad.payload.error, /Unknown account "ghost"/);
    assert.deepEqual(b.readConfig(), before);
    const same = await b.client.call("set_default_account", { account: "stud-playz", confirm: true });
    assert.equal(same.payload.ok, true);
    assert.equal(same.payload.switched, false);
    assert.equal(same.payload.already_default, true);
    assert.deepEqual(b.readConfig(), before);
  } finally {
    await b.stop();
  }
});

test("no accounts at all: list_accounts is empty and posting fails with a clear error", async () => {
  const b = await startBridge({ configJson: { startup_mode: "on_demand" } });
  try {
    const list = await b.client.call("list_accounts", {});
    assert.equal(list.payload.ok, true);
    assert.equal(list.payload.count, 0);
    assert.match(list.payload.note, /No Instagram account is connected/);
    const reel = await approvedCall(b.client, "post_reel", REEL_ARGS);
    assert.equal(reel.payload.ok, false);
    assert.match(reel.payload.error, /No Instagram account is connected/);
  } finally {
    await b.stop();
  }
});

test("HTTP fail-closed: live creds in config.json accounts, no secret token → refuses to start", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-acct-http-"));
  try {
    cpSync(DIST, join(dir, "dist"), { recursive: true });
    symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"), "dir");
    writeFileSync(join(dir, "config.json"), `${JSON.stringify(MULTI_CONFIG, null, 2)}\n`);
    const childEnv = { ...process.env };
    for (const k of ["IG_USER_ID", "IG_ACCESS_TOKEN", "IG_DRY_RUN", "MCP_SECRET_TOKEN"]) delete childEnv[k];
    childEnv.IG_DRY_RUN = "false";
    const proc = spawn("node", [join(dir, "dist", "index.js"), "--http", "--port", "18791"], {
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    proc.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    const code = await new Promise((resolve) => proc.once("exit", resolve));
    assert.equal(code, 1);
    assert.match(stderr, /REFUSING to start HTTP mode/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP dry-run mode still starts with accounts configured (warning only)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-acct-http2-"));
  cpSync(DIST, join(dir, "dist"), { recursive: true });
  symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"), "dir");
  writeFileSync(join(dir, "config.json"), `${JSON.stringify(MULTI_CONFIG, null, 2)}\n`);
  const childEnv = { ...process.env };
  for (const k of ["IG_USER_ID", "IG_ACCESS_TOKEN", "IG_DRY_RUN", "MCP_SECRET_TOKEN"]) delete childEnv[k];
  childEnv.IG_DRY_RUN = "true";
  const proc = spawn("node", [join(dir, "dist", "index.js"), "--http", "--port", "18792"], {
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(proc.exitCode, null, "HTTP dry-run bridge should still be running");
  } finally {
    if (proc.exitCode === null) proc.kill("SIGTERM");
    await waitExit(proc);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("token expiry: list_accounts reports days remaining, flags soon/expired, unknown stays null", async () => {
  const now = Date.now();
  const cfg = {
    startup_mode: "on_demand",
    accounts: [
      { id: "fresh", username: "fresh.acct", ig_user_id: FAKE.aId, ig_access_token: FAKE.aToken, token_expires_at: now + 30 * 86_400_000 + 3_600_000 },
      { id: "soon", username: "soon.acct", ig_user_id: FAKE.bId, ig_access_token: FAKE.bToken, token_expires_at: now + 3 * 86_400_000 + 3_600_000 },
      { id: "gone", username: "gone.acct", ig_user_id: "17841430973556003", ig_access_token: "EAA_FAKE_TOKEN_GONE_zzz000", token_expires_at: now - 86_400_000 + 3_600_000 },
    ],
    default_account_id: "fresh",
  };
  const b = await startBridge({ configJson: cfg });
  try {
    const { payload, raw } = await b.client.call("list_accounts", {});
    assert.equal(payload.ok, true);
    const fresh = payload.accounts.find((a) => a.id === "fresh");
    assert.equal(fresh.token_expires_in_days, 30);
    assert.equal(fresh.token_expires_soon, false);
    const soon = payload.accounts.find((a) => a.id === "soon");
    assert.equal(soon.token_expires_in_days, 3);
    assert.equal(soon.token_expires_soon, true);
    const gone = payload.accounts.find((a) => a.id === "gone");
    assert.equal(gone.token_expires_in_days, -1);
    assert.equal(gone.token_expires_soon, true);
    // The note warns the AI about the soon + expired accounts by name.
    assert.match(payload.note, /@soon\.acct.*expires in 3 days/);
    assert.match(payload.note, /@gone\.acct.*EXPIRED/);
    assert.ok(!raw.includes(FAKE.aToken) && !raw.includes(FAKE.bToken), "no token in list_accounts output");
  } finally {
    await b.stop();
  }
});

test("token expiry: legacy .env account reports unknown expiry, never a fake number", async () => {
  const b = await startBridge({
    configJson: { startup_mode: "on_demand" },
    env: { IG_USER_ID: FAKE.legacyId, IG_ACCESS_TOKEN: FAKE.legacyToken },
  });
  try {
    const { payload } = await b.client.call("list_accounts", {});
    const only = payload.accounts[0];
    assert.equal(only.token_expires_in_days, null);
    assert.equal(only.token_expires_soon, false);
    assert.ok(!payload.note.includes("expires"), "no expiry warning for unknown expiry");
  } finally {
    await b.stop();
  }
});
